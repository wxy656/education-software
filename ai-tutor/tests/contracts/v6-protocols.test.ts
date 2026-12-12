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
  primaryThemeId: themeId, secondaryThemeIds: [], storyArcNote: "First outing",
  discourseProfile: { kind: "textbook_unit", objectives: ["Dress for the weather"] },
  difficultyBand: "beginner", mediaStatus: "ready", conflictFlag: false,
};
const atom = {
  atomId, workId, order: 1, atomType: "question", origin: "ai_derived", title: "Getting dressed",
  skillDimensionIds: work.skillDimensionIds, strategyIds: work.strategyIds, prompt: draft.prompt,
  passage, options: draft.options, correctOptionIds: draft.correctOptionIds, answerKey: "Puts on her coat",
  sourceAnchor, trustStatus, conflictFlag: true, conflictNote: "The printed answer key reverses the action.",
  listeningSkillId: "weak_forms", listeningFocusNote: "Listen for her", audioFeatureStatus: "audio_verified",
  sceneSummary: "Getting ready", preparedMediaSlices: [mediaSlice], preparedAdaptationDraft: draft,
};
const concept = {
  conceptId, language: "en", subtype: "chunk", prototype: "put on", displayText: "Put on",
  taxonomyRuleId: "action_verb_collocations", taxonomyGroupId: "verbs", lemma: "put", lexicalFeature: "content_word",
  meaningBrief: "Start wearing something", examples: ["Put on your coat."],
};
const alias = { aliasKey: "put-on", canonicalKey: conceptId, sourceSeriesId: seriesId, reason: "Variant spelling" };
const trap = {
  trapId, conceptIds: [conceptId], description: "Reverses the action", evidenceAnchors: [sourceAnchor],
  exampleWrong: "Take off your coat.", exampleRight: "Put on your coat.",
  remediationGuidance: "Contrast the two actions using a coat.",
};
const appearance = { conceptId, atomId, pedagogicalRole: "deliberate_practice", clarity: 0.9, sourceAnchor,
  contextBrief: "Going out", collocationTarget: "coat", evidenceOrigin: "source_text", targetSkills: [skillDimension] };
const chunk = { chunkId: "sentence", atomId, workId, seriesId, locator: "cue:1", startMs: 0, endMs: 4000, text: passage };
const stats = { conceptId, corpusWorkDf: 1, focusWorkDf: 1, seriesCount: 1, perSeriesWorkCount: { [seriesId]: 1 },
  contextCount: 1, corpusIdf: 1, focusIdf: 1 };
