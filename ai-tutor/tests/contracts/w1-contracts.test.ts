import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  ContractSchemas,
  SubjectAdapterRegistry,
  validateContract,
  type ContractName,
  type SubjectAdapter,
} from "@education-software/contracts";
import { BankDataSchema, type BankData } from "@education-software/contracts/practice";

const now = "2026-06-01T10:00:00Z";
const learnerId = "learner-1";
const curriculumId = "sample-curriculum";
const unitKey = "sample.echo";
const skillDimension = "listening";
const trackId = "main";
const anchor = { assetId: "asset-1", localRelPath: "lessons/audio.ogg", startMs: 10, endMs: 500 };
const asset = {
  assetId: anchor.assetId, sha256: "ab".repeat(32), collection: "lessons",
  mediaKind: "audio", localRelPath: anchor.localRelPath, sizeBytes: 1000, trustStatus: "human_verified",
};
const trap = { trapId: "trap-1", description: "Confuses echoes with the original signal", evidenceAnchors: [anchor] };
const unit = {
  unitKey, subjectId: "acoustics", curriculumId, unitType: "term", displayText: "Echo",
  tier: "tier1_productive", expectedSkills: [skillDimension], knownTraps: [trap], sourceAnchors: [anchor],
};
const card = {
  cardId: "card-1", assetId: asset.assetId, trackId, trackStrategy: "sequential_backbone",
  title: "Reflected sound", estimatedMinutes: 3.5, topics: ["sound"],
  matchedUnitRefs: [{ unitKey, hitCount: 2, sampleAnchors: [anchor] }],
  extractedTier2Units: [{ unitKey, displayText: unit.displayText, anchor }],
};
const window = {
  tier1FocusKeys: [unitKey], tier2FreshKeys: [], rollingReviewKeys: [], referenceTrapIds: [trap.trapId],
};
const plan = {
  planId: "plan-1", curriculumId, weekLabel: "2026-W23", status: "active", activeKnowledgeWindow: window,
  scheduledItems: [{
    slotId: "slot-1", dayIndex: 1, trackId, cardId: card.cardId,
    activityType: "listening_drill", rationale: "Reinforce the current unit",
  }],
  createdAt: now,
};
const policy = {
  policyId: "policy-1", primaryUiLanguage: "en-US", instructionLanguage: "en-GB",
  bilingualMode: "target_first_l1_scaffold", scaffoldLanguage: "es", asrLanguage: "auto",
  ttsQuestionLocale: "en-GB", ttsExplanationLocale: "en-US",
} as const;
const repetition = { stabilityDays: 0.5, reviewCount: 1, lapseCount: 0, lastReviewAt: now };
const mastery = {
  learnerId, unitKey, skillDimension, status: "learning", confidence: 0.7,
  repetition, distinctSuccessQuestionIds: ["q1"], evidenceIds: ["e1"], updatedAt: now,
};
const misconception = {
  misconceptionId: "m1", learnerId, unitKey, trapId: trap.trapId, patternSummary: trap.description,
  occurrenceCount: 1, sourceAnchors: [anchor], lastOccurredAt: now,
};
const observationInput = {
  learnerId, unitKey, skillDimension, channel: "paper_homework", polarity: "confirmed_gap",
  note: "Identified the original sound only.", anchor,
};
const observation = { ...observationInput, observationId: "obs-1", createdAt: now };
const bank: BankData = {
  bankId: "echo", version: "v1", meta: { language: "en-GB", recommendedSessionSize: 1 },
  questions: [{
    id: "q1", revision: 1, displayNumber: "1", type: "single", stem: "Choose the echo",
    options: [{
      id: "a", label: "A", text: "Echo", image: "images/echo.webp", audio: "audio/echo.ogg",
      highlightSpans: [{ start: 0, end: 2 }],
    }],
    correctOptionIds: ["a"], presentationMode: "audio_to_image_choice", stemImage: "images/stem.webp",
    audio: { question: "audio/stem.ogg" }, autoPlayCount: 2, readOptionsOnFocus: false, audioLocale: "en-GB",
    canonicalUnitKeys: [unitKey], skillTags: [skillDimension], sourceAnchor: anchor, assessmentWeight: "reading_quiz",
  }],
};
const attempt = {
  attemptId: "attempt-1", bankId: bank.bankId, questionId: "q1", revision: 1,
  submittedAt: now, selectedOptionIds: ["a"], isCorrect: true,
};

