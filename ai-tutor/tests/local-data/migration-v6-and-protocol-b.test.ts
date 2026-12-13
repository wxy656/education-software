import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import type {
  DimensionalMasteryState,
  EvidenceProtocolClient,
  EvidenceReport,
  StandingPolicy,
  WeeklyDeliveryBundle,
  WeeklyOverride,
  WeeklyPlan,
} from "@education-software/contracts";

import {
  applyMigrations,
  LearnerStateStore,
  LOCAL_DATA_MIGRATIONS,
  LocalDataStore,
  validateLocalDataDatabase,
} from "../../src/local-data/index.js";

const learnerId = "learner-1";
const otherLearnerId = "learner-2";
const conceptId = "graph:listen";
const otherConceptId = "graph:respond";
const customId = "custom:put_on";
const start = "2026-01-01T08:00:00.000Z";
const nextDay = "2026-01-02T08:00:00.000Z";
const dayThree = "2026-01-03T08:00:00.000Z";
const dayFour = "2026-01-04T08:00:00.000Z";
const historicalChecksums = [
  "011c14326921bcef5c143752eb96422ac7e8dc67aa74cbc438d79eac10729b5e",
  "aa7104506fcf2c99482ca1c914e9978bab939a21c734bc1d4998df75d8fc3186",
  "d7bb8ed7ce57a47a055f3a7a38e06742eb9ed55f47c7624e9791b648dc0aa59c",
  "dd1de98715452bf1ccd45f92b7c0b4fabcb43fce5d83eb7fc5112ebc604b8361",
  "197ee6fa93542ff77ca07d79507f2b710b08eef27dcb3ecb6dfbf29ac60e5aae",
];

async function databaseFile(context: TestContext): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "learner-state-v6-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return path.join(directory, "learner.sqlite");
}

type PracticeReport = Extract<EvidenceReport, { kind: "practice_attempt" }>;

function practice(overrides: Partial<PracticeReport> = {}): PracticeReport {
  return {
    kind: "practice_attempt", attemptId: "attempt-1", bankId: "bank-1", questionId: "question-1",
    conceptIds: [conceptId, otherConceptId], skillDimension: "listening", isCorrect: true, submittedAt: start,
    ...overrides,
  };
}

function delivery(planId: string, weekLabel: string, status: WeeklyDeliveryBundle["plan"]["status"]): WeeklyDeliveryBundle {
  return {
    plan: { planId, curriculumId: "english", weekLabel, status, slots: [], generatedAt: start },
    lessonBriefs: [],
    assessmentSet: { assessmentSetId: "assessment-1", items: [] },
    offlineTaskCards: [],
  };
}

