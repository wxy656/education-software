import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { RawInventory, SeriesPlan } from "@education-software/contracts";
import { Type } from "@sinclair/typebox";
import { resolveFfmpegBinary } from "../atoms/media-ffmpeg.js";
import { getBlueprint } from "../blueprints/registry.js";
import { alignTextbookVideos, assessmentSheetExtract, documentPedagogyExtract, extractJson, pdfSmartRead,
  prepareVideoTranscript, splitChapters } from "../capabilities/smart-extractors.js";
import { seriesPlanPath } from "../intake/series-registry.js";
import type { AsrConfig } from "../v6/align-audio.js";
import { optionalJson, readJson, writeAtomicJson } from "../v6/io.js";
import { mediaFingerprint } from "../v6/media-render.js";
import type { OpenAiJsonRequester } from "../v6/openai-llm.js";
import { uniqueStoryPages, type PdfTextPage } from "../v6/pdf-text-extract.js";
import { transcodeVideoToH264, videoCachePath } from "../v6/prepare-videos.js";
import { wordsIn } from "../v6/profile.js";
import { semanticHash } from "../v6/semantic-cache.js";
import type { ResolvedOpenAiConfig } from "../v6/semantic-config.js";
import { lockAnchor, type ChapterSource, type LessonPlan, type TextbookSource } from "../v6/source-data.js";
import { createLimiter, DEFAULT_PIPELINE_CONCURRENCY, type TaskLimiter } from "../v6/task-scheduler.js";
import { artifactFilePath, artifactIdOf, computeDigest, evaluateArtifact, writeArtifact, type ArtifactEnvelope } from "./artifacts.js";
import type { PipelineStateDb } from "./state-db.js";

type Options = {
  preparedDir: string; mediaRoot: string; runtimeDir: string; plan: SeriesPlan; taskId: string;
  llmConfig?: ResolvedOpenAiConfig; asrConfig?: AsrConfig; force?: boolean; concurrency?: number;
  overrideLocked?: boolean; stateDb?: PipelineStateDb; runLimited?: TaskLimiter;
  log?: (message: string) => void; requestJson?: OpenAiJsonRequester; workIds?: readonly string[];
};
export type ExtractedWork = {
  workId: string; books?: Array<{ assetId: string; pages: PdfTextPage[] }>;
  documents?: TextbookSource["documents"]; items?: TextbookSource["items"]; conflicts?: TextbookSource["conflicts"];
  answerAssetIds?: string[]; lessonPlan?: LessonPlan; chapters?: ChapterSource["chapters"]; videos?: TextbookSource["videos"];
  transcript?: Awaited<ReturnType<typeof prepareVideoTranscript>>;
};
export type Extraction = { fingerprint: string; works: ExtractedWork[] };

export function readLayer0WorkArtifacts(seriesDir: string, taskId: string) {
  const legacy = optionalJson<Extraction>(join(seriesDir, "extracted", taskId + ".json"));
  const works = new Map(legacy?.works.map(work => [work.workId, work]));
  const envelopes = new Map<string, ArtifactEnvelope<ExtractedWork>>();
  const dir = join(seriesDir, "layer0", taskId);
  if (existsSync(dir)) for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const envelope = readJson<ArtifactEnvelope<ExtractedWork>>(join(dir, name));
    works.set(envelope.data.workId, envelope.data);
    envelopes.set(envelope.data.workId, envelope);
  }
  return { works: [...works.values()], envelopes };
}

export function resolveLayer0Asr(configPath?: string): AsrConfig | undefined {
  const asr = configPath ? optionalJson<{ asr?: Partial<AsrConfig> & { apiKeyEnv?: string } }>(configPath)?.asr : undefined;
  const apiKey = asr?.apiKey || process.env[asr?.apiKeyEnv || "DOUBAO_ASR_API_KEY"];
  if (apiKey) return { provider: "doubao", ...asr, apiKey };
}

