import { statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SeriesPlan } from "@education-software/contracts";
import type { CleanSourceBundle, WorkProfile, SeriesGraph, ShelfBridge } from "@education-software/contracts/pipeline-protocols";
import { checkContract } from "../src/contract.js";
import { readJson } from "../src/v6/io.js";

type Artifact = { file: string; copiedAt: number; issue?: string };
const cache = new Map<string, { signature: string; result: Record<string, Artifact> }>();

export function inspectArtifacts(dir: string, plan: SeriesPlan) {
  if (!statSync(dir, { throwIfNoEntry: false })) return {};
  const { seriesKey, seriesId, works } = plan;
  const paths = {
    step0_materialize: "step0/clean-source-bundles.json",
    step1_pedagogy: "step1/work-profiles.json",
    step2_series_graph: `step2/series-graphs/${seriesKey}.json`,
    step3_shelf_bridge: "step3/shelf-bridge.json",
    digitize_assessments: "v23-digitize-report.json",
  };
  const graph = "knowledge-graph.sqlite";
  const ids = works.map(w => w.workId);
  const stats = new Map([...Object.values(paths), graph, graph + "-wal"].map(file =>
    [file, statSync(join(dir, file), { throwIfNoEntry: false })]));
  const signature = JSON.stringify([seriesId, ids, ...Array.from(stats.values(), s => s && [s.ctimeMs, s.mtimeMs, s.size])]);
  const cached = cache.get(dir);
  if (cached?.signature === signature) return cached.result;
  const result: Record<string, Artifact> = {};
  function coverage(rows: { workId: string; seriesId: string }[]) {
    const found = new Set(rows.filter(w => w.seriesId === seriesId).map(w => w.workId));
    const missing = ids.filter(id => !found.has(id));
    if (missing.length) throw new Error("缺少单元 " + missing.join("、"));
    if (!ids.length || rows.length !== ids.length) throw new Error("作品范围与系列计划不一致");
  }
  let db: DatabaseSync | undefined;
  try {
    for (const [task, file] of Object.entries(paths)) {
      result[task] = { file, copiedAt: stats.get(file)?.ctimeMs ?? 0 };
      try {
        const path = join(dir, file);
        if (!stats.get(file)) throw new Error("未找到文件");
        if (task === "step0_materialize" || task === "step1_pedagogy") {
          const rows = readJson<(CleanSourceBundle | WorkProfile)[]>(path);
          for (const row of rows) checkContract(task === "step0_materialize" ? "cleanSourceBundle" : "workProfile", row, file);
          coverage(rows.map(row => row.work));
          continue;
        }
        if (!stats.get(graph)) throw new Error("缺少 " + graph);
        db ??= new DatabaseSync(join(dir, graph), { readOnly: true });
        if (task === "step2_series_graph") {
          const data = readJson<SeriesGraph>(path);
          checkContract("seriesGraph", data, file);
          if (data.series.seriesId !== seriesId) throw new Error("系列不匹配");
          coverage(data.works);
          coverage(db.prepare("SELECT work_id AS workId, series_id AS seriesId FROM works WHERE series_id = ?")
            .all(seriesId) as { workId: string; seriesId: string }[]);
        } else if (task === "step3_shelf_bridge") {
          const data = readJson<ShelfBridge>(path);
          checkContract("shelfBridge", data, file);
          const series = db.prepare("SELECT series_id FROM series").all();
          if (!data.seriesIds.includes(seriesId) || series.length !== data.seriesIds.length ||
            series.some(row => !data.seriesIds.includes(String(row.series_id)))) throw new Error("桥接系列与数据库不一致");
        } else {
          const report = readJson<{ seriesId: Record<string, number> }>(path);
          const count = db.prepare("SELECT count(*) AS n FROM exercise_sets WHERE series_id = ?").get(seriesId)?.n;
          if (!count || count !== report.seriesId[seriesId]) throw new Error("练习套数与数据库不一致");
        }
      } catch (e) {
        result[task].issue = e instanceof Error ? e.message.slice(0, 200) : "文件校验失败";
      }
    }
  } finally {
    db?.close();
  }
  cache.set(dir, { signature, result });
  return result;
}
