import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { StructuredReaderPackSchema, type KnowledgeGraphPackage } from "@education-software/contracts";
import { DEFAULT_ENGLISH_TAXONOMIES, exportKnowledgeGraphPackage, writeKnowledgeGraphSqlite } from "@education-software/knowledge-graph";
import { Value } from "@sinclair/typebox/value";
import { readArtifact, setArtifactManualLock } from "../src/pipeline/artifacts.js";
import { PipelineStateDb } from "../src/pipeline/state-db.js";
import { digitizeV23Graph } from "../src/v6/digitize-v23.js";
import { enrichReaderWork } from "../src/v6/enrich-readers.js";
import { alignReaderWork, assembleStructuredReaderPack } from "../src/v6/extract-readers.js";
import { readJson } from "../src/v6/io.js";
import { ITEM_BATCH_SIZE } from "../src/v6/pipeline/capabilities/assessment.js";

test("reader OCR, timing and translation survive cache removal before graph assembly", async t => {
  const root = mkdtempSync(join(tmpdir(), "post-reader-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pdfPath = join(root, "scan.pdf");
  execFileSync("python3", ["-c", `
import pypdfium2, sys
with pypdfium2.PdfDocument.new() as pdf:
    for i in range(2): pdf.new_page(200, 300).close()
    pdf.save(sys.argv[1])`, pdfPath]);
  const workId = "story", outDir = join(root, "reader-packs"), cacheDir = join(root, ".cache");
  const postDir = join(root, "post");
  let scans = 0, translations = 0;
  const options = { workId, seriesId: "series:test", title: "Wake", outDir, pdfPath, cacheDir, postDir: root,
    durationMs: 2000, includeCover: false, preExtractedPages: [{ pdfPage: 2, text: "" }],
    requestJson: async () => {
      scans++;
      return { pages: [{ pageNumber: 1, text: "Wake up!" }] };
    } };
  const alignment = await alignReaderWork(options);
  const enrich = { workId, postDir, cacheDir, pages: alignment.pages, requestJson: async () => {
    translations++;
    return { pages: [{ pageNumber: 1, sentences: [{ sentenceIndex: 0, translationZh: "醒醒！" }],
      wordGlosses: { wake: "醒来", up: "起来" }, phraseGlosses: { "wake up": "醒醒" } }] };
  } };
  const enrichment = await enrichReaderWork(enrich);
  const aligned = join(postDir, "reader-alignments/story.json");
  const translated = join(postDir, "reader-enrichments/story.json");
  const before = [readArtifact(aligned)!, readArtifact(translated)!];
  assert.deepEqual(before[0].data, alignment);
  assert.deepEqual(before[1].data, enrichment);
  assert.equal(alignment.pages[0].sentences[0].translationZh, undefined);
  rmSync(cacheDir, { recursive: true });
  const cached = await alignReaderWork({ ...options, postDir });
  const again = await enrichReaderWork({ ...enrich, pages: cached.pages,
    llmConfig: { baseUrl: "http://localhost", model: "other", apiKey: "stub", timeoutMs: 1000 } });
  assert.deepEqual(again, enrichment);
  assert.deepEqual([readArtifact(aligned), readArtifact(translated)], before);
  const pack = assembleStructuredReaderPack({ workId, seriesId: options.seriesId, title: options.title, outDir,
    alignment: cached, enrichment: again, concepts: [{ conceptId: "wake", prototype: "wake", displayText: "Wake" }] });
  assert.ok(Value.Check(StructuredReaderPackSchema, readJson(join(outDir, "story.json"))));
  assert.equal(pack.pages[0].tokens[0].conceptId, "wake");
  assert.deepEqual(pack.pages[0].sentences[0], { sentenceIndex: 0, text: "Wake up!", translationZh: "醒醒！", startMs: 0, endMs: 2000 });
  assert.equal(pack.pages[0].phraseGlosses?.["wake up"], "醒醒");
  for (const path of [aligned, translated]) setArtifactManualLock(path, { locked: true });
  await alignReaderWork({ ...options, force: true });
  await enrichReaderWork({ ...enrich, force: true });
  assert.deepEqual([scans, translations], [1, 1]);
});

test("digitization checkpoints each batch, resumes by atomId and honors manual locks", async t => {
  const root = mkdtempSync(join(tmpdir(), "post-items-"));
  const stateDb = new PipelineStateDb(join(root, "state.sqlite"));
  t.after(() => { stateDb.close(); rmSync(root, { recursive: true, force: true }); });
  const workId = "pu1:unit1", seriesId = "series:pu1", graphDb = join(root, "input.sqlite");
  const outDir = join(root, "out"), postDir = join(outDir, "post"), llmCacheDir = join(root, ".cache");
  const pkg: KnowledgeGraphPackage = {
    schemaVersion: "1.0.0", generatedAt: new Date().toISOString(), taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
    series: [{ seriesId, title: "PU1", genre: "structured_textbook", subjectId: "english" }],
    works: [{ seriesId, title: "Unit", workId, order: 1, themeIds: [], skillDimensionIds: [], strategyIds: [] }],
    resourceAssets: [{ assetId: "paper", localRelPath: "Unit Test.pdf", mediaKind: "pdf", collection: "test", trustStatus: "human_verified" }],
    concepts: [], appearances: [], conceptAliases: [], edges: [], traps: [],
    atoms: Array.from({ length: ITEM_BATCH_SIZE + 1 }, (_, i) => ({
      atomId: "q" + i, workId, order: i + 1, atomType: "paper_or_oral_item", origin: "native", trustStatus: "human_verified",
      interactionFormId: "single_choice", prompt: "Choose " + i, answerKey: "A",
      sourceAnchor: { assetId: "paper", originalItemNo: "Part1_Q" + (i + 1) },
    })),
  };
  writeKnowledgeGraphSqlite(graphDb, pkg);
  const calls: string[][] = [];
  const options = { graphDb, outDir, postDir, llmCacheDir, stateDb, mediaRoot: join(root, "media"), concurrency: 1,
    requestJson: async ({ userPrompt }: { userPrompt: string }) => {
      const ids = JSON.parse(userPrompt).items.map((item: { atomId: string }) => item.atomId);
      calls.push(ids);
      if (calls.length === 2) throw new Error("second batch failed");
      return { items: ids.map((atomId: string) => ({ atomId, prompt: "Updated " + atomId, instruction: null, audioScript: null,
        options: [{ optionId: "A", text: "cat" }, { optionId: "B", text: "dog" }], correctOptionIds: ["A"],
        matchingPairs: null, wordCards: null, expectedSpeechTexts: null, oralRubric: null, acceptedAnswers: null })) };
    } };
  await assert.rejects(digitizeV23Graph(options), /second batch failed/);
  const path = join(postDir, "digitized-items", encodeURIComponent(workId) + ".json");
  const saved = () => readArtifact<{ items: Record<string, unknown> }>(path)!;
  assert.equal(calls[0].length, ITEM_BATCH_SIZE);
  assert.deepEqual(Object.keys(saved().data.items), calls[0]);
  assert.equal(stateDb.getArtifact(saved().artifactId)?.status, "stale");
  rmSync(llmCacheDir, { recursive: true });
  await digitizeV23Graph(options);
  assert.deepEqual(calls.slice(2), [calls[1]]);
  assert.equal(Object.keys(saved().data.items).length, pkg.atoms.length);
  assert.equal(stateDb.getArtifact(saved().artifactId)?.status, "ready");
  const { exerciseSets } = exportKnowledgeGraphPackage(join(outDir, "knowledge-graph.sqlite"));
  const items = exerciseSets!.flatMap(set => set.sections.flatMap(section => section.items));
  assert.equal(items.length, pkg.atoms.length);
  assert.ok(items.every(item => item.prompt === "Updated " + item.atomId));
  pkg.atoms[4].prompt = "Choose the animal";
  writeKnowledgeGraphSqlite(graphDb, pkg);
  await digitizeV23Graph(options);
  assert.deepEqual(calls.slice(3), [["q4"]]);
  const locked = setArtifactManualLock(path, { locked: true });
  await digitizeV23Graph({ ...options, force: true });
  assert.deepEqual(saved(), locked);
  assert.equal(calls.length, 4);
  assert.equal(stateDb.getArtifact(locked.artifactId)?.status, "locked");
});
