import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  validateContract, type EvidenceProtocolClient, type GraphSeries, type GraphWork, type KnowledgeGraphPackage,
  type LearnerSnapshot, type LearnerSnapshotQuery, type LearningAtom, type NeutralAssessmentItem, type PlanSlot,
  type StandingPolicy, type WeeklyDeliveryBundle, type WeeklyOverride,
} from "@education-software/contracts";
import {
  DEFAULT_ENGLISH_TAXONOMIES, SqliteKnowledgeGraphClient, writeKnowledgeGraphSqlite,
} from "@education-software/knowledge-graph";
import {
  DEFAULT_PU1_CURRICULUM_PROFILE, DefaultPlanSolver, computePolicyDiff, createOpenAiPlanReranker, createOpenAiPolicyLlm, deriveConceptTiers,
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
    policyId: "family", kind: "standing", curriculumId: "power_up_l1", weekdayMinutes: 10, weekendMinutes: 20,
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
    weekdayMinutes: 0, carryOverUnfinished: false, seriesTargets: { [raz]: 0 }, focusConceptIds: [custom],
  });
  assert.equal(policy.weekdayMinutes, 0);
  assert.equal(policy.carryOverUnfinished, false);
  assert.deepEqual(policy.seriesTargets, { [pu]: 2, [raz]: 0, [fly]: 1 });
  assert.deepEqual(policy.focusConceptIds, [custom]);
  policy.skillWeights.decoding_reading = 0;
  policy.seriesTargets[pu] = 0;
  assert.deepEqual(standingPolicy, original);
  assert.equal(effective(standingPolicy, { weekLabel: "old", weekdayMinutes: 0 }).weekdayMinutes, 10);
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
    request: "以后每周工作日 12 分钟，周末 25 分钟，听力权重 3，RAZ 每周 2 本，不结转",
  });
  assert.equal(direct.mode, "direct");
  assert.deepEqual(direct.proposedPolicy, {
    ...standingPolicy, weekdayMinutes: 12, weekendMinutes: 25, carryOverUnfinished: false,
    skillWeights: { decoding_reading: 1, listening_comprehension: 3 }, seriesTargets: { [pu]: 2, [raz]: 2, [fly]: 1 },
  });
  assert.ok(direct.diff.some(entry => entry.path === "weekdayMinutes" && entry.before === 10 && entry.after === 12));
  const weekly = await translatePolicyRequest({
    ...translateContext, standingPolicy, graph, evidence,
    request: "This week weekdays 6 minutes, focus on ride and skateboarding, skip raz-f22, notes: school trip",
  });
  assert.equal(weekly.proposedPolicy.kind, "weekly_override");
  assert.equal(weekly.proposedPolicy.weekdayMinutes, 6);
  assert.deepEqual(new Set(weekly.proposedPolicy.focusConceptIds), new Set([ride, custom]));
  assert.deepEqual(weekly.proposedPolicy.excludedWorkIds, ["raz-f22"]);
  assert.equal(weekly.proposedPolicy.notes, "school trip");
  const patch = await translatePolicyRequest({
    ...translateContext, standingPolicy, graph, evidence, kind: "weekly_override",
    weeklyOverride: weekly.proposedPolicy, patch: { focusThemeIds: [theme], focusConceptIds: [], carryOverUnfinished: true },
  });
  assert.ok(patch.diff.some(entry => entry.path === "focusConceptIds" && Array.isArray(entry.after) && !entry.after.length));
  assert.equal(standingPolicy.weekdayMinutes, 10);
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
          weekdayMinutes: 9, focusConceptIds: [alias, custom, "custom:fake"],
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
      return Response.json({ choices: [{ message: { content: '{"patch":{"weekdayMinutes":5}}' } }] });
    },
  });
  const { standingPolicy } = { standingPolicy: {
    kind: "standing", policyId: "family", curriculumId: "power_up_l1", weekdayMinutes: 10,
    weekendMinutes: 20, carryOverUnfinished: true, seriesTargets: {}, skillWeights: {},
  } satisfies StandingPolicy };
  assert.deepEqual(await llm({
    request: "weekdays 5 minutes", weekLabel, standingPolicy, signal: controller.signal,
    groundedEntities: [{ kind: "concept", id: custom, label: "skateboarding" }],
  }), { patch: { weekdayMinutes: 5 } });
});

