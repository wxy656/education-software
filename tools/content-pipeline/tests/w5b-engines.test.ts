import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import {
  validateContract, type CadenceConfig, type CanonicalKnowledgeUnit, type ContractName,
  type DimensionalMasteryState, type MaterialCard, type MisconceptionRecord, type ResourceAsset,
  type SourceAnchor,
} from "@education-software/contracts";

import { KnowledgeStore } from "../../../ai-tutor/src/local-data/knowledge-store.js";
import { applyMigrations, LOCAL_DATA_MIGRATIONS } from "../../../ai-tutor/src/local-data/migrations.js";
import {
  buildKnowledgeGraph, loadPreparedEnglish, profileMaterial, readLearnerSignalsFromSqlite,
  scheduleWeeklyPlan, writeKnowledgeBundleToSqlite, type SchedulableMaterialCard,
} from "../src/index.js";

const asOfIso = "2026-12-08T00:00:00Z";
const asset: ResourceAsset = {
  assetId: "asset-1", collection: "library", mediaKind: "pdf", localRelPath: "guide.pdf",
  trustStatus: "human_verified",
};
const anchor: SourceAnchor = { assetId: asset.assetId, pdfPage: 1 };
const trap = { trapId: "trap-1", description: "Check the sign before using this rule." };

function unit(unitKey: string, displayText = unitKey): CanonicalKnowledgeUnit {
  return {
    unitKey, displayText, subjectId: "subject", unitType: "concept", tier: "tier1_productive",
    expectedSkills: ["recognition"], knownTraps: [],
  };
}

function card(cardId: string, properties: Partial<SchedulableMaterialCard> = {}): SchedulableMaterialCard {
  return {
    cardId, assetId: asset.assetId, trackId: "supplemental", trackStrategy: "align_to_backbone",
    title: cardId, estimatedMinutes: 5, topics: [], matchedUnitRefs: [], extractedTier2Units: [],
    ...properties,
  };
}

function ref(unitKey: string, hitCount = 1) {
  return { unitKey, hitCount, sampleAnchors: [anchor] };
}

function candidate(index: number) {
  return { unitKey: `extra-${index}`, displayText: `Extra ${index}`, anchor };
}

function mastery(unitKey: string, overrides: Partial<DimensionalMasteryState> = {}): DimensionalMasteryState {
  return {
    learnerId: "student", unitKey, skillDimension: "recognition", status: "mastered", confidence: 0.9,
    repetition: {
      stabilityDays: 2, reviewCount: 3, lapseCount: 0,
      lastReviewAt: "2026-11-25T00:00:00Z", nextReviewAt: "2026-12-07T00:00:00Z",
    },
    distinctSuccessQuestionIds: [], evidenceIds: [], updatedAt: asOfIso,
    ...overrides,
  };
}

function misconception(unitKey: string, trapId: string): MisconceptionRecord {
  return {
    misconceptionId: `mis-${unitKey}`, learnerId: "student", unitKey, trapId, occurrenceCount: 1,
    patternSummary: "Misapplies the rule", sourceAnchors: [anchor], lastOccurredAt: asOfIso,
  };
}

function valid(name: ContractName, value: unknown) {
  const result = validateContract(name, value);
  assert.equal(result.ok, true, `${name}: ${result.errors.join("; ")}`);
}

const cadence: CadenceConfig = {
  cadenceId: "cadence", curriculumId: "curriculum", weekDays: [2, 4, 6], slotsPerDay: 2,
  trackQuotas: { main: 2, supplemental: 2, reading: 1 },
  scoringWeights: { currentBackbone: 3, rollingReview: 2, topicRelevance: 1.5, difficultyPenalty: 1.5 },
  fallbackMinScore: 2,
};

