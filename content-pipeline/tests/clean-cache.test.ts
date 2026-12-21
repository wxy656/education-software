import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { SeriesPlan } from "@education-software/contracts";
import { migrateSeriesMedia } from "../publish/migrate-edu-content.mjs";
import { artifactIdOf, computeDigest, writeArtifact, type StageId } from "../src/pipeline/artifacts.js";
import { cleanSeriesCache } from "../src/pipeline/clean-cache.js";
import { buildSeriesDagNodes } from "../src/pipeline/dag-builder.js";
import { writeJson } from "../src/v6/io.js";

const temporary = [".cache/renders", "step1/llm-cache/visuals", "step2/llm-cache", ".cache/layer0"];
const atomic = "step1/llm-cache/atomic";
const media = ["video-cache", "prepared-media", "prep-media/prepared-media", "reader-packs"];
const caches = [...temporary, atomic, ...media];

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "clean-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seriesRuntimeDir = join(root, "studio/demo"), contentRoot = join(root, "content");
  const path = (name: string) => join(seriesRuntimeDir, name);
  for (const name of caches) {
    mkdirSync(path(name + "/nested"), { recursive: true });
    writeFileSync(path(name + "/nested/file"), "abc");
  }
  return { seriesKey: "demo", seriesRuntimeDir, contentRoot, path, root };
}

test("未发布时保留媒体与旧 atomic，force 只解除媒体限制", t => {
  const options = fixture(t);
  writeJson(join(options.contentRoot, "catalog.json"), { series: [{ seriesKey: "demo" }] });
  const result = cleanSeriesCache(options);
  assert.deepEqual(result.removedPaths, temporary);
  assert.equal(result.skippedReasons.length, 5);
  for (const name of [atomic, ...media]) assert.ok(existsSync(options.path(name)));
  assert.deepEqual(cleanSeriesCache({ ...options, force: true }).removedPaths, media);
  assert.ok(existsSync(options.path(atomic)));
  mkdirSync(options.path("step1/profiles"));
  assert.deepEqual(cleanSeriesCache(options).removedPaths, [atomic]);
});

test("dryRun 递归统计文件字节，只有 manifest 时仍保护媒体", t => {
  const options = fixture(t);
  writeJson(join(options.contentRoot, "series/demo/manifest.json"), {});
  writeFileSync(options.path(".cache/renders/frame"), "12345");
  const result = cleanSeriesCache({ ...options, dryRun: true });
  assert.equal(result.freedBytes, temporary.length * 3 + 5);
  assert.deepEqual(result.removedPaths, temporary);
  for (const name of caches) assert.ok(existsSync(options.path(name + "/nested/file")));
});

test("发布后清理全部重缓存，保留模块化产物和 DAG 完成状态", t => {
  const options = fixture(t);
  const { seriesKey, seriesRuntimeDir, contentRoot, path, root } = options;
  writeJson(join(contentRoot, "catalog.json"), { series: [{ seriesKey }] });
  writeJson(join(contentRoot, "series/demo/manifest.json"), {});
  const plan: SeriesPlan = {
    schemaVersion: "1.0.0", seriesKey, seriesId: "series:demo", subjectId: "english", genre: "graded_reader",
    title: "Demo", collections: ["books"], sourceRoots: ["raw"], reviewFlags: [], materialSlots: {},
    legacyAdapter: { kind: "raz_prepared", preparedRelDir: "raz", requiredFiles: [] },
    works: [{ workId: "book", title: "Book", order: 1, assets: [] }],
  };
  const keep = ["step1/work-profiles.json", "step1/quality-report.json", "knowledge-graph.sqlite"];
  for (const file of keep) writeFileSync(path(file), "saved");
  function save(stage: StageId, type: string, file: string, data: unknown = {}) {
    keep.push(file);
    writeArtifact(path(file), { stage, artifactType: type, artifactId: artifactIdOf(stage, type, file),
      seriesKey, producerNode: type, producerVersion: "1", inputDigest: computeDigest([{}, {}]),
      dependencies: {}, diagnostics: [], data });
  }
  save("step0", "bundles", "step0/bundles/book.json");
  for (const type of ["targets", "story", "context", "attributions", "syllabus", "concepts", "video-bindings", "item-tags", "profiles"])
    save("step1", type, `step1/${type}/book.json`);
  save("prep_media", "profiles", "prep-media/profiles/book.json");
  for (const type of ["merged", "story-arcs", "relations", "graphs"]) save("step2", type, `step2/${type}/demo.json`);
  writeJson(path("step2/series-graphs/demo.json"), { generatedAt: new Date().toISOString() });
  keep.push("step2/series-graphs/demo.json");
  for (const type of ["reader-alignments", "reader-enrichments", "reader-packs"]) save("post", type, `post/${type}/book.json`);
  save("step3", "bridges", "step3/bridges/demo.json");
  save("step3", "english/graph", "step3/reference-tracks/english/graph.json");
  save("step3", "english/alignments", "step3/reference-tracks/english/alignments.json", []);
  const checkDag = () => {
    const { nodes } = buildSeriesDagNodes(plan, { preparedDir: root, runtimeDir: seriesRuntimeDir });
    for (const node of nodes) assert.equal(node.status, "completed", node.nodeType);
  };
  checkDag();
  assert.equal(cleanSeriesCache(options).freedBytes, caches.length * 3);
  for (const name of caches) assert.ok(!existsSync(path(name)), name);
  for (const file of keep) assert.ok(existsSync(path(file)), file);
  checkDag();
});

test("清理 video-cache 后再次发布保留已转码视频", t => {
  const options = fixture(t);
  const { seriesRuntimeDir, contentRoot, path, root } = options;
  const video = { assetId: "clip", mediaKind: "video", localRelPath: "clip.mp4" };
  const owner = { seriesKey: "demo", genre: "authentic_video" };
  const publish = () => migrateSeriesMedia({ runtimeDir: seriesRuntimeDir, contentRoot, mediaRoot: root },
    { assets: [video], owners: new Map([["clip", owner]]), selected: [owner], printableAssetIds: new Set() });
  writeFileSync(join(root, "clip.mp4"), "original");
  writeFileSync(path("video-cache/clip.mp4"), "transcoded");
  publish();
  cleanSeriesCache({ ...options, force: true });
  publish();
  assert.equal(readFileSync(join(contentRoot, "series/demo/videos/clip.mp4"), "utf8"), "transcoded");
});
