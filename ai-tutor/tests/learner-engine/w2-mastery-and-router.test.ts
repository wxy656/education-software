import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  validateContract, type BankData, type DimensionalMasteryState, type MisconceptionRecord,
  type TeachingObservation, type WeeklyPlan,
} from "@education-software/contracts";
import { applyObjectivePracticeAttempt, applyTeachingObservation, consolidateSnapshotByAliases } from "@education-software/learner-engine";
import {
  computeForgettingRisk, rankForgettingQueue, CROSS_DAY_SPACING_MS, MS_PER_DAY, type ObjectivePracticeAttempt,
} from "@education-software/learner-engine/mastery";
import { routeDailyPracticeBank, type DailyPracticeRouteInput } from "@education-software/learner-engine/router";

const fixture = JSON.parse(await readFile(
  new URL("../fixtures/w1-english-unit7/unit7-e2e-fixture.json", import.meta.url), "utf8",
)) as {
  learnerId: string;
  bankData: BankData;
  weeklyPlan: WeeklyPlan;
  dimensionalMastery: DimensionalMasteryState[];
  misconceptions: MisconceptionRecord[];
  observations: TeachingObservation[];
};

const [boots, permission, phonics, puddle] = fixture.bankData.questions;
const attempt: ObjectivePracticeAttempt = {
  attemptId: "attempt-1",
  learnerId: fixture.learnerId,
  unitKey: puddle.canonicalUnitKeys![0],
  skillDimension: "oral_production",
  questionId: puddle.id,
  isCorrect: true,
  submittedAt: "2026-12-07T09:00:00.000Z",
};
const first = applyObjectivePracticeAttempt(undefined, attempt).state;
const second: ObjectivePracticeAttempt = {
  ...attempt,
  attemptId: "attempt-2",
  questionId: "describe-another-picture",
  submittedAt: "2026-12-08T09:00:00.000Z",
};
const unitTestAttempt: ObjectivePracticeAttempt = { ...attempt, assessmentWeight: "unit_test" };
const mastered = applyObjectivePracticeAttempt(first, second).state;
const wrong = { ...second, attemptId: "wrong", isCorrect: false };
const slip = applyObjectivePracticeAttempt(mastered, wrong);
const unstable = applyObjectivePracticeAttempt(slip.state, { ...wrong, attemptId: "wrong-again" }).state;

test("distinct same-day objective successes remain learning and grow stability gradually", () => {
  const result = applyObjectivePracticeAttempt(first, { ...second, submittedAt: "2026-12-07T10:00:00.000Z" });
  assert.equal(first.repetition.stabilityDays, 1);
  assert.equal(result.state.status, "learning");
  assert.equal(result.promotedToMastered, false);
  assert.deepEqual(result.state.distinctSuccessQuestionIds, [attempt.questionId, second.questionId]);
  assert.equal(result.state.repetition.stabilityDays, 1.15);
});

test("a same-question repeat at 24 hours remains learning", () => {
  const result = applyObjectivePracticeAttempt(first, { ...second, questionId: attempt.questionId });
  assert.equal(result.state.status, "learning");
  assert.equal(result.promotedToMastered, false);
  assert.deepEqual(result.state.distinctSuccessQuestionIds, [attempt.questionId]);
});

test("a different question at 24 hours promotes mastery and schedules the next review", () => {
  assert.equal(Date.parse(second.submittedAt) - Date.parse(attempt.submittedAt), CROSS_DAY_SPACING_MS);
  const early = applyObjectivePracticeAttempt(first, { ...second, submittedAt: "2026-12-08T08:59:59.999Z" });
  assert.equal(early.state.status, "learning");
  const result = applyObjectivePracticeAttempt(first, second);
  assert.equal(result.state.status, "mastered");
  assert.equal(result.promotedToMastered, true);
  assert.equal(result.state.repetition.stabilityDays, 2.2);
  assert.equal(result.state.repetition.nextReviewAt, "2026-12-10T13:48:00.000Z");
  assert.deepEqual(result.state.evidenceIds, [attempt.attemptId, second.attemptId]);
  assert.equal(validateContract("dimensionalMasteryState", result.state).ok, true);
});

