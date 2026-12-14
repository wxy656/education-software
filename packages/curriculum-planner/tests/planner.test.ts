import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  validateContract, type EvidenceProtocolClient, type GraphSeries, type GraphWork, type KnowledgeGraphPackage,
  type LearnerSnapshot, type LearnerSnapshotQuery, type LearningAtom, type NeutralAssessmentItem, type PlanSlot,
  type ParentDiagnosisCard, type StageInterventionRecord, type StandingPolicy, type WeeklyDeliveryBundle, type WeeklyOverride,
} from "@education-software/contracts";
import {
  DEFAULT_ENGLISH_TAXONOMIES, SqliteKnowledgeGraphClient, writeKnowledgeGraphSqlite,
} from "@education-software/knowledge-graph";
import {
  DEFAULT_PU1_CURRICULUM_PROFILE, DefaultPlanSolver, computePolicyDiff, createMidStageDiagnosisDispatcher, createOpenAiPolicyLlm, deriveConceptTiers,
  createOpenAiDiagnosticianLlm, createOpenAiStageLlm,
  buildAntiSpoilerContext, buildParentQuickReview, computeUnitCoverageLedger, evaluateStageUnlocks, gateConceptByPurpose,
  recallStageEnrichment, refineStage, runMidStageDiagnosis, shouldTriggerMidStageDiagnosis,
  reviewAndPublishWeeklyPlan, synthesizeEffectivePolicy, translatePolicyRequest, validateWeeklyDelivery,
} from "../src/index.js";

const learnerId = "child";
const generatedAt = "2026-12-07T00:00:00.000Z";
const weekLabel = "2026-W50";
const pu = "series:pu1";
const raz = "series:raz";
const peppa = "series:peppa";
const fly = "series:fly";
const ride = "en:lexeme:ride";
const alias = "en:lexeme:riding";
const custom = "custom:skateboarding";
const theme = "sports_hobbies";
const u7 = "pu1-u7";
const u8 = "pu1-u8";
const book = "raz-f21";
const exposed = "peppa-1";
const unseen = "peppa-2";
const flyBook = "fly-1";
const options = [{ optionId: "a", text: "Ride" }, { optionId: "b", text: "Walk" }];

function atom(workId: string, atomId: string, atomType: string, order: number, fields: Partial<LearningAtom> = {}): LearningAtom {
  return {
    atomId, workId, atomType, order, origin: "native", trustStatus: "human_verified",
    sourceAnchor: { assetId: `asset:${workId}` }, ...fields,
  };
}
function question(workId: string, id: string, order: number, type = "objective_item"): LearningAtom {
  return atom(workId, id, type, order, {
    title: id, durationMs: 500, interactionFormId: "single_choice", prompt: `Choose the answer to ${id}.`,
    options, correctOptionIds: ["a"], skillDimensionIds: ["decoding_reading"],
  });
}
const courseAtoms = [
  atom(u7, "external-lecture", "lecture_segment", 0, { durationMs: 8 * 60_000 }),
  atom(u7, "carry-workbook", "workbook_walkthrough", 1, { durationMs: 5 * 60_000 }),
  atom(u7, "feedback", "feedback", 2, { durationMs: 60_000 }),
  atom(u7, "paper-workbook", "paper_or_oral_item", 3, { prompt: "Write a new sentence by hand." }),
  ...Array.from({ length: 24 }, (_, i) => question(u7, `pu-q${i + 1}`, i + 4)),
  atom(u7, "pu-adaptation", "controlled_adaptation", 28, {
    origin: "ai_derived", mediaStatus: "ready", durationMs: 500,
    preparedAdaptationDraft: {
      sourceAnchor: { assetId: `asset:${u7}` }, prompt: "Select the recorded action.", interactionFormId: "audio_picture_match",
      audioRelPath: "prepared/action.mp3", options, correctOptionIds: ["a"],
    },
  }),
  question(u7, "pu-unit-test", 29, "unit_assessment"),
  { ...question(u7, "conflicted", 30), conflictFlag: true },
  { ...question(u7, "unready", 31), mediaStatus: "missing" as const },
  atom(u8, "manual-lecture", "lecture_segment", 0, { durationMs: 4 * 60_000 }),
  question(u8, "u8-practice", 1),
];
const otherAtoms = [
  atom(book, "raz-read", "reader_text", 0, { durationMs: 120_000 }),
  ...Array.from({ length: 5 }, (_, i) => question(book, `raz-quiz${i + 1}`, i + 1, "reader_quiz_item")),
  question("raz-f22", "unscheduled-raz", 1, "reader_quiz_item"),
  atom("raz-f22", "next-raz-read", "reader_text", 0, { durationMs: 120_000 }),
  ...[exposed, unseen].flatMap(workId => [
    atom(workId, `${workId}:episode`, "episode_full", 0, { durationMs: 120_000 }),
    { ...question(workId, `${workId}:clip`, 1), atomType: "golden_audio_clip", origin: "ai_derived" as const,
      durationMs: 5_000, mediaStatus: "ready" as const, interactionFormId: "audio_scene_choice" },
  ]),
  atom(flyBook, "chapter-qa", "chapter_qa", 0, {
    interactionFormId: "reading_comprehension_qa", sourceAnchor: { assetId: `asset:${flyBook}`, pdfPage: 3 },
  }),
  atom(flyBook, "chapter-read", "chapter_reading", 1, {
    sourceAnchor: { assetId: `asset:${flyBook}`, pdfPage: 2, endPdfPage: 4 },
  }),
  atom(flyBook, "chapter-retell", "retell_scaffold", 2, { interactionFormId: "oral_retell" }),
];

function fixture(t: TestContext, { single = false, longLectureMs, extend }: {
  single?: boolean;
  longLectureMs?: number;
  extend?: (pkg: KnowledgeGraphPackage) => void;
} = {}) {
  const series: GraphSeries[] = [
    { seriesId: pu, title: "Power Up", subjectId: "english", genre: "structured_textbook" },
    { seriesId: raz, title: "RAZ", subjectId: "english", genre: "graded_reader" },
    { seriesId: peppa, title: "Peppa", subjectId: "english", genre: "authentic_video" },
    { seriesId: fly, title: "Fly Guy", subjectId: "english", genre: "chapter_book" },
  ];
  const work = (workId: string, seriesId: string, order: number): GraphWork => ({
    workId, seriesId, order, title: workId, themeIds: [theme], skillDimensionIds: ["decoding_reading"], strategyIds: [],
  });
  const works = [work(u7, pu, 7), work(u8, pu, 8), work(book, raz, 21), work("raz-f22", raz, 22),
    work(exposed, peppa, 1), work(unseen, peppa, 2), work(flyBook, fly, 1)].filter(item => !single || item.seriesId === pu);
  const atoms = [...courseAtoms, ...single ? [] : otherAtoms].map(item =>
    longLectureMs && item.atomId === "manual-lecture" ? { ...item, durationMs: longLectureMs } : item);
  const pkg: KnowledgeGraphPackage = {
    schemaVersion: "1.0.0", generatedAt, taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
    series: series.filter(item => !single || item.seriesId === pu), works, atoms,
    resourceAssets: works.map(({ workId }) => ({
      assetId: `asset:${workId}`, collection: "test", mediaKind: "video", localRelPath: `${workId}.mp4`,
      trustStatus: "human_verified",
    })),
    concepts: [{ conceptId: ride, language: "en", subtype: "lexeme", prototype: "ride", displayText: "ride" }],
    conceptAliases: [{ aliasKey: alias, canonicalKey: ride }],
    appearances: atoms.map(item => ({
      conceptId: ride, atomId: item.atomId, clarity: 1,
      pedagogicalRole: item.workId.startsWith("peppa") ? "clear_authentic_context" :
        item.atomType === "lecture_segment" ? "systematic_teach" : "deliberate_practice",
      sourceAnchor: item.atomType === "episode_full"
        ? { ...item.sourceAnchor, startMs: 1_000, endMs: 2_000, quote: "Can I ride?" } : item.sourceAnchor,
    })),
    traps: [{ trapId: "trap:ride", conceptIds: [ride], description: "Confuses ride and drive.",
      evidenceAnchors: [atoms[0].sourceAnchor] }],
    edges: [
      { type: "precedes", fromId: u7, toId: u8 }, { type: "continues_story", fromId: u7, toId: u8, note: "Recall the farm." },
      ...single ? [] : [{ type: "precedes" as const, fromId: book, toId: "raz-f22" }],
    ],
  };
  extend?.(pkg);
  const graph = new SqliteKnowledgeGraphClient(writeKnowledgeGraphSqlite(":memory:", pkg));
  t.after(() => graph.close());
  const snapshot: LearnerSnapshot = {
    learnerId, mastery: [], misconceptions: [], seriesCursors: [],
    atomProgress: [
      { learnerId, workId: u7, atomId: "external-lecture", status: "external_completed", updatedAt: generatedAt },
      { learnerId, workId: u7, atomId: "carry-workbook", status: "in_progress", positionMs: 3 * 60_000, updatedAt: generatedAt },
    ],
    exposedWorks: single ? [] : [{ learnerId, workId: exposed, source: "living_room_watch", exposedAt: generatedAt }],
    customConcepts: [{ learnerId, conceptId: custom, displayText: "skateboarding", createdAt: generatedAt }],
  };
  const standingPolicy: StandingPolicy = {
    policyId: "family", kind: "standing", curriculumId: "power_up_l1",
    seriesTargets: single ? { [pu]: 2 } : { [pu]: 2, [raz]: 1, [fly]: 1 }, carryOverUnfinished: true,
    skillWeights: { decoding_reading: 1 },
  };
  const evidence = new InMemoryEvidence(snapshot);
  return { graph, evidence, snapshot, standingPolicy };
}

