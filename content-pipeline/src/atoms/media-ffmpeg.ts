import { execFile, execFileSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, rename, rm, stat } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const MAX_WEBP_BYTES = 300 * 1024;

// Self-contained fixtures for source-free preview slots. The MP3 contains two silent MPEG-1 Layer III frames.
const silentFrame = Buffer.from(
  "//tQxAADwAABpAAAACAAADSAAAAETEFNRTQuMSAoYWxwaGEgMClVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVUxBTUU0LjEgKGFscGhhIDApVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQ==",
  "base64",
);
export const syntheticMedia: ReadonlyMap<string, Buffer> = new Map([
  [".mp3", Buffer.concat([silentFrame, silentFrame])],
  [".webp", Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAdQ+KLXvP+BiOh/AAA=", "base64")],
  [".png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN48eEZAAWCAr/EFLVPAAAAAElFTkSuQmCC", "base64")],
]);

function executable(path: string): string | undefined {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile() ? path : undefined;
  } catch {
    return undefined;
  }
}

function onPath(name: string): string | undefined {
  const dirs = (process.env.PATH ?? "").split(delimiter);
  for (const directory of dirs) {
    const path = executable(resolve(directory, name));
    if (path) return path;
  }
  return undefined;
}

export function resolveFfmpegBinary(): string | undefined {
  const configured = process.env.FFMPEG_PATH;
  const path = (configured && (executable(resolve(configured)) || onPath(configured))) || onPath("ffmpeg");
  if (path) return path;

  for (const python of ["python3", "python"]) {
    try {
      const bundled = execFileSync(python, [
        "-c", "import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())",
      ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }).trim();
      const path = executable(resolve(bundled)) ?? onPath(bundled);
      if (path) return path;
    } catch {
      // Try the next interpreter if Python or imageio_ffmpeg is unavailable.
    }
  }
  return undefined;
}

export async function writeMediaAtomically(
  outputPath: string, filename: string, produce: (path: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(dirname(resolve(outputPath)), ".ffmpeg-"));
  try {
    const temporaryPath = join(directory, filename);
    await produce(temporaryPath);
    await rename(temporaryPath, outputPath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function cutAudioClip({
  ffmpegPath, inputPath, outputPath, startMs, endMs, fadeMs = 150,
}: {
  ffmpegPath: string; inputPath: string; outputPath: string; startMs: number; endMs: number; fadeMs?: number;
}): Promise<void> {
  const duration = (endMs - startMs) / 1000;
  const fade = Math.min(fadeMs / 1000, duration / 2);
  await writeMediaAtomically(outputPath, "clip.mp3", async (path) => {
    await run(ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-ss", String(startMs / 1000),
      "-i", resolve(inputPath), "-t", String(duration), "-map", "0:a:0", "-vn",
      "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "64k",
      ...(fade > 0 ? ["-af", `afade=t=in:d=${fade},afade=t=out:st=${duration - fade}:d=${fade}`] : []),
      path,
    ]);
  });
}

export function isWebp(bytes: Buffer): boolean {
  return bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
}

export function compressWebp(ffmpegPath: string, inputPath: string): Buffer {
  for (const [size, quality] of [[900, 72], [600, 45]]) {
    const bytes = execFileSync(ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-i", inputPath, "-frames:v", "1",
      "-vf", `scale=w='min(iw,${size})':h='min(ih,${size})':force_original_aspect_ratio=decrease`,
      "-c:v", "libwebp", "-quality", String(quality), "-f", "webp", "-",
    ], { maxBuffer: 4 * MAX_WEBP_BYTES });
    if (isWebp(bytes) && bytes.length <= MAX_WEBP_BYTES) return bytes;
  }
  throw new Error(`Could not encode a WebP within the size limit: ${inputPath}`);
}

export async function extractKeyframeWebp({
  ffmpegPath, inputPath, outputPath, timestampMs, maxWidth = 800, maxHeight = 600, cropBottomRatio = 0,
}: {
  ffmpegPath: string; inputPath: string; outputPath: string; timestampMs: number;
  maxWidth?: number; maxHeight?: number; cropBottomRatio?: number;
}): Promise<void> {
  const filters = [
    ...(cropBottomRatio ? [`crop=iw:ih*${1 - cropBottomRatio}:0:0`] : []),
    `scale=w='min(iw,${maxWidth})':h='min(ih,${maxHeight})':force_original_aspect_ratio=decrease`,
  ];
  await writeMediaAtomically(outputPath, "frame.webp", async (path) => {
    for (const quality of [80, 40]) {
      await run(ffmpegPath, [
        "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-ss", String(timestampMs / 1000),
        "-i", resolve(inputPath), "-map", "0:v:0", "-frames:v", "1", "-vf", filters.join(","),
        "-c:v", "libwebp", "-quality", String(quality), path,
      ]);
      if ((await stat(path)).size <= MAX_WEBP_BYTES) return;
    }
    throw new Error(`WebP exceeds ${MAX_WEBP_BYTES} bytes after encoding at lower quality`);
  });
}
