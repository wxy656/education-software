import { existsSync } from "node:fs";
import { join } from "node:path";
import type { SeriesPlan } from "@education-software/contracts";
import { optionalJson, readJson } from "../v6/io.js";
import { ENGLISH_SERIES } from "../v6/step0-clean.js";

type Adapter = NonNullable<SeriesPlan["legacyAdapter"]>;
type Entry = {
  unitId?: string; unitTitle?: string; episodeId?: string; episodeNumber?: number; episodeNum?: number;
  bookId?: string; title?: string; seriesRole?: string;
  videoAssetId?: string; srtAssetId?: string; pdfAssetId?: string; audioAssetId?: string;
  cleanedSrtRelPath?: string; generatedSrtRelPath?: string;
  slots?: Record<string, { assetId: string } | null>;
};

function textbookSlots(preparedDir: string, collections: string[], add: (slot: string, id: string) => void) {
  type Asset = { assetId: string; collection: string; mediaKind: string; localRelPath: string };
  const catalog = readJson<{ corePdfs?: { role: string; assetId: string }[] }>(join(preparedDir, "02-powerup/pu1-catalog.json"));
  for (const pdf of catalog.corePdfs ?? []) {
    if (["student_book", "activity_book", "teacher_book", "home_booklet"].includes(pdf.role)) add(pdf.role, pdf.assetId);
    if (pdf.role === "home_booklet_answer_key") add("answer_keys", pdf.assetId);
  }
  const inventory = optionalJson<{ assets: Asset[] }>(join(preparedDir, "01-inventory/resource-assets.json"));
  for (const { assetId, collection, mediaKind, localRelPath } of inventory?.assets ?? []) {
    if (!collections.includes(collection)) continue;
    if (mediaKind === "video") add("videos", assetId);
    if (mediaKind === "audio") add("listening_audio", assetId);
    if (!["pdf", "docx"].includes(mediaKind)) continue;
    if (/答案|answer.key/i.test(localRelPath)) add("answer_keys", assetId);
    else if (/指引单|反馈/.test(localRelPath)) add("guides", assetId);
    else if (/作业纸|练习纸|测试卷|单元测试/.test(localRelPath)) add("assessments", assetId);
  }
}

export function createLegacyEnglishSeriesPlans(preparedDir: string): SeriesPlan[] {
  return ENGLISH_SERIES.flatMap(series => {
    const seriesKey = series.seriesId.slice(7);
    const season = Number(seriesKey.at(-1));
    let adapter: Adapter, collections: string[];
    switch (series.genre) {
      case "structured_textbook":
        adapter = { kind: "pu1_prepared", preparedRelDir: "02-powerup",
          requiredFiles: ["02-powerup/pu1-catalog.json", "06-selection-and-extraction/pu1-full-pedagogy.json"] };
        collections = ["power-up-aj-l1", "power-up-l1"];
        break;
      case "authentic_video":
        adapter = { kind: "peppa_prepared", preparedRelDir: "03-peppa", season,
          requiredFiles: [`03-peppa/peppa-s${season}-manifest.json`] };
        collections = [`peppa-s${season}`];
        break;
      case "graded_reader":
        adapter = { kind: "raz_prepared", preparedRelDir: "04-raz-f",
          requiredFiles: ["raz-f-manifest", "lesson-plans", "quizzes", "worksheets-index"].map(file => `04-raz-f/${file}.json`) };
        collections = ["raz-f"];
        break;
      case "chapter_book":
        adapter = { kind: "flyguy_prepared", preparedRelDir: "05-flyguy", requiredFiles: ["05-flyguy/flyguy-manifest.json"] };
        collections = ["fly-guy"];
    }
    if (!adapter.requiredFiles.every(file => existsSync(join(preparedDir, file)))) return [];
    const manifest = readJson<Record<string, Entry[]>>(join(preparedDir, adapter.requiredFiles[adapter.kind === "pu1_prepared" ? 1 : 0]));
    const materialSlots: SeriesPlan["materialSlots"] = {};
    function add(slot: string, id?: string) {
      if (!id) return;
      const entry = materialSlots[slot] ??= { status: "present", assetIds: [] as string[] };
      if (!entry.assetIds.includes(id)) entry.assetIds.push(id);
    }
    if (adapter.kind === "pu1_prepared") textbookSlots(preparedDir, collections, add);
    const works = (manifest.units ?? manifest.episodes ?? manifest.books ?? []).flatMap(row => {
      const workId = row.unitId ?? row.episodeId ?? row.bookId!;
      if (row.seriesRole === "outlier_series" || series.genre === "graded_reader" && !/^raz_f(?:0[1-9]|[1-6]\d|7[0-7])$/.test(workId)
        || series.genre === "chapter_book" && !/^flyguy_(?:0[1-9]|1\d|20)$/.test(workId)) return [];
      if (adapter.kind === "peppa_prepared") {
        add("videos", row.videoAssetId);
        const subtitle = row.cleanedSrtRelPath ?? row.generatedSrtRelPath;
        add("subtitles", row.srtAssetId ?? (subtitle && existsSync(join(preparedDir, subtitle)) ? row.videoAssetId : undefined));
      } else if (adapter.kind === "flyguy_prepared") {
        add("chapter_pdf", row.pdfAssetId);
        add("chapter_audio", row.audioAssetId);
      } else if (adapter.kind === "raz_prepared") {
        add("reader_pdf", row.slots?.bookPdf?.assetId);
        add("reader_audio", row.slots?.audioMp3?.assetId);
        add("lesson_plans", row.slots?.lessonPlanPdf?.assetId);
        add("reader_quizzes", row.slots?.quizPdf?.assetId);
        add("worksheets", row.slots?.worksheetPdf?.assetId);
      }
      const order = row.episodeNum ?? row.episodeNumber ?? (workId === "pu1_prea1" ? 10 : Number(workId.match(/\d+$/)?.[0]));
      return [{ workId, order, title: row.unitTitle ?? row.title ?? workId, assets: [] }];
    });
    if (adapter.kind !== "pu1_prepared") {
      for (const slot of Object.values(materialSlots)) {
        if (slot.assetIds.length < works.length) slot.status = "partial";
      }
    }
    return [{ ...series, seriesKey, schemaVersion: "1.0.0", collections, sourceRoots: [], legacyAdapter: adapter,
      materialSlots, works, reviewFlags: [] }];
  });
}