class InMemoryEvidence implements EvidenceProtocolClient {
  policies = new Map<string, StandingPolicy | WeeklyOverride>();
  deliveries = new Map<string, WeeklyDeliveryBundle>();
  writes: string[] = [];
  lastQuery?: LearnerSnapshotQuery;
  failPublication = false;
  constructor(private readonly snapshot: LearnerSnapshot) {}
  async recordEvidence() { throw new Error("Unexpected evidence write"); }
  async updateProgress() { throw new Error("Unexpected progress write"); }
  async markExposedWork() { throw new Error("Unexpected exposure write"); }
  async updateSeriesCursor() { throw new Error("Unexpected cursor write"); }
  async logCustomConcept() { throw new Error("Unexpected custom-concept write"); }
  async queryLearnerSnapshot(query: LearnerSnapshotQuery) {
    assert.equal(query.learnerId, learnerId);
    this.lastQuery = query;
    return structuredClone(this.snapshot);
  }
  async savePolicy(id: string, policy: StandingPolicy | WeeklyOverride) {
    assert.equal(id, learnerId);
    this.writes.push("policy");
    this.policies.set(policy.policyId, structuredClone(policy));
  }
  async getPolicy(id: string, policyId: string) {
    assert.equal(id, learnerId);
    return this.policies.get(policyId) ?? null;
  }
  async listPolicies() { return [...this.policies.values()]; }
  async saveWeeklyDelivery(id: string, delivery: WeeklyDeliveryBundle) {
    assert.equal(id, learnerId);
    this.writes.push("delivery");
    this.deliveries.set(delivery.plan.planId, structuredClone(delivery));
  }
  async savePlanningPublication(id: string, policy: StandingPolicy | WeeklyOverride, delivery: WeeklyDeliveryBundle) {
    assert.equal(id, learnerId);
    const nextPolicies = new Map(this.policies).set(policy.policyId, structuredClone(policy));
    if (this.failPublication) throw new Error("Delivery write failed");
    this.policies = nextPolicies;
    this.deliveries.set(delivery.plan.planId, structuredClone(delivery));
    this.writes.push("publication");
  }
  async getWeeklyDelivery(id: string, planId: string) {
    assert.equal(id, learnerId);
    return this.deliveries.get(planId) ?? null;
  }
  async getActiveWeeklyDelivery() {
    return [...this.deliveries.values()].find(delivery => delivery.plan.status === "active") ?? null;
  }
  async listWeeklyDeliveries() { return [...this.deliveries.values()]; }
}

const translateContext = { learnerId, weekLabel };
function effective(standing: StandingPolicy, patch: Partial<WeeklyOverride> = {}) {
  return synthesizeEffectivePolicy(DEFAULT_PU1_CURRICULUM_PROFILE, standing, {
    kind: "weekly_override", policyId: "week", curriculumId: standing.curriculumId, weekLabel, ...patch,
  }, weekLabel);
}
function solveContext(data: ReturnType<typeof fixture>, patch: Partial<WeeklyOverride> = {}) {
  return {
    learnerId, graph: data.graph, evidence: data.evidence, generatedAt, planId: "plan-test",
    effectivePolicy: effective(data.standingPolicy, patch),
  };
}

test("policy synthesis overlays maps, treats false and zero as values, and isolates weekly state", t => {
  const { standingPolicy } = fixture(t);
  const original = structuredClone(standingPolicy);
  const policy = effective(standingPolicy, {
    carryOverUnfinished: false, seriesTargets: { [raz]: 0 }, focusConceptIds: [custom],
  });
  assert.equal(policy.carryOverUnfinished, false);
  assert.deepEqual(policy.seriesTargets, { [pu]: 2, [raz]: 0, [fly]: 1 });
  assert.deepEqual(policy.focusConceptIds, [custom]);
  policy.skillWeights.decoding_reading = 0;
  policy.seriesTargets[pu] = 0;
  assert.deepEqual(standingPolicy, original);
  assert.equal(effective(standingPolicy, { weekLabel: "old", carryOverUnfinished: false }).carryOverUnfinished, true);
  const tiers = deriveConceptTiers({
    ...DEFAULT_PU1_CURRICULUM_PROFILE, conceptTierOverrides: { [custom]: "tier1_productive" },
  }, [
    { conceptId: ride, pedagogicalRole: "systematic_teach" },
    { conceptId: ride, pedagogicalRole: "incidental" },
    { conceptId: "en:fly", pedagogicalRole: "clear_authentic_context" },
  ]);
  assert.deepEqual(Object.fromEntries(tiers), { [ride]: "tier1_productive", "en:fly": "tier2_receptive", [custom]: "tier1_productive" });
  assert.deepEqual(computePolicyDiff(original, { ...original, seriesTargets: { [pu]: 1, [raz]: 1 } }),
    [{ path: `seriesTargets.${fly}`, before: 1 }, { path: `seriesTargets.${pu}`, before: 2, after: 1 }]);
});

test("direct translator supports bilingual scopes, weekly edits and structured form patches", async t => {
  const { standingPolicy, graph, evidence } = fixture(t);
  const direct = await translatePolicyRequest({
    ...translateContext, standingPolicy, graph, evidence,
    request: "以后每周听力权重 3，RAZ 每周 2 本，不结转",
  });
  assert.equal(direct.mode, "direct");
  assert.deepEqual(direct.proposedPolicy, {
    ...standingPolicy, carryOverUnfinished: false,
    skillWeights: { decoding_reading: 1, listening_comprehension: 3 }, seriesTargets: { [pu]: 2, [raz]: 2, [fly]: 1 },
  });
  assert.ok(direct.diff.some(entry => entry.path === "carryOverUnfinished" && entry.before === true && entry.after === false));
  const weekly = await translatePolicyRequest({
    ...translateContext, standingPolicy, graph, evidence,
    request: "This week no carry, focus on ride and skateboarding, skip raz-f22, notes: school trip",
  });
  assert.equal(weekly.proposedPolicy.kind, "weekly_override");
  assert.equal(weekly.proposedPolicy.carryOverUnfinished, false);
  assert.deepEqual(new Set(weekly.proposedPolicy.focusConceptIds), new Set([ride, custom]));
  assert.deepEqual(weekly.proposedPolicy.excludedWorkIds, ["raz-f22"]);
  assert.equal(weekly.proposedPolicy.notes, "school trip");
  const patch = await translatePolicyRequest({
    ...translateContext, standingPolicy, graph, evidence, kind: "weekly_override",
    weeklyOverride: weekly.proposedPolicy, patch: { focusThemeIds: [theme], focusConceptIds: [], carryOverUnfinished: true },
  });
  assert.ok(patch.diff.some(entry => entry.path === "focusConceptIds" && Array.isArray(entry.after) && !entry.after.length));
  assert.equal(standingPolicy.carryOverUnfinished, true);
  assert.equal(validateContract("policyTranslationProposal", patch).ok, true);
});

