import type {
  AssessmentWeight, DimensionalMasteryState, MasteryStatus, MisconceptionRecord,
  SourceAnchor, TeachingObservation,
} from "@education-software/contracts";

export const CROSS_DAY_SPACING_MS = 24 * 60 * 60 * 1000;
export const MS_PER_DAY = CROSS_DAY_SPACING_MS;

export interface ObjectivePracticeAttempt {
  attemptId: string;
  learnerId: string;
  unitKey: string;
  skillDimension: string;
  questionId: string;
  isCorrect: boolean;
  submittedAt: string;
  assessmentWeight?: AssessmentWeight;
  trapId?: string;
  patternSummary?: string;
  sourceAnchor?: SourceAnchor;
  misconceptionId?: string;
}

export interface MasteryTransitionResult {
  state: DimensionalMasteryState;
  promotedToMastered: boolean;
  demotedToUnstable: boolean;
  misconception?: MisconceptionRecord;
}

export interface ForgettingRiskScore {
  retrievability: number;
  forgettingRisk: number;
  overdueDays: number;
  priorityScore: number;
}

export interface ForgettingQueueItem extends ForgettingRiskScore {
  state: DimensionalMasteryState;
}

const statusWeight: Record<MasteryStatus, number> = {
  unstable: 0.45, review_due: 0.3, learning: 0.15, unknown: 0.1, mastered: 0,
};

const round2 = (value: number) => Math.round(value * 100) / 100;
const addDays = (iso: string, days: number) => new Date(Date.parse(iso) + days * MS_PER_DAY).toISOString();
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function applyObjectivePracticeAttempt(
  current: DimensionalMasteryState | undefined,
  attempt: ObjectivePracticeAttempt,
): MasteryTransitionResult {
  const { learnerId, unitKey, skillDimension, attemptId, questionId, submittedAt, trapId } = attempt;
  if (current?.evidenceIds.includes(attemptId)) {
    return { state: current, promotedToMastered: false, demotedToUnstable: false };
  }

  const successes = current?.distinctSuccessQuestionIds ?? [];
  const state = {
    learnerId, unitKey, skillDimension, updatedAt: submittedAt,
    evidenceIds: [...(current?.evidenceIds ?? []), attemptId],
  };
  const previous = current?.repetition;
  const repetition = {
    reviewCount: (previous?.reviewCount ?? 0) + 1,
    lapseCount: previous?.lapseCount ?? 0,
    lastReviewAt: submittedAt,
  };

  if (!attempt.isCorrect) {
    return {
      state: {
        ...state,
        status: "unstable",
        confidence: Math.max(0.15, Math.min(0.35, (current?.confidence ?? 0.5) * 0.5)),
        distinctSuccessQuestionIds: successes,
        repetition: {
          ...repetition,
          lapseCount: repetition.lapseCount + 1,
          stabilityDays: Math.max(0.5, round2((previous?.stabilityDays ?? 1) * 0.35)),
          nextReviewAt: addDays(submittedAt, 1),
        },
      },
      promotedToMastered: false,
      demotedToUnstable: current?.status !== "unstable",
      misconception: {
        learnerId, unitKey, trapId,
        misconceptionId: attempt.misconceptionId ?? `mis_${unitKey}_${trapId ?? questionId}`,
        patternSummary: attempt.patternSummary ?? `Incorrect practice response on ${questionId}`,
        occurrenceCount: 1,
        sourceAnchors: attempt.sourceAnchor ? [attempt.sourceAnchor] : [],
        lastOccurredAt: submittedAt,
      },
    };
  }

  const isUnitTest = attempt.assessmentWeight === "unit_test";
  const isNewQuestion = !successes.includes(questionId);
  const elapsedMs = previous?.lastReviewAt ? Date.parse(submittedAt) - Date.parse(previous.lastReviewAt) : 0;
  const hasCrossDayDistinctSuccess = current?.status !== "unstable" && successes.length > 0 && isNewQuestion && elapsedMs >= CROSS_DAY_SPACING_MS;
  const mastered = isUnitTest || hasCrossDayDistinctSuccess || current?.status === "mastered";
  const prevStability = previous?.stabilityDays ?? 0;
  const spaced = elapsedMs / MS_PER_DAY >= prevStability * 0.8;
  const growth = spaced ? (isUnitTest ? 2.5 : 2.2) : 1.15;
  const stabilityDays = prevStability > 0
    ? Math.min(180, round2(Math.max(1, prevStability * growth)))
    : isUnitTest ? 4 : 1;

  return {
    state: {
      ...state,
      status: mastered ? "mastered" : "learning",
      confidence: mastered
        ? Math.min(0.98, Math.max(0.85, (current?.confidence ?? 0.75) + 0.08))
        : Math.min(0.75, Math.max(0.5, (current?.confidence ?? 0.35) + 0.15)),
      distinctSuccessQuestionIds: isNewQuestion ? [...successes, questionId] : successes,
      repetition: { ...repetition, stabilityDays, nextReviewAt: addDays(submittedAt, stabilityDays) },
    },
    promotedToMastered: mastered && current?.status !== "mastered",
    demotedToUnstable: false,
  };
}