test("OpenAI plan reranker sends candidate IDs and filters the returned ranking", async () => {
  const { signal } = new AbortController();
  const rerank = createOpenAiPlanReranker({ baseUrl: "https://models.example/v1/", apiKey: "test", model: "model",
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://models.example/v1/chat/completions");
      assert.equal(init?.method, "POST");
      assert.equal(init?.signal, signal);
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, "model");
      assert.deepEqual(body.response_format, { type: "json_object" });
      assert.deepEqual(JSON.parse(body.messages[1].content), { candidateAtomIds: ["first", "second"], conceptIds: [ride] });
      return Response.json({ choices: [{ message: { content: '{"orderedAtomIds":["second","invented","first","second"]}' } }] });
    },
  });
  assert.deepEqual(await rerank({ candidateAtomIds: ["first", "second"], conceptIds: [ride], signal }), ["second", "first"]);
});

test("multi-series solver preserves backbone, carryover, exposure, quiz and chapter unlocks", async t => {
  const data = fixture(t);
  const context = solveContext(data, { focusConceptIds: [ride, custom] });
  const delivery = await new DefaultPlanSolver({
    rerankCandidates: async ({ candidateAtomIds, signal }) => {
      assert.deepEqual(candidateAtomIds, [`${exposed}:clip`]);
      assert.equal(signal.aborted, false);
      return [`${unseen}:clip`, ...candidateAtomIds];
    },
  }).solve(context);
  const { slots } = delivery.plan;
  const at = (atomId: string) => slots.findIndex(slot => slot.atomId === atomId);
  assert.equal(data.evidence.lastQuery?.reviewDueBy, "2026-12-13T00:00:00.000Z");
  assert.equal(at("external-lecture"), -1);
  assert.equal(slots[0].atomId, "carry-workbook");
  assert.equal(slots[0].isCarryover, true);
  assert.equal(slots[0].estimatedMinutes, 2);
  assert.deepEqual(slots[0].playback, { startMs: 180_000, endMs: 300_000 });
  for (const id of ["feedback", "pu-q1", "pu-unit-test"]) assert.ok(at(id) > 0, id);
  assert.ok(at("raz-read") >= 0 && at("raz-read") < at("raz-quiz1"));
  assert.ok(at("chapter-read") >= 0 && at("chapter-read") < at("chapter-qa"));
  assert.ok(at("chapter-read") < at("chapter-retell"));
  assert.deepEqual(slots.filter(slot => slot.activityKind === "review_clip").map(slot => slot.workId), [exposed]);
  assert.ok(delivery.lessonBriefs.find(brief => brief.atomId === "manual-lecture")?.guideMode === "page_or_chapter_manual");
  assert.ok(delivery.lessonBriefs.find(brief => brief.atomId === `${exposed}:clip`)?.guideMode === "timed_asr");
  assert.ok(delivery.lessonBriefs.find(brief => brief.atomId === "carry-workbook")?.crossSeriesHooks?.some(hook => hook.workId === exposed));
  const { items } = delivery.assessmentSet;
  assert.ok(items.length > 20);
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
  assert.ok((second.scheduledAfterDay ?? 1) >= (first.scheduledAfterDay ?? 1) + 1);
  assert.ok(delivery.offlineTaskCards.some(card => card.kind === "paper" && card.slotId === slots[at("paper-workbook")].slotId));
  assert.ok(delivery.offlineTaskCards.some(card => card.kind === "oral" && card.slotId === slots[at("chapter-retell")].slotId));
  assert.ok(delivery.offlineTaskCards.some(card => card.conceptIds.includes(custom)));
  assert.equal(validateContract("weeklyDeliveryBundle", delivery).ok, true);
  const result = await validateWeeklyDelivery({ ...context, delivery, snapshot: data.snapshot });
  assert.equal(result.valid, true, JSON.stringify(result));
  assert.deepEqual(result.issues.map(issue => issue.code), ["LOW_OBJECTIVE_COVERAGE"]);
});

