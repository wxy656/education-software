import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { SeriesPlan } from "@education-software/contracts";
import { exportKnowledgeGraphPackage, writeKnowledgeGraphSqlite } from "@education-software/knowledge-graph";
import { discoverSeriesPlans, writeSeriesPlan } from "../src/intake/series-registry.js";
import { digitizeV23Graph } from "../src/v6/digitize-v23.js";
import { curateTextbook } from "../src/v6/extract-textbook.js";
import { runGraphCli } from "../src/v6/graph-cli.js";
import { writeJson } from "../src/v6/io.js";
import { prepareOfflineMedia } from "../src/v6/offline-media-prep.js";
import type { TextbookSource } from "../src/v6/source-data.js";
import { cleanSourceBundles } from "../src/v6/step0-clean.js";
import { extractWorkProfile } from "../src/v6/step1-extract.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "generic-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const preparedDir = join(root, "prepared");
  const plans = ["pu2", "pu3", "pu4"].map((key): SeriesPlan => ({
    schemaVersion: "1.0.0", seriesId: "series:" + key, seriesKey: key, subjectId: "english",
    genre: "structured_textbook", title: key.toUpperCase(), collections: [key], sourceRoots: [],
    materialSlots: {}, reviewFlags: [], works: [{ workId: key + "_u1", title: "Unit", order: 1,
      assets: [{ role: "student_book", assetIds: [key], pageRange: [1, 2] }] }],
  }));
  for (const plan of plans) writeSeriesPlan(preparedDir, plan);
  writeJson(join(preparedDir, "01-inventory/resource-assets.json"), { assets: plans.map(({ seriesKey }) => ({
    assetId: seriesKey, collection: seriesKey, mediaKind: "pdf", localRelPath: seriesKey + ".pdf", trustStatus: "human_verified",
  })) });
  return { preparedDir, mediaRoot: join(root, "media"), outDir: join(root, "out") };
}

test("pu2 isolates pedagogy, preserves specific grammar and prepares its own illustrations", async t => {
  const paths = fixture(t);
  const [bundle] = cleanSourceBundles({ ...paths, workIds: ["pu2_u1"] });
  const source = bundle.metadata as unknown as TextbookSource;
  const sourceAnchor = bundle.sourceAnchors[0];
  source.legacyKnowledge = [{ unitKey: "unit.cat", unitType: "lexeme", displayText: "cat", meaningZh: "猫",
    canonicalExamples: ["Jenny and Luna."], sourceAnchors: [sourceAnchor] }];
  const plain = extractWorkProfile(bundle);
  assert.equal(plain.work.storyUniverse, undefined);
  assert.deepEqual(plain.work.characters, []);
  assert.ok(!plain.work.themeIds.includes("school_classroom"));
  source.pedagogyMeta = { storyUniverse: "Moon", recurringCharacters: ["Luna"], themeHints: ["daily_routines"] };
  const profile = extractWorkProfile(bundle);
  assert.equal(profile.work.storyUniverse, "Moon");
  assert.deepEqual(profile.work.characters, ["Luna"]);
  assert.equal(profile.work.primaryThemeId, "daily_routines");
  const displayText = "询问游泳能力 Can you swim?";
  profile.concepts.push({ conceptId: "swim", language: "en", subtype: "grammar", prototype: "ability_question",
    taxonomyRuleId: "can_ability", displayText });
  curateTextbook(profile, source);
  assert.equal(profile.concepts.at(-1)?.displayText, displayText);
  profile.atoms[0].preparedAdaptationDraft = { prompt: "Choose", passage: "Picture", sourceAnchor,
    interactionFormId: "single_choice", options: [{ optionId: "a", text: "cat" }, { optionId: "b", text: "dog" }],
    correctOptionIds: ["a"] };
  const [prepared] = await prepareOfflineMedia([profile], { ...paths, mediaMode: "synthetic" });
  assert.match(prepared.atoms[0].preparedAdaptationDraft!.imageRelPath!, /^prepared-media\/pu2\//);
});

test("run-all merges local sealed graphs and SQLite-only series", async t => {
  const { preparedDir, mediaRoot, outDir } = fixture(t);
  const run = (key: string, out: string, ...extra: string[]) => runGraphCli(["run-all", "--series", key,
    "--media-mode", "synthetic", "--prepared-dir", preparedDir, "--media-root", mediaRoot, "--out-dir", out, ...extra]);
  const base = outDir + "-base";
  await run("pu2", base);
  await run("pu3", outDir, "--base-graph", join(base, "knowledge-graph.sqlite"));
  assert.ok(existsSync(join(outDir, "step2/series-graphs/pu2.json")));
  await run("pu4", outDir);
  const graph = exportKnowledgeGraphPackage(join(outDir, "knowledge-graph.sqlite"));
  assert.deepEqual(graph.works.map(w => w.workId).sort(), ["pu2_u1", "pu3_u1", "pu4_u1"]);
  assert.equal(graph.series.find(s => s.seriesId === "series:pu2")?.title, "PU2");
});

test("digitize routes PU2 pictures and speech by series even for unrelated work IDs", async t => {
  const { preparedDir, mediaRoot, outDir } = fixture(t);
  await runGraphCli(["run-all", "--series", "pu2", "--media-mode", "synthetic",
    "--prepared-dir", preparedDir, "--media-root", mediaRoot, "--out-dir", outDir]);
  const graphDb = join(outDir, "knowledge-graph.sqlite");
  const pkg = exportKnowledgeGraphPackage(graphDb);
  const workId = "unit-one";
  pkg.works[0].workId = workId;
  const paper = { ...pkg.atoms[0], atomType: "unit_assessment", workId };
  pkg.atoms = [paper, { ...paper, atomId: "choice", order: 2, atomType: "objective_item",
    interactionFormId: "listen_tick_or_color", prompt: "Listen and choose.", answerKey: "B",
    options: [{ optionId: "A", text: "cat" }, { optionId: "B", text: "dog" }] }];
  writeKnowledgeGraphSqlite(graphDb, pkg);
  mkdirSync(join(outDir, "prepared-media/pu2"), { recursive: true });
  writeFileSync(join(outDir, "prepared-media/pu2/choice.webp"), "picture");
  await digitizeV23Graph({ graphDb, mediaRoot, outDir, ttsProvider: "openai",
    llmConfig: { baseUrl: "http://localhost", apiKey: "stub", model: "stub", timeoutMs: 1000 },
    fetchImpl: async () => new Response("ID3speech") });
  const item = exportKnowledgeGraphPackage(graphDb).exerciseSets![0].sections[0].items[0];
  assert.match(item.imageRelPath!, /^prepared-media\/pu2-items\/[a-f0-9]+\.webp$/);
  assert.match(item.audioRelPath!, /^prepared-media\/pu2-audio\/[a-f0-9]+\.mp3$/);
});

test("init-legacy-plans registers only available legacy series", async t => {
  const dir = join(fixture(t).preparedDir, "legacy");
  writeJson(join(dir, "03-peppa/peppa-s2-manifest.json"), { episodes: [{ episodeId: "peppa_s02e01", title: "Rain" }] });
  await runGraphCli(["init-legacy-plans", "--prepared-dir", dir]);
  const plans = discoverSeriesPlans(dir);
  assert.deepEqual(plans.map(plan => plan.seriesKey), ["peppa_s2"]);
  assert.equal(plans[0].legacyAdapter?.season, 2);
  assert.equal(plans[0].works[0].workId, "peppa_s02e01");
});
