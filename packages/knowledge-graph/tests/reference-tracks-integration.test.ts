import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import {
  assembleKnowledgeGraphPackage, DEFAULT_ENGLISH_TAXONOMIES, type DualTrackBundle,
  matchSeriesToReferenceTrack, ReferenceTrackRegistry, SqliteKnowledgeGraphClient,
  writeKnowledgeGraphSqlite, writeReferenceTrackAlignments,
} from "../src/index.js";

const business: DualTrackBundle = {
  schema_meta: {
    domain: "english_business", subject: "english", track_a_standard: "Business", track_b_standard: "Workplace",
  },
  series_aliases: { "Market Leader": ["ML"] },
  track_a_anchors: [{ id: "a", order: 1, label: "Intermediate" }],
  track_b_anchors: [{ id: "b", order: 1 }],
  cross_track_primary_map: { a: ["b"] },
  resources: [
    { id: "ml", series: "Market Leader", levels: ["Intermediate"], track: "A", category: "course", anchor_id: "a" },
    { id: "calls", series: "Calls", track: "B", category: "audio", anchor_id: "b", tags: ["phone"] },
    { id: "emails", series: "Emails", track: "B", category: "writing", anchor_id: "b", tags: ["mail"] },
  ],
};

const japanese: DualTrackBundle = {
  schema_meta: {
    domain: "japanese_jlpt", subject: "japanese", track_a_standard: "JLPT", track_b_standard: "読解",
  },
  track_a_anchors: [{ id: "n5", order: 1, label: "N5" }],
  track_b_anchors: [],
  resources: [
    { id: "jp5", series: "日本語", levels: ["N5"], track: "A", category: "course", anchor_id: "n5" },
  ],
};

function temporaryDirectory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "reference-tracks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const pu = { seriesId: "series:pu1", subjectId: "english", title: "Power Up 1" };
const jp = { seriesId: "series:jp5", subjectId: "japanese", title: "日本語 N5" };

test("discovers built-in and nested external bundles by domain and subject", t => {
  const dir = temporaryDirectory(t);
  mkdirSync(join(dir, "ja"));
  const businessPath = join(dir, "business.bundle.json");
  const japanesePath = join(dir, "ja", "bundle.json");
  writeFileSync(businessPath, JSON.stringify(business));
  writeFileSync(japanesePath, JSON.stringify(japanese));
  const registry = new ReferenceTrackRegistry().discover([dir]);
  assert.deepEqual(registry.listDomains(), ["english_business", "english_k12", "japanese_jlpt"]);
  assert.deepEqual(registry.listBySubject("english").map(x => x.domain).sort(), ["english_business", "english_k12"]);
  const builtIn = registry.getByDomain("english_k12")!;
  assert.equal(builtIn.sourceFiles.length, 3);
  const { meta } = builtIn.kg.exportGraph();
  assert.deepEqual([meta.node_count, meta.edge_count], [297, 535]);
  const work = registry.getByDomain("english_business")!;
  assert.deepEqual(work.sourceFiles, [businessPath]);
  const result = matchSeriesToReferenceTrack({
    ...pu, seriesId: "series:ml", title: "Course", familyTitle: "ML", levelLabel: "Intermediate",
  }, work.kg, { filter: { tags: ["phone"] } })!;
  assert.equal(result.referenceNodeId, "ml");
  assert.deepEqual(result.crossTrackAligned.map(x => x.id), ["calls"]);
  const [ja] = registry.listBySubject("japanese");
  assert.deepEqual(ja.sourceFiles, [japanesePath]);
  assert.equal(matchSeriesToReferenceTrack(jp, ja.kg)?.referenceNodeId, "jp5");
});