test("lesson briefs carry story continuity alongside cross-series hooks", async t => {
  const data = fixture(t);
  const { lessonBriefs } = await new DefaultPlanSolver().solve(solveContext(data));
  const brief = lessonBriefs.find(brief => brief.atomId === "manual-lecture");
  assert.ok(brief);
  assert.ok(brief.crossSeriesHooks?.some(hook => hook.workId === book));
  assert.deepEqual(brief.storyContinuity, { prevWorkId: u7, prevTitle: u7, recapCue: "Recall the farm." });
});

test("solver batch hydrates labels and unique traps for briefs and assessments", async t => {
  const pedal = "en:lexeme:pedal";
  const data = fixture(t, { extend: pkg => {
    pkg.concepts.push({ conceptId: pedal, language: "en", subtype: "lexeme", prototype: "pedal" });
    for (const atomId of ["manual-lecture", "u8-practice"]) {
      pkg.appearances.push({ conceptId: pedal, atomId, clarity: 1, pedagogicalRole: "systematic_teach",
        sourceAnchor: { assetId: `asset:${u8}` } });
    }
    pkg.traps.push({ trapId: "trap:unit", conceptIds: [ride, pedal], description: "Confuses ride and pedal.",
      evidenceAnchors: [{ assetId: `asset:${u8}` }] });
  } });
  const fetchNeighborhood = data.graph.getConceptNeighborhood.bind(data.graph);
  const requested: string[] = [];
  data.graph.getConceptNeighborhood = id => {
    requested.push(id);
    return fetchNeighborhood(id);
  };
  const context = solveContext(data, { focusConceptIds: [alias, custom] });
  const delivery = await new DefaultPlanSolver().solve(context);
  const brief = delivery.lessonBriefs.find(brief => brief.atomId === "manual-lecture");
  assert.deepEqual(brief?.trapIds, ["trap:unit", "trap:ride"]);
  assert.deepEqual(new Set(brief?.objectives), new Set(["Use “ride” independently", "Use “pedal” independently"]));
  const item = delivery.assessmentSet.items.find(item => item.atomId === "u8-practice");
  assert.deepEqual(new Set(item?.trapIds), new Set(["trap:unit", "trap:ride"]));
  assert.equal(item?.trapIds?.length, 2);
  assert.deepEqual(requested.toSorted(), [pedal, ride]);
  assert.equal((await validateWeeklyDelivery({ ...context, delivery, snapshot: data.snapshot })).valid, true);
});

test("supplemental chapters, books, episodes and clips spread across the week", async t => {
  const data = fixture(t, { extend: pkg => {
    for (const chapter of [2, 3]) {
      const pdfPage = chapter * 3;
      const sourceAnchor = { assetId: `asset:${flyBook}`, pdfPage, endPdfPage: pdfPage + 2 };
      pkg.atoms.push(
        atom(flyBook, `chapter-${chapter}-read`, "chapter_reading", chapter * 3, { sourceAnchor }),
        atom(flyBook, `chapter-${chapter}-qa`, "chapter_qa", chapter * 3 + 1, { sourceAnchor }),
        atom(flyBook, `chapter-${chapter}-retell`, "retell_scaffold", chapter * 3 + 2, { sourceAnchor }),
      );
    }
    for (const i of [2, 3, 4]) {
      const clip = { ...pkg.atoms.find(atom => atom.atomId === `${exposed}:clip`)!, atomId: `${exposed}:clip${i}`, order: i };
      pkg.atoms.push(clip);
      pkg.appearances.push({ atomId: clip.atomId, conceptId: ride, clarity: 1,
        pedagogicalRole: "clear_authentic_context", sourceAnchor: clip.sourceAnchor });
    }
  } });
  const context = solveContext(data, { seriesTargets: { [raz]: 2, [peppa]: 2 } });
  const delivery = await new DefaultPlanSolver().solve(context);
  const { slots } = delivery.plan;
  const day = (id: string) => slots.find(slot => slot.atomId === id)!.dayIndex;
  assert.ok(day("chapter-read") < day("chapter-2-read") && day("chapter-2-read") < day("chapter-3-read"));
  assert.ok(day("raz-read") < day("next-raz-read"));
  assert.ok(day(`${exposed}:episode`) < day(`${unseen}:episode`));
  for (const chapter of ["chapter", "chapter-2", "chapter-3"]) {
    for (const followUp of ["qa", "retell"]) {
      assert.ok([day(`${chapter}-read`), day(`${chapter}-read`) + 1].includes(day(`${chapter}-${followUp}`)));
    }
  }
  assert.ok(day("raz-quiz1") <= day("raz-read") + 1);
  assert.equal(new Set(slots.filter(slot => slot.activityKind === "review_clip").map(slot => slot.dayIndex)).size, 4);
  const result = await validateWeeklyDelivery({ ...context, delivery, snapshot: data.snapshot });
  assert.deepEqual(result.issues, []);
});

