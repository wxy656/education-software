import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { WebSocketServer } from "ws";
import { validateContract, type StructuredReaderPack } from "@education-software/contracts";
import { cleanSrtFile, extractDocxDocument, probeDocxPreview, probePdfPreview, scanRawInventory } from "../src/capabilities/intake-tools.js";
import { hasCapability, listCapabilities } from "../src/capabilities/registry.js";
import { scanAndPlanSeries } from "../src/intake/intake-planner.js";
import { resolveAudioTranscript, transcribeAudioDoubao } from "../src/v6/align-audio.js";
import { enrichReaderPacks } from "../src/v6/enrich-readers.js";
import { buildStructuredReaderPack } from "../src/v6/extract-readers.js";
import { readJson } from "../src/v6/io.js";
import { requestOpenAiJson } from "../src/v6/openai-llm.js";

const llmConfig = { apiKey: "test", baseUrl: "http://localhost", model: "mock", timeoutMs: 5000 };

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "intake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t: TestContext) {
  const mediaRoot = temp(t);
  const raw = join(mediaRoot, "raw");
  mkdirSync(raw);
  execFileSync("python3", ["-c", String.raw`
import ctypes, docx, pypdfium2 as pdfium
from pypdfium2 import raw
from PIL import Image
with pdfium.PdfDocument.new() as pdf:
    page = pdf.new_page(200, 300)
    obj = raw.FPDFPageObj_NewTextObj(pdf, b"Helvetica", 12)
    buf = ctypes.create_string_buffer("Unit One".encode("utf-16-le") + b"\0\0")
    raw.FPDFText_SetText(obj, ctypes.cast(buf, ctypes.POINTER(ctypes.c_ushort)))
    raw.FPDFPageObj_Transform(obj, 1, 0, 0, 1, 20, 120)
    raw.FPDFPage_InsertObject(page, obj)
    page.gen_content()
    page.close()
    pdf.save("book.pdf")
img = Image.new("RGB", (100, 160), "blue")
img.save("scan.pdf", save_all=True, append_images=[img])
doc = docx.Document()
doc.add_heading("Lesson", 0)
doc.add_paragraph("Body")
doc.add_table(rows=1, cols=1).cell(0,0).text = "Goals"
doc.save("guide.docx")
`], { cwd: raw });
  copyFileSync(join(raw, "book.pdf"), join(raw, "copy.pdf"));
  writeFileSync(join(raw, "clip.srt"), "1\n00:00:00,010 --> 00:00:00,500\n<i>Hello</i> world!");
  return { mediaRoot, sourceRoots: ["raw"], raw };
}

test("real PDF, DOCX, subtitle and video tools, hashes and warnings", async t => {
  const { raw, ...input } = fixture(t);
  writeFileSync(join(raw, "broken.pdf"), "bad");
  writeFileSync(join(raw, "empty"), "");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=s=64x64", "-f", "lavfi", "-i", "sine",
    "-t", "0.5", "-c:v", "libx264", "-c:a", "aac", "-movflags", "+faststart", join(raw, "clip.mp4")]);
  const inventory = await scanRawInventory(input);
  const file = (name: string) => inventory.assets.find(a => a.localRelPath === "raw/" + name)!;
  assert.match(file("book.pdf").sha256!, /^[a-f0-9]{64}$/);
  assert.equal(file("copy.pdf").duplicateOfAssetId, file("book.pdf").assetId);
  assert.equal(file("book.pdf").pdfTextLayer, "text");
  assert.equal(file("scan.pdf").pdfTextLayer, "scanned");
  assert.ok(file("broken.pdf").warning && file("empty").warning);
  assert.equal(file("clip.mp4").videoCompatible, true);
  assert.equal(file("clip.mp4").siblingSubtitleRelPath, "raw/clip.srt");
  assert.ok(file("clip.mp4").durationMs! >= 500);
  const preview = await probePdfPreview({ pdfPath: join(raw, "book.pdf") });
  assert.equal(preview.pages[0].text, "Unit One");
  const doc = { docxPath: join(raw, "guide.docx") };
  assert.deepEqual(await probeDocxPreview({ ...doc, maxParagraphs: 1 }),
    { title: "Lesson", paragraphs: ["Lesson"], tableCount: 1, tableHeaders: [["Goals"]] });
  assert.deepEqual((await extractDocxDocument(doc)).paragraphs, ["Lesson", "Body"]);
  assert.deepEqual(await cleanSrtFile({ srtPath: join(raw, "clip.srt") }), {
    cues: [{ index: 1, startMs: 10, endMs: 500, text: "Hello world!" }], fullText: "Hello world!", wordCount: 2,
  });
  assert.equal(listCapabilities().filter(c => c.kind === "deterministic_tool").length, 6);
  assert.ok(hasCapability("ocr_page_text") && hasCapability("fs_scan_inventory"));
});

