import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { artifactFilePath, artifactIdOf, computeDigest, evaluateArtifact, writeArtifact } from "../pipeline/artifacts.js";
import type { PipelineStateDb } from "../pipeline/state-db.js";
import { syncArtifact } from "./step1-pipeline.js";
import { promisify } from "node:util";
import type { GraphConcept, StructuredReaderPack, StructuredReaderPage, StructuredReaderToken } from "@education-software/contracts";
import { resolveFfmpegBinary } from "../atoms/media-ffmpeg.js";
import { checkContract } from "../contract.js";
import { optionalJson, writeJson } from "./io.js";
import { alignKnownAudio } from "./pipeline/capabilities/media.js";
import { readingCapabilities, READER_BATCH_SIZE, runReadingEnrichmentBundle } from "./pipeline/capabilities/reading.js";
import type { SemanticStageOptions } from "./semantic-cache.js";
import { mediaFingerprint, renderReaderPages, type PreparedReaderPage } from "./media-render.js";
import { isTeacherMetaConcept } from "@education-software/knowledge-graph";
import { baseLexeme, concept, normalizePrototype, strategiesFor, taxonomyIds, themesFor } from "./canonical-key.js";
import { detectNames, normalizeOptions, type ProfileBuilder, unique, wordsIn } from "./profile.js";
import { lockAnchor, type ChapterSource, type ReaderSource } from "./source-data.js";

const readerCharacters = ["Jupe", "Zog", "Monster", "Bonk", "Lurk", "Uzzle", "Hopper", "Cub", "Maria", "Carlos"];
const flyCharacters = ["Buzz", "Fly Guy", "Fly Girl", "Liz", "Mom", "Dad", "Grandma", "Grandpa"];

export function planVocabulary(vocab: ReaderSource["lessonPlan"]["vocabulary"]) {
  const normalize = (words: string[]) => unique(words.map(word => word
    .replace(/^(?:story\s+critical|enrichment)\s*:\s*/i, "")
    .replace(/\s*\((?:n|v|adj|adv|prep|pron|conj|interj)\.?\)\s*$/i, "").trim()).filter(Boolean));
  const contentWords = normalize([...(vocab.storyWords ?? []), ...(vocab.contentWords ?? []), ...(vocab.contentVocabulary ?? []),
    ...(vocab.storyWordsStructured ?? []).map(word => word.word), ...(vocab.contentVocabularyStructured ?? []).map(word => word.word)]);
  return [[normalize(vocab.highFrequencyWords ?? []), "sight_word"], [contentWords, "lexeme"]] as const;
}

export function storyAnchor(source: ReaderSource, workId: string, term: string, quote: string, originalItemNo: string) {
  const words = (text: string) => " " + wordsIn(text).join(" ").toLowerCase() + " ";
  const key = words(term);
  const pages = source.uniqueStoryPages ?? [];
  const page = pages.find(p => words(p.text).includes(key)) ?? pages[0];
  return lockAnchor(source.book, workId, { pdfPage: page?.pdfPage ?? 1, quote, originalItemNo });
}

