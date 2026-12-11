import assert from "node:assert/strict";
import test from "node:test";

import {
  CONTRACT_SCHEMA_VERSION,
  ContractSchemas,
  validateContract,
  type ContractName,
} from "@education-software/contracts";

const now = "2026-06-01T10:00:00Z";
const learnerId = "learner-1";
const seriesId = "series-1";
const workId = "work-7";
const atomId = "atom-1";
const conceptId = "en:put_on";
const trapId = "trap-1";
const themeId = "clothing";
const skillDimension = "listening";
const slotId = "slot-1";
const curriculumId = "curriculum-1";
const weekLabel = "2026-W23";
const sha256 = "aB".repeat(32);
const trustStatus = "human_verified";

const sourceAnchor = { assetId: "asset-1", localRelPath: "unit-7/lesson.mp3", startMs: 0, endMs: 4000 };
const asset = {
  assetId: sourceAnchor.assetId, localRelPath: sourceAnchor.localRelPath,
  collection: seriesId, mediaKind: "audio", sha256, trustStatus,
};
const mediaSlice = {
  sourceAnchor, audioRelPath: "clips/put-on.mp3", keyframeRelPath: "frames/put-on.webp",
  startMs: 0, endMs: 4000, sha256, audioSyncStatus: "offset_corrected",
};
const passage = "Mia puts on her coat before she goes outside.";
const draft = {
  interactionFormId: "audio_choice", prompt: "What does Mia do first?", passage, sourceAnchor,
  audioRelPath: mediaSlice.audioRelPath, imageRelPath: mediaSlice.keyframeRelPath,
  options: [{ optionId: "a", text: "Puts on her coat" }, { optionId: "b", text: "Takes off her coat" }],
  correctOptionIds: ["a"], distractorRationale: "The second option reverses the action.",
};
const series = { seriesId, subjectId: "english", title: "Everyday English", genre: "structured_textbook" };
const sourceWork = { workId, seriesId, title: "Going outside", order: 7 };
const work = {
  ...sourceWork, themeIds: [themeId], skillDimensionIds: [skillDimension], strategyIds: ["use_context"],
  difficultyBand: "beginner", mediaStatus: "ready", conflictFlag: false,
};
const atom = {
  atomId, workId, order: 1, atomType: "question", origin: "ai_derived", title: "Getting dressed",
  skillDimensionIds: work.skillDimensionIds, strategyIds: work.strategyIds, prompt: draft.prompt,
  passage, options: draft.options, correctOptionIds: draft.correctOptionIds, answerKey: "Puts on her coat",
  sourceAnchor, trustStatus, conflictFlag: true, conflictNote: "The printed answer key reverses the action.",
  preparedMediaSlices: [mediaSlice], preparedAdaptationDraft: draft,
};
const concept = {
  conceptId, language: "en", subtype: "chunk", prototype: "put on", displayText: "Put on",
  meaningBrief: "Start wearing something", examples: ["Put on your coat."],
};
const alias = { aliasKey: "put-on", canonicalKey: conceptId, sourceSeriesId: seriesId, reason: "Variant spelling" };
const trap = {
  trapId, conceptIds: [conceptId], description: "Reverses the action", evidenceAnchors: [sourceAnchor],
  exampleWrong: "Take off your coat.", exampleRight: "Put on your coat.",
  remediationGuidance: "Contrast the two actions using a coat.",
};
const appearance = { conceptId, atomId, pedagogicalRole: "deliberate_practice", clarity: 0.9, sourceAnchor };
const workContent = {
  resourceAssets: [asset], atoms: [atom], concepts: [concept], appearances: [appearance], traps: [trap],
};
const seriesGraph = {
  ...workContent, schemaVersion: CONTRACT_SCHEMA_VERSION, generatedAt: now, series, works: [work], edges: [],
  taxonomies: {
    themes: [{ id: themeId, label: "Clothing" }],
    skillDimensions: [{ id: skillDimension, label: "Listening" }],
    strategies: [{ id: "use_context", label: "Use context" }],
    interactionForms: [{ id: draft.interactionFormId, label: "Audio choice" }],
    grammarPragmaticsBuckets: [],
  },
};
const progress = {
  learnerId, atomId, workId, seriesId, status: "external_completed", note: "Finished offline.", updatedAt: now,
};
const exposure = { learnerId, workId, seriesId, source: "offline_checkin", exposedAt: now };
const cursor = { learnerId, seriesId, nextWorkId: "work-8", updatedAt: now };
const customConcept = {
  learnerId, conceptId: "custom:put_on", displayText: concept.displayText, meaningBrief: concept.meaningBrief,
  subjectId: series.subjectId, mappedCanonicalId: conceptId, createdAt: now,
};

