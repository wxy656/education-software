import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { SeriesPlan } from "@education-software/contracts";
import { checkContract } from "../contract.js";
import { readJson, writeAtomicJson } from "../v6/io.js";

export function seriesPlanPath(preparedDir: string, seriesKey: string): string {
  if (/[/\\]|^\.{1,2}$/.test(seriesKey)) throw new Error(`Invalid seriesKey: ${seriesKey}`);
  return join(preparedDir, "series", seriesKey, "series-plan.json");
}

export function readSeriesPlan(preparedDir: string, seriesKey: string): SeriesPlan {
  const path = seriesPlanPath(preparedDir, seriesKey);
  const plan = readJson<SeriesPlan>(path);
  checkContract("seriesPlan", plan, path);
  if (plan.seriesKey !== seriesKey) throw new Error(`Mismatched seriesKey in ${path}`);
  return plan;
}

export function writeSeriesPlan(preparedDir: string, plan: SeriesPlan): string {
  const path = seriesPlanPath(preparedDir, plan.seriesKey);
  checkContract("seriesPlan", plan, path);
  writeAtomicJson(path, plan);
  return path;
}

export function discoverSeriesPlans(preparedDir: string): SeriesPlan[] {
  const root = join(preparedDir, "series");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(seriesPlanPath(preparedDir, entry.name)))
    .map(entry => entry.name).sort().map(key => readSeriesPlan(preparedDir, key));
}