test("unit tests need prior independent evidence and carry higher weight", () => {
  const initial = applyObjectivePracticeAttempt(undefined, unitTestAttempt);
  assert.equal(initial.state.status, "learning");
  assert.equal(initial.state.confidence, 0.75);
  assert.equal(initial.state.repetition.stabilityDays, 2);
  assert.equal(initial.promotedToMastered, false);
  const review = applyObjectivePracticeAttempt(initial.state, { ...second, assessmentWeight: "unit_test", submittedAt: attempt.submittedAt });
  assert.equal(review.state.status, "mastered");
  assert.equal(review.state.repetition.stabilityDays, 5);
});

test("all mastered skills buffer one slip, recover independently, or lapse on a second error", () => {
  assert.equal(slip.softSlipBuffered, true);
  assert.equal(slip.demotedToUnstable, false);
  assert.equal(slip.misconception, undefined);
  assert.equal(slip.state.status, "review_due");
  assert.equal(slip.state.confidence, 0.7);
  assert.equal(slip.state.repetition.stabilityDays, 1.54);
  assert.equal(slip.state.repetition.lapseCount, 0);
  assert.equal(slip.state.repetition.nextReviewAt, wrong.submittedAt);
  const review = { ...second, attemptId: "review" };
  assert.equal(applyObjectivePracticeAttempt(slip.state, { ...review, independence: "hinted" }).state.status, "review_due");
  const recovered = applyObjectivePracticeAttempt(slip.state, review);
  assert.equal(recovered.state.status, "mastered");
  assert.equal(recovered.state.repetition.stabilityDays, 2);
  const result = applyObjectivePracticeAttempt(slip.state, {
    ...wrong, attemptId: "wrong-again", sourceAnchor: puddle.sourceAnchor,
  });
  assert.equal(result.demotedToUnstable, true);
  assert.equal(result.state.repetition.lapseCount, 1);
  assert.equal(result.state.firstIndependentSuccessAt, undefined);
  assert.equal(result.misconception?.status, "active");
  assert.deepEqual(result.misconception?.sourceAnchors, [puddle.sourceAnchor]);
});

test("after a lapse both practice and unit tests require fresh evidence", () => {
  assert.equal(unstable.status, "unstable");
  const recovery: ObjectivePracticeAttempt = {
    ...second, attemptId: "recovery-1", assessmentWeight: "daily_practice",
    submittedAt: "2026-12-09T09:00:00.000Z",
  };
  const firstReview = applyObjectivePracticeAttempt(unstable, recovery);
  assert.equal(firstReview.state.status, "learning");
  assert.equal(firstReview.promotedToMastered, false);

  const spacedReview = applyObjectivePracticeAttempt(firstReview.state, {
    ...recovery, attemptId: "recovery-2", questionId: "describe-a-third-picture",
    submittedAt: "2026-12-10T09:00:00.000Z",
  });
  assert.equal(spacedReview.state.status, "mastered");
  assert.equal(spacedReview.promotedToMastered, true);

  const unitTest = applyObjectivePracticeAttempt(unstable, {
    ...recovery, assessmentWeight: "unit_test", submittedAt: unstable.updatedAt,
  });
  assert.equal(unitTest.state.status, "learning");
  assert.equal(unitTest.promotedToMastered, false);
});

test("a duplicate attempt returns the same state even if the replay changes the answer", () => {
  const result = applyObjectivePracticeAttempt(mastered, { ...attempt, isCorrect: false });
  assert.equal(result.state, mastered);
  assert.deepEqual(result, { state: mastered, promotedToMastered: false, demotedToUnstable: false });
});

