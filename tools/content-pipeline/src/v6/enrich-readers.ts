import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { StructuredReaderPack } from "@education-software/contracts";
import { Type, type Static } from "@sinclair/typebox";
import { readJson, writeJson } from "./io.js";
import { TransientOpenAiError } from "./openai-llm.js";
import { cachedTask, stageRequest, validateSemanticJson, type SemanticStageOptions } from "./semantic-cache.js";
import { createLimiter } from "./task-scheduler.js";

const Glosses = Type.Record(Type.String(), Type.String());
const Response = Type.Object({
  pages: Type.Array(Type.Object({
    pageNumber: Type.Integer(),
    sentences: Type.Array(Type.Object({ sentenceIndex: Type.Integer(), translationZh: Type.String() })),
    wordGlosses: Glosses, phraseGlosses: Type.Optional(Glosses),
  })),
});

const systemPrompt = `Return only JSON {"pages":[{"pageNumber":1,"sentences":[{"sentenceIndex":0,"translationZh":"..."}],"wordGlosses":{"word":"中文"},"phraseGlosses":{}}]}. Preserve all input numbers and indices.
Translate every sentence into natural, warm, child-friendly Simplified Chinese in story context.
Give EVERY listed word on each page a concise contextual Chinese gloss (2–14 characters). Briefly note the base form for inflections, e.g. 醒来（wake 第三人称单数）. Never skip common words like the, is, up, her, mother.
Include 0–4 natural multi-word phrases per page appearing verbatim (case-insensitive) with Chinese glosses.`;

function glosses(entries: Record<string, string>, accept: (key: string) => boolean) {
  return Object.fromEntries(Object.entries(entries)
    .map(([key, value]) => [key.trim().toLowerCase(), value.trim()])
    .filter(([key, value]) => value && accept(key)));
}

export interface EnrichReaderOptions extends Pick<SemanticStageOptions, "cacheDir" | "llmConfig" | "requestJson"> {
  readerPacksDir: string;
  concurrency?: number;
  force?: boolean;
}

export async function enrichReaderPacks(options: EnrichReaderOptions) {
  const { readerPacksDir, concurrency = 6, force } = options;
  const files = readdirSync(readerPacksDir).filter(name => name.endsWith(".json") && name !== "index.json");
  const summary = { booksTotal: files.length, booksEnriched: 0, booksCached: 0, sentencesTranslated: 0,
    wordGlossesCount: 0, phraseGlossesCount: 0, missingWords: 0 };
  const limit = createLimiter(concurrency);
  const stage = { ...options, semanticMode: "llm" as const };
  await Promise.all(files.map(file => limit(async () => {
    const pack = readJson<StructuredReaderPack>(join(readerPacksDir, file));
    const pages = pack.pages.map(({ pageNumber, sentences, tokens }) => ({
      pageNumber, sentences: sentences.map(({ sentenceIndex, text }) => ({ sentenceIndex, text })),
      words: [...new Set(tokens.filter(t => t.isWord).map(t => (t.normalized ?? t.text).toLowerCase()))],
    }));
    const missing = (i: number) => pages[i].words.filter(word => !pack.pages[i].wordGlosses?.[word]?.trim());
    const incomplete = (i: number) => pack.pages[i].sentences.some(s => !s.translationZh?.trim()) || missing(i).length;
    const pending = pages.filter((_, i) => force || incomplete(i));

    function merge(result: Static<typeof Response>) {
      for (const [i, page] of pack.pages.entries()) {
        const data = result.pages.find(p => p.pageNumber === page.pageNumber);
        if (!data) continue;
        for (const sentence of page.sentences) {
          const zh = data.sentences.find(s => s.sentenceIndex === sentence.sentenceIndex)?.translationZh.trim();
          if (zh && (force || !sentence.translationZh?.trim())) sentence.translationZh = zh;
        }
        page.wordGlosses = { ...page.wordGlosses, ...glosses(data.wordGlosses,
          key => pages[i].words.includes(key) && (force || !page.wordGlosses?.[key]?.trim())) };
        const text = page.text.toLowerCase();
        page.phraseGlosses = { ...glosses(data.phraseGlosses ?? {},
          key => /\S+\s+\S+/.test(key) && text.includes(key)), ...(!force && page.phraseGlosses) };
      }
    }

    let requested = false;
    if (pending.length) {
      const chunkSize = 12;
      for (let offset = 0; offset < pending.length; offset += chunkSize) {
        const batch = pending.slice(offset, offset + chunkSize);
        const scope = pending.length <= chunkSize ? "book" : `chunk-${offset}`;
        const batchPages = new Set(batch.map(p => p.pageNumber));
        await cachedTask(stage, "enrich-readers", pack.workId, scope, "v1", {}, batch, value => {
          if (force) return undefined;
          const cached = validateSemanticJson(Response, value, pack.workId);
          merge(cached);
          return pages.some((p, i) => batchPages.has(p.pageNumber) && incomplete(i)) ? undefined : cached;
        }, async () => {
          requested = true;
          const request = stageRequest(stage);
          const send = () => request({ systemPrompt, userPrompt: JSON.stringify({ pages: batch }),
            schemaName: "reader_enrichment", schema: Response, jsonObject: true });
          const result = await send().catch(error => {
            if (error instanceof TransientOpenAiError) return send();
            throw error;
          });
          merge(result);
          return result;
        });
      }
      writeJson(join(readerPacksDir, pack.workId + ".json"), pack);
    }
    if (requested) summary.booksEnriched++;
    else summary.booksCached++;
    for (const [i, page] of pack.pages.entries()) {
      summary.sentencesTranslated += page.sentences.filter(s => s.translationZh?.trim()).length;
      summary.wordGlossesCount += Object.keys(page.wordGlosses ?? {}).length;
      summary.phraseGlossesCount += Object.keys(page.phraseGlosses ?? {}).length;
      summary.missingWords += missing(i).length;
    }
  })));
  return summary;
}
