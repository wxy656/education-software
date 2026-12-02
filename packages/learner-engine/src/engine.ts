import type {
  InvocationOptions,
  LearnerModel,
  LearningEvent,
  LearningEvidence,
  ModuleFailure,
  ModuleResult,
} from "@education-software/contracts";
import type {
  BuildLearnerRevisionRequest,
  BuildReviewSuggestionsRequest,
  EvidenceDecision,
  EvaluateEvidenceRequest,
  ReviewSuggestion,
} from "./types.js";

const DEFAULT_MASTERY_CONFIDENCE_THRESHOLD = 0.8;
const DEFAULT_REVIEW_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

const RULE_SPEECH_QUALITY_BLOCKED = "speech-quality-blocked-v1";

const RULE_SOURCE_EVENTS_INCOMPLETE = "source-events-incomplete-v1";
const RULE_EVIDENCE_TYPE_NOT_ACCEPTED = "evidence-type-not-accepted-v1";
const RULE_EVIDENCE_CHAIN_UNSUPPORTED = "evidence-chain-unsupported-v1";
const RULE_JUDGMENT_INCONCLUSIVE = "judgment-inconclusive-v1";
const RULE_ASSESSMENT_CHAIN_INCOMPLETE = "assessment-chain-incomplete-v1";
const RULE_EXPLANATION_SOURCE_INCOMPLETE = "explanation-source-incomplete-v1";
const RULE_INDEPENDENCE_INCONSISTENT = "independence-inconsistent-v1";
const RULE_ACCEPT_TRACEABLE_EVIDENCE = "accept-traceable-evidence-v1";

const CONCEPT_STATUS_PRIORITY: Record<ReviewSuggestion["status"], number> = {
  unstable: 0,
  review_due: 1,
  learning: 2,
  mastered: 3,
  unknown: 4,
};

export interface DeterministicEvidenceEngineOptions {
  masteryConfidenceThreshold?: number;
  reviewIntervalMs?: number;
  now?: () => string;
}

