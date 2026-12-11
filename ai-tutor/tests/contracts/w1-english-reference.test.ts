import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  createDefaultSubjectAdapterRegistry,
  ENGLISH_EARLY_NATIVE_LANGUAGE_POLICY,
  ENGLISH_IMMERSION_LANGUAGE_POLICY,
  EnglishSubjectAdapter,
} from "@education-software/ai-core/subjects";
import {
  validateContract,
  type BankData,
  type CadenceConfig,
  type CanonicalKnowledgeUnit,
  type ContractName,
  type DimensionalMasteryState,
  type LanguagePolicy,
  type MaterialCard,
  type MisconceptionRecord,
  type ResourceAsset,
  type TeachingObservation,
  type WeeklyPlan,
} from "@education-software/contracts";
import { strFromU8, unzipSync } from "fflate";

import { buildMockMultimodalBankZip } from "../../scripts/build-w1-mock-zip.js";
import { applyMigrations, KnowledgeStore, LOCAL_DATA_MIGRATIONS } from "../../src/local-data/index.js";

interface Unit7Fixture {
  learnerId: string;
  languagePolicy: LanguagePolicy;
  resourceAssets: ResourceAsset[];
  knowledgeUnits: CanonicalKnowledgeUnit[];
  materialCards: MaterialCard[];
  cadenceConfig: CadenceConfig;
  weeklyPlan: WeeklyPlan;
  dimensionalMastery: DimensionalMasteryState[];
  misconceptions: MisconceptionRecord[];
  observations: TeachingObservation[];
  bankData: BankData;
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
}

function assertContract(name: ContractName, value: unknown): void {
  assert.deepEqual(validateContract(name, value), { ok: true, errors: [] }, name);
}

const fixture = await readJson("../fixtures/w1-english-unit7/unit7-e2e-fixture.json") as Unit7Fixture;

test("English reference profiles match the contracts and language presets", async () => {
  const [languagePolicy, tutorProfile] = await Promise.all([
    readJson("../../profiles/language-policies/english-early-native.v1.json"),
    readJson("../../profiles/tutors/english-early-native.v1.json"),
  ]);
  assertContract("languagePolicy", languagePolicy);
  assertContract("languagePolicy", ENGLISH_IMMERSION_LANGUAGE_POLICY);
  assertContract("tutorProfile", tutorProfile);
  assert.deepEqual(languagePolicy, ENGLISH_EARLY_NATIVE_LANGUAGE_POLICY);
  assert.deepEqual(fixture.languagePolicy, languagePolicy);
  assert.partialDeepStrictEqual(tutorProfile, {
    tutorProfileId: "tutor_33333333-3333-4333-8333-333333333303",
    masteryPolicy: { minimumIndependentSuccesses: 2, requireTransferTask: true },
  });
});

test("the registered English adapter follows all four bilingual modes", () => {
  const registry = createDefaultSubjectAdapterRegistry();
  assert.deepEqual(registry.listSubjectIds(), ["english"]);
  const adapter = registry.require("english");
  assert.ok(adapter instanceof EnglishSubjectAdapter);
  assert.deepEqual(adapter.conceptTypes, ["word", "chunk", "phonics", "grammar_pattern", "cross_curricular"]);
  assert.deepEqual(adapter.skillDimensions, ["listening", "decoding", "oral_production", "written_accuracy"]);

  const earlyNative = { ...ENGLISH_EARLY_NATIVE_LANGUAGE_POLICY, instructionLanguage: "en-AU", scaffoldLanguage: "es-MX" };
  const immersion = { ...ENGLISH_IMMERSION_LANGUAGE_POLICY, instructionLanguage: "en-AU" };
  const diagnostic = { ...immersion, bilingualMode: "bilingual_diagnostic", primaryUiLanguage: "fr-CA" } as const;
  const monolingual = { ...earlyNative, bilingualMode: "monolingual_primary" } as const;

  assert.deepEqual(adapter.buildAlignmentLanguageRules(earlyNative), [
    "Start in en-AU.",
    "On the first stall, rephrase in simpler en-AU and point to a visual or scene cue.",
    "On the second stall, give one short clarification in es-MX.",
    "Switch back to en-AU for an independent re-check.",
  ]);
  for (const [policy, scaffold] of [[earlyNative, "es-MX"], [diagnostic, "fr-CA"], [immersion], [monolingual]] as const) {
    const rules = adapter.buildAlignmentLanguageRules(policy).join(" ");
    assert.match(rules, /en-AU/);
    const { systemPrompt, userPrompt } = adapter.buildPracticeExplainerPrompt({
      policy, questionStem: "Can I go outside?", optionsSummary: "A: permission, B: ability",
      selectedLabels: ["B"], correctLabels: ["A"], explanation: "The phrase asks for permission.",
    });
    if (scaffold) {
      assert.ok(rules.includes(scaffold));
      assert.ok(systemPrompt.includes(`Explain briefly in ${scaffold}`));
      assert.match(systemPrompt, /Quote English target phrases verbatim.*re-check cue in en-AU/);
    } else {
      assert.doesNotMatch(rules, /zh-CN|es-MX/);
      assert.match(systemPrompt, /Explain only in en-AU/);
      assert.doesNotMatch(systemPrompt, /zh-CN|es-MX/);
    }
    assert.match(userPrompt, /Can I go outside\?\nOptions: A: permission, B: ability\nSelected: B\nCorrect: A\nBank explanation: The phrase asks for permission\./);
  }
});

