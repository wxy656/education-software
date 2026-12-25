import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { SeriesPlan } from "@education-software/contracts";
import { writeSeriesPlan } from "../src/intake/series-registry.js";
import { artifactFilePath, artifactIdOf, readArtifact, writeArtifact, type StageId } from "../src/pipeline/artifacts.js";
import { buildSeriesDagNodes } from "../src/pipeline/dag-builder.js";
import { PipelineStateDb } from "../src/pipeline/state-db.js";
import { writeJson } from "../src/v6/io.js";
import { buildSeriesGraph } from "../src/v6/step2-series-graph.js";
import { createStudioServer } from "../studio/api.js";
import { readConfig } from "../studio/config.js";

const workId = "demo_u1", seriesKey = "demo", seriesId = "series:demo";
const plan: SeriesPlan = {
  schemaVersion: "1.0.0", seriesKey, seriesId, subjectId: "english", genre: "structured_textbook",
  title: "Demo", collections: ["books"], sourceRoots: ["raw"], reviewFlags: [],
  materialSlots: { student_book: { status: "present", assetIds: ["pdf"] } },
  works: [{ workId, title: "Unit", order: 1, assets: [{ role: "student_book", assetIds: ["pdf"], pageRange: [1, 2] }] }],
  fallbackSelections: { extract_guides: "skip", extract_assessments: "skip" },
};

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "studio-engine-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const preparedDir = join(root, "prepared"), runtimeDir = join(root, "runtime");
  const dir = join(runtimeDir, "studio", seriesKey);
  function save(stage: StageId, artifactType: string, data: unknown) {
    writeArtifact(artifactFilePath(dir, stage, artifactType, workId), {
      stage, artifactType, artifactId: artifactIdOf(stage, artifactType, workId), seriesKey, workId,
      producerNode: artifactType, producerVersion: "1", inputDigest: "fixture", dependencies: {}, diagnostics: [], data,
    });
  }
  return { preparedDir, runtimeDir, dir, save, contentRoot: join(root, "content"), mediaRoot: join(root, "media") };
}

test("四体裁的作品分支、系列汇合、后置任务与断点进度", t => {
  const { preparedDir, dir, save } = fixture(t);
  const steps = {
    graded_reader: ["raz_targets", "raz_visual_analysis", "raz_attributions"],
    structured_textbook: ["pu_syllabus_concepts", "pu_video_mapping", "pu_item_tagging"],
    chapter_book: ["chapter_visual_analysis"], authentic_video: ["video_visual_analysis"],
  };
  save("step0", "bundles", { metadata: { items: [{}, {}, {}], quiz: { objectiveQuestions: [{}, {}] }, worksheet: {} } });
  save("step1", "item-tags", { items: { a: {}, b: {} } });
  save("step1", "attributions", { itemDigests: { a: "a" }, byAtomId: {} });
  save("post", "digitized-items", { items: { a: {} } });
  for (const genre of Object.keys(steps) as (keyof typeof steps)[]) {
    const { nodes, stageGates } = buildSeriesDagNodes({ ...plan, genre }, { preparedDir, runtimeDir: dir });
    const node = (type: string) => nodes.find(n => n.nodeType === type)!;
    assert.ok(stageGates.layer0);
    assert.ok(!node("confirm_structure") && !node("extract_guides"));
    assert.deepEqual(nodes.filter(n => n.stage === "step1").map(n => n.nodeType), [...steps[genre], "step1_assemble"]);
    for (const n of nodes) for (const dep of n.dependsOn) assert.ok(nodes.find(p => p.nodeKey === dep)!.topoDepth < n.topoDepth);
    assert.deepEqual(node("step1_assemble").dependsOn, steps[genre].slice(steps[genre].length === 1 ? 0 : 1).map(s => node(s).nodeKey));
    assert.deepEqual(node("step2_relations").dependsOn, [node("step2_merge_disambiguate").nodeKey, node("step2_story_arcs").nodeKey]);
    assert.equal(node("step3_reference_track_align").executor, "local_cpu");
    assert.deepEqual(nodes.filter(n => n.stage === "post").map(n => n.nodeType),
      genre === "authentic_video" ? ["post_prepare_videos"] : genre === "structured_textbook"
        ? ["post_digitize_assessments", "post_prepare_videos"] : ["post_reader_align", "post_reader_enrich", "post_reader_pack_assemble"]);
    for (const n of nodes.filter(n => n.progressTotal !== undefined)) {
      assert.equal(n.progressTotal, 3);
      assert.equal(n.progressDone, n.nodeType === "pu_item_tagging" ? 2 : 1);
      assert.equal(n.status, "stale");
    }
  }
});

