import type {
  AssessmentWeight, DimensionalMasteryState, MasteryStatus, MisconceptionRecord,
  AspectMasteryState, Independence, LearnerSnapshot, SourceAnchor, TeachingObservation,
} from "@education-software/contracts";

export const CROSS_DAY_SPACING_MS = 24 * 60 * 60 * 1000;
export const MS_PER_DAY = CROSS_DAY_SPACING_MS;

type Forms = readonly string[];
export type VerificationPolicy = Readonly<Record<string, Forms | Readonly<Record<string, Forms>>>>;

export const DEFAULT_ENGLISH_VERIFICATION_MATRIX: VerificationPolicy = {
  written_spelling: ["picture_write_word", "fill_in_blank", "sentence_writing", "dictation", "word_card_reorder"],
  oral_expression: ["oral_retell", "story_read_aloud"],
  listening_comprehension: [
    "audio_picture_match", "audio_scene_choice", "listen_tick_or_color", "single_choice", "true_false",
    "reading_comprehension_qa", "oral_retell",
  ],
  decoding_reading: {
    decoding: ["story_read_aloud", "word_card_reorder", "single_choice", "match_pairs", "fill_in_blank", "reading_comprehension_qa"],
    meaning: ["single_choice", "true_false", "match_pairs", "fill_in_blank", "reading_comprehension_qa", "picture_write_word", "audio_picture_match"],
    comprehension: ["reading_comprehension_qa", "single_choice", "true_false", "oral_retell", "sentence_writing", "fill_in_blank"],
  },
};

interface Evidence {
  interactionFormId?: string;
  independence?: Independence;
  verificationAspect?: string;
  attemptId: string;
  learnerId: string;
  unitKey: string;
  skillDimension: string;
  questionId?: string;
  isCorrect: boolean;
  submittedAt: string;
  assessmentWeight?: AssessmentWeight;
  trapId?: string;
  patternSummary?: string;
  sourceAnchor?: SourceAnchor;
  misconceptionId?: string;
}

export interface ObjectivePracticeAttempt extends Evidence {
  questionId: string;
}

