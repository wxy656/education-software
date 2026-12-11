import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { GraphWork, LearningAtom, PreparedMediaSlice } from "@education-software/contracts/graph-protocol";
import type { WorkProfile } from "@education-software/contracts/pipeline-protocols";
import { cutAudioClip, extractKeyframeWebp, resolveFfmpegBinary, syntheticMedia, writeMediaAtomically } from "../atoms/media-ffmpeg.js";
import { checkContract } from "../contract.js";
import { outputPath } from "../output-path.js";
import { optionalJson, readJson, writeJson } from "./io.js";

export type MediaMode = "real" | "synthetic";
export interface ErrataOverlay {
  works?: Record<string, Partial<Pick<GraphWork, "errata" | "synopsis" | "conflictFlag">>>;
  atoms?: Record<string, Partial<Pick<LearningAtom,
    "conflictFlag" | "conflictNote" | "sourceAnchor" | "preparedAdaptationDraft" | "preparedMediaSlices" | "trustStatus">>>;
}

const run = promisify(execFile);
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
type Hashes = { sha256: string; keyframeSha256: string };
const nonempty = async (path: string) => stat(path).then(info => info.isFile() && info.size > 0, () => false);

function relativePath(root: string, path: string): string {
  const target = resolve(root, path);
  if (path !== relative(resolve(root), target).split("\\").join("/") || path.startsWith("../") || path === "..") {
    throw new Error(`Invalid relative media path: ${path}`);
  }
  return target;
}

async function hashesOf(audio: string, image: string): Promise<Hashes | undefined> {
  const [a, i] = await Promise.all([readFile(audio), readFile(image)]).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return [undefined, undefined] as const;
  });
  if (!a?.length || !i?.length || i.length > 300 * 1024 || i.toString("ascii", 8, 12) !== "WEBP") return;
  return { sha256: digest(a), keyframeSha256: digest(i) };
}

async function audibleClip(ffmpegPath: string, path: string, duration: number): Promise<boolean> {
  const { stdout } = await run(ffmpegPath, [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-i", path, "-f", "s16le", "-ac", "1", "-ar", "16000", "-",
  ], { encoding: "buffer", maxBuffer: 512 * 1024 });
  if (Math.abs(stdout.length / 32 - duration) > 120) return false;
  let signalSamples = 0;
  for (let offset = 0; offset + 1 < stdout.length; offset += 2) {
    if (Math.abs(stdout.readInt16LE(offset)) >= 100) signalSamples++;
  }
  return signalSamples >= 160; // At least 10 ms of decoded signal above approximately -50 dBFS.
}

