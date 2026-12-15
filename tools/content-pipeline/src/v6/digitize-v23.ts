import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Type, type TSchema } from "@sinclair/typebox";
import type { ExerciseItem, KnowledgeGraphPackage, LearningAtom } from "@education-software/contracts";
import {
  buildDefaultLessonsAndExerciseSets, exportKnowledgeGraphPackage, validateElectronicExerciseSets, writeKnowledgeGraphSqlite,
} from "@education-software/knowledge-graph";
import { writeMediaAtomically } from "../atoms/media-ffmpeg.js";
import { outputPath } from "../output-path.js";
import { writeJson } from "./io.js";
import { mediaFingerprint } from "./media-render.js";
import { renderItemIllustration } from "./offline-media-prep.js";
import type { OpenAiJsonRequester } from "./openai-llm.js";
import { cachedTask, semanticHash, stageRequest, validateSemanticJson } from "./semantic-cache.js";
import type { ResolvedOpenAiConfig } from "./semantic-config.js";
import { createLimiter, DEFAULT_PIPELINE_CONCURRENCY } from "./task-scheduler.js";

export interface DigitizeV23Options {
  graphDb: string;
  mediaRoot: string;
  outDir: string;
  llmConfig?: ResolvedOpenAiConfig;
  llmCacheDir?: string;
  fetchImpl?: typeof fetch;
  requestJson?: OpenAiJsonRequester;
  ttsProvider?: "none" | "doubao" | "openai";
  ttsVoice?: string;
  ttsBaseUrl?: string;
  concurrency?: number;
}

const closed = { additionalProperties: false };
const text = Type.String({ minLength: 1 });
const texts = Type.Array(text);
const nullable = <Schema extends TSchema>(schema: Schema) => Type.Union([schema, Type.Null()]);
const mapping = Type.Object({ bindings: Type.Array(Type.Object({ atomId: text, conceptIds: Type.Array(text, { minItems: 1 }) }, closed)) }, closed);
const enrichment = Type.Object({ items: Type.Array(Type.Object({
  atomId: text, prompt: nullable(text), instruction: nullable(text), audioScript: nullable(text),
  options: nullable(Type.Array(Type.Object({ optionId: text, text }, closed))),
  correctOptionIds: nullable(texts),
  matchingPairs: nullable(Type.Array(Type.Object({ leftId: text, leftText: text, rightId: text, rightText: text }, closed), { minItems: 2 })),
  wordCards: nullable(Type.Array(text, { minItems: 2 })), expectedSpeechTexts: nullable(Type.Array(text, { minItems: 1 })),
  oralRubric: nullable(Type.Object({ targetKeywords: texts, targetPatterns: texts, referencePoints: Type.Array(text, { minItems: 1 }),
    sampleResponse: nullable(text) }, closed)), acceptedAnswers: nullable(Type.Array(text, { minItems: 1 })),
}, closed)) }, closed);

function addReaderQuizzes(pkg: KnowledgeGraphPackage) {
  const existing = new Set(pkg.atoms.filter(atom => atom.atomType === "reader_quiz_item").map(atom => atom.workId));
  for (const book of pkg.atoms.filter(atom => atom.atomType === "reader_text" && !existing.has(atom.workId))) {
    const pages = pkg.textChunks?.filter(chunk => chunk.atomId === book.atomId && chunk.seriesId === "series:raz_f" && !chunk.isIntro) ?? [];
    const questions = pages.flatMap(page => {
      const sentence = page.text.replace(/^\s*\d+\s*/, "").replace(/\s+/g, " ").match(/^[^.!?•]+[.!?]/)?.[0];
      const word = sentence?.match(/\b[a-zA-Z]{4,}\b/g)?.at(-1);
      return sentence && word ? [{ page, prompt: sentence.replace(word, "____"), word }] : [];
    }).slice(0, 5);
    if (questions.length !== 5) continue;
    for (const [index, { page, prompt, word }] of questions.entries()) {
      const atomId = `${book.atomId}:cloze:${index + 1}`;
      const sourceAnchor = { ...book.sourceAnchor, pdfPage: page.pdfPage, originalItemNo: String(index + 1) };
      pkg.atoms.push({ atomId, sourceAnchor, workId: book.workId, atomType: "reader_quiz_item", order: index + 1,
        origin: "ai_derived", trustStatus: "inferred", interactionFormId: "fill_in_blank", prompt, answerKey: word,
        skillDimensionIds: ["decoding_reading"] });
      for (const link of pkg.appearances.filter(link => link.atomId === book.atomId && link.surfaceForm?.toLowerCase() === word.toLowerCase())) {
        pkg.appearances.push({ ...link, atomId, sourceAnchor, pedagogicalRole: "deliberate_practice" });
      }
    }
    delete pkg.conceptStats;
  }
}

