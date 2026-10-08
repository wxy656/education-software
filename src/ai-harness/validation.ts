import {
  validateContract,
  type LearningEvidence,
} from "../contracts/index.js";
import type {
  CandidateLearningEvidence,
  TeachingTaskRequest,
  TeachingTaskResult,
  TutorActionProposal,
} from "../modules/index.js";
import type { TeachingTaskDefinition } from "./tasks.js";

const LOGICAL_REFERENCE_PATTERN =
  /^(?!file:)(?![A-Za-z]:[\\/])(?!\/)[a-z][a-z0-9+.-]*:\/\/\S+$/;

interface ValidationSuccess<T> {
  ok: true;
  value: T;
}

interface ValidationFailure {
  ok: false;
  errors: string[];
}

export type HarnessValidation<T> =
  | ValidationSuccess<T>
  | ValidationFailure;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  allowedKeys: readonly string[],
): boolean {
  const allowed = new Set(allowedKeys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function validateTeachingTaskRequest(
  request: TeachingTaskRequest,
): HarnessValidation<TeachingTaskRequest> {
  const errors: string[] = [];
  const taskTypes = new Set([
    "session_planning",
    "in_session_question",
    "answer_review",
    "practice_generation",
    "evidence_proposal",
    "session_summary",
  ]);
  const contracts = [
    ["sessionPlan", "sessionPlan", request.sessionPlan],
    ["coursePackage", "coursePackage", request.coursePackage],
    ["learnerModel", "learnerModel", request.learnerModel],
    ["tutorProfile", "tutorProfile", request.tutorProfile],
  ] as const;

  for (const [property, contractName, value] of contracts) {
    const validation = validateContract(contractName, value);
    errors.push(
      ...validation.errors.map((error) => `/${property}${error}`),
    );
  }

  if (!taskTypes.has(request.taskType)) {
    errors.push("/taskType is not a supported teaching task");
  }
  if (
    request.contextRefs.length === 0 ||
    request.contextRefs.some((ref) => !LOGICAL_REFERENCE_PATTERN.test(ref)) ||
    new Set(request.contextRefs).size !== request.contextRefs.length
  ) {
    errors.push(
      "/contextRefs must contain unique logical, non-local references",
    );
  }
  if (
    ["in_session_question", "answer_review"].includes(request.taskType) &&
    !isNonEmptyString(request.userInput)
  ) {
    errors.push("/userInput is required for an in-session question");
  }

  if (request.taskType === "answer_review") {
    const answer = request.answerContext;
    if (!answer || !isNonEmptyString(answer.question?.text) || !isNonEmptyString(answer.question?.revision) ||
        !request.contextRefs.includes(`learning-event://${answer.answerEventId}`) ||
        !request.contextRefs.includes(`learning-event://${answer.question.presentedEventId}`) ||
        !["available", "insufficient"].includes(answer.question.assessmentBasis.status) ||
        (answer.question.assessmentBasis.status === "available" &&
          (!isNonEmptyString(answer.question.assessmentBasis.criteria) || !answer.question.assessmentBasis.sources.length))) {
      errors.push("/answerContext requires a recorded question, answer and assessment basis");
    }
  }
  const course = request.coursePackage;
  const plan = request.sessionPlan;
  if (request.memoryContext) {
    const memory = request.memoryContext;
    const scope = memory.scope;
    if (!scope || scope.sessionId !== plan.sessionId || scope.learnerId !== plan.learnerId ||
        scope.courseId !== plan.courseId || scope.lessonId !== plan.lessonId ||
        !course.lessons.find(item => item.lessonId === plan.lessonId)?.materialIds.includes(scope.videoMaterialId) ||
        !course.materials.some(item => item.materialId === scope.videoMaterialId && item.kind === "video")) {
      errors.push("/memoryContext is outside this Session/video");
    }
    if (!Number.isInteger(memory.budgetChars) || memory.budgetChars < 1024 || memory.budgetChars > 100000 ||
        !Number.isInteger(memory.positionMs) || memory.positionMs < 0 ||
        JSON.stringify(memory).length > memory.budgetChars || memory.usedChars !== JSON.stringify(memory).length ||
        !Array.isArray(memory.items) || memory.items.some(item => !LOGICAL_REFERENCE_PATTERN.test(item.ref) || !request.contextRefs.includes(item.ref))) {
      errors.push("/memoryContext has invalid bounds or source references");
    }
  }
  if (plan.courseId !== course.course.courseId) {
    errors.push("/sessionPlan/courseId does not match Course Package");
  }
  if (!course.lessons.some(({ lessonId }) => lessonId === plan.lessonId)) {
    errors.push("/sessionPlan/lessonId is missing from Course Package");
  }
  if (plan.learnerId !== request.learnerModel.learnerId) {
    errors.push("/sessionPlan/learnerId does not match Learner Model");
  }
  if (plan.inputs.learnerRevision !== request.learnerModel.revision) {
    errors.push("/sessionPlan learner revision does not match Learner Model");
  }
  if (
    plan.tutorProfileId !== request.tutorProfile.tutorProfileId ||
    plan.tutorProfileVersion !== request.tutorProfile.profileVersion
  ) {
    errors.push("/sessionPlan Tutor Profile input does not match");
  }
  const conceptIds = new Set(course.concepts.map(({ conceptId }) => conceptId));
  const mediaSegmentIds = new Set(
    course.mediaSegments.map(({ mediaSegmentId }) => mediaSegmentId),
  );
  if (
    plan.learningObjectives.some(
      ({ conceptId }) => !conceptIds.has(conceptId),
    )
  ) {
    errors.push("/sessionPlan references a concept outside Course Package");
  }
  if (
    [...plan.prerequisiteChecks, ...plan.assessmentPlan].some(
      ({ conceptId }) => !conceptIds.has(conceptId),
    )
  ) {
    errors.push("/sessionPlan assessment references an unknown concept");
  }
  if (
    plan.focusMediaSegmentIds.some(
      (mediaSegmentId) => !mediaSegmentIds.has(mediaSegmentId),
    ) ||
    plan.plannedInterventions.some(
      ({ mediaSegmentId }) => !mediaSegmentIds.has(mediaSegmentId),
    )
  ) {
    errors.push("/sessionPlan references an unknown media segment");
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: request };
}

function validateAction(
  value: unknown,
  request: TeachingTaskRequest,
  definition: TeachingTaskDefinition,
): HarnessValidation<TutorActionProposal> {
  if (!isRecord(value) || !isNonEmptyString(value.kind)) {
    return { ok: false, errors: ["Action proposal must be an object with kind"] };
  }
  if (
    !definition.allowedActionKinds.includes(
      value.kind as TutorActionProposal["kind"],
    )
  ) {
    return { ok: false, errors: [`Action ${value.kind} is not allowed for this task`] };
  }

  switch (value.kind) {
    case "request_pause":
    case "request_resume":
      if (!hasExactKeys(value, ["kind", "reason"]) || !isNonEmptyString(value.reason)) {
        return { ok: false, errors: [`${value.kind} requires only a reason`] };
      }
      break;
    case "request_review":
      if (
        !hasExactKeys(value, ["kind", "mediaSegmentId", "reason"]) ||
        !isNonEmptyString(value.mediaSegmentId) ||
        !isNonEmptyString(value.reason) ||
        !request.coursePackage.mediaSegments.some(
          ({ mediaSegmentId }) => mediaSegmentId === value.mediaSegmentId,
        )
      ) {
        return { ok: false, errors: ["request_review references an invalid segment"] };
      }
      break;
    case "present_prompt":
      if (!hasExactKeys(value, ["kind", "content"]) || !isNonEmptyString(value.content)) {
        return { ok: false, errors: ["present_prompt requires only content"] };
      }
      break;
    case "present_practice": {
      const assessmentIds = new Set(
        [
          ...request.sessionPlan.prerequisiteChecks,
          ...request.sessionPlan.assessmentPlan,
        ].map(({ assessmentId }) => assessmentId),
      );
      if (
        !hasExactKeys(value, ["kind", "assessmentRef"]) ||
        !isNonEmptyString(value.assessmentRef) ||
        !assessmentIds.has(value.assessmentRef)
      ) {
        return { ok: false, errors: ["present_practice references an unplanned assessment"] };
      }
      break;
    }
    default:
      return { ok: false, errors: [`Unknown action proposal ${value.kind}`] };
  }
  return { ok: true, value: value as unknown as TutorActionProposal };
}

function validateCandidateEvidence(
  value: unknown,
  request: TeachingTaskRequest,
): HarnessValidation<CandidateLearningEvidence> {
  const validation = validateContract("learningEvidence", value);
  if (!validation.ok || !isRecord(value)) {
    return {
      ok: false,
      errors: validation.errors.length > 0
        ? validation.errors
        : ["Candidate evidence must be an object"],
    };
  }
  const evidence = value as unknown as LearningEvidence;
  const conceptIds = new Set(
    request.coursePackage.concepts.map(({ conceptId }) => conceptId),
  );
  const errors: string[] = [];
  if (evidence.status !== "candidate" || "resolution" in value) {
    errors.push("Learning Evidence must remain unresolved candidate evidence");
  }
  if (evidence.proposedBy !== "ai_harness") {
    errors.push("Model-proposed Learning Evidence must identify AI Harness");
  }
  if (evidence.sessionId !== request.sessionPlan.sessionId) {
    errors.push("Learning Evidence belongs to another Session");
  }
  if (evidence.learnerId !== request.learnerModel.learnerId) {
    errors.push("Learning Evidence belongs to another learner");
  }
  if (!conceptIds.has(evidence.conceptId)) {
    errors.push("Learning Evidence references a concept outside Course Package");
  }
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, value: evidence as CandidateLearningEvidence };
}

export function validateTeachingTaskOutput(
  output: unknown,
  request: TeachingTaskRequest,
  definition: TeachingTaskDefinition,
): HarnessValidation<Omit<TeachingTaskResult, "trace">> {
  if (
    !isRecord(output) ||
    !hasExactKeys(output, ["content", "actionProposals", "candidateEvidence", ...(request.taskType === "answer_review" ? ["answerReview"] : [])])
  ) {
    return {
      ok: false,
      errors: ["Provider output contains unknown or state-mutating fields"],
    };
  }
  if (
    !Array.isArray(output.actionProposals) ||
    !Array.isArray(output.candidateEvidence) ||
    (output.content !== undefined && !isNonEmptyString(output.content))
  ) {
    return { ok: false, errors: ["Provider output has an invalid shape"] };
  }

  const errors: string[] = [];
  if (request.taskType === "answer_review") {
    const review = output.answerReview;
    if (!isRecord(review) || !hasExactKeys(review, ["intent", "judgment", "rationale"]) ||
        !["answer", "question", "mixed"].includes(String(review.intent)) ||
        !["correct", "incorrect", "partial", "insufficient", "not_answer"].includes(String(review.judgment)) ||
        !isNonEmptyString(review.rationale)) {
      errors.push("Answer review has an invalid shape");
    } else {
      if ((review.intent === "question") !== (review.judgment === "not_answer")) errors.push("Questions must not be graded as answers");
      if (request.answerContext?.question.assessmentBasis.status !== "available" &&
          !["insufficient", "not_answer"].includes(String(review.judgment))) errors.push("Cannot grade without a supported assessment basis");
      if (["insufficient", "not_answer"].includes(String(review.judgment)) && output.candidateEvidence.length) {
        errors.push("Unassessed input cannot propose learning evidence");
      }
      const expected = { correct: "supports_mastery", incorrect: "shows_misconception", partial: "shows_partial_understanding" };
      if (output.candidateEvidence.some(evidence => isRecord(evidence) && evidence.judgment !== "inconclusive" &&
          evidence.judgment !== expected[review.judgment as keyof typeof expected])) {
        errors.push("Candidate evidence contradicts the answer review");
      }
    }
  }
  const actionProposals: TutorActionProposal[] = [];
  for (const action of output.actionProposals) {
    const result = validateAction(action, request, definition);
    if (result.ok) actionProposals.push(result.value);
    else errors.push(...result.errors);
  }

  const candidateEvidence: CandidateLearningEvidence[] = [];
  if (!definition.allowsCandidateEvidence && output.candidateEvidence.length > 0) {
    errors.push("Candidate evidence is not allowed for this task");
  } else {
    for (const evidence of output.candidateEvidence) {
      const result = validateCandidateEvidence(evidence, request);
      if (result.ok) {
        const answer = request.answerContext;
        if (request.taskType === "answer_review" && answer &&
            (!result.value.eventIds.includes(answer.answerEventId) ||
             !result.value.eventIds.includes(answer.question.presentedEventId) ||
             result.value.eventIds.some(id => !request.contextRefs.includes(`learning-event://${id}`)) ||
             !answer.conceptIds.includes(result.value.conceptId))) {
          errors.push("Candidate evidence must reference this question, answer and concept");
        } else candidateEvidence.push(result.value);
      }
      else errors.push(...result.errors);
    }
  }

  if (definition.requiredOutput === "content" && !isNonEmptyString(output.content)) {
    errors.push("This task requires non-empty content");
  }
  if (
    definition.requiredOutput === "practice" &&
    !actionProposals.some(({ kind }) => kind === "present_practice")
  ) {
    errors.push("Practice generation requires a planned practice proposal");
  }
  if (
    definition.requiredOutput === "candidate_evidence" &&
    candidateEvidence.length === 0
  ) {
    errors.push("Evidence proposal requires candidate evidence");
  }

  if (errors.length > 0) return { ok: false, errors };
  const value: Omit<TeachingTaskResult, "trace"> = {
    actionProposals,
    candidateEvidence,
  };
  if (output.content !== undefined) value.content = output.content;
  if (request.taskType === "answer_review") value.answerReview = output.answerReview as NonNullable<TeachingTaskResult["answerReview"]>;
  return { ok: true, value };
}
