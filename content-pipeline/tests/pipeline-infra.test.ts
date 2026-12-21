import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { writeAtomicJson } from "../src/v6/io.js";
import {
  artifactFilePath, artifactIdOf, collectDiagnostics, computeDigest, evaluateArtifact, readArtifact,
  scanArtifactsUnder, setArtifactManualLock, writeArtifact, type ArtifactDiagnostic,
} from "../src/pipeline/artifacts.js";
import { PipelineStateDb } from "../src/pipeline/state-db.js";
import { isQuotaError, PipelineScheduler, ResourcePoolManager, type PipelineTask } from "../src/pipeline/scheduler.js";

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pipeline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const diagnostics: ArtifactDiagnostic[] = [
  { queue: "reviewQueue", entry: { id: 1 } },
  { queue: "unmappedTaxonomyQueue", entry: { term: "x" } },
  { queue: "stage2Retries", entry: { attempt: 2 } },
];

function input(workId: string) {
  return {
    artifactId: artifactIdOf("prep_media", "audio", workId), stage: "prep_media" as const, artifactType: "audio",
    seriesKey: "series", workId, producerNode: "audio-" + workId, producerVersion: "model1/prompt1",
    inputDigest: computeDigest({ source: workId }), dependencies: { source: "abc" }, diagnostics, data: { workId },
  };
}

test("artifact digest, reuse, validation and manual lock precedence", t => {
  const dir = tempDir(t);
  const path = artifactFilePath(dir, "prep_media", "audio", "a/b");
  assert.equal(path, join(dir, "prep-media", "audio", "a%2Fb.json"));
  assert.equal(computeDigest({ a: [{ x: 1, y: 2 }], b: 3 }), computeDigest({ b: 3, a: [{ y: 2, x: 1 }] }));
  assert.notEqual(computeDigest([1, 2]), computeDigest([2, 1]));
  const original = input("a/b");
  assert.equal(original.artifactId, "prep_media:audio:a/b");
  assert.equal(evaluateArtifact(path, original.inputDigest).status, "missing");
  const envelope = writeArtifact(path, original);
  assert.deepEqual(readArtifact(path), envelope);
  assert.equal(envelope.contentDigest, computeDigest(original.data));
  const upgrade = { ...original, producerVersion: "model2/prompt2" };
  assert.equal(evaluateArtifact(path, upgrade.inputDigest).status, "ready");
  const changed = computeDigest({ source: "edited" });
  assert.equal(evaluateArtifact(path, changed).reason, "input_changed");
  assert.equal(evaluateArtifact(path, original.inputDigest, { validate: () => false }).status, "stale");
  const lock = { locked: true, note: "reviewed" };
  setArtifactManualLock(path, lock);
  assert.equal(evaluateArtifact(path, changed, { force: true, validate: () => false }).status, "locked");
  assert.equal(evaluateArtifact(path, changed, { force: true, overrideLocked: true }).reason, "forced");
  assert.deepEqual(writeArtifact(path, upgrade).manualLock, lock);
  setArtifactManualLock(path, { locked: false });
  assert.equal(evaluateArtifact(path, changed).status, "stale");
  assert.throws(() => writeArtifact(path, original, [dir]), /read-only/);
  writeAtomicJson(path, { ...envelope, schemaVersion: 2 });
  assert.equal(evaluateArtifact(path, original.inputDigest).status, "stale");
  assert.deepEqual(collectDiagnostics([envelope, envelope]), {
    reviewQueue: [{ id: 1 }, { id: 1 }], unmappedTaxonomyQueue: [{ term: "x" }, { term: "x" }],
    stage2Retries: [{ attempt: 2 }, { attempt: 2 }],
  });
});

const identity = { nodeKey: "a", seriesKey: "series", stage: "step1", nodeType: "extract", executor: "local_cpu" } as const;