export async function prepareOfflineMedia(
  profiles: readonly WorkProfile[],
  { mediaRoot, outDir, mediaMode = "real", errataOverlayPath, concurrency = 4, readonlyRoots = [] }: {
    mediaRoot: string; outDir: string; mediaMode?: MediaMode; errataOverlayPath?: string;
    concurrency?: number; readonlyRoots?: readonly string[];
  },
): Promise<WorkProfile[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("Media concurrency must be a positive integer");
  const protectedInputs = [mediaRoot, ...readonlyRoots];
  outputPath(outDir, protectedInputs);
  const overlay = errataOverlayPath ? readJson<ErrataOverlay>(errataOverlayPath) : undefined;
  const cachePath = outputPath(join(outDir, "prepared-media-cache.json"), protectedInputs);
  const cache = optionalJson<Record<string, Hashes>>(cachePath) ?? {};
  const result: WorkProfile[] = structuredClone([...profiles]);
  const needsClips = result.some(profile => profile.atoms.some(atom => atom.atomType === "golden_audio_clip"));
  const ffmpeg = mediaMode === "real" && needsClips ? resolveFfmpegBinary() : undefined;
  if (needsClips && mediaMode === "real" && !ffmpeg) throw new Error("ffmpeg is required to prepare real clips");
  const pending: Array<() => Promise<void>> = [];

  async function materialize(
    atom: LearningAtom, profile: WorkProfile, slice: PreparedMediaSlice,
  ): Promise<{ slice: PreparedMediaSlice; status: NonNullable<LearningAtom["mediaStatus"]> }> {
    const start = slice.startMs ?? slice.sourceAnchor.startMs;
    const end = slice.endMs ?? slice.sourceAnchor.endMs;
    const asset = profile.resourceAssets.find(asset => asset.assetId === slice.sourceAnchor.assetId);
    const reset = { ...slice, sha256: undefined, keyframeSha256: undefined };
    if (!asset?.durationMs || start === undefined || end === undefined || start < 0 || end - start < 3000
      || end - start > 8000 || end > asset.durationMs || !slice.keyframeRelPath) {
      return { slice: { ...reset, audioSyncStatus: "unverified" }, status: "unverified" };
    }
    const audio = outputPath(relativePath(outDir, slice.audioRelPath), protectedInputs);
    const image = outputPath(relativePath(outDir, slice.keyframeRelPath), protectedInputs);
    const source = relativePath(mediaRoot, asset.localRelPath);
    const key = digest(JSON.stringify([mediaMode === "synthetic" ? "synthetic-fixtures" : mediaMode, "crop-0.16", slice.audioRelPath, slice.keyframeRelPath,
      asset.assetId, asset.localRelPath, asset.sha256, asset.sizeBytes, start, end]));
    await Promise.all([mkdir(dirname(audio), { recursive: true }), mkdir(dirname(image), { recursive: true })]);
    let hashes = await hashesOf(audio, image);
    if (!hashes || cache[key]?.sha256 !== hashes.sha256 || cache[key]?.keyframeSha256 !== hashes.keyframeSha256) {
      if (ffmpeg) {
        await cutAudioClip({ ffmpegPath: ffmpeg, inputPath: source, outputPath: audio, startMs: start, endMs: end });
        await extractKeyframeWebp({ ffmpegPath: ffmpeg, inputPath: source, outputPath: image,
          timestampMs: Math.floor((start + end) / 2), cropBottomRatio: 0.16 });
        if (!await audibleClip(ffmpeg, audio, end - start)) {
          atom.conflictNote ??= "The extracted source clip did not pass the audio duration and signal check.";
          return { slice: { ...reset, audioSyncStatus: "unverified" }, status: "unverified" };
        }
      } else {
        await writeMediaAtomically(audio, "clip.mp3", async file => writeFile(file, syntheticMedia.get(".mp3")!));
        await writeMediaAtomically(image, "frame.webp", async file => writeFile(file, syntheticMedia.get(".webp")!));
      }
      hashes = await hashesOf(audio, image);
      if (!hashes) return { slice: { ...reset, audioSyncStatus: "unverified" }, status: "missing" };
      cache[key] = hashes;
    }
    // Decodable in-bounds audio verifies the asset. S1 subtitle alignment needs separate editorial evidence.
    const audioSyncStatus = profile.work.seriesId === "series:peppa_s2" ? "aligned" : slice.audioSyncStatus ?? "unverified";
    return { slice: { ...slice, ...hashes, audioSyncStatus }, status: "ready" };
  }

  for (const profile of result) {
    const workPatch = overlay?.works?.[profile.work.workId];
    if (workPatch) {
      const { errata, ...patch } = workPatch;
      Object.assign(profile.work, patch);
      if (errata) profile.work.errata = [...(profile.work.errata ?? []), ...errata.filter(entry =>
        !profile.work.errata?.some(existing => JSON.stringify(existing) === JSON.stringify(entry)))];
    }
    for (const atom of profile.atoms) {
      const patch = overlay?.atoms?.[atom.atomId];
      if (patch) {
        Object.assign(atom, patch);
        if (patch.conflictFlag === false && !patch.conflictNote) delete atom.conflictNote;
      }
      if (atom.preparedAdaptationDraft) {
        pending.push(async () => {
          const draft = atom.preparedAdaptationDraft!;
          const choices = new Set(draft.options.map(opt => opt.optionId));
          if (!draft.prompt.trim() || choices.size !== draft.options.length || !draft.correctOptionIds.length
            || draft.correctOptionIds.some(id => !choices.has(id))) {
            throw new Error(`Invalid controlled adaptation: ${atom.atomId}`);
          }
          if (draft.audioRelPath && !await nonempty(relativePath(mediaRoot, draft.audioRelPath))) delete draft.audioRelPath;
          atom.mediaStatus = "ready";
        });
      }
      if (atom.atomType === "golden_audio_clip") {
        pending.push(async () => {
          const slices = await Promise.all((atom.preparedMediaSlices ?? []).map(slice => materialize(atom, profile, slice)));
          atom.preparedMediaSlices = slices.map(result => result.slice);
          atom.mediaStatus = !slices.length || slices.some(result => result.status === "missing") ? "missing"
            : slices.every(result => result.status === "ready") ? "ready" : "unverified";
        });
      }
    }
    if (workPatch?.conflictFlag === undefined && profile.atoms.some(atom => overlay?.atoms?.[atom.atomId]?.conflictFlag !== undefined)) {
      profile.work.conflictFlag = profile.atoms.some(atom => atom.conflictFlag) || undefined;
    }
  }
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, async () => {
    while (cursor < pending.length) await pending[cursor++]();
  }));
  if (needsClips) writeJson(cachePath, cache, protectedInputs);
  for (const profile of result) checkContract("workProfile", profile, profile.work.workId);
  return result;
}