test("profiles bounded word and phrase matches, merges evidence, and caps unique extracts", () => {
  const target = unit("running", "run");
  const phrase = { ...unit("red-ball", "red ball"), canonicalExamples: ["A red ball"] };
  const segments = [
    { text: "Running, runs, and RUN! A red-ball. Overruns and runway.", anchor },
    { text: "She will run and paint the red balls.", anchor: { ...anchor, pdfPage: 2 } },
    { text: "run", anchor: { ...anchor, pdfPage: 3 } },
    { text: "run", anchor: { ...anchor, pdfPage: 4 } },
    { text: "足球", anchor: { ...anchor, pdfPage: 5 } },
  ];
  const input = {
    ...card("profiled"), segments, backboneUnits: [target, phrase, unit("football", "足球")],
    tier2Candidates: [candidate(0), ...Array.from({ length: 7 }, (_, index) => candidate(index))],
  };
  const profile = profileMaterial(input);
  assert.deepEqual(profileMaterial(input), profile);
  assert.deepEqual(profile.matchedUnitRefs.map(({ unitKey, hitCount }) => [unitKey, hitCount]), [
    ["running", 6], ["red-ball", 2], ["football", 1],
  ]);
  assert.deepEqual(profile.matchedUnitRefs[0].sampleAnchors.map(({ pdfPage }) => pdfPage), [1, 2, 3]);
  assert.deepEqual(profile.extractedTier2Units.map(({ unitKey }) => unitKey), ["extra-0", "extra-1", "extra-2", "extra-3", "extra-4"]);

  const merged = profileMaterial({
    ...input,
    preMatchedRefs: [
      { unitKey: "running", hitCount: 8, sampleAnchors: [{ ...anchor, pdfPage: 5 }, { pdfPage: 1, assetId: asset.assetId }] },
      { unitKey: "running", hitCount: 2, sampleAnchors: [anchor] },
    ],
  });
  assert.equal(merged.matchedUnitRefs[0].hitCount, 8);
  assert.deepEqual(merged.matchedUnitRefs[0].sampleAnchors.map(({ pdfPage }) => pdfPage), [5, 1, 2]);
  valid("materialCard", merged);
});

test("retains backbone definitions and limits extensions and reinforcement edges", () => {
  const backbone = Object.freeze({ ...unit("focus", "Core concept"), knownTraps: [trap], sourceAnchors: [anchor] });
  const original = card("auxiliary", {
    matchedUnitRefs: [ref("focus"), ref("unknown"), ref("extra-0")],
    extractedTier2Units: [
      { ...candidate(9), unitKey: "focus" }, candidate(0), candidate(0), candidate(1), candidate(2),
    ],
  });
  const graph = buildKnowledgeGraph({
    backboneUnits: [backbone], materialCards: [original, card("other", { extractedTier2Units: [candidate(0)] })],
    maxTier2PerCard: 3, defaultSubjectId: "different-subject",
  });
  assert.deepEqual(graph.stats, {
    backboneCount: 1, tier2AddedCount: 2, reinforcementEdgeCount: 1, droppedDanglingRefCount: 2,
  });
  assert.equal(graph.knowledgeUnits[0], backbone);
  assert.deepEqual(graph.materialCards[0].matchedUnitRefs, [ref("focus")]);
  assert.equal(original.matchedUnitRefs.length, 3);
  assert.deepEqual(graph.knowledgeUnits[1], {
    unitKey: "extra-0", subjectId: "different-subject", displayText: "Extra 0", unitType: "material_extract",
    tier: "tier2_receptive", expectedSkills: ["listening_comprehension"], knownTraps: [], sourceAnchors: [anchor],
  });
  assert.equal(graph.materialCards[0].extractedTier2Units.length, 3);
  for (const knowledgeUnit of graph.knowledgeUnits) valid("canonicalKnowledgeUnit", knowledgeUnit);
});