export function extractReader({ profile, atom, asset, learn }: ProfileBuilder, source: ReaderSource, rule = true): void {
  const { work } = profile;
  const plan = source.lessonPlan;
  const text = plan.aboutTheBook;
  const audio = source.audio && asset(source.audio.assetId);
  work.synopsis = text || undefined;
  work.wordCount = plan.wordCount ?? undefined;
  work.durationMs = audio?.durationMs;
  work.mediaStatus = audio?.durationMs ? "ready" : "missing";
  work.strategyIds = strategiesFor(plan.readingStrategy, plan.comprehensionSkill, ...(plan.objectives ?? []));
  if (rule) {
    work.characters = detectNames(`${work.title} ${text ?? ""}`, readerCharacters);
    if (work.characters.some(name => ["Jupe", "Zog", "Monster", "Bonk", "Lurk", "Uzzle"].includes(name))) {
      work.storyUniverse = "RAZ Monsters";
    }
    work.discourseProfile = /nonfiction|informational|explains|learn about/i.test(text ?? "")
      ? { kind: "nonfiction", topic: work.title, mainIdea: work.synopsis }
      : { kind: "story", characters: work.characters, events: text ? [text] : [] };
    const themes = themesFor(work.title, text, ...(plan.vocabulary.storyWords ?? []), ...(plan.vocabulary.contentWords ?? []));
    work.themeIds = themes.length ? themes : [work.strategyIds.includes("problem_and_solution") ? "problem_solving" : "daily_routines"];
  }
  work.skillDimensionIds = taxonomyIds("skillDimensions", ["decoding_reading", "listening_comprehension", "oral_expression"]);
  const reading = atom("reader_text", "reader_text", "story_read_aloud", lockAnchor(source.book, work.workId, { pdfPage: source.uniqueStoryPages?.[0]?.pdfPage ?? 1 }), {
    title: work.title, wordCount: work.wordCount, durationMs: audio?.durationMs, mediaStatus: work.mediaStatus, strategyIds: work.strategyIds,
  });
  if (rule) {
    for (const raw of plan.phonicsOrWordWork ?? []) {
      if (!raw.trim() || /^word work:/i.test(raw)) continue;
      const [heading, ...rest] = raw.split("•", 1)[0].split(":");
      const form = rest.length ? rest.join(":").trim() : raw;
      const subtype = /grammar|mechanics/.test(heading.toLowerCase()) ? "grammar" : "phonics";
      if (!normalizePrototype(form)) continue;
      const target = concept(subtype, form);
      if (!isTeacherMetaConcept(target)) learn(target, reading,
        storyAnchor(source, work.workId, form, raw, heading), "systematic_teach");
    }
    const vocab = plan.vocabulary;
    const partsOfSpeech = new Map([...(vocab.storyWordsStructured ?? []), ...(vocab.contentVocabularyStructured ?? [])]
      .map(({ word, pos }) => [word, pos]));
    for (const [list, subtype] of planVocabulary(vocab)) {
      for (const raw of list) {
        const word = raw.trim();
        if (!normalizePrototype(word)) continue;
        const target = concept(subtype, word, { prototype: baseLexeme(normalizePrototype(word)),
          evidence: `${partsOfSpeech.get(raw) ?? ""} ${text ?? ""}` });
        if (!isTeacherMetaConcept(target)) learn(target, reading,
          storyAnchor(source, work.workId, word, word, "Vocabulary"), "systematic_teach");
      }
    }
  }
  const quizConcepts = profile.concepts.filter(({ subtype }) => ["lexeme", "sight_word", "grammar", "phonics"].includes(subtype));
  const primaryConcepts = ["lexeme", "grammar", "phonics", "sight_word"]
    .flatMap(subtype => quizConcepts.filter(knowledge => knowledge.subtype === subtype)).slice(0, 3);
  const lemmas = (text: string) => wordsIn(text).map(word => baseLexeme(normalizePrototype(word))).join(" ");
  for (const item of source.quiz?.objectiveQuestions ?? []) {
    const flags = source.quizFlags[item.itemNo] ?? [];
    const conflicts = flags.filter(flag => ["ambiguous_wording", "answer_key_suspect", "key_conflict"].includes(flag));
    const options = normalizeOptions(item.options);
    const quiz = atom(`quiz_${item.itemNo}`, "reader_quiz_item", "single_choice", lockAnchor(item.sourceAnchor, work.workId, {
      originalItemNo: String(item.itemNo), quote: item.sourceAnchor.quote ?? item.stem,
    }), { prompt: item.stem, options, correctOptionIds: [item.correctOptionId],
      strategyIds: strategiesFor(item.skillTag), ...(conflicts.length && { conflictFlag: true, conflictNote: conflicts.join(", ") }) });
    if (!rule) continue;
    const evidence = [item.stem, options.find(option => option.optionId === item.correctOptionId)?.text ?? ""]
      .map(text => ` ${lemmas(text)} `);
    const matches = quizConcepts.filter(knowledge => {
      const prototype = lemmas(knowledge.prototype.replaceAll("_", " "));
      return evidence.some(text => text.includes(` ${prototype} `));
    });
    for (const knowledge of matches.length ? matches : primaryConcepts) {
      learn(knowledge, quiz, quiz.sourceAnchor, "unit_assessment");
    }
  }
  for (const item of source.paperItems ?? []) {
    const conflictNote = source.conflicts?.[item.itemRef];
    const generated = item.assessment && item.sourceAnchor.assetId === source.book.assetId && !conflictNote;
    const suffix = item.itemRef.startsWith(work.workId + ":") ? item.itemRef.slice(work.workId.length + 1) : item.itemRef;
    atom(suffix, generated ? "reader_quiz_item" : "paper_or_oral_item", "fill_in_blank", lockAnchor(item.sourceAnchor, work.workId), {
      ...(generated && { origin: "ai_derived" }),
      prompt: item.promptText, answerKey: item.answerKey == null ? undefined : String(item.answerKey),
      ...(conflictNote && { conflictFlag: true, conflictNote }),
    });
  }
  const response = source.quiz?.extendedResponse;
  if (response) atom("quiz_6", "reader_extended_response", "oral_retell",
    lockAnchor(response.sourceAnchor, work.workId, { originalItemNo: "6", quote: response.sourceAnchor.quote ?? response.prompt }),
    { prompt: response.prompt, answerKey: response.referenceAnswer || undefined });
  if (source.worksheet) atom("worksheet", "worksheet", "fill_in_blank",
    lockAnchor(source.worksheet.sourceAnchor, work.workId), { prompt: source.worksheet.instructions || undefined });
  work.conflictFlag = profile.atoms.some(atom => atom.conflictFlag) || undefined;
}