export function resolveWorks(plan: SeriesPlan, inventory: RawInventory, mediaRoot: string) {
  const byId = new Map(inventory.assets.map(a => [a.assetId, a]));
  const errata = plan.errata ?? [];
  const excluded = new Set(errata.filter(e => e.action === "quarantine_asset").map(e => e.targetRef));
  const moved = new Map(errata.filter(e => e.action === "reassign_work").map(e => [e.targetRef, e.resolvedWorkId]));
  const slots = new Map(Object.entries(plan.materialSlots).flatMap(([slot, data]) => data.assetIds.map(id => [id, slot] as const)));
  const bindings = plan.works.flatMap(w => w.assets.flatMap(binding => binding.assetIds.map(assetId =>
    ({ ...binding, assetId, workId: moved.get(assetId) ?? w.workId }))));
  return plan.works.map(work => {
    const files = bindings.filter(b => b.workId === work.workId && !excluded.has(b.assetId)).map(binding => {
      const { assetId, role, options, pageRange } = binding;
      const asset = byId.get(assetId)!;
      const pages = pageRange && Array.from({ length: pageRange[1] - pageRange[0] + 1 }, (_, i) => pageRange[0] + i);
      return { asset, role, slot: slots.get(assetId) ?? role, options, pages, assetId,
        localRelPath: asset.localRelPath, filePath: join(mediaRoot, asset.localRelPath) };
    });
    const video = files.find(f => f.slot === "videos");
    const sibling = inventory.assets.find(a => a.localRelPath === video?.asset.siblingSubtitleRelPath);
    if (sibling && !excluded.has(sibling.assetId) && !moved.has(sibling.assetId) && !files.some(f => f.slot === "subtitles")) {
      files.push({ asset: sibling, role: "subtitles", slot: "subtitles", options: undefined, pages: undefined,
        assetId: sibling.assetId, localRelPath: sibling.localRelPath, filePath: join(mediaRoot, sibling.localRelPath) });
    }
    return { work, files, select: (...slots: string[]) => files.filter(f => slots.includes(f.slot)) };
  });
}