test("schedules with exact weighted scores, learner review signals, and sequential fallback", () => {
  const main = { trackId: "main", trackStrategy: "sequential_backbone" } as const;
  const reading = { trackId: "reading", trackStrategy: "sequential_with_filter" } as const;
  const lastReviewAt = "2026-12-07T00:00:00Z";
  const nextReviewAt = "2026-12-18T00:00:00Z";
  const { plan, scoringDetails } = scheduleWeeklyPlan({
    planId: "plan", weekLabel: "Week 1", cadence, asOfIso,
    knowledgeUnits: [{ ...unit("focus"), knownTraps: [trap] }, unit("overdue"), unit("misunderstood")],
    currentBackboneUnitKeys: ["focus", "focus"],
    rollingReviewUnitKeys: ["previous", "previous"],
    targetTopics: ["Nature Walk"], targetDifficultyBand: "easy",
    completedCardIds: new Set(["already-main", "already-aux"]),
    masteryStates: [
      mastery("overdue"),
      mastery("unstable", { status: "unstable",
        repetition: { stabilityDays: 20, reviewCount: 3, lapseCount: 1, lastReviewAt, nextReviewAt } }),
      mastery("high-risk", { repetition: { ...mastery("high-risk").repetition, nextReviewAt } }),
      mastery("stable", { repetition: { stabilityDays: 20, reviewCount: 3, lapseCount: 0, lastReviewAt, nextReviewAt } }),
    ],
    misconceptions: [misconception("misunderstood", "heard-trap"), {
      ...misconception("resolved", "resolved-trap"), resolvedAt: asOfIso,
    }, misconception("focus", trap.trapId)],
    materialCards: [
      card("already-main", main), card("main-1", main),
      card("main-2", { ...main, activityType: "unit_assessment" }),
      card("already-aux", { matchedUnitRefs: [ref("focus"), ref("misunderstood"), ref("overdue")] }),
      card("first-default"), card("below-threshold", { topics: ["Nature Walk"] }),
      card("aligned", {
        matchedUnitRefs: [ref("focus", 999), ref("focus", 2), ref("overdue"), ref("misunderstood")],
        topics: [" NATURE-WALK ", "nature walk"], difficultyBand: "hard", activityType: "reading_session",
      }),
      card("excluded", { ...reading, topics: [" Excluded "] }),
      card("first-chapter", { ...reading, extractedTier2Units: [candidate(1), candidate(1)] }),
      card("next-chapter", reading),
    ],
  });
  assert.deepEqual(plan.scheduledItems.map(({ cardId }) => cardId),
    ["main-1", "aligned", "first-chapter", "main-2", "first-default"]);
  assert.deepEqual(plan.scheduledItems.map(({ dayIndex }) => dayIndex), [2, 2, 4, 4, 6]);
  assert.deepEqual(plan.scheduledItems.map(({ activityType }) => activityType),
    ["watch_lesson", "reading_session", "reading_session", "unit_assessment", "listening_drill"]);
  const aligned = scoringDetails[1];
  assert.deepEqual(aligned.breakdown, {
    currentBackboneHits: 1.2, rollingReviewHits: 3, topicRelevance: 1, difficultyPenalty: 1,
  });
  assert.equal(aligned.score, 3 * 1.2 + 2 * 3 + 1.5 - 1.5);
  assert.equal(scoringDetails.at(-1)?.fallbackUsed, true);
  assert.match(plan.scheduledItems.at(-1)!.rationale, /未强行凑关联，按默认顺序顺推/);
  assert.deepEqual(plan.activeKnowledgeWindow.tier1FocusKeys, ["focus"]);
  assert.deepEqual(plan.activeKnowledgeWindow.tier2FreshKeys, ["extra-1"]);
  assert.deepEqual([...plan.activeKnowledgeWindow.rollingReviewKeys].sort(),
    ["focus", "high-risk", "misunderstood", "overdue", "previous", "unstable"]);
  assert.deepEqual(plan.activeKnowledgeWindow.referenceTrapIds, [trap.trapId, "heard-trap"]);
  valid("weeklyPlan", plan);
});

test("SQLite bundles open with the v5 tutor schema and keep FTS, signals, and upserts consistent", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "w5b-sqlite-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "learner.sqlite");
  assert.deepEqual(readLearnerSignalsFromSqlite(path), { learnerId: undefined, masteryStates: [], misconceptions: [] });
  const legacyPath = join(directory, "empty.sqlite");
  new DatabaseSync(legacyPath).close();
  assert.deepEqual(readLearnerSignalsFromSqlite(legacyPath, "student"),
    { learnerId: "student", masteryStates: [], misconceptions: [] });

  const knowledge = unit("focus", "Magnetism");
  const material = card("lesson", { matchedUnitRefs: [ref("focus")] });
  const { plan } = scheduleWeeklyPlan({
    planId: "plan", weekLabel: "Week 1", cadence, asOfIso, knowledgeUnits: [knowledge],
    currentBackboneUnitKeys: ["focus"], materialCards: [material],
  });
  writeKnowledgeBundleToSqlite(path, {
    resourceAssets: [asset], knowledgeUnits: [knowledge], materialCards: [material], weeklyPlans: [plan],
  });

  const migrations = LOCAL_DATA_MIGRATIONS.filter(({ version }) => version <= 5);
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL");
  const applied = applyMigrations(db, migrations);
  const tutor = { knowledge: new KnowledgeStore(db) };
  try {
    assert.deepEqual(applied.map(({ version }) => version), [1, 2, 3, 4, 5]);
    assert.deepEqual(tutor.knowledge.getResourceAsset(asset.assetId), asset);
    assert.deepEqual(tutor.knowledge.getMaterialCard(material.cardId), material);
    assert.deepEqual(tutor.knowledge.getWeeklyPlan(plan.planId), plan);
    assert.deepEqual(tutor.knowledge.searchKnowledgeUnits("Magnetism"), [knowledge]);

    writeKnowledgeBundleToSqlite(path, { knowledgeUnits: [{ ...knowledge, displayText: "Gravity" }] });
    assert.equal(tutor.knowledge.searchKnowledgeUnits("Gravity")[0].unitKey, knowledge.unitKey);
    assert.equal(tutor.knowledge.searchKnowledgeUnits("Magnetism").length, 0);
    assert.throws(() => writeKnowledgeBundleToSqlite(path, {
      knowledgeUnits: [{ ...knowledge, displayText: "Rollback" }],
      materialCards: [card("invalid", { assetId: "absent-asset" })],
    }), /FOREIGN KEY/);
    assert.equal(tutor.knowledge.searchKnowledgeUnits("Rollback").length, 0);
    assert.equal(tutor.knowledge.getKnowledgeUnit(knowledge.unitKey)?.displayText, "Gravity");

    const state = mastery(knowledge.unitKey);
    const record = misconception(knowledge.unitKey, trap.trapId);
    tutor.knowledge.upsertDimensionalMastery(state);
    tutor.knowledge.upsertDimensionalMastery({ ...state, learnerId: "other" });
    tutor.knowledge.recordMisconception(record);
    assert.deepEqual(readLearnerSignalsFromSqlite(path, state.learnerId), {
      learnerId: state.learnerId, masteryStates: [state], misconceptions: [record],
    });
    assert.equal(readLearnerSignalsFromSqlite(path).learnerId, "other");
  } finally {
    db.close();
  }

  const reopened = new DatabaseSync(path);
  try {
    assert.deepEqual(applyMigrations(reopened, migrations), applied);
  } finally {
    reopened.close();
  }
});

