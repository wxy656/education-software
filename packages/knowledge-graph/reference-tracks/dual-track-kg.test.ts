import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DualTrackKG, type DualTrackBundle, type MountedTrackBAnchor } from "./dual-track-kg.js";

const baseDir = dirname(fileURLToPath(import.meta.url));
const k12RulesPath = resolve(baseDir, "english/mapping_rules.json");
const k12ResourcesPath = resolve(baseDir, "english/resources.json");

describe("DualTrackKG — English K-12 dataset", () => {
  const kg = DualTrackKG.fromFiles(k12RulesPath, k12ResourcesPath);

  it("validates cleanly and exports 212 nodes and 432 edges", () => {
    assert.deepEqual(kg.validateData(), []);
    assert.equal(kg.schemaMeta.domain, "english_k12");
    assert.equal(kg.resourcesList.length, 197);
    assert.equal(kg.seriesResources.size, 38);

    const graph = kg.exportGraph();
    assert.equal(graph.meta.node_count, 212);
    assert.equal(graph.meta.edge_count, 432);
    assert.equal(graph.nodes.filter((n) => n.type === "TrackA_Anchor").length, 7);
    assert.equal(graph.nodes.filter((n) => n.type === "TrackB_Anchor").length, 8);
    assert.equal(graph.nodes.filter((n) => n.type === "Resource").length, 197);
  });

  it("matches baseline alignment for Track A and Track B alias queries", () => {
    const pu3 = kg.alignByLevel("PU", "3");
    assert.equal(pu3.query_matched?.matched_node_id, "power_up_a1");
    assert.deepEqual(pu3.mounted_anchors, ["CEFR_A1"]);
    assert.equal(pu3.next_in_series[0]?.id, "power_up_a2");
    assert.equal(pu3.same_track_peers[0]?.title, "A1 Movers");
    assert.equal(pu3.cross_track_aligned[0]?.title, "Bridge Books");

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
    assert.equal(ort8.terminal_transitions[0]?.to, "extra_middle_chapters");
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
        cefr_exact: "A2+",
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
        cefr_exact: "B1",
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