test("positive companion voice observations cannot establish mastery", () => {
  const voice: TeachingObservation = { ...fixture.observations[0], polarity: "positive_signal" };
  const start = applyTeachingObservation(undefined, voice);
  assert.equal(start.state.status, "learning");
  assert.equal(start.state.confidence, 0.45);
  assert.equal(start.state.repetition.nextReviewAt, "2026-12-08T08:06:00.000Z");
  let state = start.state;
  for (let index = 0; index < 6; index++) {
    const result = applyTeachingObservation(state, { ...voice, independence: "independent", anchor: { assetId: "a", unitOrBookId: String(index) }, observationId: `voice-${index}` });
    assert.equal(result.promotedToMastered, false);
    state = result.state;
  }
  assert.equal(state.status, "learning");
  assert.equal(state.confidence, 0.6);
  assert.equal(state.repetition, start.state.repetition);
  const existingMastery = applyTeachingObservation(mastered, voice);
  assert.equal(existingMastery.state.status, "mastered");
  assert.equal(existingMastery.state.confidence, mastered.confidence);
});

test("voice hesitation makes a mastered skill due and captures hint dependency once", () => {
  const voice = fixture.observations[0];
  const { trapId } = fixture.misconceptions[0];
  const result = applyTeachingObservation(mastered, voice, { trapId });
  assert.equal(result.state.status, "review_due");
  assert.equal(result.state.repetition.nextReviewAt, voice.createdAt);
  assert.equal(result.demotedToUnstable, false);
  assert.equal(result.misconception?.patternSummary, voice.note);
  assert.equal(result.misconception?.trapId, trapId);
  assert.deepEqual(result.misconception?.sourceAnchors, [voice.anchor]);
  const replay = applyTeachingObservation(result.state, voice, { trapId });
  assert.equal(replay.state, result.state);
  assert.equal(replay.misconception, undefined);
  assert.equal(applyTeachingObservation(undefined, voice).state.confidence, 0.35);
});

test("a confirmed paper-homework gap demotes mastery and schedules near-term review", () => {
  const paper: TeachingObservation = {
    ...fixture.observations[0], channel: "paper_homework", polarity: "confirmed_gap",
  };
  const buffered = applyTeachingObservation(mastered, paper);
  assert.equal(buffered.softSlipBuffered, true);
  assert.equal(buffered.misconception, undefined);
  const result = applyTeachingObservation(buffered.state, { ...paper, observationId: "again" }, { misconceptionId: "paper-gap" });
  assert.equal(result.demotedToUnstable, true);
  assert.equal(result.state.status, "unstable");
  assert.equal(result.state.repetition.nextReviewAt, "2026-12-08T08:06:00.000Z");
  assert.equal(result.misconception?.misconceptionId, "paper-gap");
  assert.equal(result.misconception?.patternSummary, paper.note);
  assert.equal(validateContract("misconceptionRecord", result.misconception).ok, true);
});

test("FSRS retrievability is 0.9 at one stability interval", () => {
  const asOf = new Date(Date.parse(mastered.updatedAt) + mastered.repetition.stabilityDays * MS_PER_DAY).toISOString();
  const score = computeForgettingRisk(mastered, asOf);
  assert.ok(Math.abs(score.retrievability - 0.9) < 1e-12);
  assert.equal(score.forgettingRisk, 0.1);
  assert.equal(score.overdueDays, 0);
  assert.equal(score.priorityScore, 0.1);
});

test("the forgetting queue ranks unstable, overdue review, and fresh mastery in order", () => {
  const [fresh, overdue] = fixture.dimensionalMastery;
  const unstable = applyObjectivePracticeAttempt(first, {
    ...wrong, submittedAt: "2026-12-07T09:01:00.000Z",
  }).state;
  const queue = rankForgettingQueue([fresh, unstable, overdue], second.submittedAt);
  assert.deepEqual(queue.map(({ state }) => state), [unstable, overdue, fresh]);
  assert.ok(queue[1].overdueDays > 2);
  const tied = rankForgettingQueue([
    { ...fresh, unitKey: "b" }, { ...fresh, unitKey: "a", skillDimension: "z" },
    { ...fresh, unitKey: "a", skillDimension: "a" },
  ], second.submittedAt);
  assert.deepEqual(tied.map(({ state }) => [state.unitKey, state.skillDimension]), [
    ["a", "a"], ["a", "z"], ["b", fresh.skillDimension],
  ]);
});