test("LLM sees Protocol A and B candidates and fabricated IDs never survive", async t => {
  const { standingPolicy, graph, evidence } = fixture(t);
  const proposal = await translatePolicyRequest({
    ...translateContext, mode: "llm", standingPolicy, graph, evidence, request: "仅本周 focus on ride and skateboarding",
    llm: async ({ groundedEntities, signal }) => {
      assert.equal(signal.aborted, false);
      for (const id of [ride, custom, theme, pu, book]) assert.ok(groundedEntities.some(entity => entity.id === id), id);
      return {
        kind: "weekly_override", patch: {
          stageFocus: "regular", focusConceptIds: [alias, custom, "custom:fake"],
          focusThemeIds: [theme, "fake-theme"], excludedWorkIds: [book, "fake-work"],
          seriesTargets: { [pu]: 1, "series:fake": 5 },
        },
      };
    },
  });
  assert.equal(proposal.proposedPolicy.kind, "weekly_override");
  assert.deepEqual(proposal.proposedPolicy.focusConceptIds, [ride, custom]);
  assert.deepEqual(proposal.proposedPolicy.focusThemeIds, [theme]);
  assert.deepEqual(proposal.proposedPolicy.excludedWorkIds, [book]);
  assert.deepEqual(proposal.proposedPolicy.seriesTargets, { [pu]: 1 });
  for (const id of ["custom:fake", "fake-theme", "fake-work", "series:fake"]) {
    assert.ok(proposal.ambiguities?.some(message => message.includes(id)));
    assert.ok(!proposal.diff.some(entry => JSON.stringify(entry).includes(id)));
  }
});

test("OpenAI adapter sends grounded context and propagates the deadline signal", async () => {
  const controller = new AbortController();
  const llm = createOpenAiPolicyLlm({ baseUrl: "https://models.example/v1/", apiKey: "test", model: "model",
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://models.example/v1/chat/completions");
      assert.equal(options?.signal, controller.signal);
      assert.match(String(options?.body), /skateboarding/);
      return Response.json({ choices: [{ message: { content: '{"patch":{"carryOverUnfinished":false}}' } }] });
    },
  });
  const { standingPolicy } = { standingPolicy: {
    kind: "standing", policyId: "family", curriculumId: "power_up_l1",
    carryOverUnfinished: true, seriesTargets: {}, skillWeights: {},
  } satisfies StandingPolicy };
  assert.deepEqual(await llm({
    request: "no carry", weekLabel, standingPolicy, signal: controller.signal,
    groundedEntities: [{ kind: "concept", id: custom, label: "skateboarding" }],
  }), { patch: { carryOverUnfinished: false } });
});

test("multi-series solver preserves backbone, carryover, exposure, quiz and chapter unlocks", async t => {
  const data = fixture(t);
  const context = solveContext(data, { focusConceptIds: [ride, custom] });
  const delivery = await new DefaultPlanSolver().solve(context);
  const { slots } = delivery.plan;
  const at = (atomId: string) => slots.findIndex(slot => slot.atomId === atomId);
  assert.deepEqual(data.evidence.lastQuery, { learnerId });
  assert.equal(at("external-lecture"), -1);
  assert.equal(slots[0].atomId, "carry-workbook");
  assert.equal(slots[0].isCarryover, true);
  assert.equal(slots[0].estimatedMinutes, 2);
  assert.deepEqual(slots[0].playback, { startMs: 180_000, endMs: 300_000 });
  assert.equal(at("feedback"), -1);
  for (const id of ["pu-q1", "pu-unit-test"]) assert.ok(at(id) > 0, id);
  assert.ok(at("raz-read") >= 0 && at("raz-read") < at("raz-quiz1"));
  assert.ok(at("chapter-read") >= 0 && at("chapter-read") < at("chapter-qa"));
  assert.ok(at("chapter-read") < at("chapter-retell"));
  assert.deepEqual(slots.filter(slot => slot.activityKind === "review_clip").map(slot => slot.workId), [exposed]);
  assert.equal(at("manual-lecture"), -1);
  assert.deepEqual(slots[at("raz-quiz1")].unlockAfterAtomIds, ["raz-read"]);
  assert.deepEqual(slots[at("chapter-retell")].unlockAfterAtomIds, ["chapter-read"]);
  assert.deepEqual(slots.map(s => s.sequenceOrder), slots.map((_, i) => i + 1));
  assert.ok(slots.every(s => s.dayIndex! >= 1 && s.dayIndex! <= 7));
  assert.ok(slots.findLastIndex(s => s.taskTier === "primary") < slots.findIndex(s => s.taskTier === "conditional"));
  assert.ok(slots.findLastIndex(s => s.taskTier === "conditional") < slots.findIndex(s => s.taskTier === "reserve"));
  assert.ok(delivery.lessonBriefs.find(brief => brief.atomId === `${exposed}:clip`)?.guideMode === "timed_asr");
  assert.ok(delivery.lessonBriefs.find(brief => brief.atomId === "carry-workbook")?.crossSeriesHooks?.some(hook => hook.workId === exposed));
  const { items } = delivery.assessmentSet;
  assert.ok(items.length > 20);
  assert.deepEqual(delivery.lessonBriefs[0].postVideoCheckItemIds, items.slice(0, 4).map(i => i.itemId));
  assert.equal(delivery.lessonBriefs[at("raz-read")].postVideoCheckItemIds, undefined);
  assert.equal(items.filter(item => item.workId === book).length, 5);
  assert.ok(items.some(item => item.atomId === "pu-adaptation" && item.audioRelPath === "prepared/action.mp3"));
  const clip = items.find(item => item.atomId === `${exposed}:clip`);
  assert.deepEqual(clip?.options, options);
  assert.deepEqual(clip?.correctOptionIds, ["a"]);
  for (const id of ["conflicted", "unready", "unscheduled-raz", `${unseen}:clip`]) {
    assert.ok(!items.some(item => item.atomId === id), id);
  }
  const [first, second] = items.filter(item => item.conceptIds.includes(ride) && item.correctOptionIds?.length);
  assert.notEqual(first.atomId, second.atomId);
  assert.ok(items.some(i => i.taskTier === "conditional" && i.unlockAfterEvidence?.minElapsedHours === 24));
  assert.equal(clip?.taskTier, "reserve");
  assert.deepEqual(first.trapIds, ["trap:ride"]);
  assert.ok(delivery.offlineTaskCards.some(card => card.kind === "paper" && card.slotId === slots[at("paper-workbook")].slotId));
  assert.ok(delivery.offlineTaskCards.some(card => card.kind === "oral" && card.slotId === slots[at("chapter-retell")].slotId));
  assert.ok(delivery.offlineTaskCards.some(card => card.conceptIds.includes(custom)));
  assert.equal(validateContract("weeklyDeliveryBundle", delivery).ok, true);
  const result = await validateWeeklyDelivery({ ...context, delivery, snapshot: data.snapshot });
  assert.equal(result.valid, true, JSON.stringify(result));
  assert.deepEqual(result.issues.map(issue => issue.code), ["LOW_OBJECTIVE_COVERAGE", "UNSCHEDULED_TARGET"]);
});

test("post-video checks stay within the work and reference known items", async t => {
  const data = fixture(t, { extend(pkg) {
    pkg.atoms = pkg.atoms.filter(a => a.workId !== u7 || ["carry-workbook", "pu-q1"].includes(a.atomId));
    pkg.appearances = pkg.appearances.filter(a => pkg.atoms.some(atom => atom.atomId === a.atomId));
  } });
  const context = solveContext(data, { focusConceptIds: [ride] });
  const delivery = await new DefaultPlanSolver().solve(context);
  const brief = delivery.lessonBriefs.find(b => b.atomId === "carry-workbook")!;
  const { items } = delivery.assessmentSet;
  assert.ok(items.some(i => i.workId === book && i.conceptIds.includes(ride)));
  assert.deepEqual(brief.postVideoCheckItemIds, [items.find(i => i.atomId === "pu-q1")!.itemId]);
  brief.postVideoCheckItemIds.push("missing-check");
  const result = await validateWeeklyDelivery({ ...context, delivery, snapshot: data.snapshot });
  assert.ok(result.issues.some(i => i.code === "UNKNOWN_ID" && i.message.includes("missing-check")));
});

