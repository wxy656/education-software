import { extractPdfTexts, uniqueStoryPages } from "./pdf-text-extract.js";
import { wordsIn } from "./profile.js";
import type { TextbookSource } from "./source-data.js";
import { join } from "node:path";
import type { GraphSeries } from "@education-software/contracts/graph-protocol";
import type { CleanSourceBundle } from "@education-software/contracts/pipeline-protocols";
import type { ResourceAsset, SourceAnchor } from "@education-software/contracts/resource-index";
import { checkContract } from "../contract.js";
import { outputPath } from "../output-path.js";
import { probeDurations } from "./duration-probe.js";
import type { SemanticMode } from "./semantic-config.js";
import { optionalJson, readJson } from "./io.js";
import { discoverSeriesPlans } from "../intake/series-registry.js";
import { materializeSeriesFromPlan, writeStep0Bundle } from "../pipeline/generic-step0.js";
import type { RawInventory, SeriesPlan } from "@education-software/contracts";
import { loadTextbookBundles, plannedTextbookBundles } from "./textbook-source.js";
import { lockAnchor, type ChapterSource, type EpisodeSource, type LessonPlan, type ReaderQuiz,
  type ReaderSource, type SourceRef } from "./source-data.js";

export const ENGLISH_SERIES = [
  { seriesId: "series:pu1", subjectId: "english", title: "Power Up 1", genre: "structured_textbook" },
  { seriesId: "series:peppa_s1", subjectId: "english", title: "Peppa Pig · Season 1", genre: "authentic_video" },
  { seriesId: "series:peppa_s2", subjectId: "english", title: "Peppa Pig · Season 2", genre: "authentic_video" },
  { seriesId: "series:raz_f", subjectId: "english", title: "Reading A–Z · Level F", genre: "graded_reader" },
  { seriesId: "series:flyguy", subjectId: "english", title: "Fly Guy", genre: "chapter_book" },
] as const satisfies readonly GraphSeries[];

const smallWorks = new Set([
  "pu1_u7", "pu1_u8", "peppa_s01e01", "peppa_s01e02", "peppa_s01e09", "peppa_s02e01", "peppa_s02e02",
  "raz_f21", "raz_f22", "raz_f23", "raz_f24", "raz_f25", "flyguy_01", "flyguy_02", "flyguy_03",
]);

export const seriesId = (id: string) => id.startsWith("series:") ? id : `series:${id}`;
export type BuildSlice = "small" | "full" | { seriesIds?: readonly string[]; workIds?: readonly string[] };
type Read = <T>(path: string) => T;
type MaybeRead = <T>(path: string) => T | undefined;
type GetAssets = (ids: Iterable<string>) => ResourceAsset[];

const orderOf = (id: string) => Number(id.match(/\d+$/)?.[0]);

const intro = " im peppa pig this is my little brother george this is mummy pig and this is daddy pig peppa pig ";

