import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdtemp } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  createEntityId,
  type CoursePackage,
  type LearnerModel,
  type LearningEvent,
  type LearningEvidence,
  type SessionPlan,
  type TutorProfile,
} from "@education-software/contracts";
import {
  LocalDataError,
  LearnerStateStore,
  LocalDataStore,
  restoreLocalDataBackup,
  validateLocalDataDatabase,
} from "../../src/local-data/index.js";
import type { ReviewSuggestion, TutorRuntimeState } from "../../src/modules/index.js";

test("atlas marks and scoped rounds are isolated from ordinary reviews", t => {
  const state = LearnerStateStore.open(":memory:");
  t.after(() => state.close());
  const learner = "child", subject = "english", scopeKey = "series:raz";
  state.recordFlashcardReview({ learnerId: learner, unitKey: "cat", skillDimension: "decoding_reading",
    isCorrect: true, evidenceSource: "unprompted_recall", attemptId: "q", submittedAt: new Date().toISOString() });
  const before = state.listDimensionalMastery(learner);
  assert.equal(before.length, 1);
  assert.deepEqual(state.listAtlasMarks(learner, subject), []);
  const mark = { conceptId: "cat", status: "reviewed", markSource: "manual" } as const;
  state.upsertAtlasMarks(learner, subject, [mark, { ...mark, conceptId: "dog" }]);
  state.upsertAtlasMarks("other", subject, [mark]);
  state.upsertAtlasMarks(learner, "math", [mark]);
  assert.equal(state.upsertAtlasMarks(learner, subject, [{ ...mark, status: "needs_work" }])[0].roundNumber, 1);
  const reset = state.resetAtlasMarks(learner, subject, { scopeKey, conceptIds: ["cat"] });
  assert.equal(reset.previousLitCount, 0);
  assert.equal(reset.resetCount, 1);
  assert.equal(reset.round.roundNumber, 2);
  assert.equal(state.listAtlasMarks(learner, subject)[0].conceptId, "dog");
  assert.equal(state.upsertAtlasMarks(learner, subject, [mark], { scopeKey })[0].roundNumber, 2);
  assert.equal(state.resetAtlasMarks(learner, subject, { scopeKey: "all" }).round.lastRoundLitCount, 2);
  assert.equal(state.resetAtlasMarks(learner, subject, { scopeKey: "all" }).round.roundNumber, 3);
  assert.deepEqual(state.listAtlasMarks(learner, subject), []);
  assert.equal(state.listAtlasMarks("other", subject).length, 1);
  assert.equal(state.listAtlasMarks(learner, "math").length, 1);
  assert.deepEqual(state.listDimensionalMastery(learner), before);
});

interface FixtureBundle {
  coursePackage: CoursePackage;
  learnerBefore: LearnerModel;
  learnerAfter: LearnerModel;
  tutorProfile: TutorProfile;
  sessionPlan: SessionPlan;
  learningEvents: LearningEvent[];
  learningEvidence: LearningEvidence[];
}

async function loadFixture(): Promise<FixtureBundle> {
  return JSON.parse(
    await readFile(
      path.resolve("contracts/examples/primary-math.session.json"),
      "utf8",
    ),
  ) as FixtureBundle;
}

function localDataError(code: LocalDataError["code"]): (error: unknown) => boolean {
  return (error) => error instanceof LocalDataError && error.code === code;
}