test("whole video resumes once and rejects fabricated slices", async t => {
  const data = fixture(t, { single: true, longLectureMs: 2400000 });
  data.snapshot.seriesCursors.push({ learnerId, seriesId: pu, nextWorkId: u8, updatedAt: generatedAt });
  const context = solveContext(data, { carryOverUnfinished: false });
  const solver = new DefaultPlanSolver();
  const delivery = await solver.solve(context);
  const [video] = delivery.plan.slots;
  assert.equal(video.atomId, "manual-lecture");
  assert.equal(video.estimatedMinutes, 40);
  assert.equal(video.playback, undefined);
  assert.equal(delivery.plan.slots.filter(s => s.atomId === video.atomId).length, 1);
  assert.equal(delivery.lessonBriefs[0].storyContinuity?.recapCue, "Recall the farm.");
  const check = () => validateWeeklyDelivery({ ...context, delivery, snapshot: data.snapshot });
  assert.ok((await check()).valid);
  video.playback = { startMs: 0, endMs: 600000 };
  assert.ok((await check()).issues.some(i => i.code === "SPLIT_CONTENT_VIOLATION"));
  delete video.playback;
  delivery.plan.slots.push({ ...video, slotId: "split" });
  assert.ok((await check()).issues.some(i => i.code === "SPLIT_CONTENT_VIOLATION"));
  data.snapshot.atomProgress.push({ learnerId, atomId: video.atomId, status: "in_progress", positionMs: 600000, updatedAt: generatedAt });
  const resumed = await solver.solve(context);
  assert.deepEqual(resumed.plan.slots[0].playback, { startMs: 600000, endMs: 2400000 });
  assert.ok((await validateWeeklyDelivery({ ...context, delivery: resumed, snapshot: data.snapshot })).valid);
});

function mastery(skillDimension: string, status: LearnerSnapshot["mastery"][number]["status"] = "mastered"): LearnerSnapshot["mastery"][number] {
  return { learnerId, conceptId: ride, skillDimension, status, confidence: 1, updatedAt: generatedAt,
    repetition: { stabilityDays: 1, reviewCount: 2, lapseCount: 0 }, evidenceIds: [], distinctSuccessQuestionIds: [] };
}

test("syllabus ledger separates taught, authentic checks and verified aspects, gating by purpose", async t => {
  const { graph, snapshot } = fixture(t);
  const workDetail = (await graph.getWorkDetail(u7))!;
  workDetail.work.skillDimensionIds = [];
  const state = mastery("decoding_reading");
  state.aspectStates = { decoding: { status: "mastered", passedCount: 2, distinctQuestionIds: [], distinctWorkIds: [] } };
  snapshot.mastery.push(state, { ...state, conceptId: "sight" });
  const ledger = computeUnitCoverageLedger({ workDetail, snapshot,
    bridges: [{ lemma: "ride", lexemeConceptId: ride, sightWordConceptId: "sight" }], assessmentItems: [
    makeItem("pu-q1", { verificationAspect: "meaning" }), makeItem("pu-q2", { skillDimension: "written_spelling" })],
    offlineTaskCards: [{ taskId: "oral", kind: "oral", skillDimension: "oral_expression", interactionFormId: "oral_retell",
      conceptIds: [ride], instructions: "Retell", sourceAnchors: [] }] });
  assert.deepEqual(ledger.summary, { total: 5, taught: 2, scheduledForCheck: 2, verified: 1 });
  for (const cell of ledger.cells) assert.equal(!!cell.relatedBridgeHint, cell.status !== "verified");
  assert.equal(ledger.cells.find(c => c.skillDimension === "written_spelling")?.status, "taught");
  for (const purpose of ["teach", "verify"] as const) assert.deepEqual(gateConceptByPurpose({ purpose, mastery: state }), { allow: true, priorityBoost: 0 });
  assert.equal(gateConceptByPurpose({ purpose: "scaffold", mastery: state }).priorityBoost, 2);
  assert.equal(gateConceptByPurpose({ purpose: "review", mastery: state }).allow, false);
  assert.equal(gateConceptByPurpose({ purpose: "review", concept: { lexicalFeature: "function_word" } }).allow, false);
  state.repetition.nextReviewAt = generatedAt;
  assert.equal(gateConceptByPurpose({ purpose: "review", mastery: state, reviewDueBy: generatedAt }).allow, true);
});

test("PU1 distributes trailing worksheet assets across video stage packs", async t => {
  const data = fixture(t, { single: true, extend(pkg) {
    pkg.atoms = Array.from({ length: 6 }, (_, i) => atom(u7, "video" + i, "lecture_segment", i));
    pkg.appearances = [];
    for (let i = 0; i < 3; i++) {
      const sourceAnchor = { assetId: "sheet" + i };
      pkg.resourceAssets.push({ ...pkg.resourceAssets[0], ...sourceAnchor });
      pkg.atoms.push(atom(u7, "worksheet" + i, "worksheet", 10 + i * 2, { sourceAnchor }),
        { ...question(u7, "exercise" + i, 11 + i * 2), sourceAnchor });
    }
  } });
  const context = solveContext(data);
  const delivery = await new DefaultPlanSolver().solve(context);
  assert.equal(delivery.unitCoverage?.stageProgressLabel, "第 1/3 阶段包");
  assert.deepEqual(new Set(delivery.plan.slots.map(s => s.atomId)), new Set(["video0", "video1", "worksheet0", "exercise0"]));
  assert.ok((await validateWeeklyDelivery({ ...context, delivery, snapshot: data.snapshot })).valid);
});

test("PU1 packs paired practice, compresses external teaching and closes with an authentic sprint", async t => {
  const data = fixture(t, { single: true, extend(pkg) {
    pkg.works[0].skillDimensionIds = ["written_spelling"];
    pkg.atoms.push(atom(u7, "guide", "guide", 2), atom(u7, "pages", "textbook_pages", 2),
      atom(u7, "unlinked", "paper_or_oral_item", 3));
    for (let i = 1; i <= 5; i++) {
      pkg.atoms.push(atom(u7, "video" + i, i <= 2 ? "lecture_segment" : "workbook_walkthrough", 32 + i * 2),
        { ...question(u7, "exercise" + i, 33 + i * 2), skillDimensionIds: ["written_spelling"] });
    }
  } });
  const solve = (patch?: Partial<WeeklyOverride>) => new DefaultPlanSolver().solve(solveContext(data, patch));
  const first = await solve();
  assert.equal(first.unitCoverage?.stageProgressLabel, "第 1/3 阶段包");
  assert.deepEqual(first.plan.slots.filter(s => s.activityKind === "teach").map(s => s.atomId), ["carry-workbook", "video1"]);
  assert.ok(!first.plan.slots.some(s => ["guide", "feedback", "pages", "unlinked", "exercise3", "pu-unit-test"].includes(s.atomId)));
  assert.ok((await validateWeeklyDelivery({ ...solveContext(data), delivery: first, snapshot: data.snapshot })).valid);
  for (const atomId of ["carry-workbook", "video1"]) data.snapshot.atomProgress.push({
    learnerId, atomId, status: "external_completed", updatedAt: generatedAt });
  const next = await solve();
  assert.equal(next.unitCoverage?.stageProgressLabel, "第 1/2 阶段包");
  assert.ok(next.plan.slots.some(s => s.atomId === "exercise1"));
  assert.ok(!next.plan.slots.some(s => s.atomId === "video1"));
  const sprint = await solve({ stageFocus: "unit_assessment_sprint" });
  assert.ok(sprint.plan.slots.some(s => s.atomId === "pu-unit-test"));
  assert.ok(sprint.assessmentSet.items.every(i => i.skillDimension !== "written_spelling"));
  assert.ok(sprint.offlineTaskCards.some(c => c.interactionFormId === "sentence_writing"));
});

test("chapter whitelist and conditional synergy protect later chapters, recap after three days", async t => {
  const data = fixture(t, { extend(pkg) {
    for (const n of [2, 3]) {
      pkg.atoms.push(atom(flyBook, "ch" + n, "chapter_reading", n + 1));
      pkg.appearances.push({ ...pkg.appearances[0], atomId: "ch" + n });
    }
  } });
  data.snapshot.exposedWorks.push({ learnerId, workId: flyBook, exposedAt: generatedAt });
  data.snapshot.atomProgress.push({ learnerId, workId: flyBook, atomId: "chapter-read", status: "completed", updatedAt: "2026-12-04T00:00:00Z" });
  const guard = buildAntiSpoilerContext(data.snapshot);
  assert.ok(guard.isAtomSafelyExposed(flyBook, "chapter-read"));
  assert.ok(!guard.isAtomSafelyExposed(flyBook, "ch3"));
  const context = solveContext(data);
  const delivery = await new DefaultPlanSolver().solve(context);
  assert.ok(delivery.lessonBriefs.find(b => b.atomId === "ch2")?.storyContinuity?.recapCue);
  const hooks = delivery.lessonBriefs.flatMap(b => b.crossSeriesHooks ?? []);
  assert.ok(hooks.some(h => h.relationType === "sameStageSynergy" && h.conditionAtomIds?.includes(h.atomId!)));
  assert.ok(!hooks.some(h => h.atomId === "ch3"));
  delivery.lessonBriefs[0].crossSeriesHooks = [{ conceptId: ride, title: "Fly Guy", seriesId: fly, workId: flyBook, atomId: "ch3" }];
  const validation = await validateWeeklyDelivery({ ...context, delivery, snapshot: data.snapshot });
  assert.ok(validation.issues.some(i => i.code === "SPOILER_HOOK_VIOLATION"));
});