test("under-covered concepts are grouped into readable verification cards by work and kind", async t => {
  const words = Array.from({ length: 200 }, (_, i) => ({
    conceptId: `en:lexeme:word_${i}`, language: "en", subtype: "lexeme" as const, prototype: `word ${i}`,
    ...(i === 199 && { displayText: "last word" }),
  }));
  const data = fixture(t, { extend: pkg => {
    pkg.concepts.push(...words);
    pkg.appearances.push(...words.map(({ conceptId }, i) => ({
      conceptId, atomId: i >= 197 ? "manual-lecture" : "external-lecture", clarity: 1,
      pedagogicalRole: "systematic_teach" as const, sourceAnchor: { assetId: `asset:${i >= 197 ? u8 : u7}` },
    })));
  } });
  const weak = words[197].conceptId;
  const focus = words[199].conceptId;
  data.snapshot.misconceptions.push({ learnerId, conceptId: weak, misconceptionId: "mis:word", patternSummary: "Mixes up the word",
    occurrenceCount: 4, lastOccurredAt: generatedAt, sourceAnchors: [] });
  const context = solveContext(data, { focusConceptIds: [focus, custom, ride] });
  const { offlineTaskCards } = await new DefaultPlanSolver().solve(context);
  const grouped = offlineTaskCards.filter(card => !card.slotId);
  assert.ok(offlineTaskCards.some(card => card.slotId && card.instructions === "Write a new sentence by hand."));
  assert.ok(grouped.length < 10);
  assert.deepEqual(grouped[0].conceptIds.slice(0, 2), [focus, weak]);
  assert.match(grouped[0].instructions, /last word, word 197/);
  assert.ok(grouped.every(card => card.conceptIds.length <= 6 && !card.instructions.includes("en:lexeme:")));
  assert.ok(grouped.some(card => card.conceptIds.length === 6 && card.sourceAnchors.every(a => a.assetId === `asset:${u7}`)));
  assert.ok(grouped.every(card => card.sourceAnchors.length <= 1 && !card.conceptIds.includes(ride)));
  const singleton = grouped.find(card => card.conceptIds.includes(custom));
  assert.ok(singleton);
  assert.deepEqual(singleton.conceptIds, [custom]);
  assert.match(singleton.instructions, /skateboarding/);
});

