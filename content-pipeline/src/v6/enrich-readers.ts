import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { StructuredReaderPack, StructuredReaderPage } from "@education-software/contracts";
import { artifactIdOf, computeDigest, evaluateArtifact, writeArtifact } from "../pipeline/artifacts.js";
import type { PipelineStateDb } from "../pipeline/state-db.js";
import { syncArtifact } from "./step1-pipeline.js";
import { mediaFingerprint } from "./media-render.js";
import type { Static } from "@sinclair/typebox";
import { optionalJson, readJson, writeJson } from "./io.js";
import { postArtifactPath, restoreEnrichment, tokenizeReaderPage, type ReaderGlossPage } from "./extract-readers.js";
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
  postDir?: string;
  overrideLocked?: boolean;
  stateDb?: PipelineStateDb;
  readonlyRoots?: readonly string[];
}

type WorkOptions = Omit<EnrichReaderOptions, "readerPacksDir" | "workIds" | "concurrency"> & {
  workId: string; seriesKey?: string; pages: StructuredReaderPage[]; readerPacksDir?: string;
};

function enrichmentData(source: StructuredReaderPage[]) {
  return { pages: source.map(({ pageNumber, pdfPage, half, text, sentences, wordGlosses, phraseGlosses }) => ({
    pageNumber, pdfPage, ...(half && { half }), text, ...(wordGlosses && { wordGlosses }), ...(phraseGlosses && { phraseGlosses }),
    sentences: sentences.map(({ sentenceIndex, text, translationZh }) => ({ sentenceIndex, text, ...(translationZh && { translationZh }) })),
  })) };
}

export async function enrichReaderWork(options: WorkOptions & { postDir: string }) {
  const pages = structuredClone(options.pages);
  await enrichPages({ ...options, pages });
  return enrichmentData(pages);
}