export function extractChapters({ profile, atom, asset, learn }: ProfileBuilder, source: ChapterSource, rule = true): void {
  const { work } = profile;
  work.durationMs = source.audio && asset(source.audio.assetId).durationMs;
  work.wordCount = source.wordCount ?? source.chapters.reduce((total, chapter) => total + chapter.wordCount, 0);
  work.synopsis = source.synopsis || undefined;
  work.difficultyBand = source.difficultyBand;
  work.storyUniverse = "Buzz & Fly Guy";
  work.characters = detectNames(`${work.title} ${source.chapters.map(ch => ch.cleanText).join(" ")}`, flyCharacters);
  work.themeIds = themesFor(work.title.replace(/fly guy/ig, ""), work.synopsis?.replace(/fly guy/ig, ""));
  if (!work.themeIds.length) work.themeIds = ["story_humor"];
  work.skillDimensionIds = taxonomyIds("skillDimensions", ["decoding_reading", "listening_comprehension", "oral_expression"]);
  work.strategyIds = strategiesFor("Retell", "Sequence", "Cause and effect", "Analyze characters");
  work.mediaStatus = work.durationMs ? "ready" : "missing";
  const chapters = new Map<number, ReturnType<typeof atom>>();
  const pageText = (page: number) => source.pageText.find(row => row.pdfPage === page)?.text || undefined;
  for (const chapter of source.chapters) {
    const { chapterNo, startPdfPage, endPdfPage } = chapter;
    const anchor = lockAnchor(source.book, work.workId, { pdfPage: startPdfPage, endPdfPage, quote: pageText(startPdfPage) });
    chapters.set(chapterNo, atom(`chapter_${chapterNo}`, "chapter_reading", "story_read_aloud", anchor,
      { title: chapter.title, passage: chapter.cleanText || undefined, wordCount: chapter.wordCount, strategyIds: work.strategyIds }));
    for (const checkpoint of source.checkpoints.filter(checkpoint => checkpoint.chapterNo === chapterNo)) {
      const anchor = lockAnchor(source.book, work.workId, { pdfPage: checkpoint.startPdfPage, endPdfPage: checkpoint.endPdfPage,
        quote: pageText(checkpoint.startPdfPage) });
      const ref = `chapter_${chapterNo}_p${checkpoint.startPdfPage}`;
      atom(`${ref}_qa`, "chapter_qa", "reading_comprehension_qa", anchor, {
        origin: "ai_derived", prompt: [checkpoint.detailCheckQuestionEn, checkpoint.causeEffectOrInferenceQuestionEn].join("\n"),
        answerKey: JSON.stringify(checkpoint.expectedKeyPointsZh), strategyIds: strategiesFor("Cause and effect", "Make inferences"),
      });
      atom(`${ref}_retell`, "retell_scaffold", "oral_retell", anchor, {
        origin: "ai_derived", prompt: checkpoint.oralRetellPromptEn, passage: checkpoint.targetSentenceFrames.join("\n") || undefined,
        strategyIds: strategiesFor("Retell", "Sequence"),
      });
    }
  }
  if (!rule) return;
  work.discourseProfile = { kind: "story", characters: work.characters, events: source.chapters.map(c => c.title).filter(Boolean) };
  for (const chunk of source.chunks) {
    const anchor = lockAnchor(chunk.sourceAnchor, work.workId);
    const chapter = chapters.get(chunk.chapterNo) ?? [...chapters.values()].find(atom =>
      anchor.pdfPage && anchor.pdfPage >= (atom.sourceAnchor.pdfPage ?? 0) &&
      anchor.pdfPage <= (atom.sourceAnchor.endPdfPage ?? 0));
    if (!chapter) throw new Error(`Chapter unavailable for ${chunk.unitKey} in ${work.workId}`);
    const prototype = chunk.unitKey.split(".").at(-1);
    const displayText = chunk.displayText.trim().replace(/\s+/g, " ");
    learn(concept(/\s/.test(displayText) ? "chunk" : "lexeme", displayText, {
      prototype, meaningBrief: chunk.meaningZh, evidence: anchor.quote ?? work.storyUniverse, examples: anchor.quote ? [anchor.quote] : undefined,
    }), chapter, anchor, "clear_authentic_context", 0.9, { evidenceOrigin: "legacy_curated" });
  }
  const narrative = [
    ["chunk", "because", "connectors_cause_sequence", /\bbecause\b/i],
    ["chunk", "then", "connectors_cause_sequence", /\bthen\b/i],
    ["chunk", "so", "connectors_cause_sequence", /\bso\b(?=\s+(?:he|she|they|we|buzz|fly|i|the)\b)/i],
  ] as const;
  for (const [subtype, prototype, ruleId, rule] of narrative) {
    if (profile.concepts.length >= 10) break;
    const page = source.pageText.find(page => rule.test(page.text));
    const display = page?.text.match(rule)?.[0];
    const chapter = page && [...chapters.values()].find(atom => page.pdfPage >= (atom.sourceAnchor.pdfPage ?? 0)
      && page.pdfPage <= (atom.sourceAnchor.endPdfPage ?? 0));
    if (!page || !display || !chapter) continue;
    learn(concept(subtype, display, { prototype, ruleId, examples: [page.text] }), chapter,
      lockAnchor(source.book, work.workId, { pdfPage: page.pdfPage, quote: page.text }), "clear_authentic_context");
  }
}