const curriculumProfile = {
  curriculumId, mainSeriesId: seriesId, tierByPedagogicalRole: { deliberate_practice: "tier1_productive" },
};
const planningSettings = {
  weekdayMinutes: 20, weekendMinutes: 30, skillWeights: { [skillDimension]: 1 },
  seriesTargets: { [seriesId]: 2 }, carryOverUnfinished: true,
};
const standingPolicy = { policyId: "standing-1", kind: "standing", curriculumId, ...planningSettings };
const weeklyOverride = {
  policyId: "override-1", kind: "weekly_override", curriculumId, weekLabel, weekdayMinutes: 15,
  focusConceptIds: [conceptId], focusThemeIds: [themeId], excludedWorkIds: ["work-6"], notes: "Review clothing.",
};
const assessmentItem = {
  itemId: "item-1", atomId, workId, seriesId, scheduledAfterDay: 2, conceptIds: [conceptId], skillDimension,
  interactionFormId: draft.interactionFormId, prompt: draft.prompt, passage, conflictFlag: false, sourceAnchor,
  options: draft.options, correctOptionIds: draft.correctOptionIds, preparedMediaSlices: [mediaSlice],
};

const validContracts: [ContractName, unknown][] = [
  ["cleanSourceBundle", {
    work: sourceWork, genre: series.genre, resourceAssets: [asset], sourceAnchors: [sourceAnchor],
    metadata: { textbookParts: ["SB", "AB"], unit: 7 },
    misfiledResolutions: [{ originalRef: "U6/audio.mp3", resolvedWorkId: workId, reason: "Audio belongs to U7" }],
  }],
  ["workProfile", { work, ...workContent }],
  ["seriesGraph", seriesGraph],
  ["shelfBridge", {
    seriesIds: [seriesId, "series-2"], canonicalConcepts: [concept], conceptAliases: [alias],
    crossSeriesThemeIndex: { [themeId]: [workId, "reader-1"] }, unifiedConceptEdges: [], cycleReviewQueue: [],
  }],
  ["knowledgeGraphPackage", { ...seriesGraph, series: [series], conceptAliases: [alias] }],
  ["graphWorkDetail", {
    work, atoms: [atom], appearances: [appearance], storyContinuations: [], themePredecessors: [], themeSuccessors: [],
  }],
  ["graphConceptNeighborhood", { concept, aliases: [alias], edges: [], appearances: [appearance], traps: [trap] }],
  ["crossSeriesMatches", {
    conceptMatches: [{ work, appearances: [appearance] }], themeMatches: [work],
  }],
  ["findAtomsQuery", {
    conceptIds: [conceptId], themeIds: [themeId], origins: ["ai_derived"], pedagogicalRoles: ["deliberate_practice"],
    seriesIds: [seriesId], minClarity: 0.7, includeConflicts: true, includeUnreadyMedia: false,
  }],
  ["atomProgressRecord", { learnerId, atomId, status: "in_progress", positionMs: 1000, updatedAt: now }],
  ["atomProgressRecord", progress],
  ["exposedWorkRecord", exposure],
  ["seriesCursorRecord", cursor],
  ["learnerCustomConcept", customConcept],
  ["evidenceReport", {
    kind: "practice_attempt", attemptId: "attempt-1", bankId: "bank-1", questionId: assessmentItem.itemId,
    conceptIds: [conceptId], atomId, trapIds: [trapId], skillDimension, isCorrect: true, submittedAt: now,
  }],
  ["evidenceReport", {
    kind: "observation", conceptId, channel: "paper_homework", polarity: "confirmed_gap",
    note: "Reversed the action.", atomId, trapId, anchor: sourceAnchor,
  }],
  ["learnerSnapshot", {
    learnerId, mastery: [], misconceptions: [], atomProgress: [progress], exposedWorks: [exposure],
    seriesCursors: [cursor], customConcepts: [customConcept],
  }],
  ["curriculumProfile", curriculumProfile],
  ["standingPolicy", standingPolicy],
  ["weeklyOverride", weeklyOverride],
  ["effectivePlanningPolicy", { curriculumProfile, weekLabel, ...planningSettings }],
  ["policyTranslationProposal", {
    mode: "llm", proposedPolicy: weeklyOverride, diff: [{ path: "focusConceptIds", before: [], after: [conceptId] }],
    summary: "Focus on the clothing theme.", groundedEntities: [{ kind: "concept", id: conceptId, label: "Put on" }],
    ambiguities: ["The preferred review day was unspecified."],
  }],
  ["policyTranslationProposal", { mode: "direct", proposedPolicy: standingPolicy, diff: [] }],
  ["weeklyDeliveryBundle", {
    plan: {
      planId: "plan-1", curriculumId, weekLabel, status: "approved", generatedAt: now,
      slots: [{
        slotId, dayIndex: 2, workId, atomId, seriesId, activityKind: "practice", focusConceptIds: [conceptId],
        isCarryover: true, estimatedMinutes: 5, rationale: "Review this week's clothing vocabulary.",
      }],
    },
    lessonBriefs: [{
      slotId, workId, atomId, title: work.title, conceptIds: [conceptId], trapIds: [trapId],
      objectives: ["Distinguish putting on from taking off."], sourceAnchors: [sourceAnchor],
      storyContinuity: { prevWorkId: "work-6", prevTitle: "At home", recapCue: "Recall where Mia left her coat." },
      crossSeriesHooks: [{ conceptId, seriesId: "series-2", workId: "reader-1", title: "Rainy day" }],
      hasTimedAsr: false, guideMode: "page_or_chapter_manual",
    }],
    assessmentSet: { assessmentSetId: "assessment-1", items: [assessmentItem] },
    offlineTaskCards: [],
  }],
  ["planValidationResult", {
    valid: false,
    issues: [{ severity: "blocking_error", code: "conflicted_atom", message: "The answer key is disputed.", slotId }],
    conflictDiagnosis: ["No verified replacement fits the slot."],
  }],
];