export function applyTeachingObservation(
  current: DimensionalMasteryState | undefined,
  observation: TeachingObservation,
  options?: { trapId?: string; misconceptionId?: string },
): MasteryTransitionResult {
  const { observationId, learnerId, unitKey, polarity, createdAt, note, anchor } = observation;
  if (current?.evidenceIds.includes(observationId)) {
    return { state: current, promotedToMastered: false, demotedToUnstable: false };
  }

  const positive = polarity === "positive_signal";
  const confirmedGap = polarity === "confirmed_gap";
  const previous = current?.repetition ?? { stabilityDays: 0, reviewCount: 0, lapseCount: 0 };
  const state: DimensionalMasteryState = {
    learnerId, unitKey,
    skillDimension: observation.skillDimension ?? current?.skillDimension ?? "general",
    status: current?.status ?? "unknown",
    confidence: current?.confidence ?? 0.3,
    repetition: previous,
    distinctSuccessQuestionIds: current?.distinctSuccessQuestionIds ?? [],
    evidenceIds: [...(current?.evidenceIds ?? []), observationId],
    updatedAt: createdAt,
  };
  if (confirmedGap) {
    state.status = "unstable";
    state.confidence = Math.min(state.confidence, 0.3);
    state.repetition = {
      ...previous,
      lapseCount: previous.lapseCount + 1,
      stabilityDays: Math.max(0.5, round2((current?.repetition.stabilityDays ?? 1) * 0.4)),
      nextReviewAt: addDays(createdAt, 1),
    };
  } else if (state.status === "unknown") {
    state.status = "learning";
    state.confidence = positive ? 0.45 : 0.35;
    state.repetition = { ...previous, stabilityDays: 1, nextReviewAt: addDays(createdAt, 1) };
  } else if (positive) {
    state.confidence = Math.max(state.confidence, Math.min(0.6, state.confidence + 0.05));
  } else if (state.status === "mastered") {
    state.status = "review_due";
    state.repetition = { ...previous, nextReviewAt: createdAt };
  }

  const result = { state, promotedToMastered: false, demotedToUnstable: confirmedGap && current?.status !== "unstable" };
  if (positive) return result;

  const trapId = options?.trapId;
  return {
    ...result,
    misconception: {
      learnerId, unitKey, trapId,
      misconceptionId: options?.misconceptionId ?? `mis_${unitKey}_${trapId ?? observationId}`,
      patternSummary: note, occurrenceCount: 1,
      sourceAnchors: anchor ? [anchor] : [],
      lastOccurredAt: createdAt,
    },
  };
}

export function computeForgettingRisk(state: DimensionalMasteryState, asOfIso: string): ForgettingRiskScore {
  const { stabilityDays, lastReviewAt, nextReviewAt, lapseCount } = state.repetition;
  const asOf = Date.parse(asOfIso);
  const elapsedDays = lastReviewAt ? Math.max(0, (asOf - Date.parse(lastReviewAt)) / MS_PER_DAY) : 0;
  // The FSRS-4.5 curve reaches 90% retrievability at one stability interval.
  const retrievability = stabilityDays > 0 && lastReviewAt
    ? Math.pow(1 + (19 / 81) * (elapsedDays / stabilityDays), -0.5)
    : state.status === "unknown" ? 0 : 0.5;
  const forgettingRisk = Math.round((1 - retrievability) * 10_000) / 10_000;
  const overdueDays = nextReviewAt ? Math.max(0, (asOf - Date.parse(nextReviewAt)) / MS_PER_DAY) : 0;
  const priorityScore = forgettingRisk + statusWeight[state.status]
    + Math.min(0.25, lapseCount * 0.05) + Math.min(0.2, overdueDays * 0.02);
  return { retrievability, forgettingRisk, overdueDays, priorityScore };
}

export function rankForgettingQueue(
  states: readonly DimensionalMasteryState[],
  asOfIso: string,
): ForgettingQueueItem[] {
  return states.map((state) => ({ state, ...computeForgettingRisk(state, asOfIso) })).sort((a, b) =>
    b.priorityScore - a.priorityScore || b.overdueDays - a.overdueDays
    || compareText(a.state.unitKey, b.state.unitKey) || compareText(a.state.skillDimension, b.state.skillDimension),
  );
}