const sentenceSegmenter = new Intl.Segmenter("en", { granularity: "sentence" });

export function tokenizeReaderPage(text: string, conceptIndex: ReadonlyMap<string, string> = new Map()) {
  const tokens: StructuredReaderToken[] = [];
  const sentences: StructuredReaderPage["sentences"] = [];
  for (const { segment } of sentenceSegmenter.segment(text)) {
    const sentenceIndex = sentences.length;
    if (!segment.trim()) continue;
    sentences.push({ sentenceIndex, text: segment.trim() });
    for (const piece of segment.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*|\s+|./gu) ?? []) {
      const normalized = normalizePrototype(piece);
      tokens.push({ tokenIndex: tokens.length, text: piece, sentenceIndex, isWord: !!normalized,
        ...(normalized && { normalized }) });
    }
  }
  if (conceptIndex.size) tagReaderTokens(tokens, conceptIndex);
  return { sentences, tokens };
}

function tagReaderTokens(tokens: StructuredReaderToken[], conceptIndex: ReadonlyMap<string, string>) {
  const chunks = [...conceptIndex.keys()].filter(key => /[ _]/.test(key))
    .map(key => ({ words: key.split(/[ _]+/), key })).sort((a, b) => b.words.length - a.words.length);
  for (const [i, token] of tokens.entries()) {
    const word = token.normalized;
    if (!word) continue;
    const chunk = chunks.find(({ words }) => words.every((part, j) => tokens[i + j * 2]?.normalized === part
      && tokens[i + j * 2].sentenceIndex === token.sentenceIndex && (!j || !tokens[i + j * 2 - 1].text.trim())));
    const id = conceptIndex.get(chunk?.key ?? word) ?? conceptIndex.get(baseLexeme(word));
    if (id) token.conceptId = id;
  }
}

