import { createEntityId } from "../contracts/ids.js";
import { asRecord } from "../contracts/json.js";
import { CONTRACT_SCHEMA_VERSION } from "../contracts/version.js";
import type { CandidateLearningEvidence, TeachingTaskRequest, TeachingTaskResult, TutorActionProposal } from "../modules/index.js";
import type { TeachingTaskDefinition } from "./tasks.js";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function parseAction(value: unknown, request: TeachingTaskRequest): TutorActionProposal | undefined {
  const action = asRecord(value);
  const kind = action?.kind;
  const reason = text(action?.reason) ?? "Tutor proposal";
  switch (kind) {
    case "request_pause":
    case "request_resume":
      return { kind, reason };
    case "request_review": {
      const mediaSegmentId = text(action?.mediaSegmentId);
      if (mediaSegmentId && request.coursePackage.mediaSegments.some(item => item.mediaSegmentId === mediaSegmentId)) {
        return { kind, mediaSegmentId, reason };
      }
      break;
    }
    case "present_prompt": {
      const content = text(action?.content);
      if (content) return { kind, content };
      break;
    }
    case "present_practice": {
      const assessmentRef = text(action?.assessmentRef);
      if (assessmentRef && [...request.sessionPlan.prerequisiteChecks, ...request.sessionPlan.assessmentPlan]
        .some(item => item.assessmentId === assessmentRef)) return { kind, assessmentRef };
    }
  }
}

function parseEvidence(value: unknown, request: TeachingTaskRequest): CandidateLearningEvidence | undefined {
  const item = asRecord(value);
  if (!item || (item.status !== undefined && item.status !== "candidate") || item.resolution !== undefined ||
    (item.sessionId !== undefined && item.sessionId !== request.sessionPlan.sessionId) ||
    (item.learnerId !== undefined && item.learnerId !== request.learnerModel.learnerId)) return;
  const conceptId = text(item.conceptId);
  if (!conceptId || !request.coursePackage.concepts.some(concept => concept.conceptId === conceptId)) return;

  const eventIds = Array.isArray(item.eventIds)
    ? [...new Set(item.eventIds.filter((id): id is string => text(id) !== undefined))]
    : [];
  const evidenceType = item.evidenceType;
  if (!eventIds.length || (evidenceType !== "diagnostic_response" && evidenceType !== "practice_response" &&
    evidenceType !== "assessment_result" && evidenceType !== "observed_explanation")) return;
  const judgment = item.judgment === "supports_mastery" || item.judgment === "shows_partial_understanding" ||
    item.judgment === "shows_misconception" ? item.judgment : "inconclusive";
  const independence = item.independence === "independent" || item.independence === "after_hint" ||
    item.independence === "after_explanation" ? item.independence : "not_observable";
  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    evidenceId: text(item.evidenceId) ?? createEntityId("evidence"),
    sessionId: request.sessionPlan.sessionId,
    learnerId: request.learnerModel.learnerId,
    conceptId, eventIds, evidenceType, judgment, independence,
    createdAt: typeof item.createdAt === "string" && Number.isFinite(Date.parse(item.createdAt))
      ? item.createdAt : new Date().toISOString(),
    confidence: typeof item.confidence === "number" && item.confidence >= 0 && item.confidence <= 1 ? item.confidence : 0,
    rationale: text(item.rationale) ?? "No rationale provided",
    proposedBy: "ai_harness",
    status: "candidate",
  };
}

export function validateTeachingTaskOutput(output: unknown, request: TeachingTaskRequest, definition: TeachingTaskDefinition):
  { ok: true; value: Omit<TeachingTaskResult, "trace"> } | { ok: false; errors: string[] } {
  const record = asRecord(output);
  if (!record) return { ok: false, errors: ["Provider output must be an object"] };

  const content = text(record.content);
  const actionProposals = (Array.isArray(record.actionProposals) ? record.actionProposals : [])
    .map(item => parseAction(item, request))
    .filter((action): action is TutorActionProposal => !!action && definition.allowedActionKinds.includes(action.kind));
  let candidateEvidence = (definition.allowsCandidateEvidence && Array.isArray(record.candidateEvidence) ? record.candidateEvidence : [])
    .map(item => parseEvidence(item, request))
    .filter((item): item is CandidateLearningEvidence => item !== undefined);

  let answerReview: TeachingTaskResult["answerReview"];
  if (request.taskType === "answer_review") {
    const review = asRecord(record.answerReview);
    const intent = review?.intent === "question" || review?.intent === "mixed" ? review.intent : "answer";
    const answer = request.answerContext;
    const proposed = review?.judgment;
    const judgment = intent === "question" ? "not_answer" :
      answer?.question.assessmentBasis.status === "available" && (proposed === "correct" || proposed === "incorrect" || proposed === "partial")
        ? proposed : "insufficient";
    answerReview = { intent, judgment, rationale: text(review?.rationale) ?? "Assessment could not be confirmed" };
    const expected = judgment === "correct" ? "supports_mastery" : judgment === "incorrect" ? "shows_misconception" :
      judgment === "partial" ? "shows_partial_understanding" : undefined;
    candidateEvidence = answer && expected ? candidateEvidence.filter(item =>
      (item.judgment === expected || item.judgment === "inconclusive") &&
      item.eventIds.includes(answer.answerEventId) && item.eventIds.includes(answer.question.presentedEventId) &&
      item.eventIds.every(id => request.contextRefs.includes(`learning-event://${id}`)) &&
      answer.conceptIds.includes(item.conceptId)) : [];
  }

  if (definition.requiredOutput === "content" && !content) return { ok: false, errors: ["This task requires non-empty content"] };
  if (definition.requiredOutput === "practice" && !actionProposals.some(action => action.kind === "present_practice")) {
    return { ok: false, errors: ["Practice generation requires a planned practice proposal"] };
  }
  if (definition.requiredOutput === "candidate_evidence" && !candidateEvidence.length) {
    return { ok: false, errors: ["Evidence proposal requires candidate evidence"] };
  }
  return { ok: true, value: { content, actionProposals, candidateEvidence, ...(answerReview ? { answerReview } : {}) } };
}
