import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { BankData } from "@education-software/contracts";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

import type { MediaExtractionTask } from "../engines/exercise-generator.js";
import { bankMediaKind, evaluatePracticeBankQuality, type PracticeBankQuality } from "../engines/quality-gate.js";
import { cutAudioClip, extractKeyframeWebp, writeMediaAtomically } from "./media-ffmpeg.js";

export type BankMediaMode = "auto" | "real" | "synthetic";

export interface PracticeBankManifest {
  formatVersion: 1;
  bankId: string;
  version: string;
  name: string;
  description?: string;
  questionCount: number;
  resources?: string[];
}

export const bankIdPattern = /^[a-z0-9][a-z0-9-]*$/u;
export const bankVersionPattern = /^[A-Za-z0-9._-]+$/u;

// Self-contained fixtures for source-free preview slots. The MP3 contains two silent MPEG-1 Layer III frames.
const silentFrame = Buffer.from(
  "//tQxAADwAABpAAAACAAADSAAAAETEFNRTQuMSAoYWxwaGEgMClVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVUxBTUU0LjEgKGFscGhhIDApVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQ==",
  "base64",
);
const syntheticMedia = new Map([
  [".mp3", Buffer.concat([silentFrame, silentFrame])],
  [".webp", Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAdQ+KLXvP+BiOh/AAA=", "base64")],
  [".png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN48eEZAAWCAr/EFLVPAAAAAElFTkSuQmCC", "base64")],
]);

function assertContained(root: string, candidate: string) {
  const rel = relative(root, candidate);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new Error(`Path escapes ${root}: ${candidate}`);
  }
}

async function ensureMediaDirectory(root: string, directory: string): Promise<void> {
  if (directory === root) return;
  await ensureMediaDirectory(root, dirname(directory));
  await mkdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  assertContained(root, await realpath(directory));
}

export async function materializeBankMedia({
  mediaTasks, mediaRoot, mediaMode = "auto", ffmpegPath, cacheDir,
}: {
  mediaTasks: readonly MediaExtractionTask[];
  mediaRoot?: string;
  mediaMode?: BankMediaMode;
  ffmpegPath?: string;
  cacheDir?: string;
}): Promise<Map<string, Uint8Array>> {
  const media = new Map<string, Uint8Array>();
  if (!mediaTasks.length) return media;
  const sourceRoot = mediaMode !== "synthetic" && mediaRoot && existsSync(mediaRoot)
    ? await realpath(mediaRoot) : undefined;
  const workingDir = cacheDir
    ? await mkdir(cacheDir, { recursive: true }).then(() => realpath(cacheDir))
    : await mkdtemp(join(tmpdir(), "bank-media-"));

  try {
    for (const task of mediaTasks) {
      const path = task.outputRelPath;
      if (bankMediaKind(path) !== (task.kind === "image_frame" ? "image" : "audio")) {
        throw new Error(`Invalid media task output path: ${path}`);
      }
      const outputPath = join(workingDir, path);
      await ensureMediaDirectory(workingDir, dirname(outputPath));
      if (cacheDir && existsSync(outputPath)) {
        assertContained(workingDir, await realpath(outputPath));
        const cached = await readFile(outputPath);
        if (cached.byteLength) {
          media.set(path, cached);
          continue;
        }
      }

      let inputPath: string | undefined;
      const sourceRelPath = task.kind === "tts" ? undefined : task.sourceRelPath;
      if (sourceRoot && sourceRelPath) {
        if (isAbsolute(sourceRelPath)) throw new Error(`Expected a relative media source path: ${sourceRelPath}`);
        const source = resolve(sourceRoot, sourceRelPath);
        assertContained(sourceRoot, source);
        if (existsSync(source)) {
          inputPath = await realpath(source);
          assertContained(sourceRoot, inputPath);
        }
      }

      if (task.kind !== "tts" && inputPath && ffmpegPath) {
        const extension = task.kind === "audio_clip" ? ".mp3" : ".webp";
        if (extname(path).toLowerCase() !== extension) {
          throw new Error(`FFmpeg output for ${task.kind} must end with ${extension}: ${path}`);
        }
        const options = { ffmpegPath, inputPath, outputPath };
        if (task.kind === "audio_clip") await cutAudioClip({ ...options, ...task });
        else await extractKeyframeWebp({ ...options, ...task });
        media.set(path, await readFile(outputPath));
      } else {
        if (mediaMode === "real") {
          throw new Error(`Cannot materialize ${path} in real mode: ${inputPath ? "FFmpeg is required" :
            sourceRelPath ? `media source not found under mediaRoot (${sourceRelPath})` : "a media source is required"}`);
        }
        const fixture = syntheticMedia.get(extname(path).toLowerCase());
        if (!fixture) throw new Error(`Synthetic media is unavailable for ${path}`);
        if (cacheDir) {
          await writeMediaAtomically(outputPath, basename(path), (temporaryPath) => writeFile(temporaryPath, fixture));
        }
        media.set(path, Uint8Array.from(fixture));
      }
    }
    return media;
  } finally {
    if (!cacheDir) await rm(workingDir, { recursive: true, force: true });
  }
}