test("every registered contract compiles in strict Ajv", () => {
  for (const name of Object.keys(ContractSchemas) as ContractName[]) {
    assert.doesNotThrow(() => validateContract(name, null), name);
  }
});

test("v6 contracts accept pipeline, graph, evidence, and planning payloads", () => {
  for (const [name, payload] of validContracts) {
    const { ok, errors } = validateContract(name, payload);
    assert.ok(ok, `${name}: ${errors.join("; ")}`);
  }
});

test("prepared media paths reject host paths and traversal", () => {
  for (const path of ["/data/foo.mp3", "C:\\foo.mp3", "../escape.webp"]) {
    for (const field of ["audioRelPath", "keyframeRelPath"]) {
      assert.equal(validateContract("preparedMediaSlice", { ...mediaSlice, [field]: path }).ok, false, `${field}: ${path}`);
    }
    for (const field of ["audioRelPath", "imageRelPath"]) {
      assert.equal(validateContract("preparedAdaptationDraft", { ...draft, [field]: path }).ok, false, `${field}: ${path}`);
      const options = [{ ...draft.options[0], [field]: path }];
      assert.equal(validateContract("preparedAdaptationDraft", { ...draft, options }).ok, false, `options.${field}: ${path}`);
    }
  }
});

test("learner custom concept IDs require the custom prefix", () => {
  const result = validateContract("learnerCustomConcept", { ...customConcept, conceptId });
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /\/conceptId must match pattern/);
});

test("neutral atoms, adaptation drafts, and assessments reject TV-specific fields", () => {
  const fixtures = [
    ["learningAtom", atom], ["preparedAdaptationDraft", draft], ["neutralAssessmentItem", assessmentItem],
  ] as const;
  for (const [name, payload] of fixtures) {
    for (const field of ["readyForTvPractice", "tv_12_key", "readOptionsOnFocus"]) {
      const result = validateContract(name, { ...payload, [field]: true });
      assert.deepEqual(result, { ok: false, errors: ["/ must NOT have additional properties"] }, `${name}.${field}`);
    }
  }
});