test("single-series solver resumes a cursor and splits video without unlocking practice early", async t => {
  const data = fixture(t, { single: true, longLectureMs: 23 * 60_000 });
  data.snapshot.seriesCursors.push({ learnerId, seriesId: pu, nextWorkId: u8, updatedAt: generatedAt });
  const context = solveContext(data, { weekdayMinutes: 5, weekendMinutes: 10, seriesTargets: { [pu]: 1 }, carryOverUnfinished: false });
  const delivery = await new DefaultPlanSolver().solve(context);
  assert.ok(delivery.plan.slots.every(slot => slot.workId === u8));
  const parts = delivery.plan.slots.filter(slot => slot.atomId === "manual-lecture");
  assert.deepEqual(parts.map(slot => slot.dayIndex), [1, 2, 3, 4, 5]);
  assert.equal(parts[0].playback?.startMs, 0);
  assert.equal(parts.at(-1)?.playback?.endMs, 23 * 60_000);
  assert.ok(delivery.plan.slots.findIndex(slot => slot.atomId === "u8-practice") > delivery.plan.slots.indexOf(parts.at(-1)!));
  const brief = delivery.lessonBriefs.find(entry => entry.workId === u8);
  assert.equal(brief?.storyContinuity?.prevWorkId, u7);
  assert.equal(brief?.crossSeriesHooks, undefined);
  const valid = await validateWeeklyDelivery({ ...context, delivery, snapshot: data.snapshot });
  assert.equal(valid.valid, true, JSON.stringify(valid));
  const early = structuredClone(delivery);
  early.plan.slots.find(slot => slot.atomId === "u8-practice")!.dayIndex = 1;
  const blocked = await validateWeeklyDelivery({ ...context, delivery: early, snapshot: data.snapshot });
  assert.ok(blocked.issues.some(issue => issue.code === "UNLOCK_ORDER_VIOLATION"));

  const weekend = await new DefaultPlanSolver().solve({
    ...context, effectivePolicy: { ...context.effectivePolicy, weekendMinutes: 25 },
  });
  assert.deepEqual(weekend.plan.slots.filter(slot => slot.atomId === "manual-lecture").map(slot => slot.dayIndex), [6]);
  const unsplit = await new DefaultPlanSolver({ splitLongVideos: false }).solve(context);
  assert.deepEqual(unsplit.plan.slots, []);
  const excluded = await new DefaultPlanSolver().solve(solveContext(data, {
    excludedWorkIds: [u7], seriesTargets: { [pu]: 1 },
  }));
  assert.ok(excluded.plan.slots.every(slot => slot.workId === u8));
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

test("validator blocks every hard failure and locates unsatisfied budgets and targets", async t => {
  const data = fixture(t);
  const context = solveContext(data, { focusConceptIds: [alias, custom] });
  const delivery = makeDelivery([
    makeSlot(u8, "manual-lecture"),
    makeSlot(u7, "external-lecture", 2, { estimatedMinutes: 200 }),
    makeSlot(book, "raz-quiz1", 1, { activityKind: "quiz" }),
    makeSlot(book, "raz-read", 2),
    makeSlot(unseen, `${unseen}:clip`, 1, { activityKind: "review_clip" }),
    makeSlot("fake-work", "fake-atom", 1, { focusConceptIds: ["fake-concept"] }),
    makeSlot(u7, "conflicted"),
  ], [
    makeItem("conflicted"), makeItem("unready", { workId: undefined }),
    makeItem("pu-q1", { conceptIds: [alias, custom], trapIds: ["trap:ride", "fake-trap"] }),
  ]);
  const result = await validateWeeklyDelivery({ ...context, delivery, snapshot: data.snapshot });
  assert.equal(result.valid, false);
  const codes = new Set(result.issues.map(issue => issue.code));
  for (const code of ["UNKNOWN_ID", "DURATION_BUDGET_EXCEEDED", "PROGRESSION_ORDER_VIOLATION", "UNLOCK_ORDER_VIOLATION",
    "EXTERNAL_COMPLETED_RESCHEDULED", "CONFLICT_OR_UNREADY_ITEM", "LATERAL_UNEXPOSED_CLIP",
    "UNSCHEDULED_TARGET", "LOW_OBJECTIVE_COVERAGE"]) assert.ok(codes.has(code), code);
  const unknown = result.issues.filter(issue => issue.code === "UNKNOWN_ID").map(issue => issue.message);
  assert.ok(result.issues.some(issue => issue.code === "CONFLICT_OR_UNREADY_ITEM" && issue.slotId === "slot:conflicted"));
  for (const id of ["fake-work", "fake-atom", "fake-concept", "fake-trap"]) assert.ok(unknown.some(message => message.includes(id)));
  for (const id of [custom, alias, "trap:ride"]) assert.ok(!unknown.some(message => message.endsWith(id)), id);
  assert.ok(result.conflictDiagnosis?.some(message => message.includes("Day 2") && message.includes("increase")));
  assert.ok(result.conflictDiagnosis?.some(message => message.includes("lower the target")));
});

test("validator counts distinct objective atoms across aliases and permits warning-only plans", async t => {
  const data = fixture(t);
  const context = solveContext(data, { focusConceptIds: [ride, custom], weekdayMinutes: 0, weekendMinutes: 0 });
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