const link = { lemma: "put", sightWordConceptId: "sight:put", lexemeConceptId: "lexeme:put" };
const workContent = {
  textChunks: [chunk],
  resourceAssets: [asset], atoms: [atom], concepts: [concept], appearances: [appearance], traps: [trap],
};
const seriesGraph = {
  ...workContent, conceptAliases: [alias], schemaVersion: CONTRACT_SCHEMA_VERSION, generatedAt: now, series, works: [work], edges: [],
  taxonomies: {
    themes: [{ id: themeId, label: "Clothing" }],
    skillDimensions: [{ id: skillDimension, label: "Listening" }],
    strategies: [{ id: "use_context", label: "Use context" }],
    interactionForms: [{ id: draft.interactionFormId, label: "Audio choice" }],
    phonicsRules: [], pragmaticsFunctions: [], listeningSkills: [], versions: { grammarRules: "1.0.0" },
    grammarRules: [{ id: "have_got_question", label: "Have you got?", parentId: "have_got_possession",
      groupId: "verbs", description: "Questions about possession" }],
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

const unlock = {
  unlockAfterAtomIds: ["previous"],
  unlockAfterEvidence: { conceptId, skillDimension, minElapsedHours: 24, requiredAspect: "meaning" },
};
const unitCoverage = {
  workId, unitTitle: "Clothing", stageProgressLabel: "U7 2/3",
  cells: ["taught", "scheduled_for_check", "verified"].map((status, index) => ({
    conceptId, displayText: "put on", skillDimension: ["listening_comprehension", "oral_expression", "decoding_reading"][index],
    aspect: "meaning", status,
  })),
  summary: { total: 3, taught: 1, scheduledForCheck: 1, verified: 1 },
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
  ["atomTextChunk", chunk],
  ["atomTextHit", { ...chunk, rank: -1 }],
  ["conceptStats", stats],
  ["crossSubtypeLemmaLink", link],
  ["crossSubtypeLemmaLinksQuery", { lemmas: ["put"] }],
  ["searchAtomTextQuery", { text: "coat", seriesIds: [seriesId], excludeIntro: false, limit: 1 }],
  ["pipelineQualityReport", { generatedAt: now, unmappedTaxonomyQueue: [], stage2Retries: [], reviewQueue: [], cycleDowngrades: [] }],
  ["graphEdge", { type: "extends", fromId: "a", toId: "b" }],
  ["crossSeriesMatchesQuery", { workId, themeTier: "primary" }],
  ["crossSeriesMatchesQuery", { conceptIds: [conceptId], themeTier: "all" }],
  ["findAtomsQuery", { listeningSkillIds: ["weak_forms"], taxonomyRuleIds: ["sh"], taxonomyGroupIds: ["digraph"], themeTier: "primary" }],
  ["knowledgeGraphPackage", { ...seriesGraph, series: [series], conceptStats: [stats], crossSubtypeLemmaLinks: [link] }],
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
  ["weeklyOverride", { ...weeklyOverride, stageFocus: "unit_assessment_sprint" }],
  ["effectivePlanningPolicy", { curriculumProfile, weekLabel, ...planningSettings, stageFocus: "regular" }],
  ["policyTranslationProposal", {
    mode: "llm", proposedPolicy: weeklyOverride, diff: [{ path: "focusConceptIds", before: [], after: [conceptId] }],
    summary: "Focus on the clothing theme.", groundedEntities: [{ kind: "concept", id: conceptId, label: "Put on" }],
    ambiguities: ["The preferred review day was unspecified."],
  }],
  ["policyTranslationProposal", { mode: "direct", proposedPolicy: standingPolicy, diff: [] }],
  ["unitCoverageLedger", unitCoverage],
  ["stageInterventionRecord", {
    interventionId: "i1", learnerId, planId: "plan-1", conceptId, action: "activate_reserve",
    misconceptionId: "gap", targetAtomId: atomId, targetWorkId: workId, activatedItemIds: [assessmentItem.itemId],
    nextLessonNote: "Check meaning.", newApproach: "Contrast", rationale: "Repeated error",
    diagnosis: { errorNature: "forgetting", weakSkillAspect: "meaning", knowledgeCause: "confusion" },
    status: "active", createdAt: now, updatedAt: now,
  }],
  ["parentDiagnosisCard", {
    cardId: "c1", learnerId, conceptId, misconceptionId: "gap", weakSkillAspect: "meaning", summary: "Review verbs",
    triedRounds: [{ round: 1, approach: "contrast", outcome: "miss" }, { round: 2, approach: "recall", outcome: "miss" }],
    suggestedParentActions: ["Act out the verbs"], status: "acknowledged", createdAt: now, acknowledgedAt: now,
  }],
  ["weeklyDeliveryBundle", {
    unitCoverage, stageFocus: "remediation_focus",
    plan: {
      planId: "plan-1", curriculumId, weekLabel, status: "approved", generatedAt: now,
      slots: [{
        slotId, sequenceOrder: 1, taskTier: "primary", ...unlock,
        workId, atomId, seriesId, activityKind: "practice", focusConceptIds: [conceptId],
        isCarryover: true, estimatedMinutes: 5, rationale: "Review this week's clothing vocabulary.",
      }],
    },
    lessonBriefs: [{
      slotId, workId, atomId, title: work.title, conceptIds: [conceptId], trapIds: [trapId],
      objectives: ["Distinguish putting on from taking off."], sourceAnchors: [sourceAnchor],
      storyContinuity: { prevWorkId: "work-6", prevTitle: "At home", recapCue: "Recall where Mia left her coat." },
      crossSeriesHooks: [{
        conceptId, seriesId: "series-2", workId: "reader-1", title: "Rainy day",
        teacherCue: "Recall the coat", relationType: "theme", conditionAtomIds: [atomId],
      }],
      topologyNotes: [{ edgeType: "requires", fromConceptId: conceptId, toConceptId: "put", note: "Recall put." }],
      lookaheadFocus: [{ conceptId, upcomingWorkId: "reader-2", upcomingTitle: "Snow", note: "Check recall." }],
      dynamicInterventionNotes: ["Ask about the coat."],
      hasTimedAsr: false, guideMode: "page_or_chapter_manual",
    }],
    assessmentSet: { assessmentSetId: "assessment-1", items: [
      { ...assessmentItem, ...unlock, taskTier: "reserve", verificationAspect: "meaning" },
    ] },
    offlineTaskCards: [{
      taskId: "oral", kind: "oral", conceptIds: [conceptId], instructions: "Describe the coat.", sourceAnchors: [sourceAnchor],
      ...unlock, taskTier: "conditional", skillDimension, interactionFormId: draft.interactionFormId,
    }],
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

test("legacy day grouping remains optional and stage gates reject invalid values", () => {
  const slot = { slotId, workId, atomId, estimatedMinutes: 5, rationale: "Review" };
  assert.ok(validateContract("planSlot", { ...slot, dayIndex: 2 }).ok);
  for (const invalid of [
    { dayIndex: 8 }, { sequenceOrder: 0 }, { taskTier: "extra" },
    { unlockAfterEvidence: { ...unlock.unlockAfterEvidence, minElapsedHours: -1 } },
  ]) assert.equal(validateContract("planSlot", { ...slot, ...invalid }).ok, false);
  assert.equal(validateContract("unitCoverageLedger", {
    ...unitCoverage, cells: [{ ...unitCoverage.cells[0], status: "completed" }],
  }).ok, false);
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

test("graph payloads reject mixed discourse types, extra fields and invalid facets", () => {
  assert.equal(validateContract("graphWork", { ...work, discourseProfile: { kind: "story", objectives: [] } }).ok, false);
  assert.equal(validateContract("atomTextChunk", { ...chunk, rank: 1 }).ok, false);
  assert.equal(validateContract("findAtomsQuery", { themeTier: "secondary" }).ok, false);
  assert.equal(validateContract("searchAtomTextQuery", { text: "coat", limit: 0 }).ok, false);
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