async function illustrate(item: ExerciseItem, atom: LearningAtom, path: string | undefined, options: DigitizeV23Options,
  itemsDir: string, inFlight: Map<string, Promise<boolean>>) {
  const { graphDb, mediaRoot, outDir } = options;
  const legacy = `prepared-media/pu1/${item.atomId.replace(/[^a-zA-Z0-9_-]+/g, "_")}.webp`;
  const prepared = [item.imageRelPath, legacy].flatMap(file => file ? [join(outDir, file), join(dirname(graphDb), file)] : []).find(existsSync);
  const anchor = atom.preparedAdaptationDraft?.sourceAnchor ?? item.sourceAnchor;
  const source = path && /\.(pdf|docx)$/i.test(path) ? join(mediaRoot, path) : undefined;
  const query = [anchor.quote, atom.prompt].filter(Boolean).join("\n");
  const fingerprint = prepared ? semanticHash(await readFile(prepared)) : source && await mediaFingerprint(source);
  if (!fingerprint) return;
  const hash = semanticHash([fingerprint, anchor.pdfPage, source?.endsWith(".docx") || !anchor.pdfPage ? query : ""]);
  const relative = `prepared-media/pu1-items/${hash}.webp`;
  const output = join(itemsDir, `${hash}.webp`);
  let ready = inFlight.get(relative);
  if (!ready) {
    ready = (async () => {
      if (existsSync(output)) return true;
      if (prepared) {
        await writeMediaAtomically(output, "image.webp", file => copyFile(prepared, file));
        return true;
      }
      const bytes = await renderItemIllustration(source!, anchor.pdfPage ?? "", query);
      if (!bytes.length) return false;
      await writeMediaAtomically(output, "image.webp", file => writeFile(file, bytes));
      return true;
    })();
    inFlight.set(relative, ready);
  }
  if (await ready) item.imageRelPath = relative;
}

async function synthesize(item: ExerciseItem, options: DigitizeV23Options, audioDir: string, inFlight: Map<string, Promise<void>>) {
  if (item.audioAssetId || !options.ttsProvider || options.ttsProvider === "none") return;
  const doubao = options.ttsProvider === "doubao";
  const voice = options.ttsVoice ?? (doubao ? "multi_female_tuanzi_v3_uranus_bigtts" : "alloy");
  const model = doubao ? "doubao-seed-tts-3.0" : "gpt-4o-mini-tts";
  const input = item.audioScript || item.prompt;
  const hash = semanticHash([model, voice, input]);
  const relative = `prepared-media/pu1-audio/${hash}.mp3`;
  const output = join(audioDir, `${hash}.mp3`);
  let ready = inFlight.get(relative);
  if (!ready) {
    ready = (async () => {
      if (existsSync(output)) return;
      const baseUrl = options.ttsBaseUrl ?? (doubao ? "https://voice.cn-beijing.volces.com/api/v3"
        : options.llmConfig?.baseUrl ?? "https://api.openai.com/v1");
      const key = doubao ? process.env.DOUBAO_TTS_API_KEY || process.env.DOUBAO_ASR_API_KEY
        : options.llmConfig?.apiKey || process.env.OPENAI_API_KEY;
      if (!key) throw new Error(`Missing ${options.ttsProvider} TTS API key`);
      const endpoint = doubao ? `/text-to-speech/${encodeURIComponent(voice)}/streaming` : "/audio/speech";
      const response = await (options.fetchImpl ?? fetch)(baseUrl.replace(/\/+$/, "") + endpoint, {
        method: "POST", signal: AbortSignal.timeout(120_000),
        headers: { "Content-Type": "application/json", [doubao ? "X-Api-Key" : "Authorization"]: doubao ? key : `Bearer ${key}` },
        body: JSON.stringify(doubao ? { text: input, model_id: model, enable_subtitle: false } : { model, voice, input, response_format: "mp3" }),
      });
      if (!response.ok) throw new Error(`TTS HTTP ${response.status} for ${item.atomId}`);
      const bytes = doubao ? Buffer.concat((await response.text()).split(/\r?\n/).filter(line => line.trim()).flatMap(line => {
        const event = JSON.parse(line);
        if (event.event === "error" || event.error) throw new Error(`Doubao TTS failed for ${item.atomId}`);
        return event.audio ? [Buffer.from(event.audio, "base64")] : [];
      })) : Buffer.from(await response.arrayBuffer());
      if (!bytes.length) throw new Error(`Empty TTS audio for ${item.atomId}`);
      await writeMediaAtomically(output, "speech.mp3", file => writeFile(file, bytes));
    })();
    inFlight.set(relative, ready);
  }
  await ready;
  item.audioRelPath = relative;
  item.audioSource = "synthesized_tts";
}