test("matches titles, compact series IDs, unique level names and explicit overrides", () => {
  const { kg } = new ReferenceTrackRegistry().discover().getByDomain("english_k12")!;
  for (const [title, seriesId, expected] of [
    ["Power Up 1", "series:pu1", "power_up_pre_a1"],
    ["Reading A–Z · Level F", "series:raz_f", "raz_grade1_early"],
    ["PU 2", "series:pu2", "power_up_a1"],
    ["PU 3", "series:pu3", "power_up_a1"],
    ["RAZ G", "series:raz_g", "raz_grade1_early"],
    ["RAZ H", "series:raz_h", "raz_grade1_late"],
    ["RAZ I", "series:raz_i", "raz_grade1_late"],
    ["RAZ J", "series:raz_j", "raz_grade1_late"],
    ["RAZ K", "series:raz_k", "raz_grade2"],
    ["巫师和猫", "series:wizard_cat", "lf_wizard_and_cat"],
    ["Fly Guy", "series:flyguy", "ip_fly_guy"],
  ]) {
    assert.equal(matchSeriesToReferenceTrack({ ...pu, title, seriesId: "series:unknown" }, kg)?.referenceNodeId, expected);
    assert.equal(matchSeriesToReferenceTrack({ ...pu, title: "Unknown", seriesId }, kg)?.referenceNodeId, expected);
  }
  for (let i = 1; i <= 5; i++) {
    const match = matchSeriesToReferenceTrack({ ...pu, title: "Unknown", seriesId: "series:peppa_s" + i, genre: "authentic_video" }, kg);
    assert.equal(match?.referenceNodeId, "ip_peppa_pig");
    assert.equal(match.entityType, "Work");
    assert.equal(match.matchSource, "rule");
  }
  for (const title of ["小猪佩奇", "Peppa Pig · Season 1", "Peppa Pig Season 4 (English)"]) {
    const match = matchSeriesToReferenceTrack({ ...pu, title, seriesId: "series:unknown", genre: "authentic_video" }, kg);
    assert.equal(match?.referenceNodeId, "ip_peppa_pig");
    assert.equal(match.matchSource, "rule");
  }
  assert.equal(matchSeriesToReferenceTrack({ ...pu, title: "Unknown", seriesId: "series:unknown" }, kg), null);
  assert.equal(matchSeriesToReferenceTrack({ ...pu, title: "Puzzles", seriesId: "series:puzzles", levelLabel: "1" }, kg), null);
  const override = { series: "RAZ", level: "F" };
  assert.equal(matchSeriesToReferenceTrack(pu, kg, { override })?.referenceNodeId, "raz_grade1_early");
  const locked = matchSeriesToReferenceTrack(pu, kg, { override: { ...override, nodeId: "ip_fly_guy" } })!;
  assert.equal(locked.referenceNodeId, "ip_fly_guy");
  assert.equal(locked.manualLocked, true);
});

test("persists objective and modality-adjusted anchors for a matched work", t => {
  const { kg } = new ReferenceTrackRegistry().discover().getByDomain("english_k12")!;
  const match = matchSeriesToReferenceTrack({ ...pu, title: "小猪佩奇", seriesId: "series:peppa_s1" }, kg)!;
  assert.equal(match.modality, "audiovisual");
  assert.equal(match.modalityShift, 100);
  assert.deepEqual(match.alignedMetrics, { lexile: [150, 350], atos: [1.2, 2.2] });
  assert.deepEqual(match.alignedAnchors, [{ anchor_id: "R2", score: 0.95, metric: "lexile" }]);
  assert.deepEqual(match.mountedAnchors, kg.resourceToTrackB.get("ip_peppa_pig"));
  const pkg = assembleKnowledgeGraphPackage({ taxonomies: DEFAULT_ENGLISH_TAXONOMIES, seriesGraphs: [] });
  const client = new SqliteKnowledgeGraphClient(writeKnowledgeGraphSqlite(":memory:", pkg, [match]));
  t.after(() => client.close());
  const [stored] = client.getSeriesReferenceAlignments(match.seriesId);
  assert.equal(stored.modality, match.modality);
  assert.equal(stored.modalityShift, match.modalityShift);
  assert.deepEqual(stored.alignedMetrics, match.alignedMetrics);
  assert.deepEqual(stored.alignedAnchors, match.alignedAnchors);
  assert.deepEqual(stored.mountedAnchors, match.mountedAnchors);
});