export function packPracticeBankZip({
  bankData, mediaFiles, description = "",
}: {
  bankData: BankData;
  mediaFiles: ReadonlyMap<string, Uint8Array>;
  description?: string;
}): { zipBytes: Uint8Array; qa: PracticeBankQuality } {
  const qa = evaluatePracticeBankQuality(bankData, mediaFiles);
  if (!qa.ok) throw new Error(`Practice bank failed QA:\n${qa.errors.join("\n")}`);
  const { bankId, version } = bankData;
  if (!bankIdPattern.test(bankId) || !bankVersionPattern.test(version)) throw new Error("Invalid bank ID or version");

  const mediaPaths = [...mediaFiles.keys()].sort();
  const manifest: PracticeBankManifest = {
    formatVersion: 1, bankId, version, name: bankData.title?.trim() || bankId, description,
    questionCount: bankData.questions.length, resources: ["questions.json", ...mediaPaths],
  };
  const entries = Object.fromEntries([
    ["bank-manifest.json", strToU8(JSON.stringify(manifest))],
    ["questions.json", strToU8(JSON.stringify(bankData))],
    ...mediaPaths.map((path) => [path, mediaFiles.get(path)!] as const),
  ]);
  return { zipBytes: zipSync(entries, { mtime: new Date(1980, 0, 1) }), qa };
}

function isManifest(value: unknown): value is PracticeBankManifest {
  if (!value || typeof value !== "object") return false;
  const manifest = value as Partial<PracticeBankManifest>;
  return manifest.formatVersion === 1 &&
    typeof manifest.bankId === "string" && bankIdPattern.test(manifest.bankId) &&
    typeof manifest.version === "string" && bankVersionPattern.test(manifest.version) &&
    typeof manifest.name === "string" &&
    (manifest.description === undefined || typeof manifest.description === "string") &&
    typeof manifest.questionCount === "number" && Number.isInteger(manifest.questionCount) && manifest.questionCount > 0 &&
    (manifest.resources === undefined || Array.isArray(manifest.resources));
}

export function verifyPracticeBankZip(zipBytes: Uint8Array): {
  ok: boolean;
  manifest: PracticeBankManifest | null;
  bankData: BankData | null;
  qa: PracticeBankQuality | null;
  errors: string[];
} {
  const errors: string[] = [];
  let manifest: PracticeBankManifest | null = null;
  let bankData: BankData | null = null;
  let qa: PracticeBankQuality | null = null;
  try {
    const seen = new Set<string>();
    const files = unzipSync(zipBytes, { filter: ({ name }) => {
      if (name !== "bank-manifest.json" && name !== "questions.json" && !bankMediaKind(name)) {
        errors.push(`Disallowed ZIP entry: ${name}`);
        return false;
      }
      if (seen.has(name)) {
        errors.push(`Duplicate ZIP entry: ${name}`);
        return false;
      }
      seen.add(name);
      return true;
    } });
    const { "bank-manifest.json": manifestBytes, "questions.json": questionBytes, ...media } = files;
    if (manifestBytes && questionBytes) {
      const rawManifest: unknown = JSON.parse(strFromU8(manifestBytes));
      if (isManifest(rawManifest)) manifest = rawManifest;
      else errors.push("Invalid bank-manifest.json");

      bankData = JSON.parse(strFromU8(questionBytes)) as BankData;
      const mediaFiles = new Map(Object.entries(media));
      qa = evaluatePracticeBankQuality(bankData, mediaFiles);
      errors.push(...qa.errors);
      if (manifest && (manifest.bankId !== bankData?.bankId || manifest.version !== bankData?.version ||
          manifest.questionCount !== bankData?.questions?.length)) {
        errors.push("Manifest bank ID, version, or question count does not match questions.json");
      }
      if (manifest?.resources) {
        const resources = new Set(manifest.resources);
        if (resources.size !== manifest.resources.length || resources.size !== mediaFiles.size + 1 ||
            !resources.has("questions.json") || [...mediaFiles.keys()].some((path) => !resources.has(path))) {
          errors.push("Manifest resources do not match ZIP entries");
        }
      }
    } else {
      errors.push("ZIP must contain bank-manifest.json and questions.json");
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return { ok: errors.length === 0, manifest, bankData, qa, errors };
}
