import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DualTrackKG, type DualTrackBundle, type MountedTrackBAnchor } from "./dual-track-kg.js";

const baseDir = dirname(fileURLToPath(import.meta.url));
const k12RulesPath = resolve(baseDir, "english/mapping_rules.json");
const k12ResourcesPath = resolve(baseDir, "english/resources.json");

describe("DualTrackKG — English K-12 dataset", () => {
  const kg = DualTrackKG.fromFiles(k12RulesPath, k12ResourcesPath, resolve(baseDir, "english/works_catalog.json"));

  it("validates cleanly and exports 297 nodes and 535 edges", () => {
    assert.deepEqual(kg.validateData(), []);
    assert.equal(kg.schemaMeta.domain, "english_k12");
    assert.equal(kg.resourcesList.length, 194);
    assert.equal(kg.seriesResources.size, 39);

    const graph = kg.exportGraph();
    assert.equal(graph.meta.node_count, 297);
    assert.equal(graph.meta.edge_count, 535);
    assert.deepEqual(graph.meta.counts_by_node_type, { TrackA_Anchor: 7, TrackB_Anchor: 8, Resource: 194, Work: 88 });
    assert.deepEqual(graph.meta.counts_by_edge_type, {
      NEXT_STAGE: 13, MAPS_TO_READING: 20, BELONGS_TO: 290, NEXT_LEVEL: 155, CHILD_OF: 45, TRANSITIONS_TO: 12,
    });
    assert.ok(graph.edges.some(e => e.source === "lf_wizard_and_cat" && e.target === "lf_3" && e.type === "CHILD_OF"));
    assert.ok(graph.edges.some(e => e.source === "ip_peppa_pig" && e.type === "BELONGS_TO"));
  });

  it("queries series, children, independent works and audio metrics", () => {
    const overview = kg.query("Little Fox");
    assert.equal(overview.query_type, "series_overview");
    assert.equal(overview.nodes.length, 9);
    const level = kg.query("Little Fox", "4");
    assert.equal(level.query_type, "resource");
    assert.equal(level.source.id, "lf_4");
    assert.equal(level.children_works?.length, overview.nodes[3].children_count);
    for (const [name, parent] of [["西游记", "lf_5"], ["Wizard and Cat", "lf_3"]]) {
      const result = kg.query(name);
      assert.equal(result.query_type, "child_work");
      assert.equal(result.inherited_parent?.id, parent);
      const resource = kg.alignResource(parent);
      assert.deepEqual(result.effective_metrics, resource.source.metrics);
      assert.deepEqual(result.mounted_anchors, resource.mounted_anchors);
      assert.deepEqual(result.same_track_peers, resource.same_track_peers);
      assert.deepEqual(result.cross_track_aligned, resource.cross_track_aligned);
      assert.ok(result.sibling_works.every(w => w.work_id !== result.work.work_id));
      assert.ok(result.next_level_works.length);
    }
    for (const [name, id] of [["小猪佩奇", "ip_peppa_pig"], ["苍蝇小子", "ip_fly_guy"]]) {
      const result = kg.query(name);
      assert.equal(result.query_type, "standalone_work");
      assert.equal(result.work.work_id, id);
      assert.deepEqual(kg.query(id), result);
      assert.ok(result.same_track_peers.some(p => p.entity_type === "Resource" && p.metric_source));
      assert.ok(result.cross_track_aligned.some(p => p.entity_type === "Resource"));
    }
    const audio = kg.query("listenwise_medium");
    assert.equal(audio.query_type, "resource");
    assert.equal(audio.source.metric_source, "official_audio_lexile");
    assert.deepEqual((audio.mounted_anchors as MountedTrackBAnchor[]).map(m => [m.anchor_id, m.metric]),
      [["R5", "lexile_audio"], ["R6", "lexile_audio"]]);
  });

  it("matches baseline alignment for Track A and Track B alias queries", () => {
    const pu3 = kg.alignByLevel("PU", "3");
    assert.equal(pu3.query_matched?.matched_node_id, "power_up_a1");
    assert.deepEqual(pu3.mounted_anchors, ["CEFR_A1"]);
    assert.equal(pu3.next_in_series[0]?.id, "power_up_a2");
    assert.equal(pu3.same_track_peers[0]?.title, "A1 Movers");
    assert.ok(pu3.cross_track_aligned.some(p => p.id === "ip_fly_guy" && p.entity_type === "Work"));

    const razL = kg.alignByLevel("RAZ", "L");
    assert.equal(razL.query_matched?.matched_node_id, "raz_grade2");
    assert.deepEqual(
      (razL.mounted_anchors as MountedTrackBAnchor[]).map((m) => [m.anchor_id, m.score, m.metric]),
      [
        ["R3", 0.25, "lexile"],
        ["R4", 1, "lexile"],
      ],
    );
    assert.equal(razL.same_track_peers[0]?.weight, 0.961);
    assert.equal(razL.cross_track_aligned[0]?.title, "A2 Flyers");
    assert.equal(razL.cross_track_aligned[0]?.via_anchor, "CEFR_A2");

    const ort8 = kg.alignByLevel("牛津树", "Stage 8");
    assert.equal(ort8.query_matched?.matched_node_id, "ort_s8_9");
    assert.equal(ort8.terminal_transitions[0]?.to, "ip_wimpy_kid");
  });
});