test("v5 → v6 → v7 → v8 upgrades a populated database with foreign keys on and preserves learner history", async (context) => {
  const file = await databaseFile(context);
  const v5 = new DatabaseSync(file, { enableForeignKeyConstraints: true });
  const legacyKey = "legacy.echo";
  const legacyPlan: WeeklyPlan = {
    planId: "plan-legacy", curriculumId: "english", weekLabel: "2026-W01", status: "active", scheduledItems: [],
    activeKnowledgeWindow: { tier1FocusKeys: [legacyKey], tier2FreshKeys: [], rollingReviewKeys: [], referenceTrapIds: [] },
  };
  const mastery: DimensionalMasteryState = {
    learnerId, unitKey: legacyKey, skillDimension: "listening", status: "learning", confidence: 0.5,
    repetition: { stabilityDays: 1, reviewCount: 1, lapseCount: 0, nextReviewAt: nextDay },
    distinctSuccessQuestionIds: ["legacy-question"], evidenceIds: ["legacy-attempt"], updatedAt: start,
  };
  const misconception = {
    misconceptionId: "legacy-misconception", learnerId, unitKey: legacyKey, occurrenceCount: 2,
    patternSummary: "Confuses two sounds", sourceAnchors: [], lastOccurredAt: start,
  };
  const observation = {
    observationId: "legacy-observation", learnerId, unitKey: legacyKey, channel: "paper_homework",
    polarity: "confirmed_gap", note: "Confuses two sounds", createdAt: start,
  } as const;
  const historical = applyMigrations(v5, LOCAL_DATA_MIGRATIONS.slice(0, 5));
  try {
    assert.deepEqual(historical.map(({ checksum }) => checksum), historicalChecksums);
    v5.prepare("INSERT INTO course_packages VALUES (?, ?, ?, ?, ?, ?)")
      .run("course-1", "1.0.0", "Legacy course", start, '{"courseId":"course-1"}', start);
    v5.exec(`
      INSERT INTO course_lessons VALUES ('lesson-1', 'course-1', 'Legacy lesson', 0);
      INSERT INTO course_concepts VALUES ('legacy.echo', 'course-1', 'Legacy concept');
      INSERT INTO resource_assets (asset_id, data)
        VALUES ('asset-1', '{"collection":"english","mediaKind":"audio"}');
      INSERT INTO knowledge_units (unit_key, data)
        VALUES ('legacy.echo', '{"subjectId":"english","tier":"tier2_receptive","displayText":"Echo","knownTraps":[]}');
      INSERT INTO material_cards (card_id, data) VALUES ('card-1', '{"assetId":"asset-1","trackId":"track-1"}');
    `);
    assert.equal(v5.prepare("SELECT count(*) AS count FROM knowledge_units_fts WHERE knowledge_units_fts MATCH 'Echo'")
      .get()?.count, 1);
    const legacy = new LearnerStateStore(v5);
    legacy.saveLegacyWeeklyPlan(legacyPlan);
    legacy.upsertDimensionalMastery(mastery);
    v5.prepare("INSERT INTO misconception_memory (misconception_id, data) VALUES (?, ?)")
      .run(misconception.misconceptionId, JSON.stringify(misconception));
    legacy.appendObservation(observation);
    const v6 = applyMigrations(v5, LOCAL_DATA_MIGRATIONS.slice(0, 6));
    assert.equal(v6[5].checksum, "f3d580b4b9fe9cf80cc2273c37e63bb8d88734bbdc227bfc00892c9926c3869b");
    const v7 = applyMigrations(v5, LOCAL_DATA_MIGRATIONS.slice(0, 7));
    assert.equal(v7[6].checksum, "a50f50613e577b445df967d6b50ebab6fffc1277a9a7e94754ee074cd5faa51e");
  } finally {
    v5.close();
  }

  const store = LocalDataStore.open(file);
  context.after(() => store.close());
  const upgraded = store.appliedMigrations;
  assert.deepEqual(upgraded.slice(0, 5), historical);
  assert.equal(upgraded[7]?.name, "stage_interventions_v8");
  assert.equal(upgraded[7]?.version, 8);
  assert.equal(upgraded[6]?.version, 7);
  assert.equal(upgraded[5]?.version, 6);
  await store.learnerState.recordEvidence(learnerId, practice({ attemptId: "legacy-attempt" }));
  assert.equal(upgraded[5]?.name, "decouple_knowledge_graph_v6");

  const { unitKey, ...masteryFields } = mastery;
  const { unitKey: _unitKey, ...misconceptionFields } = misconception;
  const snapshot = await store.learnerState.queryLearnerSnapshot({ learnerId });
  assert.deepEqual(snapshot.mastery, [{ ...masteryFields, conceptId: unitKey }]);
  assert.deepEqual(snapshot.misconceptions, [{ ...misconceptionFields, conceptId: unitKey }]);
  assert.deepEqual(store.learnerState.listObservations(learnerId), [observation]);
  assert.deepEqual(store.learnerState.getLegacyWeeklyPlan(legacyPlan.planId), legacyPlan);
  assert.deepEqual(await store.learnerState.listWeeklyDeliveries(learnerId), []);
  assert.deepEqual(await store.learnerState.listWeeklyDeliveries(""), []);
  assert.equal(await store.learnerState.getActiveWeeklyDelivery(""), null);

  const database = new DatabaseSync(file, { enableForeignKeyConstraints: true });
  try {
    assert.deepEqual(applyMigrations(database), upgraded);
    assert.equal(database.prepare("SELECT status FROM misconception_memory").get()?.status, "active");
    assert.equal(database.prepare("SELECT attempt_id FROM evidence_idempotency_log").get()?.attempt_id, "legacy-attempt");
    assert.equal(database.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
    assert.deepEqual(database.prepare(`
      SELECT name FROM sqlite_schema
      WHERE name IN ('material_cards', 'resource_assets', 'knowledge_units') OR name GLOB 'knowledge_units_*'
    `).all(), []);
    for (const table of [
      "dimensional_mastery", "misconception_memory", "teaching_observations", "stage_interventions", "parent_diagnosis_cards",
    ]) {
      assert.deepEqual(database.prepare(`PRAGMA foreign_key_list(${table})`).all(), []);
    }
    assert.equal(database.prepare("SELECT package_json FROM course_packages WHERE course_id = 'course-1'")
      .get()?.package_json, '{"courseId":"course-1"}');
    assert.equal(database.prepare("SELECT course_id FROM course_lessons WHERE lesson_id = 'lesson-1'")
      .get()?.course_id, "course-1");
    assert.equal(database.prepare("SELECT course_id FROM course_concepts WHERE concept_id = 'legacy.echo'")
      .get()?.course_id, "course-1");
    assert.equal(database.prepare("SELECT learner_id FROM weekly_plans WHERE plan_id = ?")
      .get(legacyPlan.planId)?.learner_id, "");

    for (const id of [conceptId, customId]) {
      const { unitKey: _legacyKey, ...gap } = misconception;
      const { unitKey: _observationKey, ...note } = observation;
      database.prepare("INSERT INTO dimensional_mastery (learner_id, unit_key, skill_dimension, data) VALUES (?, ?, ?, ?)")
        .run(learnerId, id, mastery.skillDimension, JSON.stringify({ ...mastery, unitKey: id }));
      assert.equal(database.prepare("INSERT INTO misconception_memory (misconception_id, data) VALUES (?, ?) RETURNING unit_key")
        .get(id, JSON.stringify({ ...gap, misconceptionId: id, conceptId: id }))?.unit_key, id);
      assert.equal(database.prepare("INSERT INTO teaching_observations (observation_id, data) VALUES (?, ?) RETURNING unit_key")
        .get(id, JSON.stringify({ ...note, observationId: id, conceptId: id }))?.unit_key, id);
    }
    const client = new LearnerStateStore(database);
    assert.equal(client.listObservations(learnerId, { conceptId: customId })[0]?.unitKey, customId);
    assert.equal((await client.queryLearnerSnapshot({ learnerId, conceptIds: [customId] })).misconceptions[0]?.conceptId, customId);

    database.exec(`
      CREATE TEMP TRIGGER reject_mastery BEFORE INSERT ON dimensional_mastery
      WHEN new.unit_key = 'graph:reject' BEGIN SELECT RAISE(ABORT, 'test write failure'); END;
    `);
    const rejected = practice({ conceptIds: [conceptId, "graph:reject"] });
    await assert.rejects(client.recordEvidence(otherLearnerId, rejected), /test write failure/);
    assert.equal(database.isTransaction, false);
    assert.deepEqual((await client.queryLearnerSnapshot({ learnerId: otherLearnerId })).mastery, []);
    database.exec("BEGIN IMMEDIATE");
    await assert.rejects(client.recordEvidence(otherLearnerId, rejected), /test write failure/);
    assert.equal(database.isTransaction, true);
    assert.deepEqual((await client.queryLearnerSnapshot({ learnerId: otherLearnerId })).mastery, []);
    await client.recordEvidence(otherLearnerId, practice({ conceptIds: [conceptId] }));
    assert.equal(database.isTransaction, true);
    database.exec("ROLLBACK");
    assert.deepEqual((await client.queryLearnerSnapshot({ learnerId: otherLearnerId })).mastery, []);
  } finally {
    database.close();
  }
  const bundle = delivery(legacyPlan.planId, legacyPlan.weekLabel, "active");
  await store.learnerState.saveWeeklyDelivery(learnerId, bundle);
  store.learnerState.saveLegacyWeeklyPlan({ ...legacyPlan, status: "completed" });
  assert.deepEqual(store.learnerState.listLegacyWeeklyPlans(), [{ ...legacyPlan, status: "completed" }]);
  assert.deepEqual(await store.learnerState.getWeeklyDelivery(learnerId, legacyPlan.planId), bundle);
  validateLocalDataDatabase(file);
});

test("Protocol B records evidence, tracks progression, and persists scoped policies and weekly deliveries", async (context) => {
  const file = await databaseFile(context);
  let store = LearnerStateStore.open(file);
  context.after(() => store.close());
  const client: EvidenceProtocolClient = store;
  const query = { learnerId };
  const firstAttempt = practice();
  await client.recordEvidence(learnerId, firstAttempt);
  const learning = await client.queryLearnerSnapshot(query);
  assert.deepEqual(learning.mastery.map(({ conceptId, status }) => [conceptId, status]), [
    [conceptId, "learning"], [otherConceptId, "learning"],
  ]);
  await client.recordEvidence(learnerId, firstAttempt);
  assert.deepEqual(await client.queryLearnerSnapshot(query), learning);

  await client.recordEvidence(learnerId, practice({ attemptId: "attempt-2", questionId: "question-2", submittedAt: nextDay }));
  assert.deepEqual((await client.queryLearnerSnapshot(query)).mastery.map(({ status }) => status), ["mastered", "mastered"]);

  const anchor = { assetId: "asset-1", startMs: 100 };
  const wrong = practice({
    attemptId: "attempt-3", questionId: "question-3", conceptIds: [conceptId], isCorrect: false, submittedAt: dayThree,
    trapIds: ["trap-1", "trap-2"], sourceAnchor: anchor,
  });
  await client.recordEvidence(learnerId, wrong);
  const buffered = await client.queryLearnerSnapshot({ learnerId });
  assert.equal(buffered.mastery[0].status, "review_due");
  assert.deepEqual(buffered.misconceptions, []);
  await client.recordEvidence(learnerId, { ...wrong, attemptId: "attempt-4" });
  const unstable = await client.queryLearnerSnapshot({ learnerId, conceptIds: [conceptId] });
  assert.equal(unstable.mastery[0]?.status, "unstable");
  assert.deepEqual(unstable.misconceptions.map(({ trapId, occurrenceCount }) => [trapId, occurrenceCount]), [
    ["trap-1", 1], ["trap-2", 1],
  ]);
  await client.recordEvidence(learnerId, wrong);
  assert.deepEqual(await client.queryLearnerSnapshot({ learnerId, conceptIds: [conceptId] }), unstable);
  await client.recordEvidence(otherLearnerId, wrong);
  assert.equal((await client.queryLearnerSnapshot({ learnerId: otherLearnerId })).misconceptions.length, 2);
  const firstMisconception = unstable.misconceptions[0]!;
  assert.equal(store.resolveMisconception(firstMisconception.misconceptionId, dayThree, "Compare the recordings"), true);

  await client.recordEvidence(learnerId, {
    kind: "observation", conceptId, channel: "companion_voice", polarity: "positive_signal",
    note: "Learner recognized the sound with a hint", skillDimension: "speaking", createdAt: dayThree,
  });
  await client.recordEvidence(learnerId, {
    kind: "observation", conceptId: customId, channel: "companion_voice", polarity: "positive_signal",
    note: "Learner repeated the phrase", createdAt: dayFour,
  });
  const positive = await client.queryLearnerSnapshot({ learnerId, skillDimensions: ["speaking", "general"] });
  assert.deepEqual(positive.mastery.map(({ status }) => status), ["learning", "learning"]);
  assert.equal(positive.misconceptions.length, 2);

  const secondAnchor = { ...anchor, startMs: 200 };
  await client.recordEvidence(learnerId, {
    kind: "observation", conceptId, channel: "paper_homework", polarity: "confirmed_gap",
    note: "Learner made the same error on paper", skillDimension: "listening", trapId: "trap-1",
    sessionId: "session-1", atomId: "atom-video", anchor: secondAnchor, createdAt: dayFour,
  });
  await client.recordEvidence(learnerId, {
    kind: "observation", conceptId: otherConceptId, channel: "paper_homework", polarity: "confirmed_gap",
    note: "Learner confused the sounds again", skillDimension: "listening", createdAt: dayFour,
  });
  const gap = await client.queryLearnerSnapshot({ learnerId, skillDimensions: ["listening"] });
  assert.deepEqual(gap.mastery.map(({ status }) => status), ["unstable", "review_due"]);
  const repeated = gap.misconceptions.find(({ misconceptionId }) => misconceptionId === firstMisconception.misconceptionId);
  assert.equal(repeated?.occurrenceCount, 2);
  assert.deepEqual(repeated?.sourceAnchors, [anchor, secondAnchor]);
  assert.equal(repeated?.lastOccurredAt, dayFour);
  assert.equal(repeated?.status, "active");
  assert.equal(repeated?.resolvedAt, undefined);
  assert.equal(repeated?.effectiveRemediationNote, "Compare the recordings");
  const [note] = store.listObservations(learnerId, { conceptId, channel: "paper_homework", sessionId: "session-1" });
  assert.match(note!.observationId, /^obs_/);
  assert.equal(note?.createdAt, dayFour);
  assert.equal(store.listObservations(learnerId, { conceptId: customId })[0]?.skillDimension, "general");

  const video = { learnerId, atomId: "atom-video", workId: "work-1", seriesId: "series-1" };
  await client.updateProgress({ ...video, status: "not_started", updatedAt: start });
  assert.equal(store.getAtomProgress(learnerId, video.atomId)?.status, "not_started");
  await client.updateProgress({ ...video, status: "in_progress", positionMs: 8_500, updatedAt: nextDay });
  assert.equal(store.getAtomProgress(learnerId, video.atomId)?.positionMs, 8_500);
  const completed = { ...video, status: "completed", updatedAt: dayThree } as const;
  const offline = {
    learnerId, atomId: "atom-offline", workId: "work-2", seriesId: "series-2", status: "external_completed", updatedAt: dayFour,
  } as const;
  await client.updateProgress(completed);
  await client.updateProgress(offline);
  assert.deepEqual(store.getAtomProgress(learnerId, video.atomId), completed);
  assert.deepEqual(store.getAtomProgress(learnerId, offline.atomId), offline);
  assert.equal(store.getAtomProgress(otherLearnerId, video.atomId), null);

  const exposure = {
    learnerId, workId: "work-1", seriesId: "series-1", exposedAt: dayThree, source: "living_room_watch",
  } as const;
  const offlineExposure = {
    learnerId, workId: "work-2", seriesId: "series-2", exposedAt: dayFour, source: "offline_checkin",
  } as const;
  const oldExposure = { ...exposure, seriesId: "old-series", exposedAt: start, source: "planned_session" } as const;
  await client.markExposedWork(oldExposure);
  await client.markExposedWork(exposure);
  await client.markExposedWork(oldExposure);
  await client.markExposedWork(offlineExposure);

  const cursor = {
    learnerId, seriesId: "series-1", nextWorkId: "work-3", nextAtomId: "atom-read", updatedAt: dayThree,
  };
  await client.updateSeriesCursor({ ...cursor, nextWorkId: "work-1", nextAtomId: "atom-video", updatedAt: start });
  await client.updateSeriesCursor(cursor);
  await client.updateSeriesCursor({ learnerId, seriesId: "series-2", nextWorkId: "work-4", updatedAt: dayFour });

  const custom = { learnerId, conceptId: customId, displayText: "put on", createdAt: start };
  await client.logCustomConcept(custom);
  const mapped = { ...custom, mappedCanonicalId: conceptId };
  await client.logCustomConcept(mapped);
  await assert.rejects(client.logCustomConcept({ ...custom, conceptId }), /must start with custom:/);

  const standing: StandingPolicy = {
    policyId: "policy-standing", kind: "standing", curriculumId: "english",
    skillWeights: { listening: 1 }, seriesTargets: { "series-1": 2 }, carryOverUnfinished: true,
  };
  const weekly: WeeklyOverride = {
    policyId: "policy-weekly", kind: "weekly_override", curriculumId: "english", weekLabel: "2026-W02", carryOverUnfinished: true,
  };
  await client.savePolicy(learnerId, standing);
  await client.savePolicy(learnerId, { ...weekly, carryOverUnfinished: false });
  await client.savePolicy(learnerId, weekly);
  assert.deepEqual(await client.getPolicy(learnerId, standing.policyId), standing);
  assert.deepEqual(await client.listPolicies(learnerId), [standing, weekly]);
  assert.equal(await client.getPolicy(otherLearnerId, standing.policyId), null);

  const previous = delivery("plan-1", "2026-W01", "active");
  const active = delivery("plan-2", "2026-W02", "active");
  const draft = delivery("plan-3", "2026-W03", "draft");
  const otherDelivery = delivery(active.plan.planId, "2026-W04", "approved");
  await client.saveWeeklyDelivery(learnerId, previous);
  await client.saveWeeklyDelivery(learnerId, delivery(active.plan.planId, active.plan.weekLabel, "draft"));
  await client.saveWeeklyDelivery(learnerId, active);
  await client.saveWeeklyDelivery(learnerId, draft);
  await client.saveWeeklyDelivery(otherLearnerId, otherDelivery);
  assert.deepEqual(await client.getWeeklyDelivery(learnerId, active.plan.planId), active);
  assert.deepEqual(await client.getWeeklyDelivery(otherLearnerId, active.plan.planId), otherDelivery);
  assert.deepEqual(await client.getActiveWeeklyDelivery(learnerId), active);
  assert.equal(await client.getActiveWeeklyDelivery(otherLearnerId), null);
  assert.deepEqual(await client.listWeeklyDeliveries(learnerId), [draft, active, previous]);

  const filteredQuery = {
    learnerId, conceptIds: [conceptId, customId], seriesIds: ["series-1"], skillDimensions: ["listening"], reviewDueBy: dayFour,
  };
  const filtered = await client.queryLearnerSnapshot(filteredQuery);
  assert.deepEqual(filtered.mastery.map(({ conceptId, skillDimension, status }) => [conceptId, skillDimension, status]), [
    [conceptId, "listening", "unstable"],
  ]);
  assert.deepEqual(filtered.misconceptions.map(({ conceptId }) => conceptId), [conceptId, conceptId]);
  assert.deepEqual(filtered.atomProgress, [completed]);
  assert.deepEqual(filtered.exposedWorks, [exposure]);
  assert.deepEqual(filtered.seriesCursors, [cursor]);
  assert.deepEqual(filtered.customConcepts, [mapped]);
  const due = store.listDueReviewStates(learnerId, dayFour);
  assert.deepEqual(due.map(({ unitKey, skillDimension }) => [unitKey, skillDimension]), [
    [conceptId, "listening"], [conceptId, "speaking"], [otherConceptId, "listening"],
  ]);
  assert.deepEqual((await client.queryLearnerSnapshot({ learnerId, reviewDueBy: dayFour })).mastery.map(
    ({ conceptId, skillDimension }) => [conceptId, skillDimension],
  ), due.map(({ unitKey, skillDimension }) => [unitKey, skillDimension]));
  const empty = await client.queryLearnerSnapshot({ learnerId, conceptIds: [], seriesIds: [] });
  assert.deepEqual(empty, {
    learnerId, mastery: [], misconceptions: [], atomProgress: [], exposedWorks: [], seriesCursors: [], customConcepts: [],
  });

  store.close();
  store = LearnerStateStore.open(file);
  assert.deepEqual(await store.queryLearnerSnapshot(filteredQuery), filtered);
  assert.deepEqual(await store.listPolicies(learnerId), [standing, weekly]);
  assert.deepEqual(await store.listWeeklyDeliveries(learnerId), [draft, active, previous]);
  assert.deepEqual(store.getAtomProgress(learnerId, offline.atomId), offline);
  assert.deepEqual(store.listObservations(learnerId, { sessionId: "session-1" }), [note]);
});

test("Protocol B commits an approved policy and weekly delivery together", async t => {
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());
  applyMigrations(database);
  const client = new LearnerStateStore(database);
  const policy: WeeklyOverride = {
    policyId: "weekly", kind: "weekly_override", curriculumId: "english", weekLabel: "2026-W02", carryOverUnfinished: true,
  };
  const bundle = delivery("test-atomic-publish", policy.weekLabel, "active");
  await client.savePolicy(learnerId, { ...policy, carryOverUnfinished: false });
  database.exec("UPDATE planning_policies SET data = json_set(data, '$.weekdayMinutes', 10, '$.weekendMinutes', 20)");
  assert.deepEqual(await client.listPolicies(learnerId), [{ ...policy, carryOverUnfinished: false }]);
  assert.deepEqual(await client.getPolicy(learnerId, policy.policyId), { ...policy, carryOverUnfinished: false });
  database.exec(`
    CREATE TEMP TRIGGER reject_delivery BEFORE INSERT ON weekly_plans
    BEGIN SELECT RAISE(ABORT, 'test delivery failure'); END;
  `);
  await assert.rejects(client.savePlanningPublication(learnerId, policy, bundle), /test delivery failure/);
  assert.equal(database.isTransaction, false);
  assert.equal((await client.getPolicy(learnerId, policy.policyId))?.carryOverUnfinished, false);
  assert.equal(await client.getWeeklyDelivery(learnerId, bundle.plan.planId), null);

  database.exec("DROP TRIGGER reject_delivery");
  await client.savePlanningPublication(learnerId, policy, bundle);
  assert.deepEqual(await client.getPolicy(learnerId, policy.policyId), policy);
  assert.deepEqual(await client.getActiveWeeklyDelivery(learnerId), bundle);
});

