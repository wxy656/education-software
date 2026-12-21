import { basename, dirname, join } from "node:path";
import type { RawInventory, SeriesPlan } from "@education-software/contracts";
import type { CleanSourceBundle } from "@education-software/contracts/pipeline-protocols";
import type { ResourceAsset } from "@education-software/contracts/resource-index";
import { checkContract } from "../contract.js";
import { seriesPlanPath } from "../intake/series-registry.js";
import { probeDurations } from "../v6/duration-probe.js";
import { readJson } from "../v6/io.js";
import { wordsIn } from "../v6/profile.js";
import type { SemanticMode } from "../v6/semantic-config.js";
import { lockAnchor, type ChapterSource, type EpisodeSource, type ReaderSource, type TextbookSource } from "../v6/source-data.js";
import { objectiveOptions } from "../v6/textbook-items.js";
import { artifactIdOf, computeDigest, writeArtifact } from "./artifacts.js";
import { readLayer0WorkArtifacts, resolveWorks, type ExtractedWork } from "./layer0-runner.js";

export function writeStep0Bundle(step0Dir: string, seriesKey: string, data: CleanSourceBundle,
  dependencies: Record<string, string>, readonlyRoots: string[]) {
  const { workId } = data.work;
  writeArtifact(join(step0Dir, "bundles", encodeURIComponent(workId) + ".json"), {
    artifactId: artifactIdOf("step0", "bundles", workId), stage: "step0", artifactType: "bundles",
    seriesKey, workId, producerNode: "step0", producerVersion: "1",
    inputDigest: computeDigest({ data, dependencies }), dependencies, diagnostics: [], data,
  }, readonlyRoots);
}

