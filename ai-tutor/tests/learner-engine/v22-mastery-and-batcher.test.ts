import assert from "node:assert/strict";
import test from "node:test";
import { getSubjectProfile, validateContract, type DimensionalMasteryState } from "@education-software/contracts";
import {
  applyFlashcardReview, applyHumanPassOverride, applyObjectivePracticeAttempt, applyTeachingObservation,
  buildReviewBatch, evaluateCrossMaterialTriStates, isReviewSuppressed, rankForgettingQueue,
  revokeHumanPassOverride, shouldTrackSourceCandidate, type FlashcardReviewAttempt,
} from "@education-software/learner-engine/mastery";

const at = (hour: number) => new Date(Date.UTC(2026, 11, 1, hour)).toISOString();
const asOfIso = at(240);
const identity = { learnerId: "l", unitKey: "elephant", skillDimension: "decoding_reading", sense: "animal" };
function card(hour: number, evidenceSource: FlashcardReviewAttempt["evidenceSource"] = "unprompted_recall") {
  return { ...identity, evidenceSource, attemptId: "card" + hour, isCorrect: true, submittedAt: at(hour) };
}
const first = applyFlashcardReview(undefined, card(0)).state;
const second = applyFlashcardReview(first, card(24, "human_verified")).state;
const stable = applyFlashcardReview(second, card(48)).state;
const wrong = { ...identity, questionId: "q", attemptId: "wrong", submittedAt: at(60), isCorrect: false };
const gap = applyObjectivePracticeAttempt(stable, wrong).state;

test("flashcard streak counts spaced extractions once and keeps self ratings separate", () => {
  const repeat = applyFlashcardReview(first, card(23)).state;
  assert.equal(repeat.unpromptedStreakCount, 1);
  assert.ok(repeat.repetition.stabilityDays > first.repetition.stabilityDays);
  const verified = applyFlashcardReview(repeat, card(24, "human_verified")).state;
  const result = applyFlashcardReview(verified, card(48));
  assert.equal(result.promotedToCrossDayStable, true);
  assert.equal(result.state.status, "cross_day_extracted_stable");
  assert.equal(result.state.graduatedAt, at(48));
  assert.deepEqual(result.state.unpromptedSuccessTimestamps, [at(0), at(24), at(48)]);
  assert.equal(applyFlashcardReview(result.state, card(48)).state, result.state);
  assert.deepEqual(rankForgettingQueue([result.state], asOfIso), []);
  assert.ok(validateContract("dimensionalMasteryState", result.state).ok);
  let rated: DimensionalMasteryState | undefined;
  for (const hour of [0, 24, 48, 72]) rated = applyFlashcardReview(rated, card(hour, "self_rating")).state;
  assert.equal(rated?.status, "learning");
  assert.equal(rated?.unpromptedStreakCount ?? 0, 0);
  assert.equal(rated?.repetition.reviewCount, 4);
  assert.equal(applyFlashcardReview(first, card(1), { requiredStreak: 2, minSpacingMs: 3600000 }).promotedToCrossDayStable, true);
});

test("wrong cards, practice errors and negative observations reopen graduated reading", () => {
  const failed = applyFlashcardReview(stable, { ...card(60), isCorrect: false }).state;
  const observations = (["confirmed_gap", "hesitation_or_hint"] as const).map(polarity =>
    applyTeachingObservation(stable, {
      ...identity, observationId: polarity, polarity, channel: "companion_voice", note: "stuck", createdAt: at(60),
    }).state);
  for (const state of [gap, failed, ...observations]) {
    assert.equal(state.status, "unstable");
    assert.equal(state.unpromptedStreakCount, 0);
    assert.deepEqual(state.unpromptedSuccessTimestamps, []);
    assert.equal(state.lastUnpromptedSuccessAt, undefined);
    assert.equal(state.graduatedAt, undefined);
    assert.equal(state.repetition.nextReviewAt, wrong.submittedAt);
    assert.equal(buildReviewBatch({ states: [state], asOfIso: wrong.submittedAt }).batch.length, 1);
  }
  for (const status of ["mastered", "cross_day_extracted_stable"] as const) {
    const slip = applyObjectivePracticeAttempt({ ...stable, status }, { ...wrong, errorKind: "careless_calculation" });
    assert.equal(slip.softSlipBuffered, true);
    assert.equal(slip.state.status, "review_due");
  }
});

