import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import {
  validateContract,
  type CanonicalKnowledgeUnit,
  type DimensionalMasteryState,
  type MaterialCard,
  type ResourceAsset,
  type TeachingObservation,
  type WeeklyPlan,
} from "@education-software/contracts";

import {
  applyMigrations,
  KnowledgeStore,
  LOCAL_DATA_MIGRATIONS,
  validateLocalDataDatabase,
} from "../../src/local-data/index.js";

const v5Migrations = LOCAL_DATA_MIGRATIONS.slice(0, 5);
const now = "2026-06-01T10:00:00Z";
const later = "2026-06-02T10:00:00Z";
const learnerId = "learner-1";
const asset: ResourceAsset = {
  assetId: "asset-1", sha256: "ab".repeat(32), collection: "lessons",
  mediaKind: "audio", localRelPath: "lesson/echo.ogg", trustStatus: "inferred",
};
const unit: CanonicalKnowledgeUnit = {
  unitKey: "term.echo", subjectId: "acoustics", curriculumId: "sound", unitId: "lesson-1",
  unitType: "term", displayText: "Echo", meaningBrief: "Reflected sound",
  tier: "tier1_productive", expectedSkills: ["listening", "recall"],
  knownTraps: [{ trapId: "trap-1", description: "Confuses reflection with reverberation" }],
};
const card: MaterialCard = {
  cardId: "card-1", assetId: asset.assetId, trackId: "main", trackStrategy: "sequential_backbone",
  title: "Echo demo", estimatedMinutes: 3, topics: ["sound"], matchedUnitRefs: [], extractedTier2Units: [],
};
const plan: WeeklyPlan = {
  planId: "plan-1", curriculumId: "sound", weekLabel: "2026-W23", status: "active", scheduledItems: [],
  activeKnowledgeWindow: {
    tier1FocusKeys: [unit.unitKey], tier2FreshKeys: [], rollingReviewKeys: [], referenceTrapIds: [],
  },
};
const bundle = { resourceAssets: [asset], knowledgeUnits: [unit], materialCards: [card], weeklyPlans: [plan] };

async function databaseFile(context: TestContext): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "knowledge-store-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return path.join(directory, "learner.sqlite");
}

function openV5(file: string): KnowledgeStore {
  const database = new DatabaseSync(file);
  applyMigrations(database, v5Migrations);
  return new KnowledgeStore(database);
}

test("v5 upgrades a v4 database, is idempotent, and passes backup validation", async (context) => {
  const file = await databaseFile(context);
  const original = new DatabaseSync(file);
  const v4 = applyMigrations(original, LOCAL_DATA_MIGRATIONS.slice(0, 4));
  original.close();

  const migrated = new DatabaseSync(file);
  context.after(() => migrated.close());
  const upgraded = applyMigrations(migrated, v5Migrations);
  assert.deepEqual(upgraded.slice(0, 4), v4);
  assert.equal(upgraded[4]?.name, "knowledge_ssot");
  new KnowledgeStore(migrated).importKnowledgeBundle(bundle);

  assert.doesNotThrow(() => validateLocalDataDatabase(file));
  assert.deepEqual(applyMigrations(migrated, v5Migrations), upgraded);
  assert.deepEqual(applyMigrations(migrated, v5Migrations), upgraded);
});

test("bundle imports are atomic and FTS5 stays in sync on insert, update, and delete", (context) => {
  const db = new DatabaseSync(":memory:");
  applyMigrations(db, v5Migrations);
  const store = new KnowledgeStore(db);
  context.after(() => store.close());

  store.importKnowledgeBundle(bundle);
  assert.deepEqual(store.getResourceAsset(asset.assetId), asset);
  assert.deepEqual(store.listResourceAssets({ collection: asset.collection, mediaKind: "audio" }), [asset]);
  assert.deepEqual(store.getKnowledgeUnit(unit.unitKey), unit);
  assert.deepEqual(store.listKnowledgeUnits({ curriculumId: "sound", tier: unit.tier }), [unit]);
  assert.deepEqual(store.getMaterialCard(card.cardId), card);
  assert.deepEqual(store.listMaterialCards({ trackId: "main", assetId: asset.assetId }), [card]);
  assert.deepEqual(store.getWeeklyPlan(plan.planId), plan);
  assert.deepEqual(store.getActiveWeeklyPlan(plan.curriculumId), plan);
  assert.deepEqual(store.listWeeklyPlans({ status: "active" }), [plan]);
  assert.deepEqual(store.searchKnowledgeUnits("reflected OR reverberation", { subjectId: "acoustics", limit: 1 }), [unit]);
  assert.deepEqual(store.searchKnowledgeUnits("echo", { subjectId: "different" }), []);

  assert.throws(() => store.importKnowledgeBundle({
    resourceAssets: [{ ...asset, assetId: "asset-2" }],
    knowledgeUnits: [{ ...unit, displayText: "Temporary" }],
    materialCards: [{ ...card, assetId: "missing" }],
  }), /FOREIGN KEY constraint failed/);
  assert.equal(store.getResourceAsset("asset-2"), undefined);
  assert.deepEqual(store.searchKnowledgeUnits("temporary"), []);
  assert.deepEqual(store.searchKnowledgeUnits("echo"), [unit]);

  const updated = { ...unit, displayText: "Reflection", meaningBrief: "A signal returning", knownTraps: [] };
  store.upsertKnowledgeUnits([updated]);
  assert.deepEqual(store.searchKnowledgeUnits("reverberation"), []);
  assert.deepEqual(store.searchKnowledgeUnits("returning"), [updated]);
  assert.throws(() => db.prepare("DELETE FROM resource_assets WHERE asset_id = ?").run(asset.assetId), /FOREIGN KEY/);
  db.prepare("DELETE FROM knowledge_units WHERE unit_key = ?").run(unit.unitKey);
  assert.deepEqual(store.searchKnowledgeUnits("returning"), []);
  assert.equal(store.getKnowledgeUnit(unit.unitKey), undefined);
});