test("v8 persists stage interventions and parent decisions by learner", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  applyMigrations(db);
  const store = new LearnerStateStore(db);
  const record = {
    learnerId, conceptId, interventionId: "i1", planId: "p1", action: "activate_reserve" as const,
    activatedItemIds: ["item"], status: "active" as const, createdAt: start, updatedAt: start,
  };
  await store.saveStageIntervention(record);
  const later = { ...record, interventionId: "i2", planId: "p2", createdAt: nextDay, updatedAt: nextDay };
  await store.saveStageIntervention(later);
  assert.deepEqual(await store.listStageInterventions(learnerId), [later, record]);
  assert.deepEqual(await store.listStageInterventions(learnerId, { planId: "p1" }), [record]);
  const applied = { ...record, status: "applied" as const, updatedAt: nextDay };
  await store.saveStageIntervention(applied);
  assert.deepEqual(await store.listStageInterventions(learnerId, { status: "applied" }), [applied]);
  assert.deepEqual(await store.listStageInterventions(learnerId, { planId: "p1", status: "active" }), []);
  assert.deepEqual(await store.listStageInterventions(otherLearnerId), []);

  const card = {
    learnerId, conceptId, cardId: "c1", misconceptionId: "gap", weakSkillAspect: "meaning",
    summary: "Check meaning", triedRounds: [{ round: 1, approach: "contrast", outcome: "miss" }],
    suggestedParentActions: ["Read together"], status: "pending" as const, createdAt: start,
  };
  await store.saveParentDiagnosisCard(card);
  assert.deepEqual(await store.listParentDiagnosisCards(learnerId), [card]);
  const revised = { ...card, summary: "Check in context", misconceptionId: "new-gap", suggestedParentActions: ["Read together", "Ask why"] };
  await store.saveParentDiagnosisCard({ ...revised, cardId: "c2", createdAt: nextDay, suggestedParentActions: ["Ask why", "Ask why"] });
  assert.deepEqual(await store.listParentDiagnosisCards(learnerId), [revised]);
  assert.equal(await store.acknowledgeParentDiagnosisCard(otherLearnerId, "c1", "resolved"), null);
  assert.deepEqual(await store.acknowledgeParentDiagnosisCard(learnerId, "c1", "acknowledged", nextDay),
    { ...revised, status: "acknowledged", acknowledgedAt: nextDay });
  assert.deepEqual(await store.listParentDiagnosisCards(learnerId, { status: "pending" }), []);
  const resolved = await store.acknowledgeParentDiagnosisCard(learnerId, "c1", "resolved", dayThree);
  assert.deepEqual(resolved, { ...revised, status: "resolved", acknowledgedAt: dayThree });
  assert.deepEqual(await store.listParentDiagnosisCards(learnerId, { status: "resolved" }), [resolved]);
});

