import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { optionalJson, writeJson } from "./io.js";
import { semanticHash } from "./semantic-cache.js";
const script = String.raw `
import json, sys, pypdfium2
result = {}
for key, path in json.load(sys.stdin).items():
    with pypdfium2.PdfDocument(path) as pdf:
        pages = []
        for i, page in enumerate(pdf):
            text = page.get_textpage()
            pages.append(dict(pdfPage=i+1, rotationDegrees=page.get_rotation(), text=text.get_text_range().strip()))
            text.close()
            page.close()
        result[key] = pages
print(json.dumps(result))
`;
export function extractPdfTexts(paths, outDir, readonlyRoots = []) {
    const path = outDir && join(outDir, "pdf-text-cache.json");
    const cache = (path ? optionalJson(path) : undefined) ?? {};
    const keys = new Map();
    const missing = {};
    for (const file of new Set(paths)) {
        const stat = statSync(file, { throwIfNoEntry: false, bigint: true });
        if (!stat)
            continue;
        const key = semanticHash([script, file, String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)]);
        keys.set(file, key);
        if (!cache[key])
            missing[key] = file;
    }
    if (Object.keys(missing).length) {
        Object.assign(cache, JSON.parse(execFileSync("python3", ["-c", script], {
            input: JSON.stringify(missing), encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
        })));
        if (path)
            writeJson(path, cache, readonlyRoots);
    }
    return (file) => cache[keys.get(file)] ?? [];
}
export function uniqueStoryPages(pages) {
    const words = (text) => text.match(/[\p{L}\p{N}]+/gu)?.sort().join(" ") ?? "";
    const chars = (t) => [...t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")].sort().join("");
    let previous = "";
    return pages.filter(({ pdfPage, rotationDegrees, text }) => {
        const key = text.replace(/\s+/g, " ").trim();
        const duplicate = previous === key || rotationDegrees === 180 &&
            Boolean(previous) && (words(previous) === words(key) || chars(previous) === chars(key));
        previous = key;
        return pdfPage > 2 && key && !duplicate && !/readinga-z\.com|©\s*Learning A[–-]Z|Level F Leveled Book/i.test(key);
    });
}