async function narration(audioPath?: string) {
  if (!audioPath || !existsSync(audioPath)) return { pauses: [] };
  const ffmpeg = resolveFfmpegBinary();
  if (!ffmpeg) return { pauses: [] };
  const { stderr } = await promisify(execFile)(ffmpeg, ["-nostdin", "-hide_banner", "-i", audioPath,
    "-af", "silencedetect=noise=-35dB:d=0.45", "-f", "null", "-"], { timeout: 120_000 })
    .catch(() => ({ stderr: "" }));
  const time = stderr.match(/Duration: (\d+):(\d+):([\d.]+)/);
  const durationMs = time ? Math.round((+time[1] * 3600 + +time[2] * 60 + +time[3]) * 1000) : undefined;
  const pauses = Array.from(stderr.matchAll(/silence_end: ([\d.]+) \| silence_duration: ([\d.]+)/g),
    ([, end, length]) => Math.round((+end - +length / 2) * 1000));
  return { pauses, durationMs };
}

type TimingOptions = {
  cacheDir?: string; alignMode?: "whisper" | "silence";
  pages: StructuredReaderPage[]; durationMs?: number; audioPath?: string;
};

export async function alignReaderAudioTimings(options: TimingOptions) {
  return (await timeReader(options)).pages;
}

async function timeReader({ pages, durationMs, audioPath, cacheDir, alignMode }: TimingOptions) {
  if (alignMode !== "silence" && audioPath && existsSync(audioPath)) {
    const aligned = await alignKnownAudio(pages, audioPath, cacheDir);
    if (aligned) return aligned;
  }
  const audio = await narration(audioPath);
  const duration = durationMs || audio.durationMs;
  if (!duration) return { pages, durationMs };
  const weights = pages.map(page => {
    const counts = page.sentences.map(() => 0);
    for (const token of page.tokens) if (token.isWord) counts[token.sentenceIndex]++;
    return counts.map(count => Math.max(1, count));
  });
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  const sizes = weights.map(counts => sum(counts) || 1);
  const unit = duration / sum(sizes);
  let consumed = 0;
  let start = 0;
  for (const [i, page] of pages.entries()) {
    consumed += sizes[i];
    const target = Math.round(consumed * unit);
    // Disjoint windows keep adjacent boundaries ordered even for very short pages.
    const window = Math.min(3000, 0.45 * unit * Math.min(sizes[i], sizes[i + 1] ?? 0));
    let end = target;
    let distance = window;
    for (const pause of audio.pauses) {
      if (Math.abs(pause - target) < distance) {
        end = pause;
        distance = Math.abs(pause - target);
      }
    }
    page.audioStartMs = start;
    page.audioEndMs = end;
    let words = 0;
    for (const [j, sentence] of page.sentences.entries()) {
      sentence.startMs = page.sentences[j - 1]?.endMs ?? start;
      words += weights[i][j];
      sentence.endMs = start + Math.round((end - start) * words / sizes[i]);
    }
    start = end;
  }
  return { pages, durationMs: duration };
}

export type ReaderGlossPage = Pick<StructuredReaderPage, "pageNumber" | "pdfPage" | "half" | "text" | "sentences" | "wordGlosses" | "phraseGlosses">;