test("learner ledger drills into units and skills and preserves review evidence across restarts", async (context) => {
  const file = await databaseFile(context);
  let store = openV5(file);
  context.after(() => store.close());
  store.importKnowledgeBundle(bundle);
  const otherUnit = {
    ...unit, unitKey: "term.pitch", unitId: "lesson-2", displayText: "Pitch",
    meaningBrief: "Perceived frequency", knownTraps: [],
  };
  store.upsertKnowledgeUnit(otherUnit);

  const listening: DimensionalMasteryState = {
    learnerId, unitKey: unit.unitKey, skillDimension: "listening", status: "mastered", confidence: 0.8,
    repetition: { stabilityDays: 2, reviewCount: 2, lapseCount: 0, nextReviewAt: "2026-06-01T12:00:00+02:00" },
    distinctSuccessQuestionIds: ["q1", "q2"], evidenceIds: ["e1", "e2"], updatedAt: now,
  };
  const recall = { ...listening, skillDimension: "recall", repetition: { ...listening.repetition, nextReviewAt: later } };
  const unscheduled = { ...listening, unitKey: otherUnit.unitKey, repetition: { stabilityDays: 0, reviewCount: 0, lapseCount: 0 } };
  store.upsertDimensionalMastery({ ...listening, confidence: 0.3 });
  store.upsertDimensionalMastery(listening);
  store.upsertDimensionalMastery(recall);
  store.upsertDimensionalMastery(unscheduled);
  store.upsertDimensionalMastery({ ...listening, learnerId: "other-learner" });
  assert.deepEqual(store.listDueReviewStates(learnerId, "2026-06-01T09:59:59Z"), []);
  assert.deepEqual(store.listDueReviewStates(learnerId, now), [listening]);
  assert.deepEqual(store.listDueReviewStates(learnerId, later), [listening, recall]);
  assert.deepEqual(store.listDimensionalMastery(learnerId, { unitKey: unit.unitKey }), [listening, recall]);

  const anchor = { assetId: asset.assetId, startMs: 100 };
  const secondAnchor = { ...anchor, startMs: 200 };
  const occurrence = {
    misconceptionId: "m1", learnerId, unitKey: unit.unitKey, trapId: "trap-1",
    patternSummary: "Confuses reflection with reverberation", sourceAnchors: [anchor], lastOccurredAt: now,
  };
  assert.equal(store.recordMisconception(occurrence).occurrenceCount, 1);
  const repeated = store.recordMisconception({ ...occurrence, sourceAnchors: [secondAnchor] });
  assert.equal(repeated.occurrenceCount, 2);
  assert.deepEqual(repeated.sourceAnchors, [anchor, secondAnchor]);
  assert.equal(store.resolveMisconception(repeated.misconceptionId, now, "Compare both recordings"), true);
  assert.deepEqual(store.listMisconceptions(learnerId, { unresolvedOnly: true }), []);
  const [resolved] = store.listMisconceptions(learnerId);
  assert.equal(resolved?.resolvedAt, now);
  const recurring = store.recordMisconception({ ...occurrence, lastOccurredAt: later });
  assert.equal(recurring.resolvedAt, undefined);
  assert.equal(recurring.occurrenceCount, 3);
  assert.equal(recurring.effectiveRemediationNote, "Compare both recordings");

  const observation: TeachingObservation = {
    observationId: "obs-1", learnerId, unitKey: unit.unitKey, sessionId: "session-1", skillDimension: "listening",
    channel: "paper_homework", polarity: "confirmed_gap", note: "Selected the original sound", anchor, createdAt: now,
  };
  store.appendObservation(observation);
  store.appendObservation({ ...observation, observationId: "obs-2", skillDimension: "recall", channel: "companion_voice" });
  store.appendObservation({ ...observation, observationId: "obs-3", learnerId: "other-learner" });
  assert.throws(() => store.appendObservation(observation), /UNIQUE constraint/);
  assert.deepEqual(store.listObservations(learnerId, { channel: "paper_homework", sessionId: "session-1" }), [observation]);

  store.close();
  validateLocalDataDatabase(file);
  store = openV5(file);
  assert.deepEqual(store.getDimensionalMastery(learnerId, unit.unitKey, "listening"), listening);
  assert.deepEqual(store.searchKnowledgeUnits("reflected"), [unit]);
  assert.deepEqual(store.getActiveWeeklyPlan(plan.curriculumId), plan);
  const ledger = store.readLearnerLedger({ learnerId, curriculumId: "sound", unitId: "lesson-1", skillDimension: "listening" });
  assert.deepEqual(validateContract("learnerLedgerResponse", ledger), { ok: true, errors: [] });
  assert.deepEqual(ledger, {
    learnerId, knowledgeUnits: [unit], dimensionalMastery: [listening],
    misconceptions: [recurring], observations: [observation],
  });
  assert.deepEqual(store.readLearnerLedger({ learnerId, unitKey: "missing" }), {
    learnerId, knowledgeUnits: [], dimensionalMastery: [], misconceptions: [], observations: [],
  });
});
