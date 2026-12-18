import { execFile } from "node:child_process";
import { dirname, extname, join } from "node:path";
import type { RawInventory, RawInventoryAsset } from "@education-software/contracts";
import { checkContract } from "../contract.js";

function run<T>(command: string, input: object): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = execFile("python3", [join(import.meta.dirname, "../../python/intake_tools.py"), command],
      { maxBuffer: 128 * 1024 * 1024 }, (error, stdout) => {
        if (error) return reject(error);
        try { resolve(JSON.parse(stdout)); } catch (err) { reject(err); }
      });
    child.stdin!.end(JSON.stringify(input));
  });
}

export async function scanRawInventory(input: Pick<RawInventory, "mediaRoot" | "sourceRoots">) {
  const inventory = await run<RawInventory>("scan", input);
  checkContract("rawInventory", inventory, "intake scan");
  return inventory;
}

export function assetSummary({ sha256, hashScope, ...summary }: RawInventoryAsset) {
  return summary;
}

export function probeDirTree(inventory: RawInventory) {
  const groups = new Map<string, { directories: Set<string>; extension: string; count: number; samples: RawInventoryAsset[] }>();
  for (const asset of inventory.assets) {
    const directory = dirname(asset.localRelPath);
    const extension = extname(asset.localRelPath).toLowerCase();
    const key = directory.replace(/\d+/g, "#").toLowerCase() + "/" + extension;
    const group = groups.get(key) ?? { directories: new Set<string>(), extension, count: 0, samples: [] as RawInventoryAsset[] };
    group.directories.add(directory);
    group.count++;
    if (group.samples.length < 3) group.samples.push(assetSummary(asset));
    groups.set(key, group);
  }
  return [...groups.values()].map(({ directories, ...group }) => ({
    ...group, directoryCount: directories.size, directories: [...directories].slice(0, 3),
  }));
}

export function probePdfPreview(input: { pdfPath: string; pages?: number[]; maxPages?: number; maxCharsPerPage?: number; renderDir?: string }) {
  return run<{ pageCount: number; outline: { title: string; pageNumber: number | null }[];
    pages: { pageNumber: number; text: string; imagePath?: string }[] }>("probe-pdf", input);
}

export function probeDocxPreview(input: { docxPath: string; maxParagraphs?: number }) {
  return run<{ title: string; paragraphs: string[]; tableCount: number; tableHeaders: string[][] }>("probe-docx", input);
}

export function extractDocxDocument(input: { docxPath: string }) {
  return run<{ kind: "docx"; paragraphs: string[]; tables: { tableIndex: number; rows: string[][] }[];
    embeddedImageCount: number; parserFallback?: string }>("extract-docx", input);
}

export function cleanSrtFile(input: { srtPath: string }) {
  return run<{ cues: { index: number; startMs: number; endMs: number; text: string }[];
    fullText: string; wordCount: number }>("clean-srt", input);
}