export function materializeSeriesFromPlan(plan: SeriesPlan, { preparedDir, mediaRoot, outDir, workIds, inventory,
  step0Dir = basename(outDir) === "step0" ? outDir : join(outDir, "step0") }: {
  preparedDir: string; mediaRoot: string; outDir: string; workIds?: readonly string[]; semanticMode: SemanticMode;
  inventory?: RawInventory; step0Dir?: string;
}): CleanSourceBundle[] {
  const dir = dirname(seriesPlanPath(preparedDir, plan.seriesKey));
  inventory ??= readJson<RawInventory>(join(dir, "raw-inventory.json"));
  const inputs = resolveWorks(plan, inventory, mediaRoot).filter(({ work }) => !workIds || workIds.includes(work.workId));
  const tasks = new Map<string, ReturnType<typeof readLayer0WorkArtifacts>>();
  function rows(task: string) {
    if (plan.fallbackSelections?.[task] === "skip") return [];
    if (!tasks.has(task)) tasks.set(task, readLayer0WorkArtifacts(dir, task));
    return tasks.get(task)!.works;
  }
  const entries = inputs.map(({ work, files, select }) => {
    const { workId, title, order, themeHints } = work;
    const { genre, seriesId } = plan;
    const pedagogyMeta = { ...plan.pedagogyMeta, themeHints };
    const resourceAssets = [...new Map(files.map(f => [f.assetId, f.asset])).values()].map((asset): ResourceAsset => {
      const { assetId, localRelPath, mediaKind, sha256, hashScope, sizeBytes, pageCount } = asset;
      return { assetId, localRelPath, sha256, hashScope, sizeBytes, pageCount, collection: plan.collections[0],
        mediaKind: mediaKind === "archive" ? "other" : mediaKind, trustStatus: "ai_extracted" };
    });
    const sourceAnchors = files.map(f => lockAnchor(f, workId, { pdfPage: f.pages?.[0], endPdfPage: f.pages?.at(-1) }));
    const ids = new Set(files.map(f => f.assetId));
    const moved = plan.errata?.filter(e => e.action === "reassign_work" && e.resolvedWorkId === workId) ?? [];
    const belongs = (id: string, owner: string) => ids.has(id) && (owner === workId || moved.some(e => e.targetRef === id));
    const ref = ({ assetId, localRelPath }: typeof files[number]) => ({ assetId, localRelPath });
    const dependencies: Record<string, string> = {};
    function use(task: string, row: ExtractedWork) {
      const envelope = tasks.get(task)!.envelopes.get(row.workId);
      if (envelope) dependencies[envelope.artifactId] = envelope.contentDigest;
      return row;
    }
    const documents: TextbookSource["documents"] = [];
    const items: TextbookSource["items"] = [];
    const conflicts: TextbookSource["conflicts"] = {};
    for (const task of genre === "structured_textbook" ? ["extract_guides", "extract_assessments"] :
      genre === "graded_reader" ? ["extract_reader_quizzes"] : []) {
      for (const row of rows(task)) {
        if (row.workId === workId) use(task, row);
        for (const doc of row.documents ?? []) if (belongs(doc.assetId, row.workId)) {
          use(task, row);
          documents.push({ ...doc, sourceAnchor: lockAnchor(doc.sourceAnchor, workId) });
        }
        for (const item of row.items ?? []) {
          const { itemRef, sourceAnchor } = item;
          if (!belongs(sourceAnchor.assetId, row.workId)) continue;
          use(task, row);
          if (genre === "graded_reader" && row.documents?.some(d => d.kind === "worksheet" && d.assetId === sourceAnchor.assetId)) continue;
          const copy = { ...item, sourceAnchor: lockAnchor(sourceAnchor, workId) };
          const disabled = plan.errata?.find(e => e.action === "disable_auto_scoring" &&
            [itemRef, sourceAnchor.assetId, workId].includes(e.targetRef));
          let reason = disabled?.reason ?? row.conflicts?.[itemRef];
          if (copy.audioAsset && !ids.has(copy.audioAsset.assetId)) {
            delete copy.audioAsset;
            reason ??= "听力音频已隔离或重归属";
          }
          if (row.answerAssetIds?.some(id => !ids.has(id))) reason ??= "答案来源已隔离或重归属";
          if (reason) {
            conflicts[itemRef] = reason;
            copy.category = "paper";
            delete copy.answerKey;
          }
          items.push(copy);
        }
      }
    }
    function metadata() {
      if (genre === "structured_textbook") {
        const pages = new Map(rows("extract_core_books").flatMap(row => {
          const books = (row.books ?? []).filter(book => belongs(book.assetId, row.workId));
          if (books.length || row.workId === workId) use("extract_core_books", row);
          return books.map(book => [book.assetId, book.pages] as const);
        }));
        const books = select("student_book", "activity_book", "teacher_book", "home_booklet").map(f => ({
          role: f.slot, sourceAnchor: sourceAnchors[files.indexOf(f)],
          pages: pages.get(f.assetId),
        }));
        const videos = rows("prepare_videos").flatMap(row => {
          const matches = row.videos?.filter(v => belongs(v.assetId, row.workId)) ?? [];
          if (matches.length || row.workId === workId) use("prepare_videos", row);
          return matches;
        });
        return { books, videos, documents, items, conflicts, homePages: books.find(b => b.role === "home_booklet")?.pages } satisfies TextbookSource;
      }
      if (genre === "authentic_video") {
        const video = ref(select("videos")[0]);
        const subtitle = select("subtitles")[0];
        const row = rows("prepare_subtitles").find(row => row.workId === workId)!;
        const { cues, fullText, wordCount } = use("prepare_subtitles", row).transcript!;
        return { video, transcript: subtitle ? ref(subtitle) : video, cleanedCues: cues, fullText, wordCount,
          pausesMs: cues.slice(1).map((c, i) => Math.max(0, c.startMs - cues[i].endMs)), audioSyncStatus: "unverified" } satisfies EpisodeSource;
      }
      const book = ref(select("chapter_pdf", "reader_pdf")[0]);
      const narration = select("chapter_audio", "reader_audio")[0];
      const audio = narration && ref(narration);
      const task = genre === "chapter_book" ? "extract_chapters" : "extract_reader_pages";
      const row = use(task, rows(task).find(row => row.books?.[0].assetId === book.assetId)!);
      const pages = row.books![0].pages;
      if (genre === "chapter_book") {
        return { book, audio, chapters: row.chapters!, pageText: pages, checkpoints: [], chunks: [] } satisfies ChapterSource;
      }
      const lesson = rows("extract_lesson_plans").find(row => row.lessonPlan &&
        belongs(row.lessonPlan.sourceAnchor.assetId, row.workId));
      const lessonPlan = lesson && use("extract_lesson_plans", lesson).lessonPlan;
      const source: ReaderSource = { book, audio, uniqueStoryPages: pages, quizFlags: {},
        lessonPlan: lessonPlan ? { ...lessonPlan, bookId: workId, sourceAnchor: lockAnchor(lessonPlan.sourceAnchor, workId) }
          : { bookId: workId, sourceAnchor: lockAnchor(book, workId), phonicsOrWordWork: [],
            vocabulary: { highFrequencyWords: [] }, wordCount: wordsIn(pages.map(p => p.text).join(" ")).length } };
      const worksheet = documents.find(d => d.kind === "worksheet");
      if (worksheet) source.worksheet = { bookId: workId, sourceAnchor: worksheet.sourceAnchor };
      for (const [i, item] of items.entries()) {
        const { correctOptionIds } = objectiveOptions(item, "single_choice");
        if (!item.assessment || correctOptionIds?.length !== 1 || conflicts[item.itemRef]) {
          (source.paperItems ??= []).push(item);
          continue;
        }
        source.quiz ??= { bookId: workId, sourceAnchor: item.sourceAnchor, objectiveQuestions: [] };
        source.quiz.objectiveQuestions.push({ itemNo: i + 1, stem: item.promptText!, options: item.options!,
          correctOptionId: correctOptionIds[0], sourceAnchor: item.sourceAnchor });
      }
      return { ...source, conflicts };
    }
    const bundle: CleanSourceBundle = { work: { workId, seriesId, title, order }, genre, resourceAssets, sourceAnchors,
      metadata: { ...metadata(), pedagogyMeta },
      misfiledResolutions: moved.map(e => ({ originalRef: e.targetRef, resolvedWorkId: workId, reason: e.reason })) };
    return { bundle, dependencies };
  });
  const media = entries.flatMap(({ bundle }) => bundle.resourceAssets.filter(a => a.mediaKind === "audio" || a.mediaKind === "video"));
  const readonlyRoots = [preparedDir, mediaRoot];
  const durations = probeDurations(media, mediaRoot, outDir, readonlyRoots);
  for (const asset of media) asset.durationMs = durations.get(asset.assetId);
  return entries.map(({ bundle, dependencies }) => {
    checkContract("cleanSourceBundle", bundle, bundle.work.workId);
    writeStep0Bundle(step0Dir, plan.seriesKey, bundle, dependencies, readonlyRoots);
    return bundle;
  }).sort((a, b) => a.work.order - b.work.order);
}