const validContracts: Partial<Record<ContractName, unknown>> = {
  relativePosixPath: anchor.localRelPath,
  verificationStatus: asset.trustStatus,
  mediaKind: asset.mediaKind,
  resourceAsset: asset,
  sourceAnchor: anchor,
  masteryTier: unit.tier,
  trackStrategy: card.trackStrategy,
  knownTrap: trap,
  canonicalKnowledgeUnit: unit,
  materialCard: card,
  cadenceConfig: {
    cadenceId: "cadence-1", curriculumId, weekDays: [1, 3, 5], slotsPerDay: 2, trackQuotas: { main: 3 },
    scoringWeights: { currentBackbone: 3, rollingReview: 2, topicRelevance: 1, difficultyPenalty: 1 },
    fallbackMinScore: 0,
  },
  activeKnowledgeWindow: window,
  weeklyPlan: plan,
  bilingualMode: policy.bilingualMode,
  languagePolicy: policy,
  masteryStatus: mastery.status,
  repetitionState: repetition,
  dimensionalMasteryState: mastery,
  misconceptionRecord: misconception,
  observationChannel: observation.channel,
  observationPolarity: observation.polarity,
  teachingObservation: observation,
  bankData: bank,
  practiceTodayQuery: { learnerId, curriculumId },
  practiceTodayResponse: {
    learnerId, date: "2026-06-01", planId: plan.planId,
    banks: [{ bankId: bank.bankId, version: bank.version, dataPath: "banks/echo/questions.json", questionCount: 1 }],
  },
  practiceAttemptsSyncRequest: { learnerId, attempts: [attempt] },
  practiceAttemptsSyncResponse: { acceptedAttemptIds: [attempt.attemptId], duplicateAttemptIds: [] },
  quickLogObservationRequest: observationInput,
  quickLogObservationResponse: { observation },
  learnerLedgerQuery: { learnerId, curriculumId, unitKey, skillDimension },
  learnerLedgerResponse: {
    learnerId, knowledgeUnits: [unit], dimensionalMastery: [mastery],
    misconceptions: [misconception], observations: [observation],
  },
};

test("W1 schemas accept the cross-end fixtures and reject values of the wrong type", () => {
  for (const [name, fixture] of Object.entries(validContracts)) {
    const contract = name as ContractName;
    assert.deepEqual(validateContract(contract, fixture), { ok: true, errors: [] }, contract);
    assert.equal(validateContract(contract, null).ok, false, contract);
  }
  assert.equal(validateContract("dimensionalMasteryState", { ...mastery, confidence: 1.1 }).ok, false);
  assert.equal(validateContract("resourceAsset", { ...asset, sha256: null, hashScope: "deferred_large_media", mediaKind: "other" }).ok, true);
  assert.equal(validateContract("practiceAttemptsSyncRequest", {
    learnerId, attempts: [{ ...attempt, attemptId: undefined }],
  }).ok, false);
});

test("resource and anchor paths reject absolute paths, backslashes, and traversal segments", () => {
  for (const localRelPath of [
    "/clip.ogg", "~/clip.ogg", "file:///clip.ogg", "FILE:clip.ogg", "C:/clip.ogg", "C:\\clip.ogg",
    "lessons\\clip.ogg", "../clip.ogg", "lessons/../clip.ogg", "lessons//../clip.ogg", "lessons/..", "..",
  ]) {
    assert.equal(validateContract("resourceAsset", { ...asset, localRelPath }).ok, false, localRelPath);
    assert.equal(validateContract("sourceAnchor", { ...anchor, localRelPath }).ok, false, localRelPath);
  }
  assert.equal(validateContract("sourceAnchor", { assetId: asset.assetId, localRelPath: "lessons/clip..ogg" }).ok, true);
});

test("SubjectAdapterRegistry registers and retrieves adapters by subject", () => {
  const adapter: SubjectAdapter = {
    subjectId: unit.subjectId,
    conceptTypes: [unit.unitType],
    skillDimensions: [skillDimension],
    buildAlignmentLanguageRules: (languagePolicy) => [languagePolicy.instructionLanguage],
    buildPracticeExplainerPrompt: ({ questionStem, policy: languagePolicy }) => ({
      systemPrompt: languagePolicy.instructionLanguage, userPrompt: questionStem,
    }),
  };
  const registry = new SubjectAdapterRegistry();
  assert.equal(registry.has(adapter.subjectId), false);
  assert.equal(registry.get(adapter.subjectId), undefined);
  assert.throws(() => registry.require(adapter.subjectId), /Unknown subject adapter/);
  registry.register(adapter);
  assert.equal(registry.has(adapter.subjectId), true);
  assert.equal(registry.get(adapter.subjectId), adapter);
  assert.equal(registry.require(adapter.subjectId), adapter);
  assert.deepEqual(registry.listSubjectIds(), [adapter.subjectId]);
  assert.throws(() => registry.register(adapter), /already registered/);
});

test("BankDataSchema validates the existing Shanghai poetry sample bank", async () => {
  const file = new URL("../../../practice-app/public/banks/sample/shanghai-poetry/v1/questions.json", import.meta.url);
  const sample = JSON.parse(await readFile(file, "utf8")) as BankData;
  assert.equal(sample.questions.length, 50);
  assert.equal(ContractSchemas.bankData, BankDataSchema);
  assert.deepEqual(validateContract("bankData", sample), { ok: true, errors: [] });
});
