import type {
  AssessmentWeight, DimensionalMasteryState, HumanOverrideRecord, ReviewEvidenceSource, MisconceptionRecord,
  AspectMasteryState, Independence, LearnerSnapshot, SourceAnchor, TeachingObservation,
} from "@education-software/contracts";

import { MS_PER_DAY } from "./review-batcher.js";
export * from "./review-batcher.js";

export const CROSS_DAY_SPACING_MS = MS_PER_DAY;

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
  sense?: string;
  evidenceSource?: ReviewEvidenceSource;
  errorKind?: TeachingObservation["errorKind"];
  materialCategory?: TeachingObservation["materialCategory"];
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

const round2 = (value: number) => Math.round(value * 100) / 100;
const addDays = (iso: string, days: number) => new Date(Date.parse(iso) + days * MS_PER_DAY).toISOString();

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

function append<T extends string>(ids: T[], id?: T) {
  return id && !ids.includes(id) ? [...ids, id] : ids;
}

export function applyHumanPassOverride(
  state: DimensionalMasteryState,
  { pauseReviewReminders = true, ...confirmation }: Pick<HumanOverrideRecord, "confirmedAt" | "confirmedBy" | "note">
    & { pauseReviewReminders?: boolean },
): DimensionalMasteryState {
  return { ...state, humanOverride: { ...confirmation, pauseReviewReminders }, updatedAt: confirmation.confirmedAt };
}

export function revokeHumanPassOverride(state: DimensionalMasteryState, revokedAt: string): DimensionalMasteryState {
  if (!state.humanOverride) return state;
  return { ...state, humanOverride: { ...state.humanOverride, revokedAt }, updatedAt: revokedAt };
}

export interface FlashcardReviewAttempt extends Pick<Evidence,
  "attemptId" | "learnerId" | "unitKey" | "sense" | "skillDimension" | "isCorrect" | "submittedAt" | "sourceAnchor" | "patternSummary"
> {
  evidenceSource: "self_rating" | "unprompted_recall" | "human_verified";
}

export interface FlashcardReviewConfig {
  requiredStreak?: number;
  minSpacingMs?: number;
}

export function applyFlashcardReview(
  current: DimensionalMasteryState | undefined, attempt: FlashcardReviewAttempt,
  { requiredStreak = 3, minSpacingMs = CROSS_DAY_SPACING_MS }: FlashcardReviewConfig = {},
) {
  const result = transition(current, attempt, {}, true);
  const { state } = result;
  const { submittedAt, isCorrect, evidenceSource } = attempt;
  let promotedToCrossDayStable = false;
  if (state !== current && isCorrect && evidenceSource !== "self_rating" &&
    (!state.lastUnpromptedSuccessAt || Date.parse(submittedAt) - Date.parse(state.lastUnpromptedSuccessAt) >= minSpacingMs)) {
    state.unpromptedStreakCount = (state.unpromptedStreakCount ?? 0) + 1;
    state.unpromptedSuccessTimestamps = [...(state.unpromptedSuccessTimestamps ?? []), submittedAt];
    state.lastUnpromptedSuccessAt = submittedAt;
    if (state.unpromptedStreakCount >= requiredStreak && state.status !== "mastered"
      && state.status !== "cross_day_extracted_stable") {
      state.status = "cross_day_extracted_stable";
      state.graduatedAt = submittedAt;
      promotedToCrossDayStable = true;
    }
  }
  return { ...result, promotedToCrossDayStable };
}

function isSupported(source?: ReviewEvidenceSource) {
  return source === "assisted_correct" || source === "tutor_followup" || source === "self_rating";
}

function recordSource(state: DimensionalMasteryState, { sense, evidenceSource }: Pick<Evidence, "sense" | "evidenceSource">) {
  if (sense !== undefined) state.sense = sense;
  if (evidenceSource) state.evidenceSources = append(state.evidenceSources ?? [], evidenceSource);
}

export function applyObjectivePracticeAttempt(
  current: DimensionalMasteryState | undefined,
  attempt: ObjectivePracticeAttempt,
  policy: VerificationPolicy = DEFAULT_ENGLISH_VERIFICATION_MATRIX,
): MasteryTransitionResult {
  return transition(current, attempt, policy);
}