function counts(values: string[]) {
  const result: Record<string, number> = {};
  for (const value of values) result[value] = (result[value] ?? 0) + 1;
  return result;
}

export async function digitizeV23Graph(options: DigitizeV23Options) {
  const { graphDb, outDir, mediaRoot, llmConfig, requestJson, fetchImpl } = options;
  const local = llmConfig && ["127.0.0.1", "localhost"].includes(new URL(llmConfig.baseUrl).hostname);
  const target = outputPath(join(outDir, "knowledge-graph.sqlite"), [mediaRoot]);
  const pkg = exportKnowledgeGraphPackage(graphDb);
  const limit = createLimiter(options.concurrency ?? DEFAULT_PIPELINE_CONCURRENCY);
  const semantic = { semanticMode: "llm" as const, requestJson, readonlyRoots: [mediaRoot],
    llmConfig: local ? { ...llmConfig, timeoutMs: Math.max(llmConfig.timeoutMs, 300_000) } : llmConfig,
    cacheDir: options.llmCacheDir ?? join(outDir, ".llm-cache") };
  const ask = <Schema extends TSchema>(scope: string, schemaName: string, schema: Schema, systemPrompt: string,
    input: unknown, images: string[] = []) => cachedTask(semantic, "v23-digitize", scope, schemaName, systemPrompt,
    pkg.taxonomies.versions, [input, schema, images], value => validateSemanticJson(schema, value, schemaName),
    () => limit(() => stageRequest(semantic)({ fetchImpl, schema, schemaName, systemPrompt, userPrompt: JSON.stringify(input), images })));

  const mappedVideoUnits: string[] = [];
  if (llmConfig || requestJson) {
    const mapped = new Set(pkg.appearances.map(link => link.atomId));
    for (const { workId } of pkg.works.filter(work => work.seriesId === "series:pu1")) {
      const atoms = pkg.atoms.filter(atom => atom.workId === workId);
      const missing = atoms.filter(atom => ["lecture_segment", "workbook_walkthrough"].includes(atom.atomType) && !mapped.has(atom.atomId));
      if (!missing.length) continue;
      const atomIds = new Set(atoms.map(atom => atom.atomId));
      const ids = new Set(pkg.appearances.filter(link => atomIds.has(link.atomId)).map(link => link.conceptId));
      const concepts = pkg.concepts.filter(concept => ids.has(concept.conceptId))
        .map(({ conceptId, subtype, displayText, meaningBrief }) => ({ conceptId, subtype, displayText, meaningBrief }));
      if (!concepts.length) throw new Error(`No unit concepts for ${workId}`);
      const videos = missing.map(({ atomId, title, durationMs, sourceAnchor: { printedPage } }) => ({ atomId, title, durationMs, printedPage }));
      const { bindings } = await ask(workId, "v23_video_map", mapping,
        "Map every AJ video once to concepts taught on its pages. Use only supplied IDs.", { videos, concepts });
      const remaining = new Map(missing.map(atom => [atom.atomId, atom]));
      for (const { atomId, conceptIds } of bindings) {
        const atom = remaining.get(atomId);
        if (!atom || conceptIds.some(id => !ids.has(id))) throw new Error(`Invalid video binding: ${atomId}`);
        remaining.delete(atomId);
        for (const conceptId of new Set(conceptIds)) pkg.appearances.push({ atomId, conceptId, sourceAnchor: atom.sourceAnchor,
          pedagogicalRole: "systematic_teach", clarity: 0.8, evidenceOrigin: "llm_inferred" });
      }
      if (remaining.size) throw new Error(`Incomplete video bindings for ${workId}`);
      mappedVideoUnits.push(workId);
      delete pkg.conceptStats;
    }
  }
  addReaderQuizzes(pkg);
  const { lessons, exerciseSets } = buildDefaultLessonsAndExerciseSets(pkg);
  const atoms = new Map(pkg.atoms.map(atom => [atom.atomId, atom]));
  const assets = new Map(pkg.resourceAssets.map(asset => [asset.assetId, asset.localRelPath]));
  const all = exerciseSets.flatMap(set => set.sections.flatMap(section => section.items));
  const items = [...new Set(all)];
  const batches = new Map<string, ExerciseItem[]>();
  const itemsDir = outputPath(join(outDir, "prepared-media/pu1-items"), [mediaRoot]);
  const audioDir = outputPath(join(outDir, "prepared-media/pu1-audio"), [mediaRoot]);
  const imageJobs = new Map<string, Promise<boolean>>();
  const audioJobs = new Map<string, Promise<void>>();
  await mkdir(itemsDir, { recursive: true });
  await mkdir(audioDir, { recursive: true });
  await Promise.all(items.map(item => limit(async () => {
    const atom = atoms.get(item.atomId)!;
    const anchor = atom.preparedAdaptationDraft?.sourceAnchor ?? item.sourceAnchor;
    if (atom.atomType !== "reader_quiz_item" && (item.imageRelPath || atom.atomType === "paper_or_oral_item"
      || /picture|visual|image|listen|match|colour|color|图/i.test(`${item.interactionFormId} ${item.prompt} ${item.passage}`))) {
      await illustrate(item, atom, anchor.localRelPath ?? assets.get(anchor.assetId), options, itemsDir, imageJobs);
    }
  })));
  if (llmConfig || requestJson) for (const item of items) {
    const atom = atoms.get(item.atomId)!;
    const match = item.interactionFormId === "match_pairs";
    const needsPaper = atom.atomType === "paper_or_oral_item" && (
      (atom.options?.length ?? 0) < 2 || !atom.answerKey?.trim() || item.instruction || !atom.prompt || /^Write the pictured/i.test(atom.prompt)
      || match || item.interactionFormId === "word_card_reorder");
    if (!needsPaper && !(item.modality === "listening" && !item.audioAssetId)
      && !(match && !item.matchingPairs) && item.modality !== "ai_oral_retell") continue;
    const key = `${atom.workId}:${item.sourceAnchor.assetId}:${item.sectionNo}`;
    if (!batches.has(key)) batches.set(key, []);
    batches.get(key)!.push(item);
  }
  const jobs = [];
  for (const [scope, rows] of batches) for (let offset = 0; offset < rows.length; offset += 15) {
    const batch = rows.slice(offset, offset + 15);
    const images = [...new Set(batch.flatMap(item => item.imageRelPath ? [join(outDir, item.imageRelPath)] : []))].slice(0, 3);
    jobs.push((async () => {
      let result;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          result = await ask(`${scope}:${offset}`, "v23_exercise_items", enrichment,
            "Restore the original electronic questions using source prompts, page images and keys. Return one entry per atomId. "
            + "Replace provisional options and answers together. Supply spoken listening scripts, matching pairs, ordered speech targets, "
            + "oral scoring points or accepted writing answers as appropriate. Use null for unchanged fields. Never invent missing evidence.",
            { items: batch.map(item => ({ ...item, sourcePrompt: atoms.get(item.atomId)?.prompt })) }, images);
          break;
        } catch (error) {
          if (attempt === 1) {
            console.warn(`Skipping LLM enrichment for ${scope}:${offset}: ${error instanceof Error ? error.message : String(error)}`);
            return;
          }
        }
      }
      if (!result) return;
      const pending = new Map(batch.map(item => [item.atomId, item]));
      for (const { atomId, options, correctOptionIds, ...fields } of result.items) {
        const item = pending.get(atomId);
        if (!item) continue;
        pending.delete(atomId);
        if (fields.oralRubric?.sampleResponse === null) Reflect.deleteProperty(fields.oralRubric, "sampleResponse");
        Object.assign(item, Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null)));
        if (fields.matchingPairs && item.interactionFormId === "match_pairs" && item.modality === "objective") {
          item.modality = "matching";
          delete item.options;
          delete item.correctOptionIds;
        } else if ((item.modality === "objective" || item.modality === "listening") && options && options.length >= 2
          && correctOptionIds?.length && correctOptionIds.every(id => options.some(option => option.optionId === id))) {
          item.options = options;
          item.correctOptionIds = correctOptionIds;
        }
      }
    })());
  }
  await Promise.all(jobs);
  await Promise.all(items.filter(item => item.modality === "listening").map(item => limit(() => synthesize(item, options, audioDir, audioJobs))));
  for (const set of exerciseSets) set.modalityCounts = counts(set.sections.flatMap(section => section.items.map(item => item.modality)));
  const validation = validateElectronicExerciseSets(exerciseSets);
  if (!validation.ok) throw new Error(validation.errors.join("; "));
  writeKnowledgeGraphSqlite(target, { ...pkg, lessons, exerciseSets });
  const report = { lessons: lessons.length, exerciseSets: exerciseSets.length, items: all.length, mappedVideoUnits,
    setKind: counts(exerciseSets.map(set => set.setKind)), seriesId: counts(exerciseSets.map(set => set.seriesId)),
    modality: counts(all.map(item => item.modality)), audioSource: counts(all.flatMap(item => item.audioSource ?? [])) };
  writeJson(join(outDir, "v23-digitize-report.json"), report, [mediaRoot]);
  return report;
}
