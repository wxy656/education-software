import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { WorkProfile } from "@education-software/contracts/pipeline-protocols";
import { SqliteKnowledgeGraphClient } from "@education-software/knowledge-graph";
import { readArtifact, setArtifactManualLock } from "../src/pipeline/artifacts.js";
import { loadReferenceTrackAlignments, runReferenceTrackAlignments } from "../src/pipeline/reference-tracks.js";
import { PipelineStateDb } from "../src/pipeline/state-db.js";
import { runGraphCli } from "../src/v6/graph-cli.js";
import { writeJson } from "../src/v6/io.js";
import { prepareOfflineMedia } from "../src/v6/offline-media-prep.js";
import type { OpenAiJsonRequester } from "../src/v6/openai-llm.js";
import { buildSeriesGraph, buildSeriesGraphAsync } from "../src/v6/step2-series-graph.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "step2-step3-"));
  const stateDb = new PipelineStateDb(join(root, "state.sqlite"));
  t.after(() => {
    stateDb.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, stateDb };
}

function profile(seriesId: string, order = 1): WorkProfile {
  return {
    work: { workId: seriesId + ":" + order, seriesId, title: "Story " + order, order, storyUniverse: "Town",
      themeIds: [], skillDimensionIds: [], strategyIds: [] },
    resourceAssets: [], atoms: [], concepts: [], appearances: [], traps: [],
  };
}

test("Step 2 overlaps merge and story, then replays aliases, text hits and edges without a cache", async t => {
  const { root, stateDb } = fixture(t);
  const series = { seriesId: "series:town", title: "Town", subjectId: "english", genre: "authentic_video" as const };
  const { seriesId } = series;
  const first = profile(seriesId);
  const second = profile(seriesId, 2);
  const { workId } = first.work;
  first.concepts = ["grab", "grabbed", "cat", "bat"].map(prototype =>
    ({ language: "en", subtype: "lexeme", prototype, conceptId: "en:lexeme:" + prototype }));
  first.concepts.push({ language: "en", subtype: "chunk", prototype: "put_on", conceptId: "en:chunk:put_on" });
  first.resourceAssets = [{ assetId: "book", localRelPath: "book.pdf", mediaKind: "pdf", collection: "test", trustStatus: "human_verified" }];
  first.atoms = [{ workId, atomId: "body", order: 1, origin: "native", atomType: "reading", trustStatus: "human_verified",
    sourceAnchor: { assetId: "book", localRelPath: "book.pdf", pdfPage: 1 } }];
  first.textChunks = [{ workId, seriesId, atomId: "body", chunkId: "body", locator: "body", text: "Put your boots on." }];
  const calls: string[] = [];
  const gate = Promise.withResolvers<void>();
  const requestJson: OpenAiJsonRequester = async ({ schemaName, userPrompt }) => {
    calls.push(schemaName);
    switch (schemaName) {
      case "b0_merge":
        await gate.promise;
        return { aliases: [{ aliasKey: "en:lexeme:grabbed", canonicalKey: "en:lexeme:grab", reason: "Inflection" }] };
      case "b3_story":
        return { edges: [{ fromId: workId, toId: second.work.workId, note: "The story continues." }] };
      case "b1_disambiguate_0":
        return { confirmedHitIds: [JSON.parse(userPrompt)[0].hitId] };
      case "graph_edge_confusable":
        return { confusable_with: [{ fromId: "en:lexeme:bat", toId: "en:lexeme:cat" }] };
      default: assert.fail(schemaName);
    }
  };
  const artifactsDir = join(root, "step2"), cacheDir = join(root, ".cache");
  const build = () => buildSeriesGraphAsync(series, [first, second], undefined, {
    artifactsDir, cacheDir, stateDb, semanticMode: "llm", requestJson, generatedAt: "2026-01-01T00:00:00Z",
  });
  const pending = build();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.sort(), ["b0_merge", "b3_story"]);
  gate.resolve();
  const graph = await pending;
  assert.equal(graph.conceptAliases!.length, 1);
  assert.equal(graph.appearances[0].surfaceForm, "Put your boots on");
  assert.deepEqual(graph.edges.map(e => e.type), ["precedes", "confusable_with", "continues_story"]);
  const [merged, stories, relations] = ["merged", "story-arcs", "relations"].map(type =>
    readArtifact(join(artifactsDir, type, "town.json"))!);
  assert.deepEqual(stories.data, graph.edges.slice(-1));
  assert.equal(relations.dependencies.merged, merged.contentDigest);
  assert.equal(stateDb.listArtifacts({ stage: "step2" }).length, 3);
  rmSync(cacheDir, { recursive: true });
  calls.length = 0;
  assert.deepEqual(await build(), graph);
  assert.deepEqual(calls, []);
  second.work.synopsis = "A different ending.";
  await build();
  assert.deepEqual(calls, ["b3_story"]);
});