test("Doubao sends sequenced PCM, reads gzip timestamps and reuses the transcript", async t => {
  const cacheDir = temp(t);
  const audioPath = join(cacheDir, "sample.wav");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=duration=1", audioPath]);
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  let connections = 0, bytes = 0;
  server.on("connection", (socket, request) => {
    connections++;
    assert.equal(request.headers["x-api-resource-id"], "volc.seedasr.sauc.duration");
    assert.equal(request.headers["x-api-key"], "test");
    let sequence = 1;
    function reply(last: boolean, value: object) {
      const body = gzipSync(JSON.stringify(value));
      const header = Buffer.alloc(12);
      header.set([0x11, last ? 0x93 : 0x91, 0x11, 0]);
      header.writeInt32BE(last ? -2 : 1, 4);
      header.writeUInt32BE(body.length, 8);
      socket.send(Buffer.concat([header, body]));
    }
    socket.on("message", (frame: Buffer) => {
      assert.equal(frame.readInt32BE(4), frame[1] === 0x23 ? -sequence : sequence);
      sequence++;
      assert.equal(frame.readUInt32BE(8), frame.length - 12);
      const data = gunzipSync(frame.subarray(12));
      if (frame[1] === 0x11) {
        const input = JSON.parse(data.toString());
        assert.equal(input.request.model_name, "bigmodel");
        assert.equal(input.audio.rate, 16000);
        reply(false, {});
      } else if (frame[1] === 0x21) bytes += data.length;
      else {
        assert.equal(frame[1], 0x23);
        assert.equal(bytes, 32000);
        reply(true, { result: { text: "Hi there", utterances: [
          { text: "Hi", words: [{ text: "Hi", start_time: 10, end_time: 310 }] },
          { text: "there", start_time: 400, end_time: 900 },
        ] } });
      }
    });
  });
  const asrConfig = { provider: "doubao" as const, baseUrl: "ws://127.0.0.1:" + address.port, apiKey: "test", cacheDir };
  const transcript = await resolveAudioTranscript({ audioPath, asrConfig });
  assert.deepEqual(transcript, { text: "Hi there", durationMs: 1000, source: "remote_asr",
    words: [{ word: "Hi", startMs: 10, endMs: 310 }, { word: "there", startMs: 400, endMs: 900 }] });
  assert.deepEqual(await transcribeAudioDoubao(audioPath, asrConfig), transcript);
  assert.equal(connections, 1);
});