export function restoreEnrichment(pages: StructuredReaderPage[], previous: ReaderGlossPage[]) {
  const translations = new Map(previous.flatMap(p => p.sentences.filter(s => s.translationZh)
    .map(s => [normalizePrototype(s.text), s.translationZh] as const)));
  const allWordGlosses = new Map<string, [string, string]>();
  const allPhraseGlosses = new Map<string, [string, string]>();
  for (const p of previous) {
    for (const [k, v] of Object.entries(p.wordGlosses ?? {})) {
      const norm = normalizePrototype(k);
      if (norm && !allWordGlosses.has(norm)) allWordGlosses.set(norm, [k, v]);
    }
    for (const [k, v] of Object.entries(p.phraseGlosses ?? {})) {
      const norm = normalizePrototype(k);
      if (norm && !allPhraseGlosses.has(norm)) allPhraseGlosses.set(norm, [k, v]);
    }
  }
  for (const page of pages) {
    const old = previous.find(p => p.pdfPage === page.pdfPage && p.half === page.half)
      ?? previous.find(p => page.text && normalizePrototype(p.text) === normalizePrototype(page.text));
    if (old?.text && !page.text.trim()) {
      page.text = old.text;
      Object.assign(page, tokenizeReaderPage(page.text));
    }
    const pageWordKeys = new Set(page.tokens.map(t => t.normalized).filter(Boolean));
    const pageTextNorm = " " + normalizePrototype(page.text).replaceAll("_", " ") + " ";
    if (old?.wordGlosses) {
      const filtered = Object.fromEntries(Object.entries(old.wordGlosses).filter(([k]) => pageWordKeys.has(normalizePrototype(k))));
      page.wordGlosses = Object.keys(filtered).length ? filtered : old.wordGlosses;
    } else if (allWordGlosses.size && pageWordKeys.size) {
      const matched = Object.fromEntries([...pageWordKeys].map(k => allWordGlosses.get(k!)).filter((e): e is [string, string] => Boolean(e)));
      if (Object.keys(matched).length) page.wordGlosses = matched;
    }
    if (old?.phraseGlosses) {
      const filtered = Object.fromEntries(Object.entries(old.phraseGlosses)
        .filter(([k]) => pageTextNorm.includes(" " + normalizePrototype(k).replaceAll("_", " ") + " ")));
      page.phraseGlosses = Object.keys(filtered).length ? filtered : old.phraseGlosses;
    } else if (allPhraseGlosses.size && page.text.trim()) {
      const matched = Object.fromEntries([...allPhraseGlosses.values()]
        .filter(([k]) => pageTextNorm.includes(" " + normalizePrototype(k).replaceAll("_", " ") + " ")));
      if (Object.keys(matched).length) page.phraseGlosses = matched;
    }
    for (const sentence of page.sentences) {
      const key = normalizePrototype(sentence.text);
      const matched = old?.sentences[sentence.sentenceIndex];
      let zh = matched && matched.text === sentence.text ? matched.translationZh
        : old?.sentences.find(s => normalizePrototype(s.text) === key)?.translationZh ?? translations.get(key);
      if (!zh) {
        for (const prev of previous) {
          for (let i = 0; i < prev.sentences.length; i++) {
            let joined = "", zhJoined = "";
            for (let j = i; j < Math.min(prev.sentences.length, i + 4); j++) {
              const s = prev.sentences[j];
              joined = joined ? joined + " " + s.text : s.text;
              if (s.translationZh) zhJoined += s.translationZh;
              if (normalizePrototype(joined) === key && zhJoined) { zh = zhJoined; break; }
            }
            if (zh) break;
          }
          if (zh) break;
        }
      }
      if (zh) sentence.translationZh = zh;
    }
  }
}

type ReaderIdentity = Pick<StructuredReaderPack, "workId" | "seriesId" | "title">;
type ReaderAlignment = Pick<StructuredReaderPack, "pages" | "durationMs" | "audioAssetId" | "audioRelPath">;
type ReaderAssembly = ReaderIdentity & {
  outDir: string; readonlyRoots?: readonly string[]; preserveEnrichment?: boolean;
  concepts?: readonly Pick<GraphConcept, "conceptId" | "prototype" | "displayText" | "lemma">[];
};
type AlignmentOptions = ReaderIdentity & Omit<ReaderAlignment, "pages"> & Pick<SemanticStageOptions, "llmConfig" | "requestJson"> & {
  includeCover?: boolean; coverText?: string; preExtractedPages?: PreparedReaderPage[];
  cacheDir?: string; alignMode?: "whisper" | "silence";
  pdfPath: string; audioPath?: string; outDir: string; readonlyRoots?: readonly string[];
  postDir?: string; force?: boolean; overrideLocked?: boolean; stateDb?: PipelineStateDb;
};

export function postArtifactPath(postDir: string, type: string, workId: string) {
  return artifactFilePath(basename(postDir) === "post" ? dirname(postDir) : postDir, "post", type, workId);
}