test("remediation patches preserve occurrences, deduplicate approaches and synchronize resolution", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  applyMigrations(db);
  const store = new LearnerStateStore(db);
  const gap = store.recordMisconception({
    learnerId, unitKey: conceptId, misconceptionId: "gap", patternSummary: "sound",
    sourceAnchors: [], lastOccurredAt: start, triedApproaches: ["contrast"],
  });
  const diagnosis = {
    errorNature: "forgetting" as const, weakSkillAspect: "meaning", knowledgeCause: "confusion", remediationRound: 2 as const,
  };
  await store.updateMisconceptionRemediation(learnerId, "gap", { ...diagnosis, triedApproach: "recall" });
  await store.updateMisconceptionRemediation(learnerId, "gap", {
    triedApproach: "recall", status: "resolved", resolvedAt: nextDay,
  });
  await store.updateMisconceptionRemediation(otherLearnerId, "gap", { status: "active" });
  const expected = { ...gap, ...diagnosis, triedApproaches: ["contrast", "recall"] };
  assert.deepEqual(store.listMisconceptions(learnerId), [{ ...expected, status: "resolved", resolvedAt: nextDay }]);
  await store.updateMisconceptionRemediation(learnerId, "gap", { status: "active", resolvedAt: dayThree });
  assert.deepEqual(store.listMisconceptions(learnerId, { unresolvedOnly: true }), [{ ...expected, status: "active" }]);
  await store.updateMisconceptionRemediation(learnerId, "gap", { status: "resolved" });
  assert.ok(store.listMisconceptions(learnerId)[0].resolvedAt);
});