test("RAZ future recurrence does not advance the cursor or insert drills", async t => {
  const data = fixture(t, { extend(pkg) {
    pkg.appearances = pkg.appearances.filter(a => !["next-raz-read", "unscheduled-raz"].includes(a.atomId));
    for (const n of [23, 24, 25]) {
      const workId = "raz-f" + n;
      pkg.works.push({ ...pkg.works[2], workId, title: "Book " + n, order: n });
      pkg.atoms.push(atom(workId, "read" + n, "reader_text", 0));
      if (n === 24) pkg.appearances.push({ ...pkg.appearances[0], atomId: "read24" });
    }
  } });
  data.snapshot.mastery.push(mastery("decoding_reading", "unstable"));
  data.snapshot.exposedWorks.push({ learnerId, workId: book, source: "planned_session", exposedAt: generatedAt });
  const delivery = await new DefaultPlanSolver().solve(solveContext(data, { seriesTargets: { [pu]: 0, [fly]: 0 } }));
  assert.deepEqual(delivery.plan.slots.filter(s => s.activityKind === "read").map(s => s.workId), [book]);
  assert.equal(delivery.lessonBriefs[0].lookaheadFocus?.[0].upcomingWorkId, "raz-f24");
  assert.deepEqual(data.snapshot.seriesCursors, []);
  assert.equal(delivery.offlineTaskCards.length, 0);
});

test("exposed reader gaps get an oral check, gated only after independent success", async t => {
  const data = fixture(t);
  data.snapshot.exposedWorks.push({ learnerId, workId: book, source: "planned_session", exposedAt: generatedAt });
  const state = mastery("decoding_reading", "learning");
  data.snapshot.mastery.push(state);
  for (const first of [undefined, generatedAt]) {
    state.firstIndependentSuccessAt = first;
    const delivery = await new DefaultPlanSolver().solve(solveContext(data, { seriesTargets: { [raz]: 0 } }));
    const cards = delivery.offlineTaskCards.filter(c => c.skillDimension === "decoding_reading" && c.taskTier === "conditional");
    assert.equal(cards.length, 1);
    assert.equal(cards[0].kind, "oral");
    assert.deepEqual(cards[0].conceptIds, [ride]);
    assert.equal(cards[0].unlockAfterEvidence?.minElapsedHours, first ? 24 : undefined);
  }
  state.status = "mastered";
  state.aspectStates = { decoding: { status: "mastered", passedCount: 2, distinctQuestionIds: [], distinctWorkIds: [] } };
  const solve = () => new DefaultPlanSolver().solve(solveContext(data, { seriesTargets: { [raz]: 0, [pu]: 0, [fly]: 0 } }));
  assert.equal((await solve()).offlineTaskCards.length, 1);
  state.aspectStates.meaning = state.aspectStates.decoding;
  assert.equal((await solve()).offlineTaskCards.length, 0);
});

function makeSlot(workId: string, atomId: string, dayIndex = 1, fields: Partial<PlanSlot> = {}): PlanSlot {
  return { slotId: `slot:${atomId}`, workId, atomId, dayIndex, estimatedMinutes: 1, rationale: "Test schedule", ...fields };
}
function makeItem(atomId: string, fields: Partial<NeutralAssessmentItem> = {}): NeutralAssessmentItem {
  return { itemId: atomId, atomId, workId: u7, conceptIds: [ride], prompt: "Pick the answer.", skillDimension: "decoding_reading",
    interactionFormId: "single_choice", sourceAnchor: { assetId: `asset:${u7}` }, options, correctOptionIds: ["a"], ...fields };
}
function makeDelivery(slots: PlanSlot[] = [], items: NeutralAssessmentItem[] = []): WeeklyDeliveryBundle {
  return {
    plan: { planId: "test", curriculumId: "power_up_l1", weekLabel, generatedAt, status: "draft", slots },
    lessonBriefs: [], assessmentSet: { assessmentSetId: "test-questions", items }, offlineTaskCards: [],
  };
}

test("validator blocks every hard failure while retaining coverage warnings", async t => {
  const data = fixture(t);
  const context = solveContext(data, { focusConceptIds: [alias, custom] });
  const delivery = makeDelivery([
    makeSlot(u8, "manual-lecture", 1, { unlockAfterAtomIds: ["pu-q2"] }),
    makeSlot(u7, "pu-q2", 1, { taskTier: "reserve", unlockAfterAtomIds: ["manual-lecture"] }),
    makeSlot(u7, "pu-q2"),
    makeSlot(u7, "external-lecture", 2, { estimatedMinutes: 200 }),
    makeSlot(book, "raz-quiz1", 1, { activityKind: "quiz" }),
    makeSlot(book, "raz-read", 2),
    makeSlot(unseen, `${unseen}:clip`, 1, { activityKind: "review_clip" }),
    makeSlot("fake-work", "fake-atom", 1, { focusConceptIds: ["fake-concept"] }),
    makeSlot(u7, "conflicted"),
  ], [
    makeItem("pu-q3", { skillDimension: "written_spelling" }), makeItem("conflicted"), makeItem("unready", { workId: undefined }),
    makeItem("pu-q1", { conceptIds: [alias, custom], trapIds: ["trap:ride", "fake-trap"] }),
  ]);
  delivery.plan.weekLabel = "different";
  const result = await validateWeeklyDelivery({ ...context, delivery, snapshot: data.snapshot });
  assert.equal(result.valid, false);
  const codes = new Set(result.issues.map(issue => issue.code));
  for (const code of ["UNKNOWN_ID", "POLICY_MISMATCH", "DUPLICATE_SLOT_ID", "UNLOCK_CYCLE", "RESERVE_TIER_MIXED", "INAUTHENTIC_VERIFICATION_FORM", "PROGRESSION_ORDER_VIOLATION", "UNLOCK_ORDER_VIOLATION",
    "EXTERNAL_COMPLETED_RESCHEDULED", "CONFLICT_OR_UNREADY_ITEM", "LATERAL_UNEXPOSED_CLIP",
    "UNSCHEDULED_TARGET", "LOW_OBJECTIVE_COVERAGE"]) assert.ok(codes.has(code), code);
  const unknown = result.issues.filter(issue => issue.code === "UNKNOWN_ID").map(issue => issue.message);
  assert.ok(result.issues.some(issue => issue.code === "CONFLICT_OR_UNREADY_ITEM" && issue.slotId === "slot:conflicted"));
  for (const id of ["fake-work", "fake-atom", "fake-concept", "fake-trap"]) assert.ok(unknown.some(message => message.includes(id)));
  for (const id of [custom, alias, "trap:ride"]) assert.ok(!unknown.some(message => message.endsWith(id)), id);
  assert.ok(result.conflictDiagnosis?.some(message => message.includes("lower the target")));
});

test("validator counts distinct objective atoms across aliases and permits warning-only plans", async t => {
  const data = fixture(t);
  data.snapshot.atomProgress.find(a => a.atomId === "carry-workbook")!.status = "completed";
  const context = solveContext(data, { focusConceptIds: [ride, custom] });
  const delivery = makeDelivery([], [
    makeItem("pu-q1", { conceptIds: [alias, custom] }),
    makeItem("pu-q1", { itemId: "duplicate-question", conceptIds: [ride] }),
  ]);
  const result = await validateWeeklyDelivery({ ...context, delivery, snapshot: data.snapshot });
  assert.equal(result.valid, true);
  assert.deepEqual(result.issues.filter(issue => issue.code === "LOW_OBJECTIVE_COVERAGE").map(issue => issue.conceptId), [ride, custom]);
  assert.ok(result.issues.every(issue => issue.severity === "coverage_warning"));
  assert.ok(result.conflictDiagnosis?.length);
  const invalid = makeDelivery([makeSlot(u7, "pu-q1", 8)]);
  const boundary = await validateWeeklyDelivery({ ...context, delivery: invalid, snapshot: data.snapshot });
  assert.equal(boundary.valid, false);
  assert.equal(boundary.issues[0].code, "INVALID_DELIVERY_CONTRACT");
});