export async function alignReaderWork(options: AlignmentOptions): Promise<ReaderAlignment> {
  const { workId, seriesId, title, pdfPath, audioAssetId, audioRelPath, audioPath, durationMs,
    outDir, readonlyRoots = [], includeCover = true, coverText, preExtractedPages, cacheDir = join(outDir, ".cache"),
    alignMode, llmConfig, requestJson, postDir, stateDb, force } = options;
  const artifactType = "reader-alignments";
  const filePath = postDir && postArtifactPath(postDir, artifactType, workId);
  const inputDigest = filePath && computeDigest({ pdf: await mediaFingerprint(pdfPath),
    audio: audioPath && await mediaFingerprint(audioPath), audioAssetId, audioRelPath, durationMs,
    includeCover, coverText: includeCover && (coverText ?? title), preExtractedPages, alignMode });
  if (filePath) {
    const { status, envelope } = evaluateArtifact<ReaderAlignment>(filePath, inputDigest!, options);
    if (status === "ready" || status === "locked") {
      syncArtifact(stateDb, filePath, envelope!);
      return envelope!.data;
    }
  }
  const images = await renderReaderPages({ pdfPath, workId, outDir, readonlyRoots,
    includeCover, coverFallbackText: coverText ?? title, preExtractedPages });
  if (!images.some(p => !p.isCover)) throw new Error(`No story pages found in ${pdfPath}`);
  if (llmConfig || (postDir && requestJson)) {
    const scans = images.filter(p => !p.text.trim());
    for (let offset = 0; offset < scans.length; offset += READER_BATCH_SIZE) {
      const batch = scans.slice(offset, offset + READER_BATCH_SIZE);
      const result = await runReadingEnrichmentBundle({
        stage: { llmConfig, requestJson, cacheDir, readonlyRoots, semanticMode: "llm" }, force,
        capabilities: readingCapabilities.filter(c => c.id === "ocr_page_text"), scope: `${workId}:scan-${offset}`,
        images: batch.map(p => join(outDir, p.imageRelPath)),
        pages: batch.map(({ pageNumber }) => ({ pageNumber, sentences: [], words: [] })),
      });
      batch.forEach((page, i) => { page.text = result.pages[i].text!.trim(); });
    }
  }
  const timing = await timeReader({ durationMs, audioPath, cacheDir, alignMode,
    pages: images.map(page => ({ ...page, ...tokenizeReaderPage(page.text) })) });
  const data: ReaderAlignment = { pages: timing.pages, ...(timing.durationMs && { durationMs: timing.durationMs }),
    ...(audioAssetId && { audioAssetId }), ...(audioRelPath && { audioRelPath }) };
  if (filePath) {
    syncArtifact(stateDb, filePath, writeArtifact(filePath, {
      artifactId: artifactIdOf("post", artifactType, workId), stage: "post", artifactType, workId,
      seriesKey: seriesId.replace(/^series:/, ""), producerNode: "align-reader", producerVersion: "1",
      inputDigest: inputDigest!, dependencies: {}, diagnostics: [], data,
    }, readonlyRoots));
  }
  return data;
}

export function assembleStructuredReaderPack({ workId, seriesId, title, alignment, enrichment, concepts = [],
  outDir, readonlyRoots, preserveEnrichment = true }: ReaderAssembly & {
    alignment: ReaderAlignment; enrichment?: { pages: ReaderGlossPage[] };
  }): StructuredReaderPack {
  const index = new Map<string, string>();
  for (const c of concepts) {
    for (const form of [c.prototype, c.displayText, c.lemma]) if (form) index.set(normalizePrototype(form), c.conceptId);
  }
  const pages = structuredClone(alignment.pages);
  const previous = enrichment ?? (preserveEnrichment && loadStructuredReaderPack(outDir, workId));
  if (previous) restoreEnrichment(pages, previous.pages);
  if (index.size) for (const page of pages) tagReaderTokens(page.tokens, index);
  const pack: StructuredReaderPack = { workId, seriesId, title, ...alignment, pages, pageCount: pages.length,
    generatedAt: new Date().toISOString() };
  checkContract("structuredReaderPack", pack, workId);
  writeJson(join(outDir, workId + ".json"), pack, readonlyRoots);
  return pack;
}

export async function buildStructuredReaderPack(options: AlignmentOptions & ReaderAssembly): Promise<StructuredReaderPack> {
  return assembleStructuredReaderPack({ ...options, alignment: await alignReaderWork(options) });
}

export function loadStructuredReaderPack(readerPacksDir: string, workId: string): StructuredReaderPack | null {
  if (/[/\\]/.test(workId)) return null;
  const pack = optionalJson<StructuredReaderPack>(join(readerPacksDir, workId + ".json"));
  return pack?.workId === workId ? pack : null;
}