test("Studio 共享调度、并发执行、作品下钻、人工锁与 SQLite 重建", async t => {
  const roots = fixture(t);
  const { preparedDir, runtimeDir, dir } = roots;
  writeSeriesPlan(preparedDir, plan);
  writeJson(join(preparedDir, "01-inventory/resource-assets.json"), { assets: [{
    assetId: "pdf", collection: "books", mediaKind: "pdf", localRelPath: "book.pdf", trustStatus: "human_verified",
  }] });
  const graph = buildSeriesGraph({ seriesId, subjectId: "english", title: "Demo", genre: plan.genre }, [{
    work: { workId, seriesId, title: "Unit", order: 1, themeIds: [], skillDimensionIds: [], strategyIds: [] },
    atoms: [], concepts: [], traps: [], appearances: [], resourceAssets: [],
  }]);
  writeJson(join(dir, "step2/series-graphs/demo.json"), graph);
  const server = createStudioServer(roots);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  async function request(path: string, method = "GET", body?: unknown, status = 200) {
    const res = await fetch("http://127.0.0.1:" + (address as { port: number }).port + "/api/studio" + path,
      { method, body: JSON.stringify(body) });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data;
  }
  const path = "/series/demo/";
  assert.equal((await request("/scheduler/status")).strategy, "balanced");
  await request("/scheduler/strategy", "PUT", { limits: { local_cpu: 0 } }, 400);
  const status = await request("/scheduler/strategy", "PUT", { strategy: "work_first", limits: { local_cpu: 2, llm_total: 1 } });
  assert.equal(status.strategy, "work_first");
  assert.equal(status.pools.local_cpu.limit, 2);
  assert.equal((await request("/scheduler/status")).pools.llm_total.limit, 1);
  await request("/config", "PUT", { concurrency: 3 });
  assert.equal((await request("/scheduler/status")).pools.llm_total.limit, 3);
  const pipeline = await request(path + "pipeline");
  assert.ok(pipeline.summaries.some((s: { nodeType: string }) => s.nodeType === "pu_item_tagging"));
  async function run(nodeType: string, force = false) {
    const job = await request(path + "run-nodes", "POST", nodeType === "step2" ? { stage: nodeType } : { nodeType, force }, 202);
    for (let i = 0; i < 200; i++) {
      const result = await request("/jobs/" + job.jobId);
      if (result.status !== "running") return assert.equal(result.status, "completed", result.logs.join("\n"));
      await delay(20);
    }
    assert.fail("job timed out");
  }
  await Promise.all([run("step3_reference_track_align"), run("step0_materialize", true)]);
  assert.ok(existsSync(join(dir, "step0/clean-source-bundles.json")));
  assert.ok(existsSync(join(dir, "step3/reference-tracks/english_k12/alignments.json")));
  assert.ok((await request(path + "pipeline")).referenceTrackSummary.length);
  const detail = path + "nodes?stage=step0&nodeType=step0_materialize&workId=" + workId;
  const [node] = (await request(detail)).nodes;
  assert.equal(node.status, "completed");
  const [artifact] = node.artifacts;
  assert.equal(artifact.artifactType, "bundles");
  const lock = path + "artifacts/" + encodeURIComponent(artifact.artifactId) + "/lock";
  await request(lock, "PUT", { locked: true, note: "reviewed" });
  assert.equal(readArtifact(artifact.filePath)?.manualLock?.locked, true);
  assert.equal((await request(detail + "&status=locked")).nodes.length, 1);
  const dbPath = join(runtimeDir, "pipeline-state.sqlite");
  rmSync(dbPath);
  assert.ok((await request(path + "rebuild-state", "POST")).restored >= 3);
  const db = new PipelineStateDb(dbPath);
  assert.equal(db.getArtifact(artifact.artifactId)?.manualLocked, true);
  assert.equal(db.getTaskNode(node.nodeKey)?.status, "locked");
  db.close();
  await request(lock, "PUT", { locked: false });
  assert.equal((await request(detail)).nodes[0].status, "completed");
  await run("pu_syllabus_concepts");
  assert.ok(existsSync(join(dir, "step1/quality-report.json")));
  await run("prep_media_work");
  await run("step2");
  assert.ok(existsSync(join(dir, "knowledge-graph.sqlite")));
  await run("post_prepare_videos");
  await run("post_digitize_assessments");
  await run("step3_shelf_bridge");
  assert.ok(existsSync(join(dir, "step3/shelf-bridge.json")));
});

test("配置支持为图谱阶段独立指定 graphModel 与 graphReasoningEffort", t => {
  const { runtimeDir } = fixture(t);
  const configPath = join(runtimeDir, "pipeline-config.json");
  const cfg = readConfig(configPath, { llm: { model: "deepseek-flash", reasoningEffort: "low", graphModel: "deepseek-v4-pro", graphReasoningEffort: "high" } });
  assert.equal(cfg.llm.model, "deepseek-flash");
  assert.equal(cfg.llm.reasoningEffort, "low");
  assert.equal(cfg.llm.graphModel, "deepseek-v4-pro");
  assert.equal(cfg.llm.graphReasoningEffort, "high");
});