test("publish gate refuses invalid input, handles atomic failure, and locks approved publication", async t => {
  const data = fixture(t);
  const context = solveContext(data);
  const approvedProposal = await translatePolicyRequest({
    ...translateContext, standingPolicy: data.standingPolicy, patch: { carryOverUnfinished: false },
  });
  const rejected = await reviewAndPublishWeeklyPlan({
    ...context, approvedProposal, delivery: makeDelivery([makeSlot(u7, "unknown")]),
  });
  assert.equal(rejected.ok, false);
  assert.deepEqual(data.evidence.writes, []);

  const delivery = makeDelivery();
  data.evidence.failPublication = true;
  await assert.rejects(reviewAndPublishWeeklyPlan({ ...context, approvedProposal, delivery }), /Delivery write failed/);
  assert.deepEqual(await data.evidence.listPolicies(), []);
  assert.deepEqual(await data.evidence.listWeeklyDeliveries(), []);
  data.evidence.failPublication = false;

  const published = await reviewAndPublishWeeklyPlan({ ...context, approvedProposal, delivery });
  assert.equal(published.ok, true);
  assert.deepEqual(data.evidence.writes, ["publication"]);
  assert.deepEqual(await data.evidence.listPolicies(), [approvedProposal.proposedPolicy]);
  const active = await data.evidence.getActiveWeeklyDelivery();
  assert.equal(active?.plan.status, "active");
  assert.ok(active?.plan.publishedAt);
  assert.equal(delivery.plan.publishedAt, undefined);
  assert.equal(delivery.plan.status, "draft");

  const plain = await reviewAndPublishWeeklyPlan({ ...context, delivery, publishStatus: "approved" });
  assert.equal(plain.ok, true);
  assert.deepEqual(data.evidence.writes, ["publication", "delivery"]);
});

function gap(conceptId = ride): LearnerSnapshot["misconceptions"][number] {
  return { learnerId, misconceptionId: "gap", conceptId, occurrenceCount: 2, status: "active",
    patternSummary: "不能独立拼写 ride", weakSkillAspect: "written_spelling", sourceAnchors: [], lastOccurredAt: generatedAt };
}

test("seven recall channels, controlled topology, two-hop evidence and FTS-only cues", async t => {
  const data = fixture(t);
  const { graph, snapshot } = data;
  const detail = (await graph.getWorkDetail(u7))!;
  detail.work.strategyIds = ["predict"];
  const edges = ["requires", "extends", "confusable_with", "polysemy_link", "combines_with"] as const;
  const root = (await graph.getConceptNeighborhood(ride))!;
  graph.getConceptNeighborhood = async id => ({ ...root, concept: { ...root.concept, conceptId: id, displayText: id, taxonomyRuleId: "rule" },
    edges: id === ride ? [...edges.map(type => ({ fromId: type, toId: ride, type })),
      { type: "requires", fromId: ride, toId: "dependent" }] :
      id === "requires" ? [{ type: "requires", fromId: "foundation", toId: id },
        { type: "requires", fromId: id, toId: ride }] : [], appearances: [] });
  for (const id of edges.slice(1)) snapshot.mastery.push({ ...mastery("decoding_reading"), conceptId: id });
  snapshot.mastery.push(mastery("listening_comprehension", "unstable"));
  const target = (await graph.getWorkDetail(exposed))!;
  const hit = (id: string, conceptId = ride) => {
    const a = atom(exposed, id, "episode_full", 1);
    target.atoms.push(a);
    return { atom: a, appearances: [{ ...detail.appearances[0], atomId: id, conceptId }] };
  };
  const exact = hit("exact");
  const application = hit("grammar");
  const listening = hit("audio");
  const strategy = hit("strategy");
  const topology = hit("scaffold", "combines_with");
  hit("quote");
  graph.getCrossSeriesMatches = async q => q.themeTier === "primary" ? { conceptMatches: [], themeMatches: [target.work] } :
    { conceptMatches: [{ work: target.work, appearances: exact.appearances }], themeMatches: [] };
  graph.findAtoms = async q => q.taxonomyRuleIds ? [application] : q.listeningSkillIds ? [listening] :
    q.strategyIds ? [strategy] : q.conceptIds?.includes("combines_with") ? [topology] : [];
  graph.searchAtomText = async q => {
    assert.deepEqual(q.workIds, [exposed]);
    assert.ok(q.excludeIntro && q.limit === 3);
    return [{ chunkId: "chunk", atomId: "quote", workId: exposed, seriesId: peppa, text: "Let's ride!", locator: "1" }];
  };
  const run = () => recallStageEnrichment({ graph, snapshot, works: [detail], reviewDueBy: generatedAt,
    scheduledAtomIds: new Set(["external-lecture"]), getDetail: async () => target });
  const first = await run();
  assert.deepEqual(new Set(first.candidates.map(c => c.channel)), new Set(["exact", "application", "topology", "listening", "strategy", "theme", "fts"]));
  assert.equal(first.clips.length, 0);
  assert.ok(first.candidates.some(c => c.teacherCue?.includes("Let's ride!")));
  assert.deepEqual(new Set(first.notes.get(u7)?.map(n => n.edgeType)), new Set(edges));
  assert.equal(first.notes.get(u7)?.length, 5);
  for (const target of ["requires", "extends"]) {
    assert.ok(first.notes.get(u7)?.some(n => n.fromConceptId === ride && n.toConceptId === target));
  }
  assert.equal(first.discrimination.size, 0);
  snapshot.misconceptions.push(gap("requires"), gap("confusable_with"));
  const second = await run();
  assert.ok(second.notes.get(u7)?.some(n => n.toConceptId === "foundation"));
  assert.ok(second.discrimination.has("confusable_with"));
  snapshot.misconceptions.push({ ...gap(), weakSkillAspect: "听不清弱读" });
  const evidence = Object.assign(data.evidence, {
    async saveStageIntervention() {},
    async updateMisconceptionRemediation() {},
  });
  const params = { learnerId, graph, evidence, planId: "test", delivery: makeDelivery(), triggerEvent: { conceptId: ride } };
  const probe = await runMidStageDiagnosis({ ...params, mode: "rule" });
  assert.equal(probe.diagnosis?.weakSkillAspect, "listening_comprehension");
  await runMidStageDiagnosis({ ...params, mode: "llm", llm: async ({ neighbors }) => {
    assert.deepEqual(neighbors.filter(n => n.relation === "requires").map(n => n.id), ["requires", "foundation"]);
    return { action: "embed_light_probe", diagnosis: { errorNature: "not_acquired",
      knowledgeCause: "基础薄弱", weakSkillAspect: "listening_comprehension" } };
  } });
});

test("stage LLM receives target context and active gaps, and slots share no scenes", async t => {
  const data = fixture(t, { extend(pkg) {
    const index = pkg.atoms.findIndex(a => a.atomId === exposed + ":episode");
    const target = pkg.atoms[index];
    pkg.atoms[index] = { ...target, sourceAnchor: { ...target.sourceAnchor, quote: "Let's ride!" },
      sceneSummary: "At the park", listeningFocusNote: "Final consonant" };
    pkg.appearances.find(a => a.atomId === target.atomId)!.collocationTarget = "ride a bike";
  } });
  const memory = gap();
  data.snapshot.misconceptions.push(memory);
  const delivery = await new DefaultPlanSolver({ stageLlm: { async rerankAndRefine(input) {
    assert.equal("offlineTaskCards" in input, false);
    assert.deepEqual(input.activeMisconceptions, [{ conceptId: ride, weakSkillAspect: memory.weakSkillAspect, patternSummary: memory.patternSummary }]);
    if (input.phase === "score") return { orderedAtomIds: input.candidates.map(c => c.atomId!) };
    const c = input.candidates.find(c => c.atomId === exposed + ":episode")!;
    assert.deepEqual([c.quote, c.sceneSummary, c.listeningFocusNote, c.collocationTarget],
      ["Let's ride!", "At the park", "Final consonant", "ride a bike"]);
    return { orderedAtomIds: input.candidates.map(c => c.atomId!) };
  } } }).solve(solveContext(data));
  assert.ok(validateContract("weeklyDeliveryBundle", delivery).ok);
  const briefs = delivery.lessonBriefs.filter(b => b.workId === u7 && b.crossSeriesHooks?.length);
  assert.ok(briefs.length > 1);
  const scenes = briefs.flatMap(b => b.crossSeriesHooks!.map(h => [h.atomId, h.conceptId].join("/")));
  assert.equal(new Set(scenes).size, scenes.length);
});

