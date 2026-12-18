import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { validateContract, type SeriesPlan } from "@education-software/contracts";
import { buildDefaultLessonsAndExerciseSets } from "@education-software/knowledge-graph";
import type { CleanSourceBundle, SeriesGraph } from "@education-software/contracts/pipeline-protocols";
import { getCapability, listCapabilities } from "../src/capabilities/registry.js";
import { assessmentSheetExtract, documentPedagogyExtract, pdfSmartRead } from "../src/capabilities/smart-extractors.js";
import { planSeries, scanSeries } from "../src/intake/intake-planner.js";
import { writeSeriesPlan } from "../src/intake/series-registry.js";
import { runLayer0Task } from "../src/pipeline/layer0-runner.js";
import { runGraphCli } from "../src/v6/graph-cli.js";
import { readJson } from "../src/v6/io.js";
import type { OpenAiJsonRequester } from "../src/v6/openai-llm.js";
import type { TextbookSource } from "../src/v6/source-data.js";
import { createStudioServer } from "../studio/api.js";

const llmConfig = { apiKey: "test", baseUrl: "http://localhost", model: "mock", timeoutMs: 1000 };
const workId = "pu2_test_u1", seriesKey = "pu2_test";
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "smart-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mediaRoot = join(root, "media"), raw = join(mediaRoot, "raw");
  mkdirSync(raw, { recursive: true });
  execFileSync("python3", ["-c", String.raw`
import ctypes, docx, pypdfium2 as pdf
from pypdfium2 import raw
with pdf.PdfDocument.new() as book:
    page = book.new_page(400, 300)
    obj = raw.FPDFPageObj_NewTextObj(book, b"Helvetica", 12)
    buf = ctypes.create_string_buffer("Unit One. We see a cat and a dog.".encode("utf-16-le") + b"\0\0")
    raw.FPDFText_SetText(obj, ctypes.cast(buf, ctypes.POINTER(ctypes.c_ushort)))
    raw.FPDFPageObj_Transform(obj, 1, 0, 0, 1, 20, 120)
    raw.FPDFPage_InsertObject(page, obj)
    page.gen_content()
    page.close()
    book.new_page(800, 900).close()
    book.save("book.pdf")
for name, body in [("guide","cat"), ("sheet","1. Cat? 2. Dog?"), ("answers","1. A"), ("bad","Wrong unit")]:
    doc = docx.Document()
    doc.add_heading(name, 0)
    doc.add_table(rows=1, cols=1).cell(0,0).text = body
    doc.save(name + ".docx")
`], { cwd: raw });
  const file = (name: string) => ({ assetId: name, filePath: join(raw, name), localRelPath: "raw/" + name });
  return { mediaRoot, preparedDir: join(root, "prepared"), runtimeDir: join(root, "runtime"), contentRoot: join(root, "content"),
    seriesKey, sourceRoots: ["raw"], cacheDir: join(root, "cache"), renderDir: join(root, "renders"), llmConfig,
    file, pdfPath: file("book.pdf").filePath };
}

const requestJson: OpenAiJsonRequester = async ({ schemaName, images, userPrompt }) => {
  switch (schemaName) {
    case "ocr_page_text":
      assert.equal(images?.length, 1);
      assert.ok(existsSync(images![0]));
      return { pages: [{ pdfPage: 2, text: "Contents" }] };
    case "document_pedagogy_extract":
      assert.match(userPrompt, /cat/);
      return { title: "Guide", vocabulary: [{ term: "cat", meaning: "猫" }], grammar: [{ pattern: "Can you swim?" }],
        phonics: [], learningObjectives: [], homeworkTasks: [], commonTrapsAndNotes: [], context: [] };
    case "assessment_sheet_extract":
      assert.match(userPrompt, /Cat\?/);
      return { items: ["Cat?", "Dog?"].map((promptText, i) => ({ itemNo: i + 1, sectionNo: 1, sectionInstruction: "Choose",
        promptText, originalInteractionType: "multiple_choice", options: ["A. Cat", "B. Dog"], hasVisualRequired: false,
        answerKey: null })) };
    case "assessment_answer_alignment": {
      assert.match(userPrompt, /1\. A/);
      const { items } = JSON.parse(userPrompt);
      return { matches: [{ itemRef: items[0].itemRef, answerKey: "A" }] };
    }
    default: throw new Error(schemaName);
  }
};