test("invalid forms and assisted answers only record participation", () => {
  for (const fields of [
    { skillDimension: "written_spelling", interactionFormId: "single_choice" },
    { skillDimension: "oral_expression", interactionFormId: "true_false" },
    { skillDimension: "decoding_reading", verificationAspect: "meaning", interactionFormId: "story_read_aloud" },
    { independence: "hinted" }, { independence: "guided" },
  ] as const) {
    const result = applyObjectivePracticeAttempt(undefined, { ...unitTestAttempt, ...fields });
    assert.equal(result.state.status, "learning");
    assert.deepEqual(result.state.evidenceIds, [attempt.attemptId]);
    assert.deepEqual(result.state.distinctSuccessQuestionIds, []);
    assert.equal(result.state.firstIndependentSuccessAt, undefined);
    assert.equal(result.state.aspectStates, undefined);
  }
  const poetry = { ...attempt, skillDimension: "poetry", interactionFormId: "single_choice" };
  assert.equal(applyObjectivePracticeAttempt(undefined, poetry).state.firstIndependentSuccessAt, attempt.submittedAt);
  assert.equal(applyObjectivePracticeAttempt(undefined, poetry, { poetry: ["recite"] }).state.firstIndependentSuccessAt, undefined);
});

test("same-day practice and hints preserve the first independent timestamp", () => {
  const extra = { ...attempt, attemptId: "extra", submittedAt: "2026-12-07T20:00:00Z" };
  const sameDay = applyObjectivePracticeAttempt(first, extra).state;
  const hinted = applyObjectivePracticeAttempt(sameDay, { ...extra, attemptId: "hint", independence: "hinted" }).state;
  assert.equal(hinted.firstIndependentSuccessAt, attempt.submittedAt);
  assert.equal(applyObjectivePracticeAttempt(hinted, second).state.status, "mastered");
});

test("decoding and meaning require separate verification across works", () => {
  const reading = { ...attempt, skillDimension: "decoding_reading", verificationAspect: "decoding", interactionFormId: "story_read_aloud" };
  const anchor = (unitOrBookId: string) => ({ assetId: "a", unitOrBookId });
  const one = applyObjectivePracticeAttempt(undefined, { ...reading, sourceAnchor: anchor("one") }).state;
  const sameDay = applyObjectivePracticeAttempt(one, {
    ...reading, attemptId: "another", sourceAnchor: anchor("two"),
  }).state;
  assert.equal(sameDay.status, "learning");
  assert.equal(applyObjectivePracticeAttempt(sameDay, {
    ...reading, attemptId: "third", sourceAnchor: anchor("three"),
  }).state.status, "mastered");
  const two = applyObjectivePracticeAttempt(one, {
    ...reading, attemptId: "two", sourceAnchor: anchor("two"), submittedAt: second.submittedAt,
  }).state;
  assert.equal(two.status, "mastered");
  const meaning = applyObjectivePracticeAttempt(two, {
    ...reading, attemptId: "three", verificationAspect: "meaning", interactionFormId: "single_choice", sourceAnchor: anchor("three"),
  }).state;
  assert.equal(meaning.aspectStates?.decoding.passedCount, 2);
  assert.equal(meaning.aspectStates?.decoding.status, "mastered");
  assert.equal(meaning.aspectStates?.meaning.status, "learning");
  assert.deepEqual(meaning.aspectStates?.meaning.distinctWorkIds, ["three"]);
  const paper: TeachingObservation = {
    ...fixture.observations[0], channel: "paper_homework", polarity: "positive_signal", independence: "independent",
    skillDimension: "decoding_reading", verificationAspect: "decoding", interactionFormId: "story_read_aloud",
    createdAt: second.submittedAt, anchor: anchor("two"),
  };
  assert.equal(applyTeachingObservation(one, paper).state.status, "mastered");
  assert.equal(applyTeachingObservation(one, paper, undefined, { decoding_reading: ["single_choice"] }).state.status, "learning");
  let observed: DimensionalMasteryState | undefined;
  for (const id of ["one", "two", "three"]) {
    observed = applyTeachingObservation(observed, {
      ...paper, observationId: id, anchor: anchor(id),
    }).state;
    assert.equal(observed.status, id === "three" ? "mastered" : "learning");
    assert.deepEqual(observed.distinctSuccessQuestionIds, []);
  }
});

