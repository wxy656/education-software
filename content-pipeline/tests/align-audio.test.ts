import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { alignPagesToWordTimestamps, buildStructuredReaderPack, tokenizeReaderPage } from "../src/v6/index.js";
import { writeJson } from "../src/v6/io.js";

function page(text: string, pageNumber: number) {
  return { pageNumber, pdfPage: pageNumber + 1, text, isCover: !pageNumber, ...tokenizeReaderPage(text) };
}

test("story anchors survive publisher credits, number spelling, ASR errors and an omitted sentence", () => {
  const pages = [page("Hi, Fly Guy! Story and pictures by Tedd Arnold.", 0),
    page("Chapter 1. Mother Bear wakes up.", 1), page("Wow! She runs home.", 2)];
  const words = ("This is Audible Kids. Scholastic audio presents. Hi, Fly Guy! Story and pictures by Ted Arnold. " +
    "Chapter one. Mother Bare wakes up. musical interlude She run home.").split(" ")
    .map((word, i) => ({ word, startMs: i * 600, endMs: i * 600 + 200 }));
  const aligned = alignPagesToWordTimestamps(pages, words, 18000);
  assert.deepEqual(aligned, alignPagesToWordTimestamps(pages, words, 18000));
  const [cover, first, second] = aligned;
  assert.equal(cover.audioStartMs, 0);
  assert.equal(cover.sentences[0].startMs, 4100);
  assert.equal(cover.audioEndMs, first.audioStartMs);
  assert.equal(first.audioStartMs, 9500);
  assert.equal(first.sentences[0].endMs, 10650);
  assert.equal(first.sentences[1].startMs, 10700);
  assert.equal(second.sentences[1].startMs, 14400);
  let last = -1;
  for (const s of aligned.flatMap(p => p.sentences)) {
    assert.ok(s.startMs! > last && s.endMs! > s.startMs!);
    last = s.endMs!;
  }
});

test("chapter OCR merges bubbles and re-extraction preserves enrichment when adding the cover", async t => {
  const outDir = mkdtempSync(join(tmpdir(), "align-test-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const pdfPath = join(outDir, "book.pdf");
  if (spawnSync("python3", ["-c", "import pypdfium2, PIL"]).status) return t.skip("Requires PDFium and Pillow");
  const result = spawnSync("python3", ["-c", `
import pypdfium2, sys
with pypdfium2.PdfDocument.new() as pdf:
    for i in range(3): pdf.new_page(200, 300).close()
    pdf.save(sys.argv[1])`, pdfPath]);
  assert.equal(result.status, 0);
  const options = { outDir, pdfPath, title: "Wake!", workId: "book", seriesId: "series:test",
    coverText: "Wake! Written by Ann.", preExtractedPages: [{ pdfPage: 3, text: "Wake up!", speechBubbles: ["Wake up!", "Hi!"] }] };
  const old = await buildStructuredReaderPack({ ...options, includeCover: false });
  const p = old.pages[0];
  assert.equal(p.text, "Wake up! Hi!");
  p.sentences[0].text = "WAKE up.";
  p.sentences[0].translationZh = "醒醒！";
  p.wordGlosses = { wake: "醒来" };
  p.phraseGlosses = { "wake up": "醒醒" };
  writeJson(join(outDir, "book.json"), old);
  const { pages } = await buildStructuredReaderPack(options);
  assert.equal(pages[0].isCover, true);
  assert.equal(pages[0].text, options.coverText);
  assert.equal(pages[1].sentences[0].translationZh, "醒醒！");
  assert.deepEqual(pages[1].wordGlosses, p.wordGlosses);
  assert.deepEqual(pages[1].phraseGlosses, p.phraseGlosses);
});
