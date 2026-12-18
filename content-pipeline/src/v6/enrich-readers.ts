import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { StructuredReaderPack } from "@education-software/contracts";
import type { Static } from "@sinclair/typebox";
import { optionalJson, readJson, writeJson } from "./io.js";
import { tokenizeReaderPage } from "./extract-readers.js";
import { TransientOpenAiError } from "./openai-llm.js";
import { semanticCachePath, validateSemanticJson, type SemanticStageOptions } from "./semantic-cache.js";
import { createLimiter } from "./task-scheduler.js";
import { READER_BATCH_SIZE, ReaderEnrichment, readingCapabilities, readerWords, runReadingEnrichmentBundle } from "./pipeline/capabilities/reading.js";

function glosses(entries: Record<string, string>, accept: (key: string) => boolean) {
  return Object.fromEntries(Object.entries(entries)
    .map(([key, value]) => [key.trim().toLowerCase(), value.trim()])
    .filter(([key, value]) => value && accept(key)));
}

export interface EnrichReaderOptions extends Pick<SemanticStageOptions, "cacheDir" | "llmConfig" | "requestJson"> {
  readerPacksDir: string;
  workIds?: readonly string[];
  concurrency?: number;
  force?: boolean;
}

export async function enrichReaderPacks(options: EnrichReaderOptions) {
  const { readerPacksDir, concurrency = 6, force } = options;
  const files = options.workIds?.map(id => id + ".json") ?? readdirSync(readerPacksDir).filter(name => name.endsWith(".json") && name !== "index.json");
  const summary = { booksTotal: files.length, booksEnriched: 0, booksCached: 0, sentencesTranslated: 0,
    wordGlossesCount: 0, phraseGlossesCount: 0, missingWords: 0 };
  const limit = createLimiter(concurrency);
  const stage = { ...options, semanticMode: "llm" as const };
  await Promise.all(files.map(file => limit(async () => {
    const pack = readJson<StructuredReaderPack>(join(readerPacksDir, file));
    const pages = pack.pages.map(page => ({
      pageNumber: page.pageNumber, sentences: page.sentences.map(({ sentenceIndex, text }) => ({ sentenceIndex, text })),
      words: readerWords(page),
    }));
    const missing = (i: number) => pages[i].words.filter(word => !pack.pages[i].wordGlosses?.[word]?.trim());
    const needsTranslation = (i: number) => pack.pages[i].sentences.some(s => !s.translationZh?.trim());
    const needsGlosses = (i: number) => missing(i).length > 0 || (!!pack.pages[i].text.trim() && !pack.pages[i].phraseGlosses);
    const incomplete = (i: number) => needsTranslation(i) || needsGlosses(i);
    const scans = new Set(pack.pages.filter(p => options.llmConfig && !p.text.trim()).map(p => p.pageNumber));
    const pending = pages.filter((p, i) => !scans.has(p.pageNumber) && (force || incomplete(i)));

    function merge(result: Static<typeof ReaderEnrichment>) {
      for (const [i, page] of pack.pages.entries()) {
        const data = result.pages.find(p => p.pageNumber === page.pageNumber);
        if (!data) continue;
        if (scans.has(page.pageNumber) && data.text) {
          page.text = data.text.trim();
          Object.assign(page, tokenizeReaderPage(page.text));
          pages[i].words = readerWords(page);
        }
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
    if (pending.length || scans.size) {
      const chunkSize = READER_BATCH_SIZE;
      const scanned = pack.pages.filter(p => scans.has(p.pageNumber));
      for (let offset = 0; offset < scanned.length; offset += chunkSize) {
        const batch = scanned.slice(offset, offset + chunkSize);
        merge(await runReadingEnrichmentBundle({
          capabilities: readingCapabilities, force, scope: `${pack.workId}:scan-${offset}`,
          pages: batch.map(({ pageNumber }) => ({ pageNumber, sentences: [], words: [] })),
          images: batch.map(p => {
            if (!p.imageRelPath) throw new Error(`Missing OCR image: ${pack.workId} page ${p.pageNumber}`);
            return join(readerPacksDir, p.imageRelPath);
          }),
          stage: { ...stage, runLimited: async send => { requested = true; return send(); } },
        }));
      }
      for (let offset = 0; offset < pending.length; offset += chunkSize) {
        const batch = pending.slice(offset, offset + chunkSize);
        const scope = pending.length <= chunkSize ? "book" : `chunk-${offset}`;
        const batchPages = new Set(batch.map(p => p.pageNumber));
        const legacy = semanticCachePath(stage, "enrich-readers", pack.workId, scope, "v1", {}, batch);
        const saved = !force && legacy && optionalJson(legacy);
        if (saved) {
          merge(validateSemanticJson(ReaderEnrichment, saved, pack.workId));
          if (!pages.some((p, i) => batchPages.has(p.pageNumber) && incomplete(i))) continue;
        }
        const capabilities = readingCapabilities.slice(1).filter(cap => force || pages.some((p, i) =>
          batchPages.has(p.pageNumber) && (cap.id === "translate_sentences" ? needsTranslation(i) : needsGlosses(i))));
        merge(await runReadingEnrichmentBundle({ capabilities, pages: batch, force, scope: `${pack.workId}:${scope}`,
          stage: { ...stage, runLimited: async send => {
            requested = true;
            try { return await send(); } catch (error) {
              if (error instanceof TransientOpenAiError) return send();
              throw error;
            }
          } },
        }));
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
