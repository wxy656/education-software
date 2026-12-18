import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { ResourceAsset } from "@education-software/contracts/resource-index";
import type { ExerciseSet, GraphEdge, StructuredReaderPack } from "@education-software/contracts";
import { SqliteKnowledgeGraphClient, validateElectronicExerciseSets } from "@education-software/knowledge-graph";
import { loadStructuredReaderPack } from "../extract-readers.js";
import { extractPdfTexts } from "../pdf-text-extract.js";
import { probeVideoCompatibility, videoCachePath } from "../prepare-videos.js";
import { readerWords } from "./capabilities/reading.js";
import type { MaterialInspection } from "./types.js";

export type MaterialInput = Pick<MaterialInspection, "workId" | "seriesId"> & Partial<MaterialInspection> & {
  pdfPath?: string; videoPath?: string; videoCachePath?: string; audioPath?: string; subtitlePath?: string;
  readerPack?: StructuredReaderPack; readerPacksDir?: string;
};

function siblingSubtitles(path: string) {
  return [".srt", ".vtt", ".ass"].some(ext => existsSync(path.replace(/\.[^.]+$/, ext)));
}

function videoStreams(path: string) {
  const result = spawnSync("python3", ["-c", `import av,sys
with av.open(sys.argv[1]) as f:
    print(" ".join(s.type for s in f.streams))`, path], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim().split(" ") : undefined;
}

async function videoStatus(source: string, target?: string) {
  const { compatible, sourceMtimeMs } = await probeVideoCompatibility(source);
  const cached = !compatible && target && statSync(target, { throwIfNoEntry: false });
  return { videoNeedsTranscode: !compatible, videoCacheReady: !!(target && cached && cached.size > 0
    && cached.mtimeMs >= sourceMtimeMs! && (await probeVideoCompatibility(target, true)).compatible) };
}

export async function inspectMaterial(input: MaterialInput): Promise<MaterialInspection> {
  const { workId, seriesId, videoPath, pdfPath, audioPath, subtitlePath, readerPacksDir } = input;
  const pack = input.readerPack ?? (readerPacksDir && loadStructuredReaderPack(readerPacksDir, workId));
  const pages = pack ? pack.pages : [];
  const complete = !!pack && pages.length > 0 && pages.length === pack.pageCount;
  const videoPresent = !!videoPath && existsSync(videoPath);
  const hasVideo = input.hasVideo ?? (videoPresent || !!input.videoNeedsTranscode);
  const assessmentItemCount = input.assessmentItemCount ?? 0;
  const hasAssessments = input.hasAssessments ?? (assessmentItemCount > 0 || !!input.missingListeningAudioCount);
  const genre = input.genre ?? (hasVideo ? "authentic_video" : hasAssessments ? "structured_textbook" : "graded_reader");
  const video = videoPresent ? await videoStatus(videoPath, input.videoCachePath) : undefined;
  const subtitlesKnown = input.hasSubtitles ?? (input.transcriptReady || !!subtitlePath && existsSync(subtitlePath)
    || videoPresent && siblingSubtitles(videoPath));
  const streams = videoPresent && genre === "authentic_video" && !subtitlesKnown ? videoStreams(videoPath) : undefined;
  const pdf = pdfPath && !pack && input.hasPdfTextLayer === undefined && input.isScannedPdf === undefined && existsSync(pdfPath)
    ? extractPdfTexts([pdfPath])(pdfPath) : [];
  const hasPdfTextLayer = input.hasPdfTextLayer ?? pdf.some(page => !!page.text.trim());
  const isScannedPdf = input.isScannedPdf ?? (!!pdfPath && !pack && !hasPdfTextLayer && (!!pdf.length || input.hasPdfTextLayer === false));
  const pageTextReady = input.pageTextReady ?? (pack ? complete && pages.some(p => !!p.text.trim()) : hasPdfTextLayer);
  const hasSubtitles = input.hasSubtitles ?? (subtitlesKnown || !!streams?.includes("subtitle"));
  const timed = complete && pages.every(p => p.audioStartMs !== undefined && p.audioEndMs! > p.audioStartMs
    && p.sentences.every(s => s.startMs !== undefined && s.endMs! > s.startMs));
  return {
    workId, seriesId, genre, hasVideo, videoNeedsTranscode: input.videoNeedsTranscode ?? video?.videoNeedsTranscode ?? false,
    videoCacheReady: input.videoCacheReady ?? video?.videoCacheReady ?? false,
    hasAudio: input.hasAudio ?? (!!audioPath && existsSync(audioPath) || (hasVideo && (streams?.includes("audio") ?? genre === "authentic_video")) || timed),
    hasSubtitles, transcriptReady: input.transcriptReady ?? hasSubtitles,
    hasPdfTextLayer, isScannedPdf, readerPackReady: input.readerPackReady ?? complete, pageTextReady, pageCount: input.pageCount ?? (pages.length || pdf.length),
    audioTimingsReady: input.audioTimingsReady ?? timed,
    sentencesTranslated: input.sentencesTranslated ?? (complete && pages.every(p => !p.sentences.length || p.sentences.every(s => !!s.translationZh?.trim()))),
    wordGlossesReady: input.wordGlossesReady ?? (complete && pages.every(p => readerWords(p).every(w => !!p.wordGlosses?.[w]?.trim()))),
    phraseGlossesReady: input.phraseGlossesReady ?? (complete && pages.every(p => !p.text.trim() || (!!p.phraseGlosses && Object.values(p.phraseGlosses).every(v => v.trim())))),
    assessmentItemCount, hasAssessments,
    missingListeningAudioCount: input.missingListeningAudioCount ?? 0, hasVisualItems: input.hasVisualItems ?? false,
    assessmentsDigitized: input.assessmentsDigitized ?? false, assessmentConceptsTagged: input.assessmentConceptsTagged ?? false,
    storyReady: input.storyReady ?? false, conceptsReady: input.conceptsReady ?? false, scaffoldsReady: input.scaffoldsReady ?? false,
    scenesReady: input.scenesReady ?? false, syllabusReady: input.syllabusReady ?? false, videoMappingReady: input.videoMappingReady ?? false,
    seriesConceptCount: input.seriesConceptCount ?? 0, edgeTypes: input.edgeTypes ?? [],
  };
}

const stem = (path: string) => basename(path, extname(path)).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

export function findReaderNarration(assets: ResourceAsset[], book: ResourceAsset, chapterId?: string) {
  const candidates = assets.filter(a => a.collection === book.collection && a.mediaKind === "audio"
    && (!chapterId || /\.(mp3|m4a)$/i.test(a.localRelPath)));
  const number = chapterId?.match(/(\d+)$/)?.[1];
  return candidates.find(a => stem(a.localRelPath) === stem(book.localRelPath))
    ?? (number ? candidates.find(a => Number(basename(a.localRelPath).match(/^\d+/)?.[0]) === Number(number)) : undefined)
    ?? (candidates.length === 1 ? candidates[0] : undefined);
}

export async function inspectGraphCatalog({ graphDb, mediaRoot, readerPacksDir = join(dirname(graphDb), "reader-packs"),
  videoCacheDir = join(dirname(graphDb), "video-cache"), seriesIds, workIds }: {
  graphDb: string; mediaRoot: string; readerPacksDir?: string; videoCacheDir?: string;
  seriesIds?: readonly string[]; workIds?: readonly string[];
}): Promise<MaterialInspection[]> {
  const db = new DatabaseSync(pathToFileURL(graphDb).href + "?immutable=1", { readOnly: true });
  const client = new SqliteKnowledgeGraphClient(db);
  try {
    const { series, works, atoms, assets, appearances, concepts } = client.readCatalogSnapshot();
    const byId = new Map(assets.map(a => [a.assetId, a]));
    const path = (id: string) => join(mediaRoot, byId.get(id)!.localRelPath);
    const present = (id?: string) => !!id && byId.has(id) && existsSync(path(id));
    const known = new Set(concepts.map(c => c.conceptId));
    const tagged = new Set<string>();
    const atomWork = new Map(atoms.map(a => [a.atomId, a.workId]));
    const seriesByWork = new Map(works.map(w => [w.workId, w.seriesId]));
    const seriesConcepts = new Map(series.map(s => [s.seriesId, new Set<string>()]));
    for (const { atomId, conceptId } of appearances) {
      if (!known.has(conceptId)) continue;
      tagged.add(atomId);
      seriesConcepts.get(seriesByWork.get(atomWork.get(atomId)!)!)?.add(conceptId);
    }
    const edges = db.prepare("SELECT data FROM graph_edges").all().map(row => JSON.parse(String(row.data)) as GraphEdge);
    const relations = new Map([...seriesConcepts].map(([id, ids]) => [id, [...new Set(edges.filter(e =>
      e.sourceSeriesIds?.includes(id) || (ids.has(e.fromId) && ids.has(e.toId))).map(e => e.type))]]));
    // listExerciseSets can synthesize defaults. Only stored electronic sets count here.
    const stored = db.prepare("SELECT data FROM exercise_sets WHERE work_id = ?");
    const timedText = db.prepare("SELECT 1 FROM atom_text_chunks WHERE work_id = ? AND start_ms IS NOT NULL AND end_ms IS NOT NULL AND text <> '' LIMIT 1");
    const result: MaterialInspection[] = [];
    for (const work of works) {
      const { seriesId, workId, discourseProfile } = work;
      if (seriesIds && !seriesIds.includes(seriesId) || workIds && !workIds.includes(workId)) continue;
      const genre = series.find(s => s.seriesId === seriesId)!.genre;
      const rows = atoms.filter(a => a.workId === workId);
      const sources = [...new Set(rows.map(a => byId.get(a.sourceAnchor.assetId)))].filter(a => !!a);
      const videos = sources.filter(a => a.mediaKind === "video" && present(a.assetId));
      const pdf = rows.find(a => ["reader_text", "chapter_reading"].includes(a.atomType))?.sourceAnchor.assetId;
      const book = pdf ? byId.get(pdf) : sources.find(a => a.mediaKind === "pdf");
      const primary = videos[0] ?? book;
      const companion = (kind: "audio" | "subtitle") => sources.find(a => a.mediaKind === kind)
        ?? (primary && assets.find(a => a.collection === primary.collection && a.mediaKind === kind && stem(a.localRelPath) === stem(primary.localRelPath)));
      const pack = loadStructuredReaderPack(readerPacksDir, workId);
      const reader = genre === "chapter_book" || genre === "graded_reader";
      const narration = book && reader
        ? findReaderNarration(assets, book, genre === "chapter_book" ? workId : undefined) : undefined;
      const audio = pack?.audioAssetId ?? narration?.assetId ?? companion("audio")?.assetId;
      const subtitle = companion("subtitle");
      const sets = stored.all(workId).map(row => JSON.parse(String(row.data)) as ExerciseSet);
      const items = sets.flatMap(set => set.sections.flatMap(section => section.items));
      const questions = rows.filter(a => a.atomType.endsWith("_item") || a.atomType === "controlled_adaptation" || a.atomType === "unit_assessment");
      const hasTrack = (id?: string, rel?: string) => present(id) || !!rel && [mediaRoot, dirname(graphDb)].some(root => existsSync(join(root, rel)));
      const missing = items.length ? items.filter(item => item.modality === "listening" && !hasTrack(item.audioAssetId, item.audioRelPath)).length
        : questions.filter(a => /^(listen|audio_)/i.test(a.interactionFormId ?? a.prompt ?? "") && !hasTrack(undefined, a.preparedAdaptationDraft?.audioRelPath)).length;
      const statuses = await Promise.all(videos.map(v => videoStatus(path(v.assetId), videoCachePath(videoCacheDir, v.assetId))));
      const incompatible = statuses.filter(s => s.videoNeedsTranscode);
      const subtitlesKnown = !!timedText.get(workId) || present(subtitle?.assetId) || videos.some(v => siblingSubtitles(path(v.assetId)));
      const streams = genre === "authentic_video" && !subtitlesKnown ? videos.map(v => videoStreams(path(v.assetId))) : [];
      const mapped = rows.filter(a => ["lecture_segment", "workbook_walkthrough"].includes(a.atomType));
      result.push(await inspectMaterial({
        workId, seriesId, genre, readerPack: pack ?? undefined,
        pdfPath: reader && book && present(book.assetId) ? path(book.assetId) : undefined,
        hasVideo: !!videos.length, videoNeedsTranscode: !!incompatible.length,
        videoCacheReady: !!incompatible.length && incompatible.every(s => s.videoCacheReady),
        hasAudio: hasTrack(audio, pack?.audioRelPath) || (genre === "authentic_video" && !!videos.length &&
          (subtitlesKnown || streams.some(s => !s || s.includes("audio")))),
        hasSubtitles: subtitlesKnown || streams.some(s => s?.includes("subtitle")),
        assessmentItemCount: items.length || questions.length, missingListeningAudioCount: missing,
        hasVisualItems: items.some(i => !!i.imageRelPath) || questions.some(a => a.atomType === "paper_or_oral_item" || !!a.preparedAdaptationDraft?.imageRelPath),
        assessmentsDigitized: !!items.length && validateElectronicExerciseSets(sets).ok,
        assessmentConceptsTagged: items.length ? items.some(i => tagged.has(i.atomId) || i.conceptIds.some(id => known.has(id)))
          : !!questions.length && questions.some(a => tagged.has(a.atomId)),
        storyReady: !!(work.synopsis || work.storyArcNote || discourseProfile?.kind === "story" || discourseProfile?.kind === "nonfiction"),
        conceptsReady: rows.some(a => tagged.has(a.atomId)), scaffoldsReady: rows.some(a => a.atomType === "chapter_qa"),
        scenesReady: rows.some(a => a.atomType === "golden_audio_clip" || !!a.sceneSummary),
        syllabusReady: discourseProfile?.kind === "textbook_unit", videoMappingReady: !!mapped.length && mapped.every(a => tagged.has(a.atomId)),
        seriesConceptCount: seriesConcepts.get(seriesId)!.size, edgeTypes: relations.get(seriesId),
      }));
    }
    return result;
  } finally { client.close(); }
}
