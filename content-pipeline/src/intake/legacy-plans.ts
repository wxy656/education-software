import { existsSync } from "node:fs";
import { join } from "node:path";
import type { SeriesPlan } from "@education-software/contracts";
import { readJson } from "../v6/io.js";
import { ENGLISH_SERIES } from "../v6/step0-clean.js";

type Adapter = NonNullable<SeriesPlan["legacyAdapter"]>;
type Entry = {
  unitId?: string; unitTitle?: string; episodeId?: string; episodeNumber?: number; episodeNum?: number;
  bookId?: string; title?: string; seriesRole?: string;
};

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
    const works = (manifest.units ?? manifest.episodes ?? manifest.books ?? []).flatMap(row => {
      const workId = row.unitId ?? row.episodeId ?? row.bookId!;
      if (row.seriesRole === "outlier_series" || series.genre === "graded_reader" && !/^raz_f(?:0[1-9]|[1-6]\d|7[0-7])$/.test(workId)
        || series.genre === "chapter_book" && !/^flyguy_(?:0[1-9]|1\d|20)$/.test(workId)) return [];
      const order = row.episodeNum ?? row.episodeNumber ?? (workId === "pu1_prea1" ? 10 : Number(workId.match(/\d+$/)?.[0]));
      return [{ workId, order, title: row.unitTitle ?? row.title ?? workId, assets: [] }];
    });
    return [{ ...series, seriesKey, schemaVersion: "1.0.0", collections, sourceRoots: [], legacyAdapter: adapter,
      materialSlots: {}, works, reviewFlags: [] }];
  });
}
