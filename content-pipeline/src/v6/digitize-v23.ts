import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExerciseItem, KnowledgeGraphPackage, LearningAtom } from "@education-software/contracts";
import {
  buildDefaultLessonsAndExerciseSets, exportKnowledgeGraphPackage, validateElectronicExerciseSets, writeKnowledgeGraphSqlite,
} from "@education-software/knowledge-graph";
import { writeMediaAtomically } from "../atoms/media-ffmpeg.js";
import { outputPath } from "../output-path.js";
import {
  executePipelineStep, ITEM_BATCH_SIZE, speechDefaults, type DigitizedItems,
} from "./pipeline/capabilities/index.js";
import { artifactIdOf, computeDigest, evaluateArtifact, writeArtifact } from "../pipeline/artifacts.js";
import type { PipelineStateDb } from "../pipeline/state-db.js";
import { postArtifactPath } from "./extract-readers.js";
import { fulfilled, syncArtifact } from "./step1-pipeline.js";
import { writeJson } from "./io.js";
import { mediaFingerprint } from "./media-render.js";
import { renderItemIllustration } from "./offline-media-prep.js";
import type { OpenAiJsonRequester } from "./openai-llm.js";
import { semanticHash } from "./semantic-cache.js";
import type { ResolvedOpenAiConfig } from "./semantic-config.js";
import { createLimiter, DEFAULT_PIPELINE_CONCURRENCY, type TaskLimiter } from "./task-scheduler.js";

export interface DigitizeV23Options {
  graphDb: string;
  workIds?: readonly string[];
  mediaRoot: string;
  outDir: string;
  llmConfig?: ResolvedOpenAiConfig;
  llmCacheDir?: string;
  fetchImpl?: typeof fetch;
  requestJson?: OpenAiJsonRequester;
  ttsProvider?: "none" | "doubao" | "openai";
  ttsVoice?: string;
  ttsModel?: string;
  ttsBaseUrl?: string;
  ttsApiKey?: string;
  concurrency?: number;
  postDir?: string;
  force?: boolean;
  overrideLocked?: boolean;
  stateDb?: PipelineStateDb;
  runLlm?: TaskLimiter;
  runTts?: TaskLimiter;
}