async function enrichPages(options: WorkOptions) {
  const { workId, seriesKey = workId.split(":")[0], pages: source, readerPacksDir, postDir, force, stateDb, readonlyRoots } = options;
  const artifactType = "reader-enrichments";
  const filePath = postDir && postArtifactPath(postDir, artifactType, workId);
  const inputDigest = filePath && computeDigest(await Promise.all(source.map(async page => ({
    pageNumber: page.pageNumber, text: page.text, sentences: page.sentences.map(s => s.text),
    scan: !page.text.trim() && readerPacksDir && page.imageRelPath
      ? await mediaFingerprint(join(readerPacksDir, page.imageRelPath)) : undefined,
  }))));
  const existing = filePath ? evaluateArtifact<{ pages: ReaderGlossPage[] }>(filePath, inputDigest!, options) : undefined;
  if (existing?.status === "ready" || existing?.status === "locked") {
    restoreEnrichment(source, existing.envelope!.data.pages);
    if (existing.status === "locked") {
      syncArtifact(stateDb, filePath!, existing.envelope!);
      return { requested: false, changed: true };
    }
  }
  const stage = { ...options, semanticMode: "llm" as const };
  const pages = source.map(page => ({
    pageNumber: page.pageNumber, sentences: page.sentences.map(({ sentenceIndex, text }) => ({ sentenceIndex, text })),
    words: readerWords(page),
  }));
  const missing = (i: number) => pages[i].words.filter(word => !source[i].wordGlosses?.[word]?.trim());
  const needsTranslation = (i: number) => source[i].sentences.some(s => !s.translationZh?.trim());
  const needsGlosses = (i: number) => missing(i).length > 0 || (!!source[i].text.trim() && !source[i].phraseGlosses);
  const incomplete = (i: number) => needsTranslation(i) || needsGlosses(i);
  const scans = new Set(source.filter(p => (options.llmConfig || (postDir && options.requestJson)) && !p.text.trim()).map(p => p.pageNumber));
  const pending = pages.filter((p, i) => !scans.has(p.pageNumber) && (force || incomplete(i)));

  function merge(result: Static<typeof ReaderEnrichment>) {
    for (const [i, page] of source.entries()) {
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
  if (!pending.length && !scans.size && existing?.status === "ready") {
    syncArtifact(stateDb, filePath!, existing.envelope!);
    return { requested: false, changed: true };
  }
  if (pending.length || scans.size) {
    const chunkSize = READER_BATCH_SIZE;
    const scanned = source.filter(p => scans.has(p.pageNumber));
    for (let offset = 0; offset < scanned.length; offset += chunkSize) {
      const batch = scanned.slice(offset, offset + chunkSize);
      merge(await runReadingEnrichmentBundle({
        capabilities: readingCapabilities, force, scope: `${workId}:scan-${offset}`,
        pages: batch.map(({ pageNumber }) => ({ pageNumber, sentences: [], words: [] })),
        images: batch.map(p => {
          if (!readerPacksDir || !p.imageRelPath) throw new Error(`Missing OCR image: ${workId} page ${p.pageNumber}`);
          return join(readerPacksDir, p.imageRelPath);
        }),
        stage: { ...stage, runLimited: async send => { requested = true; return send(); } },
      }));
    }
    for (let offset = 0; offset < pending.length; offset += chunkSize) {
      const batch = pending.slice(offset, offset + chunkSize);
      const scope = pending.length <= chunkSize ? "book" : `chunk-${offset}`;
      const batchPages = new Set(batch.map(p => p.pageNumber));
      const legacy = semanticCachePath(stage, "enrich-readers", workId, scope, "v1", {}, batch);
      const saved = !force && legacy && optionalJson(legacy);
      if (saved) {
        merge(validateSemanticJson(ReaderEnrichment, saved, workId));
        if (!pages.some((p, i) => batchPages.has(p.pageNumber) && incomplete(i))) continue;
      }
      const capabilities = readingCapabilities.slice(1).filter(cap => force || pages.some((p, i) =>
        batchPages.has(p.pageNumber) && (cap.id === "translate_sentences" ? needsTranslation(i) : needsGlosses(i))));
      merge(await runReadingEnrichmentBundle({ capabilities, pages: batch, force, scope: `${workId}:${scope}`,
        stage: { ...stage, runLimited: async send => {
          requested = true;
          try { return await send(); } catch (error) {
            if (error instanceof TransientOpenAiError) return send();
            throw error;
          }
        } },
      }));
    }
  }
  if (filePath) {
    const partial = pages.some((_, i) => incomplete(i));
    const envelope = writeArtifact(filePath, {
      artifactId: artifactIdOf("post", artifactType, workId), stage: "post", artifactType, workId, seriesKey,
      producerNode: "enrich-reader", producerVersion: "1", inputDigest: inputDigest!,
      dependencies: {}, diagnostics: [], data: enrichmentData(source),
    }, readonlyRoots);
    syncArtifact(stateDb, filePath, envelope, partial);
  }
  return { requested, changed: !!(pending.length || scans.size) };
}

export async function enrichReaderPacks(options: EnrichReaderOptions) {
  const { readerPacksDir, concurrency = 6 } = options;
  const files = options.workIds?.map(id => id + ".json") ?? readdirSync(readerPacksDir).filter(name => name.endsWith(".json") && name !== "index.json");
  const summary = { booksTotal: files.length, booksEnriched: 0, booksCached: 0, sentencesTranslated: 0,
    wordGlossesCount: 0, phraseGlossesCount: 0, missingWords: 0 };
  const limit = createLimiter(concurrency);
  await Promise.all(files.map(file => limit(async () => {
    const pack = readJson<StructuredReaderPack>(join(readerPacksDir, file));
    const { requested, changed } = await enrichPages({ ...options, workId: pack.workId,
      seriesKey: pack.seriesId.replace(/^series:/, ""), pages: pack.pages });
    if (changed) writeJson(join(readerPacksDir, pack.workId + ".json"), pack, options.readonlyRoots);
    if (requested) summary.booksEnriched++;
    else summary.booksCached++;
    for (const page of pack.pages) {
      summary.sentencesTranslated += page.sentences.filter(s => s.translationZh?.trim()).length;
      summary.wordGlossesCount += Object.keys(page.wordGlosses ?? {}).length;
      summary.phraseGlossesCount += Object.keys(page.phraseGlosses ?? {}).length;
      summary.missingWords += readerWords(page).filter(word => !page.wordGlosses?.[word]?.trim()).length;
    }
  })));
  return summary;
}