test("human confirmation and manual removal control reminders independently of evidence", () => {
  const paused = applyHumanPassOverride(gap, { confirmedAt: at(70), confirmedBy: "parent" });
  const { humanOverride, updatedAt, ...rest } = paused;
  assert.equal(humanOverride?.pauseReviewReminders, true);
  assert.deepEqual({ ...rest, updatedAt: gap.updatedAt }, gap);
  assert.equal(updatedAt, at(70));
  assert.equal(isReviewSuppressed(paused), true);
  assert.deepEqual(buildReviewBatch({ states: [paused], asOfIso }).batch, []);
  const resumed = revokeHumanPassOverride(paused, at(72));
  assert.equal(rankForgettingQueue([resumed], asOfIso).length, 1);
  assert.equal(isReviewSuppressed({ ...resumed, manualRemovedFromReview: true }), true);
});

test("supported practice does not count toward formal verification and offline work requires spacing", () => {
  let state: DimensionalMasteryState | undefined;
  const sources = ["assisted_correct", "tutor_followup", "self_rating"] as const;
  const practice = (hour: number) => ({
    ...identity, attemptId: "a" + hour, questionId: "q" + hour, isCorrect: true, submittedAt: at(hour),
    assessmentWeight: "unit_test" as const,
  });
  for (const [i, evidenceSource] of sources.entries()) {
    state = applyObjectivePracticeAttempt(state, { ...practice(i * 24), evidenceSource }).state;
    assert.equal(state.status, "learning");
    assert.deepEqual(state.distinctSuccessQuestionIds, []);
  }
  assert.deepEqual(state?.evidenceSources, sources);
  assert.equal(state?.repetition.reviewCount, 3);
  for (const hour of [72, 73, 96]) {
    state = applyObjectivePracticeAttempt(state, { ...practice(hour), evidenceSource: "parent_offline_graded" }).state;
    assert.equal(state.status, hour === 96 ? "mastered" : "learning");
  }
});

test("source rules track localized signals while video exposure never enters review", () => {
  const [textbook, reader, book, video] = getSubjectProfile("english")!.defaultSourceRouting;
  const [math] = getSubjectProfile("math")!.defaultSourceRouting;
  for (const rule of [textbook, reader, book, video, math]) {
    assert.equal(shouldTrackSourceCandidate(rule, "explicit_stuck"), true);
    assert.equal(shouldTrackSourceCandidate(rule, "exposure"), false);
    assert.equal(shouldTrackSourceCandidate(rule, "quick_lookup"), false);
    assert.equal(shouldTrackSourceCandidate(rule, "core_objective"), rule === textbook || rule === math);
    assert.equal(shouldTrackSourceCandidate(rule, "formal_error"), [textbook, reader, math].includes(rule));
    assert.equal(shouldTrackSourceCandidate(rule, "listening_error"), rule === video);
    assert.equal(shouldTrackSourceCandidate(rule, "oral_check_issue"), rule === book);
    assert.equal(shouldTrackSourceCandidate(rule, "method_modeling_error"), rule === math);
  }
  const exposedWorkIds = Array.from({ length: 10 }, (_, i) => "peppa:" + i);
  const result = buildReviewBatch({ states: [], exposedWorkIds, asOfIso });
  assert.deepEqual(result.exposedMaterialPool, exposedWorkIds);
  assert.deepEqual(result.reviewQueue, []);
  assert.deepEqual(result.pendingSpotChecks, []);
  assert.deepEqual(result.batch, []);
});