export async function runLayer0Task({ preparedDir, mediaRoot, runtimeDir, plan, taskId, llmConfig, asrConfig,
  force, overrideLocked, stateDb, log, requestJson, workIds, concurrency = DEFAULT_PIPELINE_CONCURRENCY,
  runLimited = createLimiter(concurrency) }: Options) {
  const task = getBlueprint(plan.subjectId, plan.genre).tasks.find(t => t.taskId === taskId);
  if (plan.legacyAdapter || !task || task.dependsOn.length || taskId === "confirm_structure") throw new Error("无效抽取任务 " + taskId);
  const decision = plan.fallbackSelections?.[taskId];
  if (decision === "skip" && !task.required) return;
  const dir = dirname(seriesPlanPath(preparedDir, plan.seriesKey));
  const target = join(dir, "extracted", taskId + ".json");
  const inventory = readJson<RawInventory>(join(dir, "raw-inventory.json"));
  const inputs = resolveWorks(plan, inventory, mediaRoot).filter(({ work }) => !workIds || workIds.includes(work.workId));
  const cacheDir = force ? undefined : join(runtimeDir, ".cache", "layer0");
  const videoDir = join(runtimeDir, "video-cache");
  const renderDir = join(runtimeDir, ".cache", "renders");
  const options = { cacheDir, renderDir, llmConfig, requestJson };
  const results = await Promise.allSettled(inputs.map(({ work, files, select }) => runLimited(async () => {
    const { workId } = work;
    const filePath = artifactFilePath(dir, "layer0", taskId, workId);
    const ids = new Set([workId, ...work.assets.flatMap(a => a.assetIds), ...files.map(f => f.assetId)]);
    const errata = (plan.errata ?? []).filter(e => ids.has(e.targetRef) || e.resolvedWorkId === workId);
    const fingerprints = await Promise.all(files.map(f => mediaFingerprint(f.filePath)));
    const inputDigest = computeDigest({ taskId, workId, files, fingerprints, decision, errata });
    const { status, envelope } = evaluateArtifact<ExtractedWork>(filePath, inputDigest, { force, overrideLocked });
    function record(artifact: ArtifactEnvelope<ExtractedWork>) {
      const manualLocked = !!artifact.manualLock?.locked;
      stateDb?.upsertArtifact({ ...artifact, filePath, manualLocked, status: manualLocked ? "locked" : "ready" });
      return artifact.data;
    }
    if (taskId === "prepare_videos") {
      for (const video of select("videos")) if (video.asset.videoCompatible === false) {
        const path = videoCachePath(videoDir, video.assetId);
        if (status === "stale" || status === "missing" || !existsSync(path)) {
          mkdirSync(videoDir, { recursive: true });
          await transcodeVideoToH264(video.filePath, path);
        }
      }
    }
    if (status === "ready" || status === "locked") {
      log?.(taskId + " · " + workId + " 命中缓存");
      return record(envelope!);
    }
    log?.(taskId + " · " + workId);
    const result: ExtractedWork = { workId };
    const read = async ({ filePath: pdfPath, pages, assetId }: ReturnType<typeof select>[number]) =>
      ({ assetId, pages: (await pdfSmartRead({ ...options, pdfPath, pages })).pages });
    function accept() {
      if (decision !== "accept") throw new Error(workId + " 请先确认补全方案 " + taskId);
    }
    switch (taskId) {
      case "extract_core_books":
        result.books = [];
        for (const book of select("student_book", "activity_book", "home_booklet")) {
          if (!book.pages && book.asset.pdfTextLayer !== "text" && (book.asset.pageCount ?? 0) > 20) {
            log?.(workId + " 跳过未划页的扫描大书整本 OCR：" + book.localRelPath);
            continue;
          }
          result.books.push(await read(book));
        }
        break;
      case "extract_guides":
        result.documents = [];
        for (const file of select("guides", "teacher_book", "guide", "feedback")) {
          const doc = await documentPedagogyExtract({ ...options, ...file, workId,
            kind: file.role === "feedback" || file.options?.kind === "feedback" || /反馈|feedback/i.test(file.localRelPath) ? "feedback" : "guide" });
          if ("kind" in doc) result.documents.push(doc);
        }
        break;
      case "extract_assessments":
      case "extract_reader_quizzes": {
        const reader = taskId === "extract_reader_quizzes";
        const files = reader ? select("reader_quizzes", "worksheets") : select("assessments", "worksheet", "worksheets", "unit_assessment");
        const isQuiz = (f: typeof files[number]) => !["worksheet", "worksheets"].includes(f.role) && f.slot !== "worksheets" && f.options?.isAssessment !== false;
        const sheets = reader ? files.filter(isQuiz) : files;
        const data = await assessmentSheetExtract({ ...options, workId, sheets: sheets.map(f => ({ ...f,
          isAssessment: isQuiz(f) })),
          answerAssets: select("answer_keys"), audioAssets: select("listening_audio").map(f =>
            ({ assetId: f.assetId, localRelPath: f.localRelPath, durationMs: f.asset.durationMs })) });
        if (reader) for (const file of files.filter(f => !isQuiz(f))) {
          data.documents.push({ assetId: file.assetId, kind: "worksheet", title: file.localRelPath,
            sourceAnchor: lockAnchor(file, workId) });
        }
        Object.assign(result, data);
        result.answerAssetIds = select("answer_keys").map(f => f.assetId);
        if (reader && !sheets.length) {
          accept();
          const book = select("reader_pdf")[0];
          const { questions } = await extractJson(options, "generate_reader_quiz", Type.Object({
            questions: Type.Array(Type.Object({ stem: Type.String(), answer: Type.String({ minLength: 1 }), pdfPage: Type.Integer() }),
              { minItems: 5, maxItems: 5 }) }), "基于正文生成五道填空题，答案必须逐字来自对应页。", await read(book));
          result.items = [...data.items, ...questions.map(({ stem, answer, pdfPage }, i) => ({
            itemRef: workId + ":generated:" + (i + 1), promptText: stem, answerKey: answer, assessment: true,
            originalInteractionType: "fill_in_blank", sourceAnchor: lockAnchor(book, workId, { pdfPage }),
          }))];
        }
        break;
      }
      case "extract_reader_pages":
      case "extract_chapters": {
        const book = await read(select(taskId === "extract_chapters" ? "chapter_pdf" : "reader_pdf")[0]);
        result.books = [book];
        if (taskId === "extract_chapters") result.chapters = await splitChapters({ ...options, pages: book.pages });
        else {
          const story = uniqueStoryPages(book.pages);
          if (story.length) book.pages = story;
        }
        break;
      }
      case "extract_lesson_plans": {
        const file = select("lesson_plans")[0];
        if (file) {
          const doc = await documentPedagogyExtract({ ...options, ...file, workId, kind: "lesson_plan" });
          if ("bookId" in doc) result.lessonPlan = doc;
        } else {
          accept();
          const book = select("reader_pdf")[0];
          const { pages } = await read(book);
          const vocabulary = await extractJson(options, "reader_syllabus_targets", Type.Object({
            highFrequencyWords: Type.Array(Type.String()), storyWords: Type.Array(Type.String()) }),
            "只抽取读本正文中出现的高频词和故事核心词。", pages);
          result.lessonPlan = { bookId: workId, sourceAnchor: lockAnchor(book, workId), vocabulary,
            wordCount: wordsIn(pages.map(p => p.text).join(" ")).length, phonicsOrWordWork: [] };
        }
        break;
      }
      case "prepare_subtitles": {
        const video = select("videos")[0];
        let srtPath = select("subtitles")[0]?.filePath;
        if (!srtPath && video.asset.hasEmbeddedSubtitles) {
          mkdirSync(renderDir, { recursive: true });
          srtPath = join(renderDir, semanticHash(video.asset) + ".srt");
          await promisify(execFile)(resolveFfmpegBinary()!, ["-nostdin", "-y", "-i", video.filePath, "-map", "0:s:0", srtPath]);
        }
        if (!srtPath) accept();
        result.transcript = await prepareVideoTranscript({ videoPath: video.filePath, srtPath, asrConfig, cacheDir });
        break;
      }
      case "prepare_videos": {
        const videos = select("videos");
        result.videos = await alignTextbookVideos({ cacheDir, videos: videos.map(({ assetId, localRelPath, options }) =>
          ({ ...options, assetId, localRelPath })) });
        break;
      }
    }
    return record(writeArtifact(filePath, {
      artifactId: artifactIdOf("layer0", taskId, workId), stage: "layer0", artifactType: taskId,
      seriesKey: plan.seriesKey, workId, producerNode: taskId, producerVersion: "1",
      inputDigest, dependencies: {}, diagnostics: [], data: result,
    }));
  })));
  const merged = new Map<string, ExtractedWork>();
  if (workIds) for (const work of readLayer0WorkArtifacts(dir, taskId).works) {
    if (!workIds.includes(work.workId)) merged.set(work.workId, work);
  }
  const failures: string[] = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") merged.set(result.value.workId, result.value);
    else failures.push(inputs[i].work.workId + ": " + (result.reason instanceof Error ? result.reason.message : result.reason));
  });
  const works = plan.works.flatMap(w => merged.get(w.workId) ?? []);
  writeAtomicJson(target, { fingerprint: computeDigest(works), works });
  if (failures.length) throw new Error(taskId + " 抽取失败：" + failures.join("；"));
}