test("a lapse clears cross-work evidence before same-day retries", () => {
  const reading = { ...attempt, skillDimension: "decoding_reading", verificationAspect: "decoding" };
  let state: DimensionalMasteryState | undefined;
  for (const id of ["one", "two", "three"]) {
    state = applyObjectivePracticeAttempt(state, {
      ...reading, attemptId: id, sourceAnchor: { assetId: "a", unitOrBookId: id },
    }).state;
  }
  assert.equal(state?.status, "mastered");
  const miss = { ...reading, attemptId: "miss", isCorrect: false };
  const due = applyObjectivePracticeAttempt(state, miss).state;
  const lapse = applyObjectivePracticeAttempt(due, { ...miss, attemptId: "again" }).state;
  assert.equal(lapse.status, "unstable");
  assert.deepEqual(lapse.distinctSuccessWorkIds, []);
  assert.deepEqual(lapse.aspectStates?.decoding.distinctWorkIds, []);
  assert.equal(lapse.aspectStates?.decoding.firstSuccessAt, undefined);
  const retry = { ...reading, sourceAnchor: { assetId: "a", unitOrBookId: "one" } };
  const fresh = applyObjectivePracticeAttempt(lapse, retry).state;
  const repeat = applyObjectivePracticeAttempt(fresh, {
    ...retry, attemptId: "repeat", submittedAt: "2026-12-07T09:01:00.000Z",
  });
  assert.equal(repeat.state.status, "learning");
});

test("meaning practice cannot recover a decoding slip", () => {
  const reading = { skillDimension: "decoding_reading", verificationAspect: "decoding" };
  const start = applyObjectivePracticeAttempt(undefined, { ...attempt, ...reading }).state;
  const ready = applyObjectivePracticeAttempt(start, { ...second, ...reading }).state;
  const due = applyObjectivePracticeAttempt(ready, { ...wrong, ...reading }).state;
  assert.equal(due.aspectStates?.decoding.status, "review_due");
  const result = applyObjectivePracticeAttempt(due, {
    ...second, ...reading, attemptId: "meaning", verificationAspect: "meaning",
  });
  assert.equal(result.state.status, "review_due");
  assert.equal(result.promotedToMastered, false);
  assert.equal(result.state.aspectStates?.meaning.status, "learning");
  assert.equal(result.state.aspectStates?.decoding.status, "review_due");
});

test("historical aliases merge by dimension without losing evidence or causes", () => {
  const { unitKey, ...old } = first;
  const { unitKey: _, ...latest } = mastered;
  const { unitKey: __, ...gap } = fixture.misconceptions[0];
  const aspect = { status: "learning" as const, passedCount: 1, distinctQuestionIds: [attempt.questionId], distinctWorkIds: ["a"] };
  const snapshot = consolidateSnapshotByAliases({
    learnerId: attempt.learnerId, atomProgress: [], exposedWorks: [], seriesCursors: [], customConcepts: [],
    mastery: [
      { ...old, conceptId: unitKey, distinctSuccessWorkIds: ["a"], aspectStates: { meaning: aspect } },
      { ...latest, conceptId: "canonical", distinctSuccessWorkIds: ["b"], aspectStates: {
        meaning: { ...aspect, passedCount: 2, status: "mastered", distinctWorkIds: ["a", "b"] },
      } },
      { ...old, conceptId: unitKey, skillDimension: "other" },
    ],
    misconceptions: [{ ...gap, conceptId: unitKey }],
  }, new Map([[unitKey, "canonical"]]));
  assert.equal(snapshot.mastery.length, 2);
  assert.equal(snapshot.mastery[0].status, "mastered");
  assert.deepEqual(snapshot.mastery[0].evidenceIds, latest.evidenceIds);
  assert.deepEqual(snapshot.mastery[0].distinctSuccessWorkIds, ["a", "b"]);
  assert.equal(snapshot.mastery[0].aspectStates?.meaning.passedCount, 2);
  assert.deepEqual(snapshot.mastery[0].aspectStates?.meaning.distinctWorkIds, ["a", "b"]);
  assert.equal(snapshot.misconceptions[0].conceptId, "canonical");
});

