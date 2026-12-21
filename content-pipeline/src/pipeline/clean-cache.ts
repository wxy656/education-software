import { existsSync, lstatSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { optionalJson } from "../v6/io.js";

function sizeOf(path: string): number {
  const stat = lstatSync(path);
  if (!stat.isDirectory()) return stat.size;
  return readdirSync(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0);
}

export function cleanSeriesCache({ seriesKey, seriesRuntimeDir, contentRoot, dryRun = false, force = false }: {
  seriesKey: string; seriesRuntimeDir: string; contentRoot: string; dryRun?: boolean; force?: boolean;
}) {
  const catalog = optionalJson<{ series: { seriesKey: string }[] }>(join(contentRoot, "catalog.json"));
  const published = catalog?.series.some(entry => entry.seriesKey === seriesKey)
    && existsSync(join(contentRoot, "series", seriesKey, "manifest.json"));
  const removedPaths: string[] = [], skippedReasons: string[] = [];
  let freedBytes = 0;
  function clean(name: string, reason?: string) {
    const path = join(seriesRuntimeDir, name);
    if (!existsSync(path)) return;
    if (reason) {
      skippedReasons.push(`${name}: ${reason}`);
      return;
    }
    freedBytes += sizeOf(path);
    removedPaths.push(name);
    if (!dryRun) rmSync(path, { recursive: true, force: true });
  }
  for (const name of [".cache/renders", "step1/llm-cache/visuals", "step2/llm-cache", ".cache/layer0"]) clean(name);
  const migrated = statSync(join(seriesRuntimeDir, "step1/profiles"), { throwIfNoEntry: false })?.isDirectory();
  clean("step1/llm-cache/atomic", published || migrated ? undefined : "未发布且缺少 step1/profiles");
  for (const name of ["video-cache", "prepared-media", "prep-media/prepared-media", "reader-packs"]) {
    clean(name, published || force ? undefined : "系列尚未发布");
  }
  return { seriesKey, dryRun, freedBytes, removedPaths, skippedReasons };
}