describe("DualTrackKG — Generic abstractions (adult/business, sparsity, single-book, non-English)", () => {
  const businessBundle: DualTrackBundle = {
    schema_meta: {
      version: "2.1",
      domain: "english_business",
      subject: "english",
      track_a_standard: "CEFR",
      track_b_standard: "InputDifficultyBand",
      metric_priority: ["headwords", "lexile"],
    },
    track_a_anchors: [
      { id: "CEFR_PRE_A1", order: 0, label: "Pre-A1", code: "Pre-A1" },
      { id: "CEFR_A1", order: 1, label: "A1", code: "A1" },
      { id: "CEFR_A2", order: 2, label: "A2", code: "A2", exams: ["BEC Preliminary (Entry)"] },
      { id: "CEFR_B1", order: 3, label: "B1", code: "B1", exams: ["BEC Preliminary"] },
      { id: "CEFR_B2", order: 4, label: "B2", code: "B2", exams: ["BEC Vantage"] },
    ],
    track_b_anchors: [
      { id: "R3", order: 2, label: "R3", metrics: { headwords: [400, 800] } },
      { id: "R4", order: 3, label: "R4", metrics: { headwords: [800, 1300] } },
      { id: "R5", order: 4, label: "R5", metrics: { headwords: [1300, 2000] } },
      { id: "R6", order: 5, label: "R6", metrics: { headwords: [2000, 3800] } },
    ],
    cross_track_edges: [
      { from: "CEFR_A2", to: "R4", type: "MAPS_TO_READING", offset: 0, weight: 1.0 },
      { from: "CEFR_A2", to: "R3", type: "MAPS_TO_READING", offset: -1, weight: 0.5 },
      { from: "CEFR_A2", to: "R5", type: "MAPS_TO_READING", offset: 1, weight: 0.5 },
      { from: "CEFR_B1", to: "R5", type: "MAPS_TO_READING", offset: 0, weight: 1.0 },
      { from: "CEFR_B1", to: "R4", type: "MAPS_TO_READING", offset: -1, weight: 0.5 },
      { from: "CEFR_B1", to: "R6", type: "MAPS_TO_READING", offset: 1, weight: 0.5 },
    ],
    resources: [
      {
        id: "ml_pre_int",
        series: "Market Leader",
        title: "Market Leader Pre-Intermediate",
        track: "A",
        anchor_id: "CEFR_A2",
        tier: "plus",
        official_level: "A2+",
        category: "coursebook",
        next_id: "ml_int",
        tags: ["business", "adult"],
      },
      {
        id: "ml_int",
        series: "Market Leader",
        title: "Market Leader Intermediate",
        track: "A",
        anchor_id: "CEFR_B1",
        tier: "base",
        official_level: "B1",
        category: "coursebook",
        next_id: null,
        tags: ["business", "adult"],
      },
      {
        id: "workplace_email_guide",
        series: "Workplace Email Writing",
        title: "Workplace Email Writing",
        track: "A",
        anchor_id: "CEFR_B1",
        category: "esp_handbook",
        tags: ["business", "writing"],
      },
      {
        id: "ef_int",
        series: "English File",
        title: "English File Intermediate",
        track: "A",
        anchor_id: "CEFR_B1",
        category: "coursebook",
        tags: ["general_adult"],
      },
      {
        id: "cambridge_reader_l3",
        series: "Cambridge English Readers",
        title: "Cambridge English Readers Level 3",
        track: "B",
        category: "graded_reader",
        metrics: { headwords: [1200, 1400] },
        tags: ["adult", "fiction"],
      },
      {
        id: "bbc_work_podcast",
        series: "BBC Learning English at Work",
        title: "BBC Learning English at Work",
        track: "B",
        anchor_id: "R5",
        category: "podcast",
        tags: ["business", "audio"],
      },
    ],
  };

  it("supports headwords-only metrics, explicit Track B anchors, local sparsity, and single-book series", () => {
    const kg = new DualTrackKG(businessBundle);
    assert.deepEqual(kg.validateData(), []);

    // Single-book series lookup without level argument and no NEXT_LEVEL edge
    const emailAligned = kg.alignByLevel("Workplace Email Writing");
    assert.equal(emailAligned.source.id, "workplace_email_guide");
    assert.deepEqual(emailAligned.next_in_series, []);

    // Explicit next_id chain
    const mlPre = kg.alignResource("ml_pre_int");
    assert.deepEqual(mlPre.next_in_series.map((x) => x.id), ["ml_int"]);

    // Headwords dynamic mounting (no lexile / atos needed)
    const readerAligned = kg.alignResource("cambridge_reader_l3");
    assert.ok((readerAligned.mounted_anchors as MountedTrackBAnchor[]).some((m) => m.anchor_id === "R4" && m.metric === "headwords"));
    assert.ok((readerAligned.mounted_anchors as MountedTrackBAnchor[]).some((m) => m.anchor_id === "R5" && m.metric === "headwords"));

    // Explicit anchor_id Track B peer matches headwords-mounted Track B peer on shared anchor R5
    const podcastAligned = kg.alignResource("bbc_work_podcast");
    assert.ok(podcastAligned.same_track_peers.some((p) => p.id === "cambridge_reader_l3" && p.offset === 0));
    assert.ok(podcastAligned.cross_track_aligned.some((a) => a.id === "ml_int" && a.offset === 0));

    // Tag filtering restricts aligned peers cleanly
    const businessOnly = kg.alignResource("ml_int", { tags: ["business"] });
    assert.deepEqual(
      businessOnly.same_track_peers.map((p) => p.id),
      ["workplace_email_guide"],
    );
    assert.deepEqual(
      businessOnly.cross_track_aligned.map((a) => a.id),
      ["bbc_work_podcast"],
    );
  });

  it("supports optional works, aliased metrics, filters and transitions in a business bundle", () => {
    const kg = new DualTrackKG({
      ...businessBundle,
      schema_meta: { ...businessBundle.schema_meta, metric_priority: ["spoken", "headwords"], metric_aliases: { spoken: "headwords" } },
      works: [
        { work_id: "talk", title: "Talk", parent_id: null, media_type: "audio", tags: ["speech"],
          metrics: { spoken: [1200, 1400], headwords: [2000, 3000] } },
        { work_id: "episode", title: "Episode", parent_id: "bbc_work_podcast", media_type: "audio" },
      ],
      terminal_transitions: [{ from: "bbc_work_podcast", to: "talk" }, { from: "talk", to: "episode" }],
    });
    assert.deepEqual(kg.validateData(), []);
    const talk = kg.alignWork("talk");
    assert.deepEqual(talk.mounted_anchors.map(m => m.metric), ["spoken", "spoken"]);
    assert.equal(talk.terminal_transitions[0].to, "episode");
    assert.equal(kg.alignWork("episode").terminal_transitions[0].to, "talk");
    assert.equal(talk.same_track_peers.find(p => p.id === "cambridge_reader_l3")?.weight, 1);
    assert.deepEqual(kg.alignResource("cambridge_reader_l3", { tags: ["speech"] }).same_track_peers.map(p => [p.id, p.weight]), [["talk", 1]]);
  });

  it("works for non-English progression anchors (e.g., JLPT N5-N4) without code changes", () => {
    const jlptBundle: DualTrackBundle = {
      schema_meta: {
        domain: "japanese_jlpt",
        subject: "japanese",
        track_a_standard: "JLPT",
        track_b_standard: "TadokuBand",
      },
      track_a_anchors: [
        { id: "JLPT_N5", order: 0, label: "N5", exams: ["JLPT N5"] },
        { id: "JLPT_N4", order: 1, label: "N4", exams: ["JLPT N4"] },
      ],
      track_b_anchors: [
        { id: "T0", order: 0, label: "Tadoku Level 0" },
        { id: "T1", order: 1, label: "Tadoku Level 1" },
      ],
      cross_track_primary_map: {
        JLPT_N5: ["T0"],
        JLPT_N4: ["T1"],
      },
      resources: [
        { id: "minna_1", series: "Minna no Nihongo", track: "A", anchor_id: "JLPT_N5", category: "coursebook", next_id: "minna_2" },
        { id: "minna_2", series: "Minna no Nihongo", track: "A", anchor_id: "JLPT_N4", category: "coursebook" },
        { id: "tadoku_lv0", series: "Tadoku Free Books", track: "B", anchor_id: "T0", category: "graded_reader" },
      ],
    };

    const kg = new DualTrackKG(jlptBundle);
    assert.deepEqual(kg.validateData(), []);
    const res = kg.alignResource("minna_1");
    assert.equal(res.cross_track_aligned[0]?.id, "tadoku_lv0");
    assert.equal(res.cross_track_aligned[0]?.offset, 0);
    assert.equal(kg.works.size, 0);
    const extended = new DualTrackKG({ ...jlptBundle, works: [
      { work_id: "story", title: "物語", parent_id: null, media_type: "book", anchor_ids: ["T1"] },
    ] });
    assert.deepEqual(extended.validateData(), []);
    assert.deepEqual(extended.alignWork("story").mounted_anchors, [{ anchor_id: "T1", score: 1 }]);
  });

  it("rejects ID collisions, invalid parents, invalid mounts and dangling transitions", () => {
    const base = { title: "Work", media_type: "audio" };
    const errors = new DualTrackKG({
      ...businessBundle,
      works: [
        { ...base, work_id: "ml_int", parent_id: "bbc_work_podcast" },
        { ...base, work_id: "R4", parent_id: "bbc_work_podcast" },
        { ...base, work_id: "wrong_track", parent_id: "ml_int" },
        { ...base, work_id: "orphan", parent_id: "missing" },
        { ...base, work_id: "unmounted", parent_id: null },
        { ...base, work_id: "bad_anchor", parent_id: null, anchor_id: "R0" },
        { ...base, work_id: "bad_metric", parent_id: null, metrics: { headwords: [1000, 10] } },
      ],
      terminal_transitions: [{ from: "unknown_from", to: "unknown_to" }],
    }).validateData();
    for (const id of ["ml_int", "R4", "wrong_track", "orphan", "unmounted", "bad_anchor", "bad_metric", "unknown_from", "unknown_to"]) {
      assert.ok(errors.some(error => error.includes(id)), id);
    }
    assert.equal(errors.length, 9);
  });

  it("reports validation errors for invalid metric intervals and broken next_id links", () => {
    const broken: DualTrackBundle = {
      schema_meta: { domain: "test", track_a_standard: "CEFR", track_b_standard: "Band" },
      track_a_anchors: [{ id: "CEFR_A1", order: 0, label: "A1" }],
      track_b_anchors: [{ id: "R1", order: 0, metrics: { headwords: [500, 100] } }],
      resources: [
        { id: "a1", series: "S1", track: "A", anchor_id: "CEFR_A1", category: "coursebook", next_id: "missing_id" },
        { id: "b1", series: "S2", track: "B", category: "graded_reader" },
      ],
    };
    const errs = new DualTrackKG(broken).validateData();
    assert.equal(errs.length, 3);
  });
});