const routeInput: DailyPracticeRouteInput = {
  bankId: "unit7-daily",
  version: fixture.bankData.version,
  title: fixture.bankData.title,
  meta: fixture.bankData.meta,
  candidateQuestions: [...fixture.bankData.questions, boots],
  activeKnowledgeWindow: fixture.weeklyPlan.activeKnowledgeWindow,
  masteryStates: fixture.dimensionalMastery,
  activeMisconceptions: fixture.misconceptions,
  activeWrongQuestionIds: [boots.id],
  now: second.submittedAt,
};

test("Unit 7 practice routes wrong, misconception, forgetting, then window questions", () => {
  const result = routeDailyPracticeBank(routeInput);
  assert.deepEqual(result.selections.map(({ questionId, bucket, matchedUnitKeys }) => [questionId, bucket, matchedUnitKeys]), [
    [boots.id, "active_wrong", boots.canonicalUnitKeys],
    [puddle.id, "misconception", [attempt.unitKey]],
    [phonics.id, "forgetting_queue", phonics.canonicalUnitKeys],
    [permission.id, "active_window", permission.canonicalUnitKeys],
  ]);
  assert.deepEqual(result.bank.questions, [boots, puddle, phonics, permission]
    .map((question, index) => ({ ...question, displayNumber: String(index + 1) })));
  assert.deepEqual(validateContract("bankData", result.bank), { ok: true, errors: [] });
  assert.deepEqual(routeDailyPracticeBank({
    ...routeInput, candidateQuestions: [...routeInput.candidateQuestions].reverse(),
  }), result);
});

test("Unit 7 practice defers recent answers behind even fresh fallback questions", () => {
  const fallback = { ...boots, id: "fallback", canonicalUnitKeys: [] };
  const input = {
    ...routeInput, candidateQuestions: [...routeInput.candidateQuestions, fallback],
    recentlyAnsweredQuestionIds: [boots.id, phonics.id],
  };
  const result = routeDailyPracticeBank(input);
  assert.deepEqual(result.selections.map(({ questionId }) => questionId), [puddle.id, permission.id, fallback.id, boots.id]);
  assert.equal(result.selections[2].bucket, "pool_fallback");
  assert.ok(result.selections[2].score > result.selections[3].score);
  assert.deepEqual(routeDailyPracticeBank({ ...input, maxQuestions: 3 }).bank.questions.map(({ id }) => id),
    [puddle.id, permission.id, fallback.id]);
});

test("Unit 7 routing honors window tiers and admits a review due exactly now", () => {
  const [fresh] = fixture.dimensionalMastery;
  const input: DailyPracticeRouteInput = {
    ...routeInput,
    activeWrongQuestionIds: [],
    activeMisconceptions: fixture.misconceptions.map((record) => ({ ...record, resolvedAt: routeInput.now })),
    activeKnowledgeWindow: {
      ...fixture.weeklyPlan.activeKnowledgeWindow,
      tier1FocusKeys: permission.canonicalUnitKeys!,
      rollingReviewKeys: phonics.canonicalUnitKeys!,
    },
    masteryStates: [],
  };
  assert.deepEqual(routeDailyPracticeBank(input).selections.map(({ questionId, bucket }) => [questionId, bucket]), [
    [permission.id, "active_window"], [phonics.id, "active_window"], [boots.id, "active_window"], [puddle.id, "pool_fallback"],
  ]);
  const due = { ...fresh, repetition: { ...fresh.repetition, nextReviewAt: routeInput.now } };
  const result = routeDailyPracticeBank({ ...input, masteryStates: [due] });
  assert.equal(result.selections[0].questionId, boots.id);
  assert.equal(result.selections[0].bucket, "forgetting_queue");
});