test("Doubao AUC async ASR submits audio, polls query until 20000000, and caches transcript", async t => {
  const dir = temp(t), audioPath = join(dir, "clip.wav"), cacheDir = temp(t);
  const wav = Buffer.alloc(44 + 6400);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + 6400, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(6400, 40);
  writeFileSync(audioPath, wav);
  let submitted = 0, queried = 0, reqId = "";
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    const headers = init?.headers as Record<string, string>;
    assert.equal(headers["x-api-key"], "auc-secret");
    assert.equal(headers["X-Api-Resource-Id"], "volc.seedasr.auc");
    if (target.endsWith("/submit")) {
      submitted++;
      reqId = headers["X-Api-Request-Id"];
      assert.equal(headers["X-Api-Sequence"], "-1");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.request.model_name, "bigmodel");
      assert.ok(body.audio.data.length > 0);
      return new Response("{}", { status: 200, headers: { "x-api-status-code": "20000000", "x-api-message": "OK" } });
    }
    assert.ok(target.endsWith("/query"));
    assert.equal(headers["X-Api-Request-Id"], reqId);
    if (++queried === 1) {
      return new Response("{}", { status: 200, headers: { "x-api-status-code": "20000001", "x-api-message": "Processing" } });
    }
    return new Response(JSON.stringify({
      audio_info: { duration: 1200 },
      result: { text: "Good morning", utterances: [{ text: "Good morning", start_time: 100, end_time: 1100,
        words: [{ text: "Good", start_time: 100, end_time: 450 }, { text: "morning", start_time: 500, end_time: 1100 }] }] },
    }), { status: 200, headers: { "x-api-status-code": "20000000", "x-api-message": "OK" } });
  }) as typeof fetch;

  const asrConfig = {
    provider: "doubao" as const,
    baseUrl: "https://openspeech.bytedance.com/api/v3/auc/bigmodel/submit",
    resourceId: "volc.seedasr.auc",
    apiKey: "auc-secret",
    cacheDir,
    fetchImpl,
    pollIntervalMs: 5,
  };
  const transcript = await resolveAudioTranscript({ audioPath, asrConfig });
  assert.deepEqual(transcript, {
    text: "Good morning", durationMs: 1200, source: "remote_asr",
    words: [{ word: "Good", startMs: 100, endMs: 450 }, { word: "morning", startMs: 500, endMs: 1100 }],
  });
  assert.equal(submitted, 1);
  assert.equal(queried, 2);
  // Cached on second call
  assert.deepEqual(await transcribeAudioDoubao(audioPath, asrConfig), transcript);
  assert.equal(submitted, 1);
});

test("scanned reader images produce OCR text and indexed sentences and tokens", async t => {
  const { raw } = fixture(t);
  const readerPacksDir = temp(t);
  const input = { workId: "one", seriesId: "series:test", title: "One", pdfPath: join(raw, "scan.pdf"),
    includeCover: false, outDir: readerPacksDir };
  const pack = await buildStructuredReaderPack(input);
  assert.equal(pack.pages[0].text, "");
  const file = join(readerPacksDir, "one.json");
  const text = "Go home.";
  const summary = await enrichReaderPacks({ readerPacksDir, llmConfig, requestJson: async ({ images, schemaName }) => {
    assert.match(schemaName, /ocr_page_text/);
    assert.deepEqual(images, [join(readerPacksDir, pack.pages[0].imageRelPath!)]);
    return { pages: [{ pageNumber: 1, text, sentences: [{ sentenceIndex: 0, translationZh: "回家。" }],
      wordGlosses: { go: "去", home: "家" } }] };
  } });
  assert.equal(summary.booksEnriched, 1);
  const [page] = readJson<StructuredReaderPack>(file).pages;
  assert.equal(page.text, text);
  assert.equal(page.sentences[0].translationZh, "回家。");
  assert.deepEqual(page.tokens.filter(w => w.isWord).map(w => w.normalized), ["go", "home"]);
  const direct = await buildStructuredReaderPack({ ...input, llmConfig, requestJson: async () => ({ pages: [{ pageNumber: 1, text }] }) });
  assert.equal(direct.pages[0].text, text);
});

test("planner probes, corrects unknown asset IDs and persists a validated plan and board", async t => {
  const { mediaRoot, sourceRoots } = fixture(t);
  const preparedDir = temp(t);
  const dir = join(preparedDir, "series/demo");
  let round = 0, id = "";
  const { inventory, plan, board } = await scanAndPlanSeries({ preparedDir, seriesKey: "demo", subjectId: "english",
    mediaRoot, sourceRoots, llmConfig, requestJson: async ({ userPrompt }) => {
      round++;
      if (round === 1) {
        id = JSON.parse(userPrompt).tree[0].samples.find((s: { name: string }) => s.name === "book.pdf").assetId;
        return { action: "probe", probes: [{ tool: "probe_pdf_preview", target: id }, { tool: "list_dir_files", target: "raw" }] };
      }
      assert.match(userPrompt, /Unit One/);
      if (round === 3) assert.match(userPrompt, /unknown assetId bogus/);
      return { action: "finalize", title: "Demo", genre: "structured_textbook", collections: ["books"],
        materialSlots: { guides: { status: "present", assetIds: [id] } },
        works: [{ workId: "one", title: "One", order: 1, assets: [{ role: "guides", assetIds: [round === 2 ? "bogus" : id] }] }],
        reviewFlags: [] };
    } });
  assert.equal(round, 3);
  assert.equal(validateContract("seriesPlan", plan).ok, true);
  assert.deepEqual(readJson(join(dir, "raw-inventory.json")), inventory);
  assert.deepEqual(readJson(join(dir, "series-plan.json")), plan);
  assert.equal(plan.materialSlots.student_book.status, "missing");
  assert.equal(plan.reviewFlags.length, 3);
  for (const status of ["ready", "fallback_available", "missing_required"]) assert.ok(board.tasks.some(task => task.status === status));
});