test("local data migrations are repeatable and all Session state survives a restart", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "interactive-learning-data-"));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const databasePath = path.join(directory, "learner.sqlite");
  const fixture = await loadFixture();
  const plan = structuredClone(fixture.sessionPlan);
  plan.status = "active";
  const runtimeState: TutorRuntimeState = {
    sessionId: plan.sessionId,
    phase: "playing",
    sequence: 5,
  };

  let store = LocalDataStore.open(databasePath);
  assert.deepEqual(
    store.appliedMigrations.map(({ version }) => version),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
  );
  assert.deepEqual(store.initializeLearner(fixture.learnerBefore), fixture.learnerBefore);
  store.saveCoursePackage(fixture.coursePackage);
  store.saveTutorProfile(fixture.tutorProfile);
  store.saveSession({
    plan,
    runtimeState,
    playbackPositionMs: 12_345,
    progressUpdatedAt: "2026-01-01T08:03:00Z",
  });

  for (const event of fixture.learningEvents) store.appendLearningEvent(event);

  assert.throws(() => {
    const missingParent = structuredClone(fixture.learningEvents.at(-1)!);
    missingParent.eventId = createEntityId("event");
    missingParent.sequence = 99;
    missingParent.parentEventIds = [createEntityId("event")];
    store.appendLearningEvent(missingParent);
  }, localDataError("not_found"));

  assert.throws(() => {
    const duplicateSequence = structuredClone(fixture.learningEvents[0]!);
    duplicateSequence.eventId = createEntityId("event");
    store.appendLearningEvent(duplicateSequence);
  }, localDataError("conflict"));

  const untraceableProfileChange = structuredClone(fixture.learnerAfter);
  untraceableProfileChange.profile.primaryLanguage = "en";
  assert.throws(
    () =>
      store.applyLearnerRevision(
        fixture.learnerBefore.revision,
        untraceableProfileChange,
        fixture.learningEvidence,
      ),
    localDataError("invalid_data"),
  );

  const updated = store.applyLearnerRevision(
    fixture.learnerBefore.revision,
    fixture.learnerAfter,
    fixture.learningEvidence,
  );
  assert.deepEqual(updated, fixture.learnerAfter);
  assert.throws(
    () =>
      store.applyLearnerRevision(
        fixture.learnerBefore.revision,
        fixture.learnerAfter,
        fixture.learningEvidence,
      ),
    localDataError("conflict"),
  );

  store.close();

  store = LocalDataStore.open(databasePath);
  assert.deepEqual(
    store.appliedMigrations.map(({ version }) => version),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
  );
  assert.deepEqual(store.readLearner(), fixture.learnerAfter);
  assert.deepEqual(
    store.readCoursePackage(fixture.coursePackage.course.courseId),
    fixture.coursePackage,
  );
  assert.deepEqual(
    store.readTutorProfile(
      fixture.tutorProfile.tutorProfileId,
      fixture.tutorProfile.profileVersion,
    ),
    fixture.tutorProfile,
  );
  assert.deepEqual(store.readSession(plan.sessionId), {
    plan,
    runtimeState,
    playbackPositionMs: 12_345,
    progressUpdatedAt: "2026-01-01T08:03:00Z",
  });
  assert.deepEqual(store.listLearningEvents(plan.sessionId), fixture.learningEvents);
  assert.deepEqual(
    store.listLearningEvidence(plan.sessionId),
    fixture.learningEvidence,
  );
  assert.deepEqual(store.listCoursePackages().map((entry) => ({
    courseId: entry.courseId,
    lessonCount: entry.lessonCount,
    conceptCount: entry.conceptCount,
  })), [
    {
      courseId: fixture.coursePackage.course.courseId,
      lessonCount: fixture.coursePackage.lessons.length,
      conceptCount: fixture.coursePackage.concepts.length,
    },
  ]);
  store.close();
});

test("a validated backup restores learner revision and current Session progress", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "interactive-learning-backup-"));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const databasePath = path.join(directory, "learner.sqlite");
  const backupPath = path.join(directory, "backups", "snapshot.sqlite");
  const fixture = await loadFixture();
  const plan = structuredClone(fixture.sessionPlan);
  plan.status = "active";
  const originalRuntime: TutorRuntimeState = {
    sessionId: plan.sessionId,
    phase: "playing",
    sequence: 1,
  };

  let store = LocalDataStore.open(databasePath);
  store.initializeLearner(fixture.learnerBefore);
  store.saveCoursePackage(fixture.coursePackage);
  store.saveTutorProfile(fixture.tutorProfile);
  store.saveSession({
    plan,
    runtimeState: originalRuntime,
    playbackPositionMs: 4_000,
    progressUpdatedAt: "2026-01-01T08:01:00Z",
  });
  for (const event of fixture.learningEvents) store.appendLearningEvent(event);
  await store.backupTo(backupPath);

  store.applyLearnerRevision(
    fixture.learnerBefore.revision,
    fixture.learnerAfter,
    fixture.learningEvidence,
  );
  store.updateSessionProgress(
    plan.sessionId,
    { sessionId: plan.sessionId, phase: "practice", sequence: 2 },
    9_000,
    "2026-01-01T08:02:00Z",
  );
  store.close();

  validateLocalDataDatabase(backupPath);
  await assert.rejects(
    restoreLocalDataBackup(backupPath, databasePath),
    localDataError("conflict"),
  );
  await restoreLocalDataBackup(backupPath, databasePath, { replace: true });

  store = LocalDataStore.open(databasePath);
  assert.deepEqual(store.readLearner(), fixture.learnerBefore);
  assert.deepEqual(store.readSession(plan.sessionId), {
    plan,
    runtimeState: originalRuntime,
    playbackPositionMs: 4_000,
    progressUpdatedAt: "2026-01-01T08:01:00Z",
  });
  store.close();
});