test("Unit 7 fixture validates and round-trips through the historical v5 knowledge store", (context) => {
  const {
    learnerId, languagePolicy, resourceAssets, knowledgeUnits, materialCards, cadenceConfig,
    weeklyPlan, dimensionalMastery, misconceptions, observations, bankData,
  } = fixture;
  const { curriculumId, activeKnowledgeWindow, planId } = weeklyPlan;
  const unitFilter = { unitId: "pu1_u7" };
  const query = { learnerId, ...unitFilter };
  for (const [name, value] of [
    ["languagePolicy", languagePolicy], ["cadenceConfig", cadenceConfig], ["weeklyPlan", weeklyPlan],
    ["activeKnowledgeWindow", activeKnowledgeWindow], ["bankData", bankData], ["learnerLedgerQuery", query],
  ] as const) assertContract(name, value);
  for (const [name, values] of [
    ["resourceAsset", resourceAssets], ["canonicalKnowledgeUnit", knowledgeUnits], ["materialCard", materialCards],
    ["dimensionalMasteryState", dimensionalMastery], ["misconceptionRecord", misconceptions], ["teachingObservation", observations],
  ] as const) {
    for (const value of values) assertContract(name, value);
  }

  const database = new DatabaseSync(":memory:");
  applyMigrations(database, LOCAL_DATA_MIGRATIONS.slice(0, 5));
  const store = new KnowledgeStore(database);
  context.after(() => store.close());
  store.importKnowledgeBundle({ resourceAssets, knowledgeUnits, materialCards, weeklyPlans: [weeklyPlan] });
  for (const state of dimensionalMastery) store.upsertDimensionalMastery(state);
  for (const misconception of misconceptions) store.recordMisconception(misconception);
  for (const observation of observations) store.appendObservation(observation);

  assert.deepEqual(store.getActiveWeeklyPlan(curriculumId), weeklyPlan);
  assert.deepEqual(store.searchKnowledgeUnits("put_on", unitFilter).map(({ unitKey }) => unitKey), ["en.chunk.put_on"]);
  assert.deepEqual(store.searchKnowledgeUnits("present continuous", unitFilter).map(({ unitKey }) => unitKey),
    ["en.grammar.present_continuous"]);

  const ledger = store.readLearnerLedger(query);
  assertContract("learnerLedgerResponse", ledger);
  assert.equal(ledger.knowledgeUnits.length, 6);
  assert.deepEqual(new Set(ledger.knowledgeUnits), new Set(knowledgeUnits));
  assert.deepEqual(new Set(ledger.dimensionalMastery), new Set(dimensionalMastery));
  assert.deepEqual(ledger.misconceptions, misconceptions);
  assert.deepEqual(new Set(ledger.observations), new Set(observations));
  const practiced = new Set(store.readLearnerLedger({ learnerId }).knowledgeUnits.map(({ unitKey }) => unitKey));
  assert.deepEqual(ledger.knowledgeUnits.map(({ unitKey }) => unitKey).filter((unitKey) => !practiced.has(unitKey)),
    ["en.chunk.jump_in", "en.grammar.can_permission"]);

  const due = store.listDueReviewStates(learnerId, "2026-12-08T00:00:00Z");
  assert.deepEqual(due, dimensionalMastery.filter(({ status }) => status === "review_due"));
  const today = {
    learnerId, date: "2026-12-08", planId, activeKnowledgeWindow, dueReviewUnitKeys: due.map(({ unitKey }) => unitKey),
    banks: [{ bankId: bankData.bankId, version: bankData.version, dataPath: "questions.json", questionCount: 4 }],
  };
  assertContract("practiceTodayResponse", today);
  assert.equal(validateContract("practiceTodayResponse", { ...today, dueReviewUnitKeys: [123] }).ok, false);
  assert.equal(validateContract("practiceTodayResponse", { ...today, activeKnowledgeWindow: {} }).ok, false);
});

test("Unit 7 ZIP includes the four presentation modes and each referenced synthetic asset", () => {
  const { bankData } = fixture;
  assert.deepEqual(bankData.questions.map(({ presentationMode }) => presentationMode), [
    "audio_to_image_choice", "scene_context_choice", "phonics_listening_choice", "image_to_word_sentence",
  ]);
  const files = unzipSync(buildMockMultimodalBankZip(bankData));
  const manifest = JSON.parse(strFromU8(files["bank-manifest.json"]!));
  assert.deepEqual(JSON.parse(strFromU8(files["questions.json"]!)), bankData);
  const referenced = new Set(bankData.questions.flatMap((question) => [
    question.stemImage, ...Object.values(question.audio ?? {}),
    ...question.options.flatMap((option) => [option.image, option.audio]),
  ]).filter((path) => path !== undefined));
  assert.deepEqual(new Set(Object.keys(files)), new Set(["bank-manifest.json", "questions.json", ...referenced]));
  assert.partialDeepStrictEqual(manifest, {
    formatVersion: 1, bankId: bankData.bankId, version: bankData.version, name: bankData.title, questionCount: 4,
  });
  assert.deepEqual(new Set(manifest.resources), new Set(["questions.json", ...referenced]));
  for (const [path, bytes] of Object.entries(files)) {
    assert.doesNotMatch(path, /\.\./);
    if (path.startsWith("images/")) {
      assert.ok(bytes.length <= 300_000, path);
      assert.deepEqual(bytes.subarray(0, 8), Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), path);
    }
    if (path.startsWith("audio/")) {
      assert.deepEqual(bytes.subarray(0, 4), Uint8Array.of(0xff, 0xfb, 0x10, 0xc4), path);
    }
  }
});

test("mock ZIP builder rejects media path traversal", () => {
  const { bankData } = fixture;
  const questions = bankData.questions.map((question) => ({ ...question, stemImage: "images/../outside.png" }));
  assert.throws(() => buildMockMultimodalBankZip({ ...bankData, questions }), /Invalid mock bank media path/);
});