test("writes multiple domains per series and upgrades a legacy database idempotently", t => {
  const registry = new ReferenceTrackRegistry().discover();
  const first = matchSeriesToReferenceTrack(pu, registry.getByDomain("english_k12")!.kg)!;
  const second = matchSeriesToReferenceTrack(pu, registry.registerBundle(business).kg, { override: { nodeId: "ml" } })!;
  const third = matchSeriesToReferenceTrack(jp, registry.registerBundle(japanese).kg)!;
  const pkg = assembleKnowledgeGraphPackage({ taxonomies: DEFAULT_ENGLISH_TAXONOMIES, seriesGraphs: [] });
  const db = writeKnowledgeGraphSqlite(":memory:", pkg, [first, second]);
  const client = new SqliteKnowledgeGraphClient(db);
  t.after(() => client.close());
  writeReferenceTrackAlignments(db, [third]);
  assert.deepEqual(client.getSeriesReferenceAlignments(pu.seriesId).map(x => x.trackDomain), ["english_business", "english_k12"]);
  assert.deepEqual(client.getSeriesReferenceAlignments(pu.seriesId, second.trackDomain), [second]);
  assert.equal(client.listReferenceTrackAlignments({ subjectId: "english" }).length, 2);
  assert.deepEqual(client.listReferenceTrackAlignments({ trackDomain: third.trackDomain }), [third]);
  assert.deepEqual(client.listReferenceTrackAlignments({ subjectId: "english", trackDomain: third.trackDomain }), []);

  const path = join(temporaryDirectory(t), "old.sqlite");
  const legacy = new SqliteKnowledgeGraphClient(new DatabaseSync(path));
  assert.deepEqual(legacy.getSeriesReferenceAlignments(pu.seriesId), []);
  assert.deepEqual(legacy.listReferenceTrackAlignments(), []);
  legacy.close();
  writeReferenceTrackAlignments(path, [second]);
  writeReferenceTrackAlignments(path, [{ ...second, manualLocked: false }]);
  const reopened = SqliteKnowledgeGraphClient.open(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.listReferenceTrackAlignments(), [{ ...second, manualLocked: false }]);
});

test("resolves matchedSpecificLevel and bandPosition and round-trips through SQLite", t => {
  const { kg } = new ReferenceTrackRegistry().discover().getByDomain("english_k12")!;
  const cases = [
    { input: { seriesId: "series:raz_k", subjectId: "english", title: "RAZ K" }, node: "raz_grade2", level: "K", pos: "low" },
    { input: { seriesId: "series:raz_f", subjectId: "english", title: "Reading A–Z · Level F" }, node: "raz_grade1_early", level: "F", pos: "mid" },
    { input: { seriesId: "series:pu1", subjectId: "english", title: "Power Up 1" }, node: "power_up_pre_a1", level: "1", pos: "high" },
    { input: { seriesId: "series:pu2", subjectId: "english", title: "PU 2" }, node: "power_up_a1", level: "2", pos: "low" },
    { input: { seriesId: "series:peppa_s1", subjectId: "english", title: "Peppa Pig · Season 1", genre: "authentic_video" }, node: "ip_peppa_pig", level: undefined, pos: undefined },
  ] as const;

  const records = cases.map(({ input, node, level, pos }) => {
    const match = matchSeriesToReferenceTrack(input, kg)!;
    assert.equal(match.referenceNodeId, node);
    assert.equal(match.matchedSpecificLevel, level);
    assert.equal(match.bandPosition, pos);
    return match;
  });

  // Also verify slug-only fallback and child Work cleanliness
  const slugRazK = matchSeriesToReferenceTrack({ seriesId: "series:raz_k", subjectId: "english", title: "Unknown" }, kg)!;
  assert.equal(slugRazK.matchedSpecificLevel, "K");
  assert.equal(slugRazK.bandPosition, "low");

  const singleLevel = matchSeriesToReferenceTrack({ seriesId: "series:pu6", subjectId: "english", title: "Power Up 6" }, kg)!;
  assert.equal(singleLevel.referenceNodeId, "power_up_b1");
  assert.equal(singleLevel.matchedSpecificLevel, "6");
  assert.equal(singleLevel.bandPosition, undefined);

  const childWork = matchSeriesToReferenceTrack({ seriesId: "series:wizard_cat", subjectId: "english", title: "巫师和猫" }, kg)!;
  assert.equal(childWork.referenceNodeId, "lf_wizard_and_cat");
  assert.equal(childWork.matchedSpecificLevel, undefined);
  assert.equal(childWork.bandPosition, undefined);

  const path = join(temporaryDirectory(t), "specific-levels.sqlite");
  writeReferenceTrackAlignments(path, records);
  const client = SqliteKnowledgeGraphClient.open(path);
  t.after(() => client.close());
  const stored = new Map(client.listReferenceTrackAlignments().map(r => [r.seriesId, r]));
  for (const record of records) {
    assert.deepEqual(stored.get(record.seriesId), record);
  }
});