test("merge evidence by sense and skill, exclude future and graduated items, fill spare time with checks", () => {
  const future = { ...first, unitKey: "future", repetition: { ...first.repetition, nextReviewAt: at(500) } };
  const states: DimensionalMasteryState[] = [
    gap, { ...first, evidenceIds: ["extra"] }, { ...gap, sense: "symbol" }, { ...gap, skillDimension: "oral_expression" },
    { ...stable, unitKey: "stable" }, future, { ...future, unitKey: "fresh", status: "mastered" },
    { ...first, unitKey: "overdue", status: "mastered" },
  ];
  const result = buildReviewBatch({
    states, asOfIso, targetMinutes: 4.5, estimateSeconds: () => 60,
    spotCheckCandidates: [{
      conceptId: "bat", skillDimension: "decoding_reading", signalLevel: "lookup_weak_signal", estimatedSeconds: 30,
    }],
  });
  assert.equal(result.reviewQueue.length, 4);
  const reading = result.reviewQueue.find(item => item.sense === "animal" && item.skillDimension === "decoding_reading"
    && item.conceptId === "elephant")!;
  assert.ok(reading.state.evidenceIds.includes("extra"));
  assert.equal(reading.state.status, "unstable");
  assert.equal(result.pendingSpotChecks.length, 1);
  assert.equal(result.batch.at(-1)?.pool, "pending_spot_check");
  assert.equal(result.estimatedSeconds, 270);
});

test("default and 3/5/10 minute batches account for every deferred review", () => {
  const states = Array.from({ length: 15 }, (_, i) => ({ ...gap, unitKey: "c" + i }));
  for (const targetMinutes of [undefined, 3, 5, 10]) {
    const result = buildReviewBatch({ states, asOfIso, targetMinutes, estimateSeconds: () => 60 });
    assert.equal(result.batch.length, targetMinutes ?? 10);
    assert.equal(result.totalTrackedCount, 15);
    assert.equal(result.batch.length + result.deferredCount, 15);
    assert.equal(result.reviewQueue.length, 15);
    assert.ok(result.estimatedSeconds <= result.budgetSeconds);
  }
});

test("PU1 adds three unverified skills while retaining RAZ reading evidence for the same sense", () => {
  const requirements = getSubjectProfile("english")!.skillDimensions.map(({ id }) =>
    ({ skillDimension: id, seriesId: "series:pu1" }));
  for (const status of ["mastered", "cross_day_extracted_stable"] as const) {
    const rows = evaluateCrossMaterialTriStates({
      conceptId: "elephant", sense: "animal", requirements, asOfIso: at(49),
      masteryStates: [{ ...stable, status, seriesId: "series:raz_f" }, { ...gap, sense: "symbol" }],
    });
    assert.equal(rows.length, 4);
    for (const row of rows) {
      assert.ok(validateContract("conceptDimensionTriState", row).ok);
      assert.deepEqual(row.teachingObjective.requiredBySeriesIds, ["series:pu1"]);
      if (row.skillDimension === "decoding_reading") {
        assert.equal(row.reviewState.pool, "graduated");
        assert.equal(row.masteryEvidence.status, status);
        assert.deepEqual(row.masteryEvidence.inheritedFromSeriesIds, ["series:raz_f"]);
      } else {
        assert.equal(row.masteryEvidence.status, "unknown");
        assert.equal(row.reviewState.pool, "review_queue");
      }
    }
  }
});

test("activating an untested target cannot undo graduation, but a later gap reopens the same dimension", () => {
  const target: DimensionalMasteryState = {
    ...identity, status: "unknown", confidence: 0, updatedAt: at(50), distinctSuccessQuestionIds: [],
    evidenceIds: [], repetition: { stabilityDays: 0, reviewCount: 0, lapseCount: 0 },
  };
  const states = [target, stable, first];
  assert.equal(buildReviewBatch({ states, asOfIso }).batch.length, 0);
  const reopened = buildReviewBatch({ states: [...states, gap], asOfIso });
  assert.equal(reopened.reviewQueue.length, 1);
  assert.equal(reopened.reviewQueue[0].state.status, "unstable");
  assert.deepEqual(reopened.reviewQueue[0].state.evidenceIds, gap.evidenceIds);
});