test("pdf_smart_read renders only the scan and reuses the fingerprint cache", async t => {
  const input = fixture(t);
  let calls = 0;
  const options = { ...input, requestJson: (async req => { calls++; return requestJson(req); }) as OpenAiJsonRequester };
  const result = await pdfSmartRead(options);
  assert.equal(result.pageCount, 2);
  assert.match(result.pages[0].text, /Unit One/);
  assert.equal(result.pages[1].text, "Contents");
  assert.deepEqual(await pdfSmartRead(options), result);
  assert.equal(calls, 1);
  assert.deepEqual(listCapabilities().filter(c => c.kind === "smart_module").map(c => c.id).sort(),
    ["align_textbook_videos", "assessment_sheet_extract", "document_pedagogy_extract", "pdf_smart_read", "prepare_video_transcript", "split_chapters"]);
});

test("planner sends the scanned Contents page with the next request", async t => {
  const input = fixture(t);
  const inventory = await scanSeries(input);
  const target = inventory.assets.find(a => a.mediaKind === "pdf")!.assetId;
  let round = 0;
  await planSeries({ ...input, subjectId: "english", requestJson: async ({ images }) => {
    if (!round++) return { action: "probe", probes: [{ tool: "probe_pdf_preview", target, pages: [1, 2] }] };
    assert.equal(images?.length, 1);
    assert.ok(existsSync(images![0]));
    return { action: "finalize", title: "Test", genre: "structured_textbook", collections: ["test"],
      materialSlots: { student_book: { status: "present", assetIds: [target] } }, works: [], reviewFlags: [] };
  } });
  assert.equal(round, 2);
});

test("document_pedagogy_extract reads DOCX tables and locks guide provenance", async t => {
  const f = fixture(t);
  const input = { ...f, ...f.file("guide.docx"), workId, kind: "guide" as const, requestJson };
  const result = await documentPedagogyExtract(input);
  assert.ok("kind" in result);
  const doc: TextbookSource["documents"][number] = result;
  assert.equal(doc.sourceAnchor.unitOrBookId, workId);
  assert.equal(doc.vocabulary?.[0].term, "cat");
  assert.equal(doc.grammar?.[0].pattern, "Can you swim?");
  await getCapability("document_pedagogy_extract")!.execute(input);
});

test("assessment_sheet_extract independently aligns answer keys and leaves missing keys on paper", async t => {
  const f = fixture(t);
  const { items, conflicts } = await assessmentSheetExtract({ ...f, workId, requestJson,
    sheets: [{ ...f.file("sheet.docx"), isAssessment: true }], answerAssets: [f.file("answers.docx")] });
  assert.equal(items[0].sourceAnchor.assetId, "sheet.docx");
  assert.equal(items[0].answerKey, "A");
  assert.equal(items[1].answerKey, undefined);
  assert.equal(items[1].category, "paper");
  assert.deepEqual(Object.keys(conflicts), [items[1].itemRef]);
  const pdf = await assessmentSheetExtract({ ...f, workId, sheets: [{ ...f.file("book.pdf"), isAssessment: true }],
    answerAssets: [f.file("answers.docx")], requestJson: async ({ schemaName, images }) => {
      if (schemaName === "assessment_answer_alignment") return { matches: [{ itemRef: "q", answerKey: "B" }] };
      assert.equal(images?.length, 2);
      return { items: [{ itemRef: "q", sectionNo: 1, sectionInstruction: "Choose", itemNo: 1, promptText: "Cat?",
        originalInteractionType: "multiple_choice", answerKey: "A", hasVisualRequired: true, pdfPage: 2 }] };
    } });
  assert.equal(pdf.items[0].sourceAnchor.pdfPage, 2);
  assert.ok(pdf.conflicts.q);
  assert.equal(pdf.items[0].answerKey, undefined);
});