test("prep-media keeps a manually locked work profile even on force", async t => {
  const { root, stateDb } = fixture(t);
  const outDir = join(root, "prep-media");
  const options = { mediaRoot: join(root, "media"), outDir, artifactsDir: outDir, stateDb };
  const input = profile("series:town");
  const prepared = await prepareOfflineMedia([input], options);
  const file = join(outDir, "profiles", encodeURIComponent(input.work.workId) + ".json");
  const locked = setArtifactManualLock(file, { locked: true });
  assert.equal(locked.stage, "prep_media");
  input.work.title = "Changed";
  assert.deepEqual(await prepareOfflineMedia([input], { ...options, force: true }), prepared);
  assert.deepEqual(readArtifact(file), locked);
  assert.equal(stateDb.getArtifact(locked.artifactId)?.status, "locked");
});

test("Step 3 aligns multiple subjects and domains, preserves locks and packs SQLite records", async t => {
  const { root, stateDb } = fixture(t);
  const extra = join(root, "tracks"), step3Dir = join(root, "step3"), step2Dir = join(root, "step2");
  for (const [domain, subject, series, level, id] of [
    ["english_business", "english", "Market Leader", "Intermediate", "ml"],
    ["japanese_jlpt", "japanese", "日本語", "N5", "jp5"],
  ]) {
    writeJson(join(extra, domain + ".bundle.json"), {
      schema_meta: { domain, subject, track_a_standard: "course", track_b_standard: "reading" },
      track_a_anchors: [{ id: "a", order: 1, label: level }], track_b_anchors: [],
      resources: [{ id, series, levels: [level], track: "A", category: "course", anchor_id: "a" }],
    });
  }
  const seriesGraphs = [
    ["pu1", "english", "Power Up 1"], ["raz_f", "english", "Reading A–Z · Level F"],
    ["flyguy", "english", "苍蝇小子"], ["wizard_cat", "english", "巫师和猫"],
    ["business", "english", "Business"], ["jp", "japanese", "日本語 N5"], ["unknown", "english", "Unknown"],
  ].map(([key, subjectId, title]) => {
    const seriesId = "series:" + key;
    const graph = buildSeriesGraph({ seriesId, subjectId, title, genre: "graded_reader" }, [profile(seriesId)]);
    writeJson(join(step2Dir, "series-graphs", key + ".json"), graph);
    return graph;
  });
  const options = { seriesGraphs, step3Dir, extraTrackDirs: [extra], stateDb,
    overrides: { "series:business": { domain: "english_business", nodeId: "ml" } } };
  const { alignments, diagnostics, domains } = await runReferenceTrackAlignments(options);
  assert.deepEqual(domains, ["english_business", "english_k12", "japanese_jlpt"]);
  assert.deepEqual(alignments.map(row => row.referenceNodeId), ["ml", "power_up_pre_a1", "raz_grade1_early", "ip_fly_guy", "lf_wizard_and_cat", "jp5"]);
  assert.equal(alignments[3].metricSource, "official_text_lexile");
  assert.equal(alignments[4].parentNodeId, "lf_3");
  assert.ok(alignments[4].nextLevelWorks?.length);
  assert.deepEqual(diagnostics.map(d => [d.queue, d.entry.seriesId]), [["reviewQueue", "series:unknown"]]);
  for (const domain of domains) {
    const dir = join(step3Dir, "reference-tracks", domain);
    const graph = readArtifact(join(dir, "graph.json"))!;
    assert.equal(graph.artifactType, "reference-tracks/" + domain + "/graph");
    assert.equal(readArtifact(join(dir, "alignments.json"))!.dependencies.graph, graph.contentDigest);
  }
  const path = join(step3Dir, "reference-tracks/english_business/alignments.json");
  const locked = setArtifactManualLock(path, { locked: true });
  options.overrides["series:business"].nodeId = "missing";
  await runReferenceTrackAlignments({ ...options, force: true });
  assert.deepEqual(readArtifact(path), locked);
  assert.equal(stateDb.getArtifact(locked.artifactId)?.status, "locked");
  const saved = loadReferenceTrackAlignments(step3Dir);
  assert.equal(JSON.stringify(saved), JSON.stringify(alignments));
  await runGraphCli(["pack", "--step2-dir", step2Dir, "--out-dir", root]);
  const client = SqliteKnowledgeGraphClient.open(join(root, "knowledge-graph.sqlite"));
  t.after(() => client.close());
  for (const row of saved) assert.deepEqual(client.getSeriesReferenceAlignments(row.seriesId), [row]);
  assert.deepEqual(client.listReferenceTrackAlignments({ subjectId: "japanese" }), [saved[5]]);
  assert.equal(client.listReferenceTrackAlignments({ trackDomain: "english_k12" }).length, 4);
  assert.deepEqual(client.getSeriesReferenceAlignments("series:unknown"), []);
});