test("an applied migration cannot be silently redefined", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "interactive-learning-migration-"));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const databasePath = path.join(directory, "learner.sqlite");

  const store = LocalDataStore.open(databasePath);
  store.close();

  const database = new DatabaseSync(databasePath);
  database
    .prepare("UPDATE schema_migrations SET checksum = ? WHERE version = 1")
    .run("changed-after-application");
  database.close();

  assert.throws(
    () => LocalDataStore.open(databasePath),
    /no longer matches its applied definition/,
  );
});

test("session summaries are stored once and latest sessions resolve by status", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "interactive-learning-summary-"));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const databasePath = path.join(directory, "learner.sqlite");
  const fixture = await loadFixture();
  const plan = structuredClone(fixture.sessionPlan);
  plan.status = "active";
  const completedPlan = structuredClone(fixture.sessionPlan);
  completedPlan.sessionId = createEntityId("session");
  completedPlan.status = "completed";

  const store = LocalDataStore.open(databasePath);
  store.initializeLearner(fixture.learnerBefore);
  store.saveCoursePackage(fixture.coursePackage);
  store.saveTutorProfile(fixture.tutorProfile);
  const activeRuntime: TutorRuntimeState = {
    sessionId: plan.sessionId,
    phase: "post_session",
    sequence: 9,
  };
  store.saveSession({ plan, runtimeState: activeRuntime, playbackPositionMs: 24_000 });
  store.saveSession({
    plan: completedPlan,
    runtimeState: { sessionId: completedPlan.sessionId, phase: "completed", sequence: 12 },
    playbackPositionMs: 30_000,
    progressUpdatedAt: "2026-01-01T08:00:00Z",
  });

  const conceptId = fixture.learnerAfter.conceptStates[0]!.conceptId;
  const suggestions: ReviewSuggestion[] = [{
    conceptId,
    status: "mastered",
    reason: "mastery_review_scheduled",
    reviewDueAt: "2026-01-08T08:00:00.000Z",
  }];
  assert.throws(
    () => store.saveSessionSummary({
      sessionId: createEntityId("session"),
      learnerId: fixture.learnerBefore.learnerId,
      mode: "ai_augmented",
      summaryText: "Summary",
      reviewSuggestions: suggestions,
      generatedAt: "2026-01-01T08:05:00Z",
    }),
    localDataError("conflict"),
  );

  store.saveSessionSummary({
    sessionId: plan.sessionId,
    learnerId: fixture.learnerBefore.learnerId,
    mode: "ai_augmented",
    summaryText: "本课学习总结。",
    reviewSuggestions: suggestions,
    aiTraceId: "trace-synthetic",
    generatedAt: "2026-01-01T08:05:00Z",
  });
  assert.throws(
    () => store.saveSessionSummary({
      sessionId: plan.sessionId,
      learnerId: fixture.learnerBefore.learnerId,
      mode: "deterministic_fallback",
      summaryText: "Again",
      reviewSuggestions: [],
      generatedAt: "2026-01-01T08:06:00Z",
    }),
    localDataError("conflict"),
  );
  store.saveSessionSummary({
    sessionId: completedPlan.sessionId,
    learnerId: fixture.learnerBefore.learnerId,
    mode: "deterministic_fallback",
    summaryText: "Deterministic summary.",
    reviewSuggestions: [],
    generatedAt: "2026-01-01T08:07:00Z",
  });

  assert.deepEqual(store.readSessionSummary(plan.sessionId), {
    sessionId: plan.sessionId,
    learnerId: fixture.learnerBefore.learnerId,
    mode: "ai_augmented",
    summaryText: "本课学习总结。",
    reviewSuggestions: suggestions,
    aiTraceId: "trace-synthetic",
    generatedAt: "2026-01-01T08:05:00Z",
  });
  const fallbackSummary = store.readSessionSummary(completedPlan.sessionId);
  assert.equal(fallbackSummary?.aiTraceId, undefined);
  assert.equal(store.readSessionSummary(createEntityId("session")), undefined);

  const active = store.readLatestActiveSession(
    fixture.learnerBefore.learnerId,
    fixture.coursePackage.course.courseId,
  );
  assert.equal(active?.plan.sessionId, plan.sessionId);
  const completed = store.readLatestCompletedSession(
    fixture.learnerBefore.learnerId,
    fixture.coursePackage.course.courseId,
  );
  assert.equal(completed?.plan.sessionId, completedPlan.sessionId);
  assert.equal(
    store.readLatestActiveSession(
      fixture.learnerBefore.learnerId,
      createEntityId("course"),
    ),
    undefined,
  );
  store.close();
});
