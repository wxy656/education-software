import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { outputPath } from "../output-path.js";

export const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
export const optionalJson = <T>(path: string): T | undefined => existsSync(path) ? readJson<T>(path) : undefined;

export function writeJson(path: string, value: unknown, readonlyRoots: readonly string[] = [], mode?: number): void {
  writeAtomicJson(outputPath(path, readonlyRoots), value, mode);
}

export function writeAtomicJson(target: string, value: unknown, mode?: number): void {
  mkdirSync(dirname(target), { recursive: true });
  const staging = mkdtempSync(join(dirname(target), ".graph-json-"));
  try {
    const file = join(staging, "data.json");
    writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode });
    renameSync(file, target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