test("WAL state, task summaries, runs and disk recovery after database deletion", t => {
  const dir = tempDir(t);
  const path = join(dir, "state.sqlite");
  const db = new PipelineStateDb(path);
  const node = { ...identity, dependsOn: ["source"], produces: ["profile"], status: "ready" as const };
  db.upsertTaskNodes([node, { ...node, nodeKey: "b", status: "running" },
    { ...node, nodeKey: "c", stage: "step2" }, { ...node, nodeKey: "d", seriesKey: "other" }]);
  db.upsertTaskNode({ ...node, status: "completed" });
  assert.deepEqual(db.getTaskNode("a")?.dependsOn, ["source"]);
  assert.equal(db.listTaskNodes({ seriesKey: "series", status: "ready" }).length, 1);
  const summary = db.summarizeByTaskType("series");
  assert.equal(summary.length, 2);
  assert.deepEqual(summary[0], {
    stage: "step1", nodeType: "extract", executor: "local_cpu", total: 2, completed: 1, running: 1,
    ready: 0, pending: 0, blocked: 0, stale: 0, failed: 0, locked: 0, skipped: 0,
  });
  const runId = db.recordRunStart(identity);
  db.recordRunFinish(runId, "failed", "timeout", { attempt: 1 });
  const [run] = db.listRuns({ nodeKey: "a", status: "failed" });
  assert.ok(run.durationMs! >= 0);
  assert.equal(run.error, "timeout");
  assert.deepEqual(run.meta, { attempt: 1 });
  const reader = new DatabaseSync(path, { readOnly: true });
  assert.equal(reader.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  assert.equal(reader.prepare("SELECT count(*) AS n FROM task_nodes").get()?.n, 4);
  reader.close();

  for (const id of ["a", "b"]) {
    const filePath = artifactFilePath(dir, "prep_media", "audio", id);
    const envelope = writeArtifact(filePath, { ...input(id), manualLock: { locked: id === "b" } });
    db.upsertArtifact({ ...envelope, filePath, manualLocked: id === "b", status: id === "b" ? "locked" : "ready",
      updatedAt: envelope.generatedAt });
  }
  const expected = db.listArtifacts({ seriesKey: "series" });
  assert.equal(expected.length, 2);
  assert.deepEqual(db.getArtifact(expected[0].artifactId)?.diagnostics, diagnostics);
  db.close();
  rmSync(path);
  for (const name of [".cache", ".graph-json-abc", "tmp", ".temp"]) writeArtifact(join(dir, name, "x.json"), input(name));
  writeAtomicJson(join(dir, "plain.json"), { schemaVersion: 1, artifactId: "plain" });
  assert.equal(scanArtifactsUnder([dir]).length, 2);
  const restored = new PipelineStateDb(path);
  try {
    assert.equal(restored.rebuildFromDisk([dir]), 2);
    for (const record of expected) assert.deepEqual(restored.getArtifact(record.artifactId), record);
    assert.equal(restored.rebuildFromDisk([]), 0);
    assert.deepEqual(restored.listArtifacts(), []);
  } finally {
    restored.close();
  }
});

test("text and vision share total capacity and react to limit changes", async () => {
  const pools = new ResourcePoolManager({ llm_total: 1, llm_text: 1, llm_vision: 2 });
  let active = 0;
  let peak = 0;
  const jobs = Array.from({ length: 12 }, (_, i) => pools.run(i % 2 ? "llm_text" : "llm_vision", async () => {
    peak = Math.max(peak, ++active);
    await setImmediate();
    active--;
  }));
  await Promise.resolve();
  assert.equal(active, 1);
  assert.equal(pools.getSnapshot().llm_total.queued, 11);
  pools.updateLimits({ llm_total: 2 });
  await Promise.resolve();
  assert.equal(pools.getSnapshot().llm_text.active, 1);
  assert.equal(pools.getSnapshot().llm_vision.active, 1);
  await Promise.all(jobs);
  assert.equal(peak, 2);
  assert.equal(pools.getSnapshot().llm_total.active, 0);
});

function task(nodeKey: string, run: PipelineTask["run"], overrides: Partial<PipelineTask> = {}): PipelineTask {
  return { ...identity, nodeKey, run, topoDepth: 1, workRemainingCount: 1, enqueuedAt: Date.now(), ...overrides };
}

test("total circuit skips LLM tasks, local work continues, cooldown wakes scheduler", async () => {
  const pools = new ResourcePoolManager();
  const scheduler = new PipelineScheduler(pools);
  const order: string[] = [];
  pools.tripCircuit("llm_total", "quota", 20);
  assert.equal(pools.isTripped("llm_vision"), true);
  for (const id of ["local_cpu", "local_align", "remote_tts", "remote_asr"] as const) assert.equal(pools.isTripped(id), false);
  scheduler.submit(task("text", async () => { order.push("text"); }, { executor: "llm_text" }));
  await scheduler.submit(task("cpu", async () => { order.push("cpu"); }));
  assert.deepEqual(order, ["cpu"]);
  await scheduler.drain();
  assert.deepEqual(order, ["cpu", "text"]);
  assert.ok(isQuotaError({ status: 429 }));
  await assert.rejects(pools.run("llm_text", async () => { throw new Error("insufficient_quota"); }));
  assert.ok(pools.isTripped("llm_text"));
  assert.equal(pools.isTripped("llm_vision"), false);
  pools.clearCircuit("llm_text");
  assert.equal(pools.isTripped("llm_text"), false);
});

test("scheduler chooses by depth, remaining work or balanced progress and age", async () => {
  const scheduler = new PipelineScheduler(new ResourcePoolManager({ local_cpu: 1 }));
  assert.equal(scheduler.getStrategy(), "balanced");
  for (const [strategy, expected] of [
    ["module_first", "abc"], ["work_first", "bca"], ["balanced", "cab"],
  ] as const) {
    const order: string[] = [];
    const enqueuedAt = Date.now();
    scheduler.submitBatch(["a", "b", "c"].map((key, i) => task(key, async () => { order.push(key); }, {
      enqueuedAt, topoDepth: i, workRemainingCount: [3, 1, 2][i], nodeType: i ? "extract" : "parse",
    })));
    scheduler.setStrategy(strategy);
    await scheduler.drain();
    assert.equal(order.join(""), expected);
  }
  const order: string[] = [];
  scheduler.submitBatch([
    task("deep", async () => { order.push("deep"); }, { topoDepth: 6 }),
    task("old", async () => { order.push("old"); }, { enqueuedAt: Date.now() - 30_000 }),
  ]);
  await scheduler.drain();
  assert.deepEqual(order, ["old", "deep"]);
});

test("strategy switches reorder waiting tasks and keep equal-priority modules or works together", async () => {
  const scheduler = new PipelineScheduler(new ResourcePoolManager({ local_cpu: 1 }), "module_first");
  const order: string[] = [];
  scheduler.submitBatch([
    task("a", async () => { order.push("a"); }, { workId: "1" }),
    task("b", async () => { order.push("b"); }, { nodeType: "parse", workId: "1", workRemainingCount: 2 }),
    task("c", async () => { order.push("c"); scheduler.setStrategy("work_first"); }, { workId: "2" }),
    task("d", async () => { order.push("d"); }, { topoDepth: 2, workId: "1" }),
    task("e", async () => { order.push("e"); }, { topoDepth: 2, workId: "2" }),
  ]);
  await scheduler.drain();
  assert.deepEqual(order, ["a", "c", "e", "d", "b"]);
});

test("same node key runs serially while other keys can proceed", async () => {
  const scheduler = new PipelineScheduler(new ResourcePoolManager({ local_cpu: 2 }));
  const order: string[] = [];
  scheduler.submitBatch([
    task("a", async () => { order.push("first"); await setImmediate(); order.push("done"); }),
    task("a", async () => { order.push("second"); }),
    task("b", async () => { order.push("other"); }),
  ]);
  await scheduler.drain();
  assert.deepEqual(order, ["first", "other", "done", "second"]);
});