export interface MasteryTransitionResult {
  softSlipBuffered?: boolean;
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

export function isVerificationFormAllowed(
  skillDimension: string, interactionFormId?: string, verificationAspect?: string,
  policy: VerificationPolicy = DEFAULT_ENGLISH_VERIFICATION_MATRIX,
): boolean {
  return accepts({ skillDimension, interactionFormId, verificationAspect }, policy);
}

function accepts({ skillDimension, interactionFormId, verificationAspect }: Pick<Evidence, "skillDimension" | "interactionFormId" | "verificationAspect">, policy: VerificationPolicy) {
  if (!interactionFormId || !Object.hasOwn(policy, skillDimension)) return true;
  const rule = policy[skillDimension];
  if (Array.isArray(rule)) return rule.includes(interactionFormId);
  return Object.entries(rule).some(([aspect, forms]) =>
    (!verificationAspect || verificationAspect === aspect) && forms.includes(interactionFormId));
}

function append(ids: string[], id?: string) {
  return id && !ids.includes(id) ? [...ids, id] : ids;
}

export function applyObjectivePracticeAttempt(
  current: DimensionalMasteryState | undefined,
  attempt: ObjectivePracticeAttempt,
  policy: VerificationPolicy = DEFAULT_ENGLISH_VERIFICATION_MATRIX,
): MasteryTransitionResult {
  return transition(current, attempt, policy);
}

function transition(
  current: DimensionalMasteryState | undefined, attempt: Evidence, policy: VerificationPolicy,
): MasteryTransitionResult {
  const { learnerId, unitKey, skillDimension, attemptId, questionId, submittedAt, trapId, verificationAspect } = attempt;
  if (current?.evidenceIds.includes(attemptId)) {
    return { state: current, promotedToMastered: false, demotedToUnstable: false };
  }

  const state: DimensionalMasteryState = {
    status: "unknown", confidence: 0.3, distinctSuccessQuestionIds: [],
    repetition: { reviewCount: 0, lapseCount: 0, stabilityDays: 0 },
    ...current, learnerId, unitKey, skillDimension, updatedAt: submittedAt,
    evidenceIds: [...(current?.evidenceIds ?? []), attemptId],
  };
  const result: MasteryTransitionResult = { state, promotedToMastered: false, demotedToUnstable: false };
  const previous = state.repetition;
  const repetition = questionId || attempt.isCorrect
    ? { ...previous, reviewCount: previous.reviewCount + 1, lastReviewAt: submittedAt } : previous;
  const aspect = verificationAspect ? state.aspectStates?.[verificationAspect] : undefined;

  if (!attempt.isCorrect) {
    if (state.status === "mastered") {
      state.status = "review_due";
      state.confidence = Math.max(0.55, round2(state.confidence - 0.15));
      state.repetition = {
        ...repetition, stabilityDays: Math.max(1, round2(previous.stabilityDays * 0.7)), nextReviewAt: submittedAt,
      };
      result.softSlipBuffered = true;
    } else {
      result.demotedToUnstable = state.status !== "unstable";
      state.status = "unstable";
      delete state.firstIndependentSuccessAt;
      state.distinctSuccessWorkIds = [];
      state.confidence = questionId ? Math.max(0.15, Math.min(0.35, (current?.confidence ?? 0.5) * 0.5))
        : Math.min(state.confidence, 0.3);
      state.repetition = {
        ...repetition, lapseCount: previous.lapseCount + 1,
        stabilityDays: Math.max(0.5, round2((current?.repetition.stabilityDays ?? 1) * (questionId ? 0.35 : 0.4))),
        nextReviewAt: addDays(submittedAt, 1),
      };
      result.misconception = {
        learnerId, unitKey, trapId, status: "active",
        misconceptionId: attempt.misconceptionId ?? `mis_${unitKey}_${trapId ?? questionId ?? attemptId}`,
        patternSummary: attempt.patternSummary ?? `Incorrect practice response on ${questionId}`,
        occurrenceCount: 1, sourceAnchors: attempt.sourceAnchor ? [attempt.sourceAnchor] : [],
        lastOccurredAt: submittedAt,
      };
    }
    if (verificationAspect) {
      const updated: AspectMasteryState = {
        passedCount: 0, distinctQuestionIds: [], distinctWorkIds: [], ...aspect, status: state.status,
      };
      if (state.status === "unstable") {
        updated.distinctWorkIds = [];
        delete updated.firstSuccessAt;
      }
      state.aspectStates = { ...state.aspectStates, [verificationAspect]: updated };
    }
    return result;
  }

  if ((attempt.independence ?? "independent") !== "independent" || !accepts(attempt, policy)) {
    if (state.status === "unknown") state.status = "learning";
    return result;
  }

  const workId = attempt.sourceAnchor?.unitOrBookId;
  const unitTest = attempt.assessmentWeight === "unit_test";
  const questions = state.distinctSuccessQuestionIds;
  const works = state.distinctSuccessWorkIds ?? [];
  const reset = state.status === "unstable" || state.status === "unknown";
  const first = reset ? submittedAt : state.firstIndependentSuccessAt ?? previous.lastReviewAt ?? submittedAt;
  state.firstIndependentSuccessAt = first;
  state.distinctSuccessQuestionIds = append(questions, questionId);
  state.distinctSuccessWorkIds = append(works, workId);

  function qualifies(ids: string[], books: string[], since: string) {
    const distinct = (questionId && ids.some(id => id !== questionId)) || (workId && books.some(id => id !== workId));
    return Boolean((workId && append(books, workId).length >= 3)
      || (distinct && (unitTest || Date.parse(submittedAt) - Date.parse(since) >= CROSS_DAY_SPACING_MS)));
  }

  const recovering = state.status === "review_due" && (!verificationAspect || aspect?.status === "review_due"
    || !Object.values(state.aspectStates ?? {}).some(other => other.status === "review_due"));
  let mastered = !reset && qualifies(questions, works, first);
  if (verificationAspect) {
    const ids = aspect?.distinctQuestionIds ?? [];
    const books = aspect?.distinctWorkIds ?? [];
    const since = aspect?.status === "unstable" ? submittedAt : aspect?.firstSuccessAt ?? submittedAt;
    mastered = !reset && (aspect?.status === "mastered" || aspect?.status === "review_due"
      || (aspect?.status !== "unstable" && qualifies(ids, books, since)));
    state.aspectStates = { ...state.aspectStates, [verificationAspect]: {
      status: mastered ? "mastered" : "learning", passedCount: (aspect?.passedCount ?? 0) + 1,
      distinctQuestionIds: append(ids, questionId), distinctWorkIds: append(books, workId),
      firstSuccessAt: since, lastSuccessAt: submittedAt,
    } };
    if (state.status === "review_due" && !recovering) return result;
  }
  mastered ||= recovering || state.status === "mastered";
  const stability = previous.stabilityDays;
  const elapsed = previous.lastReviewAt ? Date.parse(submittedAt) - Date.parse(previous.lastReviewAt) : 0;
  const growth = unitTest ? 2.5 : elapsed / MS_PER_DAY >= stability * 0.8 ? 2.2 : 1.15;
  const stabilityDays = recovering && !unitTest ? Math.max(2, round2(stability * 0.85))
    : !stability ? (unitTest ? 2 : 1) : Math.min(180, Math.max(1, round2(stability * growth)));
  result.promotedToMastered = mastered && state.status !== "mastered";
  state.status = mastered ? "mastered" : "learning";
  state.confidence = mastered ? Math.min(0.98, Math.max(0.85, state.confidence + 0.08))
    : unitTest ? 0.75 : Math.min(0.75, Math.max(0.5, state.confidence + 0.15));
  state.repetition = { ...repetition, stabilityDays, nextReviewAt: addDays(submittedAt, stabilityDays) };
  return result;
}

export function applyTeachingObservation(
  current: DimensionalMasteryState | undefined,
  observation: TeachingObservation,
  options?: { trapId?: string; misconceptionId?: string },
  policy: VerificationPolicy = DEFAULT_ENGLISH_VERIFICATION_MATRIX,
): MasteryTransitionResult {
  const { observationId, learnerId, unitKey, polarity, createdAt, note, anchor } = observation;
  const skillDimension = observation.skillDimension ?? current?.skillDimension ?? "general";
  const positive = polarity === "positive_signal";
  if (polarity === "confirmed_gap" || (positive && observation.channel !== "companion_voice"
    && observation.independence === "independent")) {
    return transition(current, {
      ...observation, ...options, attemptId: observationId, skillDimension, submittedAt: createdAt,
      isCorrect: positive, patternSummary: note, sourceAnchor: anchor,
    }, policy);
  }
  if (current?.evidenceIds.includes(observationId)) {
    return { state: current, promotedToMastered: false, demotedToUnstable: false };
  }
  const state: DimensionalMasteryState = {
    status: "unknown", confidence: 0.3, distinctSuccessQuestionIds: [],
    repetition: { stabilityDays: 0, reviewCount: 0, lapseCount: 0 },
    ...current, learnerId, unitKey, skillDimension,
    evidenceIds: [...(current?.evidenceIds ?? []), observationId], updatedAt: createdAt,
  };
  if (state.status === "unknown") {
    state.status = "learning";
    state.confidence = positive ? 0.45 : 0.35;
    state.repetition = { ...state.repetition, stabilityDays: 1, nextReviewAt: addDays(createdAt, 1) };
  } else if (positive) {
    state.confidence = Math.max(state.confidence, Math.min(0.6, state.confidence + 0.05));
  } else if (state.status === "mastered") {
    state.status = "review_due";
    state.repetition = { ...state.repetition, nextReviewAt: createdAt };
  }
  const result = { state, promotedToMastered: false, demotedToUnstable: false };
  if (positive) return result;
  const trapId = options?.trapId;
  return {
    ...result,
    misconception: {
      learnerId, unitKey, trapId, status: "active",
      misconceptionId: options?.misconceptionId ?? `mis_${unitKey}_${trapId ?? observationId}`,
      patternSummary: note, occurrenceCount: 1, sourceAnchors: anchor ? [anchor] : [], lastOccurredAt: createdAt,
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
function union(a: string[] = [], b: string[] = []) {
  return [...new Set([...a, ...b])];
}

function earliest(a?: string, b?: string) {
  return a && b ? (Date.parse(a) < Date.parse(b) ? a : b) : a ?? b;
}

export function consolidateSnapshotByAliases(
  snapshot: LearnerSnapshot, aliasToCanonical: ReadonlyMap<string, string>,
): LearnerSnapshot {
  const canonical = (id: string) => aliasToCanonical.get(id) ?? id;
  type Mastery = LearnerSnapshot["mastery"][number];
  const merged = new Map<string, Mastery>();
  for (const row of snapshot.mastery) {
    const conceptId = canonical(row.conceptId);
    const key = JSON.stringify([conceptId, row.skillDimension]);
    const prior = merged.get(key);
    if (!prior) {
      merged.set(key, { ...row, conceptId });
      continue;
    }
    const [older, newer] = Date.parse(row.updatedAt) >= Date.parse(prior.updatedAt) ? [prior, row] : [row, prior];
    const aspectStates: Record<string, AspectMasteryState> = { ...older.aspectStates };
    const evidenceIds = union(prior.evidenceIds, row.evidenceIds);
    const overlap = prior.evidenceIds.length + row.evidenceIds.length - evidenceIds.length;
    for (const [name, next] of Object.entries(newer.aspectStates ?? {})) {
      const prev = older.aspectStates?.[name];
      aspectStates[name] = prev ? {
        ...next,
        passedCount: prev.passedCount + next.passedCount - Math.min(overlap, prev.passedCount, next.passedCount),
        distinctQuestionIds: union(prev.distinctQuestionIds, next.distinctQuestionIds),
        distinctWorkIds: union(prev.distinctWorkIds, next.distinctWorkIds),
        firstSuccessAt: earliest(prev.firstSuccessAt, next.firstSuccessAt),
        lastSuccessAt: next.lastSuccessAt ?? prev.lastSuccessAt,
      } : next;
    }
    merged.set(key, {
      ...newer, conceptId, evidenceIds,
      distinctSuccessQuestionIds: union(prior.distinctSuccessQuestionIds, row.distinctSuccessQuestionIds),
      distinctSuccessWorkIds: union(prior.distinctSuccessWorkIds, row.distinctSuccessWorkIds),
      firstIndependentSuccessAt: newer.status === "unstable" ? undefined
        : earliest(older.firstIndependentSuccessAt, newer.firstIndependentSuccessAt),
      aspectStates,
    });
  }
  return {
    ...snapshot, mastery: [...merged.values()],
    misconceptions: snapshot.misconceptions.map(record => ({ ...record, conceptId: canonical(record.conceptId) })),
  };
}