function transition(
  current: DimensionalMasteryState | undefined, attempt: Evidence, policy: VerificationPolicy, flashcard = false,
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
  recordSource(state, attempt);
  const previous = state.repetition;
  const repetition = flashcard || questionId || attempt.isCorrect
    ? { ...previous, reviewCount: previous.reviewCount + 1, lastReviewAt: submittedAt } : previous;
  const aspect = verificationAspect ? state.aspectStates?.[verificationAspect] : undefined;

  if (!attempt.isCorrect) {
    if (flashcard || state.unpromptedStreakCount !== undefined || state.status === "cross_day_extracted_stable") {
      state.unpromptedStreakCount = 0;
      state.unpromptedSuccessTimestamps = [];
      delete state.lastUnpromptedSuccessAt;
      delete state.graduatedAt;
    }
    if (state.status === "mastered" ||
      (state.status === "cross_day_extracted_stable" && attempt.errorKind === "careless_calculation")) {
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
        patternSummary: attempt.patternSummary ?? `Incorrect practice response on ${questionId ?? attemptId}`,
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

  const source = attempt.evidenceSource;
  if (flashcard || isSupported(source)) {
    if (state.status === "unknown") state.status = "learning";
    const stabilityDays = Math.min(180, Math.max(1, round2(previous.stabilityDays * 1.15)));
    state.repetition = { ...repetition, stabilityDays, nextReviewAt: addDays(submittedAt, stabilityDays) };
    return result;
  }

  if ((attempt.independence ?? "independent") !== "independent" || !accepts(attempt, policy)) {
    if (state.status === "unknown") state.status = "learning";
    return result;
  }

  const workId = attempt.sourceAnchor?.unitOrBookId;
  const offline = source === "parent_offline_graded";
  const unitTest = !offline && attempt.assessmentWeight === "unit_test";
  const questions = state.distinctSuccessQuestionIds;
  const works = state.distinctSuccessWorkIds ?? [];
  const reset = state.status === "unstable" || state.status === "unknown";
  // Legacy states can predate firstIndependentSuccessAt. A supported review cannot start that clock.
  const legacyFirst = current?.evidenceSources ? undefined : previous.lastReviewAt;
  const first = reset ? submittedAt : state.firstIndependentSuccessAt ?? legacyFirst ?? submittedAt;
  state.firstIndependentSuccessAt = first;
  state.distinctSuccessQuestionIds = append(questions, questionId);
  state.distinctSuccessWorkIds = append(works, workId);

  function qualifies(ids: string[], books: string[], since: string) {
    const distinct = (questionId && ids.some(id => id !== questionId)) || (workId && books.some(id => id !== workId));
    return Boolean((!offline && workId && append(books, workId).length >= 3)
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
  if (offline && state.status !== "mastered" && Date.parse(submittedAt) - Date.parse(first) < CROSS_DAY_SPACING_MS) {
    mastered = false;
  }
  const stability = previous.stabilityDays;
  const elapsed = previous.lastReviewAt ? Date.parse(submittedAt) - Date.parse(previous.lastReviewAt) : 0;
  const growth = unitTest ? 2.5 : elapsed / MS_PER_DAY >= stability * 0.8 ? 2.2 : 1.15;
  const stabilityDays = recovering && !unitTest ? Math.max(2, round2(stability * 0.85))
    : !stability ? (unitTest ? 2 : 1) : Math.min(180, Math.max(1, round2(stability * growth)));
  result.promotedToMastered = mastered && state.status !== "mastered";
  if (mastered) state.status = "mastered";
  else if (state.status !== "cross_day_extracted_stable") state.status = "learning";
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
  const independent = observation.channel !== "companion_voice" && observation.independence === "independent";
  if (polarity === "confirmed_gap" || (!positive && current?.status === "cross_day_extracted_stable")
    || (positive && (independent || isSupported(observation.evidenceSource)))) {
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
  recordSource(state, observation);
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
    const key = JSON.stringify([conceptId, row.sense ?? "", row.skillDimension]);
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
      ...(prior.evidenceSources || row.evidenceSources ? {
        evidenceSources: [...new Set([...(prior.evidenceSources ?? []), ...(row.evidenceSources ?? [])])],
      } : {}),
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