function addReaderQuizzes(pkg: KnowledgeGraphPackage, selected: Set<string>) {
  const readers = new Set(pkg.series.filter(series => series.genre === "graded_reader").map(s => s.seriesId));
  const existing = new Set(pkg.atoms.filter(atom => atom.atomType === "reader_quiz_item").map(atom => atom.workId));
  for (const book of pkg.atoms.filter(atom => atom.atomType === "reader_text" && selected.has(atom.workId) && !existing.has(atom.workId))) {
    const pages = pkg.textChunks?.filter(chunk => chunk.atomId === book.atomId && readers.has(chunk.seriesId) && !chunk.isIntro) ?? [];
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
  seriesKey: string, inFlight: Map<string, Promise<boolean>>) {
  const { graphDb, mediaRoot, outDir } = options;
  const legacy = `prepared-media/${seriesKey}/${item.atomId.replace(/[^a-zA-Z0-9_-]+/g, "_")}.webp`;
  const prepared = [item.imageRelPath, legacy].flatMap(file => file ? [join(outDir, file), join(dirname(graphDb), file)] : []).find(existsSync);
  const anchor = atom.preparedAdaptationDraft?.sourceAnchor ?? item.sourceAnchor;
  const source = path && /\.(pdf|docx)$/i.test(path) ? join(mediaRoot, path) : undefined;
  const query = [anchor.quote, atom.prompt].filter(Boolean).join("\n");
  const fingerprint = prepared ? semanticHash(await readFile(prepared)) : source && await mediaFingerprint(source);
  if (!fingerprint) return;
  const hash = semanticHash([fingerprint, anchor.pdfPage, source?.endsWith(".docx") || !anchor.pdfPage ? query : ""]);
  const relative = `prepared-media/${seriesKey}-items/${hash}.webp`;
  const output = outputPath(join(options.outDir, relative), [options.mediaRoot]);
  await mkdir(dirname(output), { recursive: true });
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

async function synthesize(item: ExerciseItem, options: DigitizeV23Options, seriesKey: string, inFlight: Map<string, Promise<void>>) {
  if (item.audioAssetId || !options.ttsProvider || options.ttsProvider === "none") return;
  const provider = options.ttsProvider;
  const { voice, model } = speechDefaults(provider, options.ttsVoice, options.ttsModel);
  const input = item.audioScript || item.prompt;
  const hash = semanticHash([model, voice, input]);
  const relative = `prepared-media/${seriesKey}-audio/${hash}.mp3`;
  const output = outputPath(join(options.outDir, relative), [options.mediaRoot]);
  await mkdir(dirname(output), { recursive: true });
  let ready = inFlight.get(relative);
  if (!ready) {
    ready = (async () => {
      if (existsSync(output)) return;
      await executePipelineStep({ capabilityIds: ["audio_tts_synthesize"] }, { speech: { provider, text: input, voice, model, outputPath: output, fetchImpl: options.fetchImpl,
        baseUrl: options.ttsBaseUrl ?? (provider === "openai" ? options.llmConfig?.baseUrl : undefined),
        apiKey: options.ttsApiKey ?? (provider === "openai" ? options.llmConfig?.apiKey : undefined) } });
    })();
    inFlight.set(relative, ready);
  }
  await ready;
  item.audioRelPath = relative;
  item.audioSource = "synthesized_tts";
}

type Digitized = DigitizedItems["items"][number];
type WorkItems = { items: Record<string, { itemDigest: string; digitized: Digitized }> };

function applyDigitized(item: ExerciseItem, { atomId, options, correctOptionIds, ...fields }: Digitized) {
  if (fields.oralRubric?.sampleResponse === null) {
    fields.oralRubric = { ...fields.oralRubric };
    Reflect.deleteProperty(fields.oralRubric, "sampleResponse");
  }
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
  const selected = new Set(options.workIds ?? pkg.works.map(w => w.workId));
  const keys = new Map(pkg.works.map(w => [w.workId, w.seriesId.replace(/^series:/, "")]));
  const workSeriesKey = (workId: string) => keys.get(workId)!;
  const limit = createLimiter(options.concurrency ?? DEFAULT_PIPELINE_CONCURRENCY);
  const semantic = { semanticMode: "llm" as const, requestJson, readonlyRoots: [mediaRoot],
    llmConfig: local ? { ...llmConfig, timeoutMs: Math.max(llmConfig.timeoutMs, 300_000) } : llmConfig,
    cacheDir: options.llmCacheDir ?? join(outDir, ".llm-cache") };
  const stage = { ...semantic, runLimited: options.runLlm ?? limit };
  const common = { stage, stageName: "v23-digitize", taxonomyVersions: pkg.taxonomies.versions, fetchImpl };

  const mappedVideoUnits: string[] = [];
  if (llmConfig || requestJson) {
    const mapped = new Set(pkg.appearances.map(link => link.atomId));
    const courses = new Set(pkg.series.filter(s => s.genre === "structured_textbook").map(s => s.seriesId));
    for (const { workId } of pkg.works.filter(work => selected.has(work.workId) && courses.has(work.seriesId))) {
      const atoms = pkg.atoms.filter(atom => atom.workId === workId);
      const missing = atoms.filter(atom => ["lecture_segment", "workbook_walkthrough"].includes(atom.atomType) && !mapped.has(atom.atomId));
      if (!missing.length) continue;
      const atomIds = new Set(atoms.map(atom => atom.atomId));
      const ids = new Set(pkg.appearances.filter(link => atomIds.has(link.atomId)).map(link => link.conceptId));
      const concepts = pkg.concepts.filter(concept => ids.has(concept.conceptId))
        .map(({ conceptId, subtype, displayText, meaningBrief }) => ({ conceptId, subtype, displayText, meaningBrief }));
      if (!concepts.length) throw new Error(`No unit concepts for ${workId}`);
      const videos = missing.map(({ atomId, title, durationMs, sourceAnchor: { printedPage } }) => ({ atomId, title, durationMs, printedPage }));
      const slices = await executePipelineStep({ capabilityIds: ["course_video_mapping"] }, { ...common, scope: workId,
        schemaName: "v23_video_map", input: { videos, concepts } });
      const { bindings } = slices.course_video_mapping as { bindings: { atomId: string; conceptIds: string[] }[] };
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
  addReaderQuizzes(pkg, selected);
  const { lessons, exerciseSets } = buildDefaultLessonsAndExerciseSets({ ...pkg, works: pkg.works.filter(w => selected.has(w.workId)) });
  const atoms = new Map(pkg.atoms.map(atom => [atom.atomId, atom]));
  const assets = new Map(pkg.resourceAssets.map(asset => [asset.assetId, asset.localRelPath]));
  const all = exerciseSets.flatMap(set => set.sections.flatMap(section => section.items));
  const items = [...new Set(all)];
  const byWork = new Map<string, ExerciseItem[]>();
  const imageJobs = new Map<string, Promise<boolean>>();
  const audioJobs = new Map<string, Promise<void>>();
  await Promise.all(items.map(item => limit(async () => {
    const atom = atoms.get(item.atomId)!;
    const anchor = atom.preparedAdaptationDraft?.sourceAnchor ?? item.sourceAnchor;
    if (atom.atomType !== "reader_quiz_item" && (item.imageRelPath || atom.atomType === "paper_or_oral_item"
      || /picture|visual|image|listen|match|colour|color|图/i.test(`${item.interactionFormId} ${item.prompt} ${item.passage}`))) {
      await illustrate(item, atom, anchor.localRelPath ?? assets.get(anchor.assetId), options, workSeriesKey(atom.workId), imageJobs);
    }
  })));
  if (llmConfig || requestJson || options.postDir) for (const item of items) {
    const atom = atoms.get(item.atomId)!;
    const match = item.interactionFormId === "match_pairs";
    const needsPaper = atom.atomType === "paper_or_oral_item" && (
      (atom.options?.length ?? 0) < 2 || !atom.answerKey?.trim() || item.instruction || !atom.prompt || /^Write the pictured/i.test(atom.prompt)
      || match || item.interactionFormId === "word_card_reorder");
    if (!needsPaper && !(item.modality === "listening" && !item.audioAssetId)
      && !(match && !item.matchingPairs) && item.modality !== "ai_oral_retell") continue;
    if (!byWork.has(atom.workId)) byWork.set(atom.workId, []);
    byWork.get(atom.workId)!.push(item);
  }
  const jobs: (() => Promise<void>)[] = [];
  for (const [workId, rows] of byWork) {
    const { postDir, stateDb, force } = options;
    const artifactType = "digitized-items";
    const filePath = postDir && postArtifactPath(postDir, artifactType, workId);
    const digests: Record<string, string> = {};
    if (filePath) for (const item of rows) {
      const { atomId, prompt, passage, instruction, interactionFormId, sourceAnchor, imageRelPath } = item;
      const atom = atoms.get(atomId)!;
      digests[atomId] = computeDigest({ prompt, passage, instruction, interactionFormId, sourceAnchor,
        options: item.options, correctOptionIds: item.correctOptionIds, sourcePrompt: atom.prompt, sourceOptions: atom.options,
        answerKey: atom.answerKey, modality: item.modality, audioScript: item.audioScript,
        draft: atom.preparedAdaptationDraft, image: imageRelPath && await mediaFingerprint(join(outDir, imageRelPath)) });
    }
    const inputDigest = computeDigest(digests);
    const existing = filePath ? evaluateArtifact<WorkItems>(filePath, inputDigest, options) : undefined;
    const locked = existing?.status === "locked";
    const data: WorkItems = { items: {} };
    const batches = new Map<string, ExerciseItem[]>();
    for (const item of rows) {
      const saved = existing?.envelope?.data.items[item.atomId];
      if (saved && (locked || (!force && saved.itemDigest === digests[item.atomId]))) {
        data.items[item.atomId] = saved;
        applyDigitized(item, saved.digitized);
        continue;
      }
      if (locked || !(llmConfig || requestJson)) continue;
      const key = filePath ? workId : `${workId}:${item.sourceAnchor.assetId}:${item.sectionNo}`;
      if (!batches.has(key)) batches.set(key, []);
      batches.get(key)!.push(item);
    }
    function save() {
      if (!filePath) return;
      const envelope = writeArtifact(filePath, {
        artifactId: artifactIdOf("post", artifactType, workId), stage: "post", artifactType, workId,
        seriesKey: workSeriesKey(workId), producerNode: "digitize-items", producerVersion: "1",
        inputDigest, dependencies: {}, diagnostics: [], data,
      }, [mediaRoot]);
      syncArtifact(stateDb, filePath, envelope, Object.keys(data.items).length < Object.keys(digests).length);
    }
    if (!batches.size && existing?.envelope) {
      const partial = Object.keys(data.items).length < Object.keys(digests).length;
      if (existing.status === "stale" && !partial) save();
      else syncArtifact(stateDb, filePath!, existing.envelope, partial);
    }
    for (const [scope, group] of batches) for (let offset = 0; offset < group.length; offset += ITEM_BATCH_SIZE) {
      const batch = group.slice(offset, offset + ITEM_BATCH_SIZE);
      const images = [...new Set(batch.flatMap(item => item.imageRelPath ? [join(outDir, item.imageRelPath)] : []))];
      jobs.push(async () => {
        let result;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const slices = await executePipelineStep({ capabilityIds: ["digitize_assessment_items"] }, { ...common,
              schemaName: "v23_exercise_items", scope: `${scope}:${offset}`, images: filePath ? images : images.slice(0, 3), force,
              input: { items: batch.map(item => ({ ...item, sourcePrompt: atoms.get(item.atomId)?.prompt })) } });
            result = slices.digitize_assessment_items as DigitizedItems;
            break;
          } catch (error) {
            if (filePath) throw error;
            if (attempt === 1) {
              console.warn(`Skipping LLM enrichment for ${scope}:${offset}: ${error instanceof Error ? error.message : String(error)}`);
              return;
            }
          }
        }
        const pending = new Map(batch.map(item => [item.atomId, item]));
        for (const digitized of result!.items) {
          const { atomId } = digitized;
          const item = pending.get(atomId);
          if (!item) continue;
          pending.delete(atomId);
          applyDigitized(item, digitized);
          if (filePath) data.items[atomId] = { itemDigest: digests[atomId], digitized };
        }
        save();
        if (filePath && pending.size) throw new Error(`Missing digitized items: ${[...pending.keys()].join(", ")}`);
      });
    }
  }
  (await Promise.allSettled(jobs.map(run => run()))).forEach(fulfilled);
  const runTts = options.runTts ?? limit;
  await Promise.all(items.filter(item => item.modality === "listening").map(item =>
    runTts(() => synthesize(item, options, workSeriesKey(atoms.get(item.atomId)!.workId), audioJobs))));
  for (const set of exerciseSets) set.modalityCounts = counts(set.sections.flatMap(section => section.items.map(item => item.modality)));
  const validation = validateElectronicExerciseSets(exerciseSets);
  if (!validation.ok) throw new Error(validation.errors.join("; "));
  writeKnowledgeGraphSqlite(target, { ...pkg,
    lessons: [...(pkg.lessons ?? []).filter(l => !selected.has(l.workId)), ...lessons],
    exerciseSets: [...(pkg.exerciseSets ?? []).filter(s => !selected.has(s.workId)), ...exerciseSets],
  });
  const report = { lessons: lessons.length, exerciseSets: exerciseSets.length, items: all.length, mappedVideoUnits,
    setKind: counts(exerciseSets.map(set => set.setKind)), seriesId: counts(exerciseSets.map(set => set.seriesId)),
    modality: counts(all.map(item => item.modality)), audioSource: counts(all.flatMap(item => item.audioSource ?? [])) };
  writeJson(join(outDir, "v23-digitize-report.json"), report, [mediaRoot]);
  return report;
}
