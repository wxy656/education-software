import { execFile } from "node:child_process";
import { basename, dirname, join } from "node:path";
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

export function assetSummary({ assetId, localRelPath, mediaKind, pageCount }: RawInventoryAsset) {
  return { assetId, relPath: localRelPath, mediaKind, pageCount };
}

export function probeDirTree(inventory: RawInventory) {
  type Sample = { name: string; assetId: string; pageCount?: number };
  const groups = new Map<string, { dir: string; count: number; kinds: Record<string, number>; samples: Sample[] }>();
  for (const { localRelPath, mediaKind, assetId, pageCount } of inventory.assets) {
    const dir = dirname(localRelPath);
    let group = groups.get(dir);
    if (!group) {
      group = { dir, count: 0, kinds: {}, samples: [] };
      groups.set(dir, group);
    }
    group.count++;
    group.kinds[mediaKind] = (group.kinds[mediaKind] ?? 0) + 1;
    if (group.samples.length < 4) group.samples.push({ name: basename(localRelPath), assetId, pageCount });
  }
  return [...groups.values()].sort((a, b) => a.dir.localeCompare(b.dir));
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