test("hinted retries are learner-scoped and misconception resolution survives late evidence", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  applyMigrations(db);
  const store = new LearnerStateStore(db);
  await store.recordEvidence(learnerId, practice({ independence: "hinted" }));
  await store.recordEvidence(learnerId, practice({ conceptIds: ["changed"] }));
  assert.equal(db.prepare("SELECT count(*) n FROM evidence_idempotency_log").get()?.n, 1);
  assert.deepEqual(store.listDimensionalMastery(learnerId).map(s => s.distinctSuccessQuestionIds), [[], []]);
  const gap = {
    learnerId, unitKey: conceptId, misconceptionId: "gap", patternSummary: "sound",
    sourceAnchors: [{ assetId: "a", startMs: 1 }], lastOccurredAt: start,
  };
  store.recordMisconception({ ...gap, triedApproaches: ["a"], remediationRound: 1,
    errorNature: "forgetting", weakSkillAspect: "meaning", knowledgeCause: "confusion" });
  store.resolveMisconception("gap", nextDay);
  assert.equal(db.prepare("SELECT status FROM misconception_memory").get()?.status, "resolved");
  const late = store.recordMisconception({ ...gap, status: "active", errorNature: undefined, remediationRound: undefined });
  assert.equal(late.errorNature, "forgetting");
  assert.equal(late.remediationRound, 1);
  assert.equal(late.status, "resolved");
  assert.equal(late.resolvedAt, nextDay);
  assert.deepEqual(store.listMisconceptions(learnerId, { unresolvedOnly: true }), []);
  const reopened = store.recordMisconception({
    ...gap, sourceAnchors: [{ startMs: 1, assetId: "a" }, { assetId: "b" }],
    lastOccurredAt: dayThree, triedApproaches: ["a", "b"],
  });
  assert.deepEqual(reopened, {
    ...gap, lastOccurredAt: dayThree, sourceAnchors: [...gap.sourceAnchors, { assetId: "b" }],
    triedApproaches: ["a", "b"], occurrenceCount: 3, remediationRound: 1, status: "active",
    errorNature: "forgetting", weakSkillAspect: "meaning", knowledgeCause: "confusion",
  });
});
