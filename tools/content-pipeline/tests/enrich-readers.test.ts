import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { StructuredReaderPackSchema, type StructuredReaderPack } from "@education-software/contracts";
import { Value } from "@sinclair/typebox/value";
import { enrichReaderPacks } from "../src/v6/enrich-readers.js";
import { readJson, writeJson } from "../src/v6/io.js";
import { TransientOpenAiError } from "../src/v6/openai-llm.js";

test("reader enrichment preserves pack metadata, filters glosses and reuses complete results", async t => {
  const readerPacksDir = mkdtempSync(join(tmpdir(), "readers-"));
  t.after(() => rmSync(readerPacksDir, { recursive: true, force: true }));
  const file = join(readerPacksDir, "wake.json");
  const text = "Wake up, wake up!";
  const page = {
    pageNumber: 1, pdfPage: 2, imageRelPath: "images/1.jpg", text,
    sentences: [{ sentenceIndex: 0, text, startMs: 100, endMs: 900 }],
    tokens: ["Wake", "up", ",", "wake", "up", "!"].map((text, tokenIndex) => ({
      tokenIndex, text, sentenceIndex: 0, isWord: /[a-z]/.test(text),
      ...(tokenIndex === 0 && { normalized: "wake", conceptId: "verb-wake" }),
    })),
  };
  const pack = { workId: "wake", seriesId: "raz", title: "Wake", pageCount: 1, generatedAt: "today", pages: [page] };
  writeJson(file, pack);
  writeJson(join(readerPacksDir, "index.json"), {});
  let calls = 0;
  const options = { readerPacksDir, cacheDir: join(readerPacksDir, "cache"),
    requestJson: async ({ userPrompt }: { userPrompt: string }) => {
      assert.deepEqual(JSON.parse(userPrompt).pages, [{ pageNumber: 1, sentences: [{ sentenceIndex: 0, text }], words: ["wake", "up"] }]);
      if (++calls === 1) throw new TransientOpenAiError("busy");
      return { pages: [{ pageNumber: 1, sentences: [{ sentenceIndex: 0, translationZh: "醒醒，快醒醒！" }],
        wordGlosses: { Wake: "醒来", UP: calls === 2 ? " " : "起来" },
        phraseGlosses: { "Wake UP": "醒醒", "stand up": "站起来" } }] };
    },
  };
  assert.equal((await enrichReaderPacks(options)).missingWords, 1);
  assert.deepEqual(await enrichReaderPacks(options), { booksTotal: 1, booksEnriched: 1, booksCached: 0,
    sentencesTranslated: 1, wordGlossesCount: 2, phraseGlossesCount: 1, missingWords: 0 });
  const enriched = readJson<StructuredReaderPack>(file);
  assert.ok(Value.Check(StructuredReaderPackSchema, enriched));
  assert.deepEqual(enriched, { ...pack, pages: [{ ...page,
    sentences: [{ ...page.sentences[0], translationZh: "醒醒，快醒醒！" }],
    wordGlosses: { wake: "醒来", up: "起来" }, phraseGlosses: { "wake up": "醒醒" } }] });
  assert.equal((await enrichReaderPacks({ ...options, cacheDir: undefined })).booksCached, 1);
  writeJson(file, pack);
  assert.equal((await enrichReaderPacks(options)).booksCached, 1);
  assert.deepEqual(readJson(file), enriched);
  assert.equal(calls, 3);
  await enrichReaderPacks({ ...options, force: true });
  assert.equal(calls, 4);
});