const preparedDir = "/data/project-other/education_software/_local-data/english-prepared";
test("prepared English Units 7 and 8 build a validated graph and weekly plan", { skip: !existsSync(preparedDir) }, () => {
  const config = new URL("../configs/english-pu1-cadence.v1.json", import.meta.url);
  const cadence = JSON.parse(readFileSync(config, "utf8")) as CadenceConfig;
  valid("cadenceConfig", cadence);

  const input = loadPreparedEnglish({ preparedDir, unitIds: ["pu1_u7", "pu1_u8"] });
  const assetIds = new Set(input.resourceAssets.map(({ assetId }) => assetId));
  const keys = new Set(input.backboneUnits.map(({ unitKey }) => unitKey));
  assert.equal(input.backboneUnits.length, 50);
  assert.deepEqual([...new Set(input.backboneUnits.map(({ unitId }) => unitId))], ["pu1_u7", "pu1_u8"]);
  assert(input.backboneUnits.some(({ knownTraps }) => knownTraps.length > 0));
  assert(input.resourceAssets.every((asset) => validateContract("resourceAsset", asset).ok));

  const s1 = input.materialCards.find(({ cardId }) => cardId === "peppa_s01e01")!;
  assert(s1.matchedUnitRefs.some(({ unitKey }) => unitKey === "en.grammar.can_permission"));
  assert(s1.goldenAudioClips?.some(({ canonicalUnitKeys }) => canonicalUnitKeys.includes("en.grammar.can_permission")));
  assert.equal(input.materialCards.filter(({ trackId }) => trackId === "peppa_video").length, 104);
  assert(input.materialCards.find(({ cardId }) => cardId === "peppa_s02e01")?.goldenAudioClips?.length);
  const raz = input.materialCards.find(({ cardId }) => cardId === "raz_f25")!;
  assert.equal(raz.quiz?.objectiveQuestions.length, 5);
  assert(raz.matchedUnitRefs.some(({ unitKey }) => unitKey === "en.grammar.can_permission"));
  assert.equal(input.materialCards.filter(({ trackId }) => trackId === "flyguy_chapter").length, 20);
  assert.equal(input.materialCards.find(({ cardId }) => cardId === "flyguy_21"), undefined);
  assert(input.materialCards.find(({ cardId }) => cardId === "flyguy_01")?.matchedUnitRefs.length);
  assert(input.curatedQuestionPools.some(({ readyForTvPractice }) =>
    readyForTvPractice.some((item) => item.originalInteractionType === "true_false" && item.passageOrStimulus)));
  assert(input.curatedQuestionPools.every(({ paperAndOralChecklist }) => paperAndOralChecklist.length));
  for (const material of input.materialCards) {
    assert(assetIds.has(material.assetId));
    assert(material.matchedUnitRefs.every(({ unitKey }) => keys.has(unitKey)));
    valid("materialCard", material);
  }

  const graph = buildKnowledgeGraph(input);
  assert.equal(graph.stats.droppedDanglingRefCount, 0);
  assert(graph.stats.tier2AddedCount > 0);
  for (const knowledgeUnit of graph.knowledgeUnits) valid("canonicalKnowledgeUnit", knowledgeUnit);
  const { plan } = scheduleWeeklyPlan({
    planId: "english-week", weekLabel: "Units 7 and 8", cadence, ...graph, asOfIso,
    currentBackboneUnitKeys: [...keys],
  });
  assert.equal(plan.scheduledItems.length, 10);
  for (const [trackId, quota] of Object.entries(cadence.trackQuotas)) {
    assert.equal(plan.scheduledItems.filter((item) => item.trackId === trackId).length, quota);
  }
  valid("weeklyPlan", plan);
});