test("stage LLM batches only above 24 and grounds global copies in supplied scenes", async () => {
  for (const count of [24, 25]) {
    const candidates = Array.from({ length: count }, (_, i) => ({
      channel: "exact" as const, score: i, conceptId: i === 5 ? custom : ride, sourceWorkId: u7, seriesId: raz, title: "Reader",
      workId: book, atomId: "scene" + i,
    }));
    const phases: string[] = [];
    const brief: WeeklyDeliveryBundle["lessonBriefs"][number] = { slotId: "s", workId: u7, atomId: "lecture",
      objectives: [], conceptIds: [ride], sourceAnchors: [] };
    const second = { ...brief, slotId: "s2", conceptIds: [custom] };
    await refineStage({ candidates, briefs: [brief, second], works: [{ workId: u7, title: "Story", discourseProfile: { kind: "story" } }] }, {
      async rerankAndRefine(input) {
        phases.push(input.phase);
        assert.equal(input.works[0].discourseProfile?.kind, "story");
        return { orderedAtomIds: ["fake", ...input.candidates.map(c => c.atomId!)],
          lessons: [{ slotId: "s", objectives: ["复述故事"] }], cues: [{ atomId: "scene0", teacherCue: "后来呢？" }] };
      },
    });
    assert.deepEqual(phases, count > 24 ? ["score", "score", "global"] : ["global"]);
    assert.deepEqual(brief.objectives, ["复述故事"]);
    assert.equal(brief.crossSeriesHooks?.length, 3);
    assert.equal(brief.crossSeriesHooks?.[0].teacherCue, "后来呢？");
    assert.equal(second.crossSeriesHooks?.[0].atomId, "scene5");
  }
});

test("conditional tasks require atom completion and both exact timestamps", t => {
  const { snapshot } = fixture(t);
  const state = mastery("decoding_reading", "learning");
  state.firstIndependentSuccessAt = "2026-12-05T00:00:00Z";
  state.aspectStates = { meaning: { firstSuccessAt: "2026-12-06T00:00:00Z", passedCount: 1, status: "learning",
    distinctQuestionIds: ["q"], distinctWorkIds: [] } };
  snapshot.mastery.push(state);
  const settings = { taskTier: "conditional" as const, unlockAfterAtomIds: ["external-lecture"],
    unlockAfterEvidence: { conceptId: ride, skillDimension: state.skillDimension, requiredAspect: "meaning", minElapsedHours: 24 } };
  const delivery = makeDelivery([makeSlot(u7, "pu-q1", 1, settings)], [makeItem("pu-q1", settings)]);
  delivery.offlineTaskCards.push({ ...settings, taskId: "card", kind: "oral", instructions: "Describe", conceptIds: [ride], sourceAnchors: [] });
  const run = (nowIso = generatedAt) => evaluateStageUnlocks({ delivery, snapshot, nowIso });
  assert.equal(run("2026-12-06T23:59:59.999Z").unlockedSlotIds.length, 0);
  assert.deepEqual(run(), { unlockedSlotIds: ["slot:pu-q1"], unlockedAssessmentItemIds: ["pu-q1"], unlockedOfflineTaskIds: ["card"] });
  snapshot.atomProgress[0].status = "in_progress";
  assert.equal(run().unlockedAssessmentItemIds.length, 0);
  for (const signal of [{ isCorrect: false }, { polarity: "confirmed_gap" }, { independence: "hinted" },
    { independence: "guided" }, { struggle: true }, { anomaly: true }]) assert.ok(shouldTriggerMidStageDiagnosis({ wrapUp: { observations: [signal] } }));
  assert.equal(shouldTriggerMidStageDiagnosis({ isCorrect: true }), false);
});

test("dispatcher coalesces pending events and serializes diagnoses per learner and concept", async t => {
  const { graph, evidence } = fixture(t);
  const delivery = makeDelivery([], [makeItem("q")]);
  delivery.plan.status = "active";
  evidence.deliveries.set("test", delivery);
  const calls: string[] = [];
  const errors: unknown[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const dispatcher = createMidStageDiagnosisDispatcher({
    getGraph: () => graph, getEvidence: () => Object.assign(evidence, { async saveStageIntervention() {} }),
    getMode: () => "llm", onError: error => errors.push(error),
    getLlm: () => async ({ triggerEvent }) => {
      if (triggerEvent.note === "fail") throw new Error("diagnosis failed");
      if (triggerEvent.note === "multi") {
        assert.equal(triggerEvent.questionId, "q");
        assert.equal(triggerEvent.atomId, "lecture");
      }
      calls.push(triggerEvent.note === "multi" ? triggerEvent.conceptId! : triggerEvent.note!);
      assert.deepEqual(triggerEvent.options, options);
      assert.deepEqual(triggerEvent.correctOptionIds, ["a"]);
      started.resolve();
      await release.promise;
      return { action: "embed_light_probe", diagnosis: { errorNature: "slip", weakSkillAspect: "oral_expression", knowledgeCause: "slip" } };
    },
  });
  const signal = { conceptIds: [ride], skillDimension: "oral_expression", questionId: "q", isCorrect: false };
  dispatcher.enqueueIfNeeded(learnerId, [signal, { ...signal, note: "first" }, { ...signal, isCorrect: true }]);
  await started.promise;
  dispatcher.enqueueIfNeeded(learnerId, signal);
  dispatcher.enqueueIfNeeded(learnerId, { ...signal, note: "latest" });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["first"]);
  release.resolve();
  await dispatcher.flush();
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, ["first", "latest"]);
  dispatcher.enqueueIfNeeded(learnerId, [
    { ...signal, conceptIds: [ride, custom], atomId: "lecture", note: "multi" },
    { ...signal, questionId: undefined, atomId: undefined },
  ]);
  await dispatcher.flush();
  assert.deepEqual(calls.slice(2).sort(), [ride, custom].sort());
  dispatcher.enqueueIfNeeded(learnerId, { ...signal, note: "fail" });
  await dispatcher.flush();
  assert.deepEqual(errors, [new Error("diagnosis failed")]);
});