function failure(
  code: ModuleFailure["code"],
  message: string,
  recoverable = false,
  details?: Record<string, unknown>,
): ModuleResult<never> {
  return {
    ok: false,
    error: {
      code,
      message,
      recoverable,
      ...(details ? { details } : {}),
    },
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function assessmentIdOf(event: LearningEvent): string | undefined {
  const value = event.payload?.assessmentId;
  return isNonEmptyString(value) ? value : undefined;
}

function hasSpeechSource(events: LearningEvent[], sourceEvents: LearningEvent[]): boolean {
  return events.some(event =>
      event.kind.startsWith("asr.") || event.payload.inputMode === "confirmed_voice" ||
      event.payload.inputMode === "voice" || event.payload.speechInput !== undefined ||
      event.payload.source === "live_asr" || event.payload.source === "learner_confirmation" ||
      sourceEvents.some(source => source.sessionId === event.sessionId && source.learnerId === event.learnerId &&
        source.kind.startsWith("asr.") && (event.parentEventIds.includes(source.eventId) || event.correctsEventId === source.eventId)));
}

function sortEvidence(evidence: LearningEvidence[]): LearningEvidence[] {
  return [...evidence].sort((left, right) =>
    left.createdAt === right.createdAt
      ? left.evidenceId.localeCompare(right.evidenceId)
      : left.createdAt.localeCompare(right.createdAt),
  );
}

export class DeterministicEvidenceEngine {
  readonly #threshold: number;
  readonly #reviewIntervalMs: number;
  readonly #now: () => string;

  constructor(options: DeterministicEvidenceEngineOptions = {}) {
    this.#threshold =
      options.masteryConfidenceThreshold ?? DEFAULT_MASTERY_CONFIDENCE_THRESHOLD;
    this.#reviewIntervalMs = options.reviewIntervalMs ?? DEFAULT_REVIEW_INTERVAL_MS;
    this.#now = options.now ?? (() => new Date().toISOString());
    if (
      !Number.isFinite(this.#threshold) ||
      this.#threshold < 0 ||
      this.#threshold > 1
    ) {
      throw new TypeError("masteryConfidenceThreshold must be between 0 and 1");
    }
    if (
      !Number.isInteger(this.#reviewIntervalMs) ||
      this.#reviewIntervalMs < 1
    ) {
      throw new TypeError("reviewIntervalMs must be a positive integer");
    }
  }

  async evaluate(
    request: EvaluateEvidenceRequest,
    options: InvocationOptions = {},
  ): Promise<ModuleResult<EvidenceDecision>> {
    if (options.signal?.aborted) {
      return failure("cancelled", "Evidence evaluation was cancelled", true);
    }
    const { candidate, sourceEvents, learnerModel, tutorProfile } = request;
    const rejected = (ruleId: string, reason: string): ModuleResult<EvidenceDecision> => ({
      ok: true,
      value: this.#resolve(candidate, "rejected", ruleId, reason),
    });

    if (
      candidate.status !== "candidate" ||
      candidate.proposedBy !== "ai_harness" ||
      candidate.learnerId !== learnerModel.learnerId
    ) {
      return rejected(
        RULE_EVIDENCE_TYPE_NOT_ACCEPTED,
        "Only unresolved AI-proposed candidates for this learner can be evaluated",
      );
    }

    const referenced = sourceEvents.filter((event) =>
      candidate.eventIds.includes(event.eventId),
    );
    if (
      referenced.length !== new Set(candidate.eventIds).size ||
      referenced.some(
        (event) =>
          event.sessionId !== candidate.sessionId ||
          event.learnerId !== candidate.learnerId ||
          !event.conceptIds.includes(candidate.conceptId),
      )
    ) {
      return rejected(
        RULE_SOURCE_EVENTS_INCOMPLETE,
        "Every referenced event must exist in this Session and cover the evidence concept",
      );
    }

    if (hasSpeechSource(referenced, sourceEvents)) {
      return rejected(RULE_SPEECH_QUALITY_BLOCKED,
        "The real-ASR quality gate is closed; confirmation or text correction cannot authorize learner-state evidence");
    }

    if (!tutorProfile.masteryPolicy.acceptedEvidenceTypes.includes(candidate.evidenceType)) {
      return rejected(
        RULE_EVIDENCE_TYPE_NOT_ACCEPTED,
        "The Tutor Profile does not accept this evidence type for mastery decisions",
      );
    }

    if (
      candidate.evidenceType !== "assessment_result" &&
      candidate.evidenceType !== "observed_explanation"
    ) {
      return rejected(
        RULE_EVIDENCE_CHAIN_UNSUPPORTED,
        "This version only evaluates assessment results and observed explanations",
      );
    }

    if (candidate.judgment === "inconclusive") {
      return rejected(
        RULE_JUDGMENT_INCONCLUSIVE,
        "Inconclusive judgments cannot change knowledge state",
      );
    }

    if (candidate.evidenceType === "assessment_result") {
      const presented = referenced.filter(
        (event) => event.kind === "assessment.presented" && assessmentIdOf(event),
      );
      const responses = referenced.filter(
        (event) => event.kind === "learner.response" && assessmentIdOf(event),
      );
      const chained = presented.some((offer) =>
        responses.some(
          (answer) =>
            answer.payload.assessmentId === offer.payload.assessmentId &&
            answer.sequence > offer.sequence,
        ),
      );
      if (!chained) {
        return rejected(
          RULE_ASSESSMENT_CHAIN_INCOMPLETE,
          "Assessment evidence needs a presented task and a later learner response",
        );
      }
      const hintedEvents = referenced.filter(
        (event) =>
          event.kind === "hint.given" &&
          (assessmentIdOf(event) === undefined ||
            assessmentIdOf(event) === assessmentIdOf(responses[0]!)),
      );
      const hintCount = Math.max(
        hintedEvents.length,
        0,
        ...responses.map((answer) =>
          typeof answer.payload?.hintCount === "number"
            ? Math.max(0, Math.trunc(answer.payload.hintCount))
            : 0,
        ),
      );
      const expectsHelped = hintCount > 0;
      const consistent = expectsHelped
        ? candidate.independence === "after_hint" ||
          candidate.independence === "after_explanation"
        : candidate.independence === "independent";
      if (!consistent) {
        return rejected(
          RULE_INDEPENDENCE_INCONSISTENT,
          expectsHelped
            ? "Hints were used, so the response cannot count as independent"
            : "No hint was recorded, so the response cannot be marked as helped",
        );
      }
    } else {
      const hasLearnerWords = referenced.some(
        (event) =>
          event.kind === "learner.question" || event.kind === "learner.response",
      );
      if (!hasLearnerWords) {
        return rejected(
          RULE_EXPLANATION_SOURCE_INCOMPLETE,
          "Observed explanations need the learner's own words in the referenced events",
        );
      }
      if (candidate.independence === "not_observable") {
        return rejected(
          RULE_INDEPENDENCE_INCONSISTENT,
          "Independence must be observable from the referenced events",
        );
      }
    }

    return {
      ok: true,
      value: this.#resolve(
        candidate,
        "accepted",
        RULE_ACCEPT_TRACEABLE_EVIDENCE,
        "Referenced events form a complete, consistent chain for this evidence",
      ),
    };
  }

  async buildLearnerRevision(
    request: BuildLearnerRevisionRequest,
    options: InvocationOptions = {},
  ): Promise<ModuleResult<LearnerModel>> {
    if (options.signal?.aborted) {
      return failure("cancelled", "Learner revision build was cancelled", true);
    }
    return this.reviseFromEvidence(request);
  }

  /** Resolves practice grades whose source was recorded by the local importer. */
  evaluatePractice(candidate: LearningEvidence, event: LearningEvent): EvidenceDecision {
    const valid = candidate.status === "candidate" && candidate.proposedBy === "deterministic_rule" &&
      candidate.evidenceType === "practice_response" && candidate.independence === "not_observable" &&
      candidate.eventIds.length === 1 && candidate.eventIds[0] === event.eventId &&
      candidate.sessionId === event.sessionId && candidate.learnerId === event.learnerId &&
      event.conceptIds.includes(candidate.conceptId) && event.kind === "learner.response" &&
      event.actor === "learner" && event.payload.source === "practice_backup";
    if (!valid) {
      return this.#resolve(candidate, "rejected", RULE_EVIDENCE_CHAIN_UNSUPPORTED, "The practice response has no matching import event");
    }
    if (candidate.judgment !== "supports_mastery" || event.payload.isCorrect !== true) {
      return this.#resolve(candidate, "rejected", RULE_JUDGMENT_INCONCLUSIVE, "The recorded grade cannot establish understanding");
    }
    return this.#resolve(candidate, "accepted", RULE_ACCEPT_TRACEABLE_EVIDENCE, "The backup records a correct answer for this concept");
  }

  // Synchronous so a local import can revise the model in the same transaction as its source events.
  reviseFromEvidence(request: BuildLearnerRevisionRequest): ModuleResult<LearnerModel> {
    const { learnerModel, acceptedEvidence, sourceEvents, tutorProfile } = request;
    if (
      acceptedEvidence.some(
        (evidence) =>
          evidence.status !== "accepted" ||
          !evidence.resolution ||
          evidence.learnerId !== learnerModel.learnerId,
      )
    ) {
      return failure(
        "invalid_input",
        "Only deterministically accepted evidence for this learner can build a revision",
      );
    }
    if (acceptedEvidence.length === 0) {
      return { ok: true, value: structuredClone(learnerModel) };
    }

    if (acceptedEvidence.some(evidence => hasSpeechSource(
      sourceEvents.filter(event => evidence.eventIds.includes(event.eventId)), sourceEvents))) {
      return failure("invalid_input", "Speech quality gate blocks this learner revision");
    }

    const policy = tutorProfile.masteryPolicy;
    const eventsById = new Map(sourceEvents.map((event) => [event.eventId, event]));
    const byConcept = new Map<string, LearningEvidence[]>();
    for (const evidence of acceptedEvidence) {
      const items = byConcept.get(evidence.conceptId) ?? [];
      items.push(evidence);
      byConcept.set(evidence.conceptId, items);
    }

    const previousStates = new Map(
      learnerModel.conceptStates.map((state) => [state.conceptId, state]),
    );
    const nextStates = learnerModel.conceptStates.map((state) => ({
      ...state,
      evidenceIds: [...state.evidenceIds],
    }));
    const changedConceptIds: string[] = [];
    const misconceptionObservations: {
      value: string;
      evidenceIds: string[];
    }[] = [];
    const now = this.#now();
    const reviewDueAt = new Date(
      Date.parse(now) + this.#reviewIntervalMs,
    ).toISOString();
    const referencedMisconceptionEvidence = new Set(
      learnerModel.observedMisconceptions.flatMap((item) => item.evidenceIds),
    );

    for (const [conceptId, items] of byConcept) {
      const sorted = sortEvidence(items);
      const previous = previousStates.get(conceptId);
      if (previous && previous.status !== "unknown" && sorted.every((evidence) =>
        evidence.evidenceType === "practice_response" && evidence.independence === "not_observable")) {
        const index = nextStates.findIndex((state) => state.conceptId === conceptId);
        nextStates[index] = {
          ...previous,
          evidenceIds: unique([...previous.evidenceIds, ...sorted.map(({ evidenceId }) => evidenceId)]),
        };
        changedConceptIds.push(conceptId);
        continue;
      }
      const independentMasteries = sorted.filter(
        (evidence) =>
          evidence.judgment === "supports_mastery" &&
          evidence.independence === "independent" &&
          evidence.confidence >= this.#threshold,
      );
      const hasMisconception = sorted.some(
        (evidence) => evidence.judgment === "shows_misconception",
      );
      const partials = sorted.filter(
        (evidence) => evidence.judgment === "shows_partial_understanding",
      );
      const transferOk = !policy.requireTransferTask ||
        independentMasteries.length > 0 &&
        this.#distinctAssessmentIds(independentMasteries, eventsById).size >= 2;
      const masteredNow =
        independentMasteries.length >= policy.minimumIndependentSuccesses &&
        transferOk;

      let status: LearnerModel["conceptStates"][number]["status"];
      let driving: LearningEvidence[];
      if (hasMisconception) {
        status = "unstable";
        driving = sorted.filter(
          (evidence) => evidence.judgment === "shows_misconception",
        );
      } else if (masteredNow) {
        status = "mastered";
        driving = independentMasteries;
      } else if (previous?.status === "mastered" && partials.length > 0) {
        status = "review_due";
        driving = partials;
      } else {
        status = "learning";
        driving = sorted;
      }

      const masteryConfidence = Math.max(
        0,
        ...sorted
          .filter((evidence) => evidence.judgment === "supports_mastery")
          .map((evidence) => evidence.confidence),
      );
      let confidence: number;
      if (status === "mastered") {
        confidence = Math.max(previous?.confidence ?? 0, masteryConfidence);
      } else if (status === "learning") {
        confidence = 0.5;
      } else if (status === "unstable") {
        confidence = 0.3;
      } else {
        confidence = previous?.confidence ?? 0.5;
      }

      const newEvidenceIds = unique(
        sorted.map((evidence) => evidence.evidenceId),
      );
      const statusChanged = previous?.status !== status;
      const state = previous
        ? { ...previous, evidenceIds: [...previous.evidenceIds] }
        : {
            conceptId,
            status: "unknown" as const,
            confidence: 0,
            evidenceIds: [] as string[],
          };
      state.evidenceIds = unique([...state.evidenceIds, ...newEvidenceIds]);
      state.confidence = confidence;
      if (statusChanged) {
        state.status = status;
        state.lastTransition = {
          from: previous?.status ?? "unknown",
          to: status,
          changedAt: now,
          evidenceIds: unique(driving.map((evidence) => evidence.evidenceId)),
        };
      } else {
        state.status = status;
      }
      if (status === "mastered") {
        state.reviewDueAt = previous?.reviewDueAt ?? reviewDueAt;
      } else if (status === "review_due") {
        state.reviewDueAt = now;
      } else {
        delete state.reviewDueAt;
      }
      if (previous) {
        const index = nextStates.findIndex(
          (item) => item.conceptId === conceptId,
        );
        nextStates[index] = state;
      } else {
        nextStates.push(state);
      }
      changedConceptIds.push(conceptId);

      for (const evidence of driving) {
        if (
          evidence.judgment === "shows_misconception" &&
          !referencedMisconceptionEvidence.has(evidence.evidenceId)
        ) {
          misconceptionObservations.push({
            value: evidence.rationale,
            evidenceIds: [evidence.evidenceId],
          });
        }
      }
    }

    if (changedConceptIds.length === 0) {
      return { ok: true, value: structuredClone(learnerModel) };
    }

    const next: LearnerModel = {
      ...learnerModel,
      revision: learnerModel.revision + 1,
      updatedAt: now,
      conceptStates: nextStates,
      observedMisconceptions: [
        ...learnerModel.observedMisconceptions,
        ...misconceptionObservations,
      ],
    };
    return { ok: true, value: next };
  }

  async buildReviewSuggestions(
    request: BuildReviewSuggestionsRequest,
    options: InvocationOptions = {},
  ): Promise<ModuleResult<ReviewSuggestion[]>> {
    if (options.signal?.aborted) {
      return failure("cancelled", "Review suggestion build was cancelled", true);
    }
    const { learnerModel } = request;
    const now = request.now ?? this.#now();
    const conceptIds = request.conceptIds
      ? new Set(request.conceptIds)
      : undefined;
    const suggestions: ReviewSuggestion[] = [];
    for (const state of learnerModel.conceptStates) {
      if (conceptIds && !conceptIds.has(state.conceptId)) continue;
      const suggestion: ReviewSuggestion = {
        conceptId: state.conceptId,
        status: state.status,
        reason: "not_assessed",
      };
      switch (state.status) {
        case "unstable":
          suggestion.reason = "misconception_observed";
          break;
        case "review_due":
          suggestion.reason = "review_overdue";
          if (state.reviewDueAt) suggestion.reviewDueAt = state.reviewDueAt;
          break;
        case "learning":
          suggestion.reason = "partial_understanding";
          break;
        case "mastered":
          if (state.reviewDueAt && state.reviewDueAt <= now) {
            suggestion.reason = "review_overdue";
            suggestion.reviewDueAt = state.reviewDueAt;
          } else {
            suggestion.reason = "mastery_review_scheduled";
            if (state.reviewDueAt) suggestion.reviewDueAt = state.reviewDueAt;
          }
          break;
        case "unknown":
          break;
      }
      suggestions.push(suggestion);
    }
    suggestions.sort(
      (left, right) =>
        CONCEPT_STATUS_PRIORITY[left.status] - CONCEPT_STATUS_PRIORITY[right.status] ||
        left.conceptId.localeCompare(right.conceptId),
    );
    return { ok: true, value: suggestions };
  }

  #resolve(
    candidate: LearningEvidence,
    decision: "accepted" | "rejected",
    ruleId: string,
    reason: string,
  ): EvidenceDecision {
    return {
      evidence: {
        ...candidate,
        status: decision,
        resolution: {
          decidedBy: "deterministic_rule",
          decidedAt: this.#now(),
          ruleId,
          reason,
        },
      },
      decision,
      ruleId,
    };
  }

  #distinctAssessmentIds(
    evidence: LearningEvidence[],
    eventsById: Map<string, LearningEvent>,
  ): Set<string> {
    const ids = new Set<string>();
    for (const item of evidence) {
      for (const eventId of item.eventIds) {
        const event = eventsById.get(eventId);
        const assessmentId = event ? assessmentIdOf(event) : undefined;
        if (assessmentId) ids.add(assessmentId);
      }
    }
    return ids;
  }
}
