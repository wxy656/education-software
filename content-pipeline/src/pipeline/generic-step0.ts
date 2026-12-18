import { dirname, join } from "node:path";
import type { RawInventory, SeriesPlan } from "@education-software/contracts";
import type { CleanSourceBundle } from "@education-software/contracts/pipeline-protocols";
import type { ResourceAsset } from "@education-software/contracts/resource-index";
import { checkContract } from "../contract.js";
import { seriesPlanPath } from "../intake/series-registry.js";
import { probeDurations } from "../v6/duration-probe.js";
import { optionalJson, readJson } from "../v6/io.js";
import { wordsIn } from "../v6/profile.js";
import type { SemanticMode } from "../v6/semantic-config.js";
import { lockAnchor, type ChapterSource, type EpisodeSource, type ReaderSource, type TextbookSource } from "../v6/source-data.js";
import { objectiveOptions } from "../v6/textbook-items.js";
import { resolveWorks, type Extraction } from "./layer0-runner.js";

export function materializeSeriesFromPlan(plan: SeriesPlan, { preparedDir, mediaRoot, outDir, workIds, inventory }: {
  preparedDir: string; mediaRoot: string; outDir: string; workIds?: readonly string[]; semanticMode: SemanticMode;
  inventory?: RawInventory;
}): CleanSourceBundle[] {
  const dir = dirname(seriesPlanPath(preparedDir, plan.seriesKey));
  inventory ??= readJson<RawInventory>(join(dir, "raw-inventory.json"));
  const inputs = resolveWorks(plan, inventory, mediaRoot).filter(({ work }) => !workIds || workIds.includes(work.workId));
  const tasks = new Map<string, Extraction["works"]>();
  function rows(task: string) {
    if (!tasks.has(task)) tasks.set(task, plan.fallbackSelections?.[task] === "skip" ? [] :
      optionalJson<Extraction>(join(dir, "extracted", task + ".json"))?.works ?? []);
    return tasks.get(task)!;
  }
  const bundles = inputs.map(({ work, files, select }): CleanSourceBundle => {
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
    const current = (task: string) => rows(task).find(row => row.workId === workId);
    const documents: TextbookSource["documents"] = [];
    const items: TextbookSource["items"] = [];
    const conflicts: TextbookSource["conflicts"] = {};
    for (const task of genre === "structured_textbook" ? ["extract_guides", "extract_assessments"] :
      genre === "graded_reader" ? ["extract_reader_quizzes"] : []) {
      for (const row of rows(task)) {
        for (const doc of row.documents ?? []) if (belongs(doc.assetId, row.workId)) {
          documents.push({ ...doc, sourceAnchor: lockAnchor(doc.sourceAnchor, workId) });
        }
        for (const item of row.items ?? []) {
          const { itemRef, sourceAnchor } = item;
          if (!belongs(sourceAnchor.assetId, row.workId)) continue;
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
        const pages = new Map(rows("extract_core_books").flatMap(row => (row.books ?? [])
          .filter(book => belongs(book.assetId, row.workId)).map(book => [book.assetId, book.pages] as const)));
        const books = select("student_book", "activity_book", "teacher_book", "home_booklet").map(f => ({
          role: f.slot, sourceAnchor: sourceAnchors[files.indexOf(f)],
          pages: pages.get(f.assetId),
        }));
        const videos = rows("prepare_videos").flatMap(row => row.videos?.filter(v => belongs(v.assetId, row.workId)) ?? []);
        return { books, videos, documents, items, conflicts, homePages: books.find(b => b.role === "home_booklet")?.pages } satisfies TextbookSource;
      }
      if (genre === "authentic_video") {
        const video = ref(select("videos")[0]);
        const subtitle = select("subtitles")[0];
        const { cues, fullText, wordCount } = current("prepare_subtitles")!.transcript!;
        return { video, transcript: subtitle ? ref(subtitle) : video, cleanedCues: cues, fullText, wordCount,
          pausesMs: cues.slice(1).map((c, i) => Math.max(0, c.startMs - cues[i].endMs)), audioSyncStatus: "unverified" } satisfies EpisodeSource;
      }
      const book = ref(select("chapter_pdf", "reader_pdf")[0]);
      const narration = select("chapter_audio", "reader_audio")[0];
      const audio = narration && ref(narration);
      const row = rows(genre === "chapter_book" ? "extract_chapters" : "extract_reader_pages")
        .find(row => row.books?.[0].assetId === book.assetId)!;
      const pages = row.books![0].pages;
      if (genre === "chapter_book") {
        return { book, audio, chapters: row.chapters!, pageText: pages, checkpoints: [], chunks: [] } satisfies ChapterSource;
      }
      const lessonPlan = rows("extract_lesson_plans").find(row => row.lessonPlan &&
        belongs(row.lessonPlan.sourceAnchor.assetId, row.workId))?.lessonPlan;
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
    const bundle = { work: { workId, seriesId, title, order }, genre, resourceAssets, sourceAnchors,
      metadata: { ...metadata(), pedagogyMeta },
      misfiledResolutions: moved.map(e => ({ originalRef: e.targetRef, resolvedWorkId: workId, reason: e.reason })) };
    checkContract("cleanSourceBundle", bundle, workId);
    return bundle;
  });
  const media = bundles.flatMap(b => b.resourceAssets.filter(a => a.mediaKind === "audio" || a.mediaKind === "video"));
  const durations = probeDurations(media, mediaRoot, outDir, [preparedDir, mediaRoot]);
  for (const asset of media) asset.durationMs = durations.get(asset.assetId);
  return bundles.sort((a, b) => a.work.order - b.work.order);
}