function isIntroCue(text: string) {
  const line = wordsIn(text).join(" ").toLowerCase().replace(/[’']/g, "");
  return intro.includes(" " + line + " ") || /^(im peppa pig|this is my little brother)\b/.test(line);
}

function peppaBundles(
  season: number, read: Read, maybe: MaybeRead, getAssets: GetAssets, selected: (id: string) => boolean, useCurated: boolean,
): CleanSourceBundle[] {
  const { episodes } = read<{ episodes: Array<{
    episodeId: string; episodeNumber?: number; episodeNum?: number; videoAssetId: string; srtAssetId?: string;
    videoLocalRelPath: string; srtLocalRelPath?: string; originalSrtEpisodeNum?: number; title?: string;
  }> }>(`03-peppa/peppa-s${season}-manifest.json`);
  type CuratedChunk = NonNullable<EpisodeSource["extractedTier2Chunks"]>[number];
  type CuratedClip = NonNullable<EpisodeSource["goldenAudioClips"]>[number] & { episodeId: string };
  const selection = useCurated ? maybe<{
    allEpisodeProfiles: Array<{ episodeId: string; extractedTier2Chunks?: CuratedChunk[] }>;
    goldenAudioClips: CuratedClip[];
  }>(`06-selection-and-extraction/peppa-s${season}-selection.json`) : undefined;
  const curatedByEpisode = new Map(selection?.allEpisodeProfiles.map(profile => [profile.episodeId, profile.extractedTier2Chunks]));
  return episodes.filter(episode => selected(episode.episodeId)).map(episode => {
    const workId = episode.episodeId;
    const order = episode.episodeNum ?? episode.episodeNumber ?? orderOf(workId);
    const transcript = read<Pick<EpisodeSource, "cleanedCues" | "fullText" | "wordCount" | "synopsis"> & { title: string }>(
      `03-peppa/s${season}-transcripts/${workId}.json`,
    );
    const video = { assetId: episode.videoAssetId, localRelPath: episode.videoLocalRelPath };
    const subtitle = episode.srtAssetId
      ? { assetId: episode.srtAssetId, localRelPath: episode.srtLocalRelPath } : video;
    const extractedTier2Chunks = curatedByEpisode.get(workId)?.map(({ displayText, meaningZh, sourceAnchor }) =>
      ({ displayText, meaningZh, sourceAnchor: lockAnchor(sourceAnchor, workId) }));
    const goldenAudioClips = selection?.goldenAudioClips.filter(clip => clip.episodeId === workId)
      .map(({ startMs, endMs, verbatimQuote, listeningComprehensionFocusZh }) =>
        ({ startMs, endMs, verbatimQuote, listeningComprehensionFocusZh }));
    const cleanedCues = transcript.cleanedCues.map(({ index, startMs, endMs, text }) => ({
      index, startMs, endMs, text,
      isIntro: startMs < 15000 && isIntroCue(text),
    }));
    const body = cleanedCues.filter(cue => !cue.isIntro);
    const elapsed = body.length && body.at(-1)!.endMs - body[0].startMs;
    const metadata: EpisodeSource = {
      video, transcript: subtitle, cleanedCues,
      wordsPerMinute: elapsed ? Math.round(wordsIn(body.map(cue => cue.text).join(" ")).length * 60000 / elapsed) : undefined,
      pausesMs: body.slice(1).map((cue, i) => Math.max(0, cue.startMs - body[i].endMs)),
      wordCount: transcript.wordCount, fullText: transcript.fullText,
      synopsis: transcript.synopsis, extractedTier2Chunks, goldenAudioClips, audioSyncStatus: season === 2 ? "aligned" : "unverified",
    };
    const misfiledResolutions = episode.originalSrtEpisodeNum !== undefined && episode.originalSrtEpisodeNum !== order
      ? [{ originalRef: episode.srtLocalRelPath ?? subtitle.assetId, resolvedWorkId: workId,
        reason: `Paired subtitle episode ${episode.originalSrtEpisodeNum} to video episode ${order} using the cleaned manifest.` }]
      : undefined;
    return {
      work: { workId, seriesId: seriesId(`peppa_s${season}`), title: transcript.title ?? episode.title ?? workId, order },
      genre: "authentic_video", resourceAssets: getAssets(new Set([video.assetId, subtitle.assetId, ...(extractedTier2Chunks ?? []).map(chunk => chunk.sourceAnchor.assetId)])),
      sourceAnchors: [lockAnchor(video, workId), ...(subtitle === video ? [] : [lockAnchor(subtitle, workId)])],
      metadata: { ...metadata }, misfiledResolutions,
    };
  });
}

function readerBundles(read: Read, maybe: MaybeRead, getAssets: GetAssets, selected: (id: string) => boolean): CleanSourceBundle[] {
  type Book = { bookId: string; kind?: string; title: string; slots: Record<string, SourceRef | null> };
  type Audit = { bookId: string; objectiveItems: Array<{ itemNo: number; flags: string[] }> };
  const { books } = read<{ books: Book[] }>("04-raz-f/raz-f-manifest.json");
  const plans = byBook(read<{ plans: LessonPlan[] }>("04-raz-f/lesson-plans.json").plans);
  const quizzes = byBook(read<{ quizzes: ReaderQuiz[] }>("04-raz-f/quizzes.json").quizzes);
  const worksheets = byBook(read<{ worksheets: NonNullable<ReaderSource["worksheet"]>[] }>(
    "04-raz-f/worksheets-index.json",
  ).worksheets);
  const audits = byBook(maybe<{ curatedQuizAudit: { allQuizAudits: Audit[] } }>(
    "06-selection-and-extraction/raz-f-selection.json",
  )?.curatedQuizAudit.allQuizAudits ?? []);
  return books.filter(({ bookId }) => /^raz_f(?:0[1-9]|[1-6][0-9]|7[0-7])$/.test(bookId) && selected(bookId))
    .map(({ bookId, title, slots }) => {
      const lessonPlan = plans.get(bookId);
      if (!lessonPlan || !slots.bookPdf || !slots.audioMp3) throw new Error(`Incomplete reader sources: ${bookId}`);
      const quiz = quizzes.get(bookId);
      const worksheet = worksheets.get(bookId);
      const metadata: ReaderSource = {
        uniqueStoryPages: [], book: slots.bookPdf, audio: slots.audioMp3, lessonPlan, quiz, worksheet,
        quizFlags: Object.fromEntries((audits.get(bookId)?.objectiveItems ?? []).map(item => [item.itemNo, item.flags])),
      };
      const sourceAnchors = [slots.bookPdf, slots.audioMp3, quiz?.sourceAnchor, worksheet?.sourceAnchor]
        .filter(ref => ref !== undefined).map(ref => lockAnchor(ref, bookId));
      return {
        work: { workId: bookId, seriesId: seriesId("raz_f"), title, order: orderOf(bookId),
          errata: quiz ? undefined : [{ note: "The source quiz is missing.", sourceAnchor: lockAnchor(slots.bookPdf, bookId) }] },
        genre: "graded_reader", resourceAssets: getAssets([
          ...Object.entries(slots).flatMap(([key, slot]) => key !== "lessonPlanPdf" && slot ? [slot.assetId] : []),
          ...sourceAnchors.map(a => a.assetId),
        ]), sourceAnchors, metadata: { ...metadata },
      };
    });
}

function byBook<T extends { bookId: string }>(rows: T[]): Map<string, T> {
  return new Map(rows.map(row => [row.bookId, row]));
}

function chapterBundles(
  read: Read, maybe: MaybeRead, getAssets: GetAssets, selected: (id: string) => boolean, useCurated: boolean,
): CleanSourceBundle[] {
  type Book = { bookId: string; title: string; seriesRole?: string; pdfAssetId: string; pdfLocalRelPath: string;
    audioAssetId: string; audioLocalRelPath: string; totalStoryWordCount?: number };
  type Selection = { bookId: string; readingDifficultyBand?: string;
    chapterCheckpoints: ChapterSource["checkpoints"]; extractedTier2Chunks: ChapterSource["chunks"] };
  const { books } = read<{ books: Book[] }>("05-flyguy/flyguy-manifest.json");
  const selection = byBook(useCurated ? maybe<{ allMainSeriesBooks: Selection[] }>(
    "06-selection-and-extraction/flyguy-selection.json",
  )?.allMainSeriesBooks ?? [] : []);
  return books.filter(({ bookId, seriesRole }) => /^flyguy_(?:0[1-9]|1[0-9]|20)$/.test(bookId)
    && seriesRole !== "outlier_series" && selected(bookId)).map(book => {
    const { bookId, title } = book;
    const story = read<Pick<ChapterSource, "chapters" | "pageText" | "synopsis"> & { totalStoryWordCount?: number }>(
      `05-flyguy/books/${bookId}.json`,
    );
    const curated = selection.get(bookId);
    const metadata: ChapterSource = {
      book: { assetId: book.pdfAssetId, localRelPath: book.pdfLocalRelPath },
      audio: { assetId: book.audioAssetId, localRelPath: book.audioLocalRelPath },
      synopsis: story.synopsis, wordCount: story.totalStoryWordCount ?? book.totalStoryWordCount,
      chapters: story.chapters, pageText: story.pageText, difficultyBand: curated?.readingDifficultyBand,
      checkpoints: curated?.chapterCheckpoints ?? [], chunks: curated?.extractedTier2Chunks ?? [],
    };
    const sourceAnchors: SourceAnchor[] = [
      lockAnchor(metadata.audio!, bookId),
      ...story.chapters.map(chapter => lockAnchor(metadata.book, bookId, {
        pdfPage: chapter.startPdfPage, endPdfPage: chapter.endPdfPage,
      })),
    ];
    return {
      work: { workId: bookId, seriesId: seriesId("flyguy"), title, order: orderOf(bookId) }, genre: "chapter_book",
      resourceAssets: getAssets([book.pdfAssetId, book.audioAssetId]), sourceAnchors, metadata: { ...metadata },
    };
  });
}

type InventoryAsset = { [K in keyof ResourceAsset]?: ResourceAsset[K] | null } & Pick<
  ResourceAsset, "assetId" | "localRelPath" | "collection" | "mediaKind" | "trustStatus"
>;

export function inventoryAssets(preparedDir: string): GetAssets {
  const inventory = new Map(readJson<{ assets: InventoryAsset[] }>(join(preparedDir, "01-inventory/resource-assets.json")).assets.map(raw => {
    const { assetId, localRelPath, collection, mediaKind, trustStatus, sha256, hashScope, sizeBytes, versionTag,
      durationMs, pageCount, duplicateOfAssetId } = raw;
    const asset: ResourceAsset = {
      assetId, localRelPath, collection, mediaKind, trustStatus, sha256, hashScope: hashScope ?? undefined,
      sizeBytes: sizeBytes ?? undefined, versionTag: versionTag ?? undefined, durationMs: durationMs ?? undefined,
      pageCount: pageCount && pageCount > 0 ? pageCount : undefined, duplicateOfAssetId: duplicateOfAssetId ?? undefined,
    };
    return [assetId, asset];
  }));
  return ids => [...new Set(ids)].map(id => {
    const asset = inventory.get(id);
    if (!asset) throw new Error(`Inventory asset missing: ${id}`);
    return asset;
  });
}

export function cleanSourceBundles({
  preparedDir, mediaRoot, outDir, slice = "small", seriesIds, workIds, plans = discoverSeriesPlans(preparedDir), semanticMode = "rule",
}: {
  preparedDir: string; mediaRoot: string; outDir: string; slice?: BuildSlice;
  plans?: readonly SeriesPlan[];
  seriesIds?: readonly string[]; workIds?: readonly string[]; semanticMode?: SemanticMode;
}): CleanSourceBundle[] {
  const readonlyRoots = [preparedDir, mediaRoot];
  outputPath(outDir, readonlyRoots);
  const read: Read = path => readJson(join(preparedDir, path));
  const maybe: MaybeRead = path => optionalJson(join(preparedDir, path));
  const explicit = typeof slice === "object" ? slice : undefined;
  const available: readonly GraphSeries[] = plans.length ? plans : ENGLISH_SERIES;
  const requestedSeries = new Set((seriesIds ?? explicit?.seriesIds ?? available.map(s => s.seriesId)).map(seriesId));
  const requestedWorks = workIds ?? explicit?.workIds;
  const workSet = requestedWorks ? new Set(requestedWorks) : undefined;
  for (const id of requestedSeries) {
    if (!available.some(series => series.seriesId === id)) throw new Error(`Unknown series: ${id}`);
  }
  let inventory: GetAssets | undefined;
  const getAssets: GetAssets = ids => (inventory ??= inventoryAssets(preparedDir))(ids);
  const materialized = new Set<string>();
  const bundles = available.flatMap(series => {
    if (!requestedSeries.has(series.seriesId)) return [];
    const plan = plans.find(p => p.seriesId === series.seriesId);
    const key = series.seriesId.slice(7);
    const season = plan?.legacyAdapter?.season ?? Number(key.at(-1));
    const prefix = series.genre === "authentic_video" ? key.replace(/s(\d+)$/, (_, n) => "s" + n.padStart(2, "0") + "e") : key;
    if (workSet && ![...workSet].some(id => plan?.works.length ? plan.works.some(w => w.workId === id) : id.startsWith(prefix))) return [];
    const selected = (id: string) => workSet ? workSet.has(id) : slice !== "small" || smallWorks.has(id) || !!plan && !plan.legacyAdapter;
    if (plan && !plan.legacyAdapter) {
      const raw = maybe<RawInventory>(`series/${plan.seriesKey}/raw-inventory.json`);
      if (raw?.schemaVersion) {
        materialized.add(plan.seriesId);
        return materializeSeriesFromPlan(plan, { preparedDir, mediaRoot, outDir, step0Dir: outDir,
          workIds: requestedWorks, semanticMode, inventory: raw });
      }
      const prepared = maybe<CleanSourceBundle[]>(`series/${plan.seriesKey}/clean-source-bundles.json`);
      if (prepared) return prepared.filter(bundle => selected(bundle.work.workId));
      if (plan.genre === "structured_textbook") return plannedTextbookBundles(plan, getAssets, selected);
      throw new Error(`Missing clean-source-bundles.json for ${plan.seriesId}`);
    }
    switch (series.genre) {
      case "structured_textbook": return loadTextbookBundles(preparedDir, getAssets, selected, semanticMode === "rule");
      case "authentic_video": return peppaBundles(season, read, maybe, getAssets, selected, semanticMode === "rule");
      case "graded_reader": return readerBundles(read, maybe, getAssets, selected);
      case "chapter_book": return chapterBundles(read, maybe, getAssets, selected, semanticMode === "rule");
    }
  });
  if (!bundles.length) throw new Error("No source works matched the requested slice");
  if (workSet) for (const id of workSet) {
    if (!bundles.some(bundle => bundle.work.workId === id)) throw new Error(`Work unavailable in the requested slice: ${id}`);
  }
  const pdfs = new Map<CleanSourceBundle, string>();
  for (const bundle of bundles) {
    if (materialized.has(bundle.work.seriesId)) continue;
    const plan = plans.find(p => p.seriesId === bundle.work.seriesId);
    const hints = plan?.works.find(work => work.workId === bundle.work.workId)?.themeHints;
    if (bundle.genre === "structured_textbook" && (plan?.pedagogyMeta || hints)) {
      bundle.metadata!.pedagogyMeta = { ...plan?.pedagogyMeta, themeHints: hints };
    }
    const ref = bundle.genre === "graded_reader" ? (bundle.metadata as unknown as ReaderSource).book
      : bundle.genre === "structured_textbook" ? (bundle.metadata as unknown as TextbookSource).books
        .find(book => book.role === "home_booklet")?.sourceAnchor : undefined;
    if (ref?.localRelPath) pdfs.set(bundle, join(mediaRoot, ref.localRelPath));
  }
  const pages = extractPdfTexts([...pdfs.values()], outDir, readonlyRoots);
  for (const [bundle, path] of pdfs) {
    if (bundle.genre === "graded_reader") bundle.metadata!.uniqueStoryPages = uniqueStoryPages(pages(path));
    else {
      const n = bundle.work.order;
      const anchor = (bundle.metadata as unknown as TextbookSource).books.find(book => book.role === "home_booklet")!.sourceAnchor;
      const { pdfPage, endPdfPage = pdfPage } = anchor;
      bundle.metadata!.homePages = pages(path).filter(page => pdfPage !== undefined
        ? page.pdfPage >= pdfPage && page.pdfPage <= endPdfPage!
        : bundle.work.seriesId === "series:pu1" && [2 * n, 2 * n + 1, 19 + n].includes(page.pdfPage));
    }
  }
  const media = new Map<string, ResourceAsset>();
  for (const bundle of bundles) {
    for (const asset of bundle.resourceAssets) {
      if (bundle.sourceAnchors.some(anchor => anchor.assetId === asset.assetId
        && (asset.mediaKind === "audio" || asset.mediaKind === "video")) ||
        (bundle.metadata?.videos as Array<SourceRef> | undefined)?.some(video => video.assetId === asset.assetId)) {
        media.set(asset.assetId, asset);
      }
    }
  }
  const durations = probeDurations([...media.values()], mediaRoot, outDir, readonlyRoots);
  return bundles.map(bundle => {
    const result = { ...bundle, resourceAssets: bundle.resourceAssets.map(asset => durations.has(asset.assetId)
      ? { ...asset, durationMs: durations.get(asset.assetId) } : asset) };
    checkContract("cleanSourceBundle", result, bundle.work.workId);
    if (!materialized.has(bundle.work.seriesId)) {
      const plan = plans.find(p => p.seriesId === bundle.work.seriesId);
      writeStep0Bundle(outDir, plan?.seriesKey ?? bundle.work.seriesId.slice(7), result, {}, readonlyRoots);
    }
    return result;
  }).sort((a, b) => available.findIndex(s => s.seriesId === a.work.seriesId)
      - available.findIndex(s => s.seriesId === b.work.seriesId) || a.work.order - b.work.order);
}