test("six intervention actions, reserve whitelist, rounds, independent closure and isolated writes", async t => {
  const data = fixture(t);
  const { snapshot, graph } = data;
  snapshot.atomProgress.find(a => a.atomId === "carry-workbook")!.status = "completed";
  const memory = gap();
  snapshot.misconceptions.push(memory);
  const state = mastery("written_spelling");
  state.firstIndependentSuccessAt = "2026-12-06T00:00:00Z";
  state.repetition.lastReviewAt = "2026-12-06T23:59:59.999Z";
  state.distinctSuccessQuestionIds = ["a", "b"];
  snapshot.mastery.push(state);
  const original = structuredClone(snapshot.mastery);
  const delivery = makeDelivery([], [makeItem("pu-q1", { taskTier: "reserve" }), makeItem("unready", { taskTier: "reserve" }),
    makeItem("pu-q3", { taskTier: "conditional", unlockAfterAtomIds: ["manual-lecture"] })]);
  delivery.lessonBriefs.push({ slotId: "s", workId: u7, atomId: "lecture", conceptIds: [ride], objectives: [], sourceAnchors: [],
    lookaheadFocus: [{ conceptId: ride, upcomingWorkId: book, note: "Observe" }] });
  const writes: StageInterventionRecord[] = [];
  const cards: ParentDiagnosisCard[] = [];
  const patches: unknown[] = [];
  const evidence = Object.assign(data.evidence, {
    async saveStageIntervention(r: StageInterventionRecord) { writes.push(r); },
    async listStageInterventions() { return writes.slice(); },
    async updateMisconceptionRemediation(_id: string, _mid: string, patch: unknown) { patches.push(patch); },
    async saveParentDiagnosisCard(card: ParentDiagnosisCard) { cards.push(card); },
  });
  const params = { learnerId, graph, evidence, planId: "test", delivery, triggerEvent: { conceptId: ride, isCorrect: false }, nowIso: generatedAt };
  const run = (action: StageInterventionRecord["action"], fields: Partial<StageInterventionRecord> = {}) =>
    runMidStageDiagnosis({ ...params, mode: "llm", llm: async () => ({ action, ...fields,
      diagnosis: { errorNature: "persistent_weakness", knowledgeCause: "形近混淆", weakSkillAspect: "written_spelling" } }) });
  assert.equal((await runMidStageDiagnosis({ ...params, mode: "rule" })).action, "defer_to_lookahead");
  for (const id of ["fake", "unready", "pu-q3"]) await assert.rejects(run("activate_reserve", { activatedItemIds: [id] }), /unavailable/);
  await assert.rejects(run("embed_light_probe", { targetWorkId: unseen }), /unavailable/);
  await assert.rejects(run("embed_light_probe", { targetAtomId: "fake" }), /unavailable/);
  assert.equal((await run("activate_reserve", { activatedItemIds: ["pu-q1"] })).action, "activate_reserve");
  assert.equal((await run("embed_light_probe", { nextLessonNote: "Try again." })).action, "embed_light_probe");
  memory.triedApproaches = ["看图"];
  const early = await run("escalate_to_parent", { newApproach: "看图" });
  assert.equal(early.action, "advance_remediation_round");
  assert.ok(early.newApproach && early.newApproach !== "看图");
  assert.equal(cards.length, 0);
  memory.triedApproaches.push(early.newApproach);
  assert.equal((await run("escalate_to_parent")).action, "escalate_to_parent");
  assert.equal(cards[0].triedRounds.length, 2);
  assert.ok(validateContract("parentDiagnosisCard", cards[0]).ok);
  await assert.rejects(run("close_misconception"), /Insufficient/);
  assert.deepEqual(snapshot.mastery, original);
  state.repetition.lastReviewAt = generatedAt;
  state.distinctSuccessQuestionIds.pop();
  await assert.rejects(run("close_misconception"), /Insufficient/);
  state.distinctSuccessQuestionIds.push("b");
  assert.equal((await run("close_misconception")).action, "close_misconception");
  assert.equal(writes.length, 11);
  assert.deepEqual(writes.slice(5, 10), writes.slice(0, 5).map(r => ({ ...r, status: "applied" })));
  assert.equal(writes.at(-1)?.status, "applied");
  assert.equal(patches.length, 6);
});

test("parent decisions and direct and LLM stage focus flow through the effective policy", async t => {
  const data = fixture(t);
  data.snapshot.misconceptions.push(gap());
  for (const [request, focus] of [["准备 U7 单测", "unit_assessment_sprint"], ["单元测试", "unit_assessment_sprint"],
    ["专项补弱", "remediation_focus"], ["薄弱专项", "remediation_focus"], ["常规推进", "regular"]]) {
    const proposal = await translatePolicyRequest({ ...translateContext, standingPolicy: data.standingPolicy, request });
    assert.equal(proposal.proposedPolicy.kind, "weekly_override");
    assert.equal(effective(data.standingPolicy, proposal.proposedPolicy as WeeklyOverride).stageFocus, focus);
  }
  const proposal = await translatePolicyRequest({ ...translateContext, ...data, request: "加强复习", mode: "llm",
    llm: async () => ({ patch: { stageFocus: "remediation_focus" } }) });
  assert.equal((proposal.proposedPolicy as WeeklyOverride).stageFocus, "remediation_focus");
  const context = solveContext(data, { stageFocus: "remediation_focus" });
  const delivery = await new DefaultPlanSolver().solve(context);
  const validation = await validateWeeklyDelivery({ ...context, delivery, snapshot: data.snapshot });
  const cards = buildParentQuickReview({ delivery, validation, snapshot: data.snapshot, seriesList: await data.graph.listSeries() });
  assert.deepEqual(Object.keys(cards), ["stageChecklist", "unitCoverage", "remediationAndDiagnosis", "validationSummary"]);
  assert.ok(cards.stageChecklist.lines.some(line => line.includes("Power Up")));
  assert.ok(cards.remediationAndDiagnosis.lines[0].includes("ride"));
  assert.ok(!JSON.stringify(cards).includes(ride));
});

test("OpenAI stage and diagnosis adapters keep JSON grounded and persist only the validated action", async t => {
  const data = fixture(t);
  const { graph, evidence, snapshot } = data;
  snapshot.misconceptions.push(gap());
  const saved: StageInterventionRecord[] = [];
  const requests: string[] = [];
  const settings = { apiKey: "test", baseUrl: "https://example.invalid/v1", model: "test",
    fetchImpl: async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const format = body.response_format;
      requests.push(format.type);
      assert.ok(init?.signal);
      if (format.type === "json_schema") {
        assert.ok(format.json_schema.strict);
        assert.equal(format.json_schema.schema.additionalProperties, false);
        const context = JSON.parse(body.messages[1].content);
        assert.equal(context.triggerEvent.response, "rid");
        assert.equal(context.misconception.misconceptionId, "gap");
        assert.ok(context.lookahead.some((w: GraphWork) => w.workId === "raz-f22"));
      }
      const result = format.type === "json_schema" ? { action: "embed_light_probe", targetWorkId: null,
        targetAtomId: null, nextLessonNote: "请孩子独立拼写。", newApproach: null, activatedItemIds: [],
        rationale: null, diagnosis: { errorNature: "not_acquired", weakSkillAspect: "written_spelling", knowledgeCause: "漏写词尾" } }
        : { orderedAtomIds: [], lessons: [], cues: [] };
      return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
    } };
  const context = solveContext(data, { seriesTargets: { [pu]: 0, [fly]: 0 } });
  const delivery = await new DefaultPlanSolver({ stageLlm: createOpenAiStageLlm(settings) }).solve(context);
  const result = await runMidStageDiagnosis({ learnerId, planId: context.planId, delivery, graph,
    triggerEvent: { conceptId: ride, response: "rid" }, mode: "llm", llm: createOpenAiDiagnosticianLlm(settings),
    evidence: Object.assign(evidence, {
      async saveStageIntervention(record: StageInterventionRecord) { saved.push(record); },
      async updateMisconceptionRemediation() {},
    }) });
  assert.deepEqual(requests, ["json_object", "json_schema"]);
  assert.deepEqual(saved, [result]);
  assert.equal(result.targetWorkId, undefined);
  assert.equal(result.action, "embed_light_probe");
});

test("PU1 postVideoCheckItemIds stays inside primary tier, avoids duplicates, and sets verificationAspect", async t => {
  const data = fixture(t, { single: true, extend(pkg) {
    pkg.atoms = [
      atom(u7, "v1", "lecture_segment", 0),
      atom(u7, "v2", "lecture_segment", 1),
      { ...question(u7, "q-primary", 2), skillDimensionIds: ["decoding_reading"] },
      { ...question(u7, "q-conditional", 3), skillDimensionIds: ["decoding_reading"] },
      { ...question(u7, "q-reserve", 4), atomType: "controlled_adaptation", skillDimensionIds: ["decoding_reading"] },
      { ...question(u7, "q-reorder", 5), interactionFormId: "word_card_reorder", skillDimensionIds: ["written_spelling"] },
    ];
    pkg.appearances = pkg.atoms.map(a => ({ atomId: a.atomId, conceptId: ride, pedagogicalRole: "systematic_teach", clarity: 1, sourceAnchor: a.sourceAnchor }));
  } });
  const context = solveContext(data);
  const delivery = await new DefaultPlanSolver().solve(context);
  const checkIds = delivery.lessonBriefs.flatMap(b => b.postVideoCheckItemIds ?? []);
  assert.deepEqual(checkIds, ["q-primary"]);
  const { items } = delivery.assessmentSet;
  assert.equal(items.find(i => i.itemId === "q-reserve")?.taskTier, "reserve");
  assert.equal(items.find(i => i.itemId === "q-reorder")?.taskTier, "primary");
  const readingItem = delivery.assessmentSet.items.find(i => i.itemId === "q-primary");
  assert.equal(readingItem?.verificationAspect, "meaning");
  assert.equal(readingItem?.taskTier, "primary");
  assert.equal(readingItem?.interactionFormId, "single_choice");

  const second = delivery.lessonBriefs.find(b => b.atomId === "v2")!;
  for (const id of ["q-reserve", "q-reorder", "q-primary"]) {
    second.postVideoCheckItemIds = [id];
    const result = await validateWeeklyDelivery({ ...context, delivery, snapshot: data.snapshot });
    assert.ok(result.issues.some(i => i.code === "POST_VIDEO_CHECK_POOL_VIOLATION" && i.slotId === second.slotId), id);
  }
});
