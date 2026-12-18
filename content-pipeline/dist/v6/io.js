import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { outputPath } from "../output-path.js";
export const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
export const optionalJson = (path) => existsSync(path) ? readJson(path) : undefined;
export function writeJson(path, value, readonlyRoots = [], mode) {
    const target = outputPath(path, readonlyRoots);
    mkdirSync(dirname(target), { recursive: true });
    const staging = mkdtempSync(join(dirname(target), ".graph-json-"));
    try {
        const file = join(staging, "data.json");
        writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode });
        renameSync(file, target);
    }
    finally {
        rmSync(staging, { recursive: true, force: true });
    }
}