async function series(t: TestContext) {
  const f = fixture(t);
  const inventory = await scanSeries(f);
  const id = (name: string) => inventory.assets.find(a => a.localRelPath === "raw/" + name)!.assetId;
  const assets = [{ role: "student_book", assetIds: [id("book.pdf")], pageRange: [1, 2] as [number, number] },
    { role: "guides", assetIds: [id("guide.docx"), id("bad.docx")] },
    { role: "assessments", assetIds: [id("sheet.docx")] }, { role: "answer_keys", assetIds: [id("answers.docx")] }];
  const plan: SeriesPlan = { schemaVersion: "1.0.0", seriesKey, seriesId: "series:" + seriesKey, title: "Power Up Test",
    genre: "structured_textbook", subjectId: "english", sourceRoots: f.sourceRoots, collections: [seriesKey],
    works: [{ workId, title: "Pets", order: 1, assets, themeHints: ["daily_routines"] }],
    materialSlots: Object.fromEntries(assets.map(({ role, assetIds }) => [role, { status: "present", assetIds }])),
    reviewFlags: [], pedagogyMeta: { storyUniverse: "Moon", recurringCharacters: ["Luna"] },
    errata: [{ action: "quarantine_asset", targetRef: id("bad.docx"), reason: "wrong unit" }],
    fallbackSelections: { extract_core_books: "accept", prepare_videos: "skip", digitize_assessments: "skip" } };
  writeSeriesPlan(f.preparedDir, plan);
  return { ...f, plan, requestJson };
}

test("series:pu2_test scans and extracts through Step 0, Step 1 and Step 2", async t => {
  const input = await series(t);
  const { preparedDir, mediaRoot, runtimeDir } = input;
  for (const taskId of ["extract_core_books", "extract_guides", "extract_assessments"]) await runLayer0Task({ ...input, taskId });
  const dir = (n: number) => join(runtimeDir, "step" + n);
  await runGraphCli(["step0", "--prepared-dir", preparedDir, "--media-root", mediaRoot, "--series", seriesKey, "--out-dir", dir(0)]);
  const [bundle] = readJson<CleanSourceBundle[]>(join(dir(0), "clean-source-bundles.json"));
  assert.ok(!JSON.stringify(bundle).includes("bad.docx"));
  const source = bundle.metadata as unknown as TextbookSource;
  assert.equal(source.documents.length, 2);
  assert.equal(source.items.length, 2);
  assert.equal(source.pedagogyMeta?.storyUniverse, "Moon");
  await runGraphCli(["step1", "--in-dir", dir(0), "--out-dir", dir(1)]);
  await runGraphCli(["step2", "--prepared-dir", preparedDir, "--in-dir", dir(1), "--out-dir", dir(2)]);
  const graph = readJson<SeriesGraph>(join(dir(2), "series-graphs", seriesKey + ".json"));
  assert.ok(validateContract("seriesGraph", graph).ok);
  assert.equal(graph.works[0].storyUniverse, "Moon");
  assert.deepEqual(graph.works[0].characters, ["Luna"]);
  assert.equal(graph.works[0].primaryThemeId, "daily_routines");
  assert.doesNotMatch(JSON.stringify(graph), /Friendly Farm/);
  assert.ok(graph.atoms.some(a => a.conflictFlag && a.atomType === "paper_or_oral_item" && !a.correctOptionIds));
  const { exerciseSets } = buildDefaultLessonsAndExerciseSets({ ...graph, series: [graph.series] });
  const scored = exerciseSets.flatMap(s => s.sections.flatMap(section => section.items));
  assert.equal(scored.length, 1);
  assert.equal(scored[0].prompt, "Cat?");
});

test("Studio all_ready unlocks subsequent layers and stops before publishing", async t => {
  const f = await series(t);
  const server = createStudioServer({ ...f, intakeTaskRunner: input => runLayer0Task({ ...f, ...input }) });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const api = "http://127.0.0.1:" + address.port + "/api/studio";
  const path = api + "/series/" + seriesKey;
  let job = await (await fetch(path + "/run", { method: "POST", body: JSON.stringify({ mode: "all_ready" }) })).json();
  for (let i = 0; job.status === "running" && i < 6000; i++) {
    await delay(100);
    job = await (await fetch(api + "/jobs/" + job.jobId)).json();
  }
  assert.equal(job.status, "completed", JSON.stringify(job));
  assert.ok(job.taskIds.includes("step3_shelf_bridge"));
  assert.ok(!job.taskIds.includes("publish_incremental"));
  const { board } = await (await fetch(path + "/board")).json();
  assert.equal(board.publishReady, true);
  assert.equal(existsSync(join(f.contentRoot, "catalog.json")), false);
});