test("planner expands selectors, skips duplicates and warnings and merges work assets into slots", async t => {
  const mediaRoot = temp(t);
  for (const dir of ["unit1/extra", "unit1/skip", "unit10"]) mkdirSync(join(mediaRoot, dir), { recursive: true });
  for (const name of ["one.srt", "other.srt", "one.txt", "extra/one2.srt", "skip/one3.srt"]) {
    writeFileSync(join(mediaRoot, "unit1", name), name);
  }
  writeFileSync(join(mediaRoot, "unit1/one-copy.srt"), "one.srt");
  writeFileSync(join(mediaRoot, "unit1/one-empty.srt"), "");
  writeFileSync(join(mediaRoot, "unit10/one.srt"), "outside");
  const selector = { dirPrefix: "unit1", mediaKinds: ["subtitle"], nameRegex: "^one", excludeDirPrefixes: ["unit1/skip"] };
  let round = 0;
  const { inventory, plan } = await scanAndPlanSeries({ mediaRoot, sourceRoots: ["unit1", "unit10"], preparedDir: temp(t),
    seriesKey: "demo", subjectId: "english", llmConfig, requestJson: async ({ userPrompt }) => {
      round++;
      if (round === 2) assert.match(userPrompt, /Invalid regular expression/);
      if (round === 3) assert.match(userPrompt, /No assets matched selector/);
      const match = [selector, { ...selector, nameRegex: round === 1 ? "[" : round === 2 ? "^absent" : "^one2" }];
      return { action: "finalize", title: "Demo", genre: "structured_textbook", collections: ["books"],
        materialSlots: { subtitles: { status: "partial", match: [{ ...selector, nameRegex: "^one2" }] } },
        works: [{ workId: "one", title: "One", order: 1, assets: [{ role: "subtitles", match }] }], reviewFlags: [] };
    } });
  const ids = ["unit1/extra/one2.srt", "unit1/one-copy.srt"].map(path => inventory.assets.find(a => a.localRelPath === path)!.assetId);
  assert.equal(round, 3);
  assert.deepEqual(plan.works[0].assets, [{ role: "subtitles", assetIds: ids }]);
  assert.deepEqual(plan.materialSlots.subtitles, { status: "partial", assetIds: ids });
  assert.equal(validateContract("seriesPlan", plan).ok, true);
});

test("planner retries invalid JSON and schema errors and extracts JSON surrounded by prose", async t => {
  const mediaRoot = temp(t);
  mkdirSync(join(mediaRoot, "raw"));
  writeFileSync(join(mediaRoot, "raw", "notes.txt"), "notes");
  let calls = 0;
  const { plan } = await scanAndPlanSeries({ mediaRoot, sourceRoots: ["raw"], preparedDir: temp(t),
    seriesKey: "demo", subjectId: "english", llmConfig, requestJson: async request => {
      calls++;
      if (calls === 2) assert.match(request.userPrompt, /invalid JSON content for intake_decision/);
      if (calls === 3) assert.match(request.userPrompt, /invalid LLM JSON at .*title/);
      const content = calls === 1 ? "{bad}" : calls === 2 ? '{"action":"finalize"}' :
        '计划如下。\n{"action":"finalize","title":"Demo","genre":"structured_textbook","collections":["books"],"materialSlots":{},"works":[],"reviewFlags":[]}\n以上。';
      return requestOpenAiJson({ ...request, fetchImpl: async () => Response.json({ choices: [{ message: { content } }] }) });
    } });
  assert.equal(calls, 3);
  assert.equal(plan.title, "Demo");
});
