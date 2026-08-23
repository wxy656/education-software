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
} from "../../src/contracts/index.js";
import {
  LocalDataError,
  LocalDataStore,
  restoreLocalDataBackup,
  validateLocalDataDatabase,
} from "../../src/local-data/index.js";
import type { TutorRuntimeState } from "../../src/modules/index.js";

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
    [1],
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

  const invalidPlan = structuredClone(plan);
  invalidPlan.focusMediaSegmentIds[0] = createEntityId("segment");
  assert.throws(
    () => store.saveSession({ plan: invalidPlan }),
    localDataError("invalid_data"),
  );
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

  const invalidPackage = structuredClone(fixture.coursePackage);
  invalidPackage.lessons[0]!.conceptIds[0] = createEntityId("concept");
  assert.throws(
    () => store.saveCoursePackage(invalidPackage),
    localDataError("invalid_data"),
  );
  store.close();

  store = LocalDataStore.open(databasePath);
  assert.deepEqual(
    store.appliedMigrations.map(({ version }) => version),
    [1],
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
