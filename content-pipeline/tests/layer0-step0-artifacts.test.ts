import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { SeriesPlan } from "@education-software/contracts";
import type { CleanSourceBundle } from "@education-software/contracts/pipeline-protocols";
import { scanSeries } from "../src/intake/intake-planner.js";
import { artifactFilePath, readArtifact, setArtifactManualLock } from "../src/pipeline/artifacts.js";
import { runLayer0Task, type Extraction } from "../src/pipeline/layer0-runner.js";
import { readJson } from "../src/v6/io.js";
import type { OpenAiJsonRequester } from "../src/v6/openai-llm.js";
import type { TextbookSource } from "../src/v6/source-data.js";
import { cleanSourceBundles } from "../src/v6/step0-clean.js";

const taskId = "extract_guides";

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "layer0-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const preparedDir = join(root, "prepared"), mediaRoot = join(root, "media"), runtimeDir = join(root, "runtime");
  const raw = join(mediaRoot, "raw"), seriesKey = "books";
  mkdirSync(raw, { recursive: true });
  execFileSync("python3", ["-c", `
import docx
for name in ["one", "two"]:
    doc = docx.Document()
    doc.add_paragraph(name)
    doc.save(name + ".docx")
`], { cwd: raw });
  const sourceRoots = ["raw"];
  const { assets } = await scanSeries({ preparedDir, mediaRoot, seriesKey, sourceRoots });
  const plan: SeriesPlan = {
    schemaVersion: "1.0.0", seriesKey, seriesId: "series:books", title: "Books", genre: "structured_textbook",
    subjectId: "english", collections: [seriesKey], sourceRoots, reviewFlags: [],
    materialSlots: { guides: { status: "present", assetIds: assets.map(a => a.assetId) } },
    works: assets.map(({ assetId }, i) => ({ workId: "book" + i, title: "Book " + i, order: i + 1,
      assets: [{ role: "guides", assetIds: [assetId] }] })),
  };
  const dir = join(preparedDir, "series", seriesKey);
  const path = (id: string) => artifactFilePath(dir, "layer0", taskId, id);
  const calls: string[] = [];
  const requestJson: OpenAiJsonRequester = async ({ userPrompt }) => {
    const { workId } = JSON.parse(userPrompt);
    calls.push(workId);
    return { title: workId, vocabulary: [], grammar: [], phonics: [], learningObjectives: [],
      homeworkTasks: [], commonTrapsAndNotes: [], context: [] };
  };
  return { preparedDir, mediaRoot, runtimeDir, plan, path, taskId, calls, requestJson,
    aggregate: join(dir, "extracted", taskId + ".json") };
}

test("Layer 0 persists each success before failure and resumes without the extraction cache", async t => {
  const f = await fixture(t);
  await assert.rejects(runLayer0Task({ ...f, concurrency: 1, requestJson: async req => {
    if (JSON.parse(req.userPrompt).workId === "book1") {
      assert.ok(existsSync(f.path("book0")));
      throw new Error("guide failed");
    }
    return f.requestJson(req);
  } }), /book1.*guide failed/);
  const saved = readArtifact(f.path("book0"))!;
  assert.deepEqual(readJson<Extraction>(f.aggregate).works, [saved.data]);
  assert.ok(!existsSync(f.path("book1")));
  rmSync(join(f.runtimeDir, ".cache", "layer0"), { recursive: true });
  f.calls.length = 0;
  await runLayer0Task({ ...f, llmConfig: { model: "new", baseUrl: "http://localhost", apiKey: "test", timeoutMs: 1000 } });
  assert.deepEqual(f.calls, ["book1"]);
  assert.deepEqual(readArtifact(f.path("book0")), saved);
  assert.deepEqual(readJson<Extraction>(f.aggregate).works.map(w => w.workId), ["book0", "book1"]);
});

test("force preserves a manually locked Layer 0 work", async t => {
  const f = await fixture(t);
  await runLayer0Task(f);
  const locked = setArtifactManualLock(f.path("book0"), { locked: true });
  f.calls.length = 0;
  await runLayer0Task({ ...f, force: true });
  assert.deepEqual(f.calls, ["book1"]);
  assert.deepEqual(readArtifact(f.path("book0")), locked);
});

test("Step 0 tracks both Layer 0 sources when reassigning a guide without extracted JSON", async t => {
  const f = await fixture(t);
  await runLayer0Task(f);
  rmSync(f.aggregate);
  const targetRef = f.plan.works[0].assets[0].assetIds[0];
  f.plan.errata = [{ action: "reassign_work", targetRef, resolvedWorkId: "book1", reason: "wrong book" }];
  const outDir = join(f.runtimeDir, "step0");
  const [bundle] = cleanSourceBundles({ ...f, plans: [f.plan], outDir, workIds: ["book1"] });
  const source = bundle.metadata as unknown as TextbookSource;
  assert.equal(source.documents.find(d => d.assetId === targetRef)!.sourceAnchor.unitOrBookId, "book1");
  const saved = readArtifact<CleanSourceBundle>(join(outDir, "bundles", "book1.json"))!;
  assert.deepEqual(saved.data, JSON.parse(JSON.stringify(bundle)));
  assert.deepEqual(saved.dependencies, Object.fromEntries(f.plan.works.map(({ workId }) => {
    const upstream = readArtifact(f.path(workId))!;
    return [upstream.artifactId, upstream.contentDigest];
  })));
});
