import { execFile } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { outputPath } from "../output-path.js";
import { semanticHash } from "./semantic-cache.js";
import type { Cue } from "./source-data.js";

const run = promisify(execFile);

export interface PdfRenderOptions {
  pdfPath: string;
  pages: readonly number[];
  outDir: string;
  maxWidth?: number;
  quality?: number;
  readonlyRoots?: readonly string[];
}
export interface VideoStoryboardOptions {
  videoPath: string;
  durationMs: number;
  cues: readonly Pick<Cue, "startMs" | "endMs">[];
  outDir: string;
  readonlyRoots?: readonly string[];
}

export function sampleEvenly<T>(values: readonly T[], limit: number): T[] {
  if (values.length <= limit) return [...values];
  if (limit === 1) return [values[Math.floor(values.length / 2)]];
  return Array.from({ length: limit }, (_, index) => values[Math.round(index * (values.length - 1) / (limit - 1))]);
}

export async function mediaFingerprint(path: string): Promise<unknown> {
  const info = await stat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return undefined;
  if (!info.isFile()) throw new Error(`Expected a media file: ${path}`);
  return [resolve(path), String(info.size), String(info.mtimeNs), String(info.ctimeNs)];
}

const pythonBase = String.raw`
import json
import os
import sys
import tempfile
from PIL import Image, ImageDraw, ImageFont

def save(image, path, quality):
    fd, temp = tempfile.mkstemp(dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "wb") as dest:
            image.save(dest, format="JPEG", quality=quality, optimize=True)
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)

def label(image, text, x, y):
    try:
        font = ImageFont.truetype("DejaVuSans-Bold.ttf", 17)
    except OSError:
        font = ImageFont.load_default()
    ImageDraw.Draw(image).text((x, y), text, font=font, fill="white")

def cached(path):
    return os.path.isfile(path) and os.path.getsize(path) > 0
`;

const pdfScript = pythonBase + String.raw`
import pypdfium2
pdf_path, out_dir, key, pages, width, quality = json.loads(sys.argv[1])
with pypdfium2.PdfDocument(pdf_path) as pdf:
    outputs = []
    for n in pages:
        if not 1 <= n <= len(pdf):
            raise ValueError(f"PDF page {n} is outside 1..{len(pdf)}")
        path = os.path.join(out_dir, f"{key}_p{n}.jpg")
        outputs.append(path)
        if cached(path):
            continue
        page = pdf[n - 1]
        w, h = page.get_size()
        bitmap = page.render(scale=min(width / w, 1.5 * width / h))
        image = bitmap.to_pil().convert("RGB")
        bitmap.close()
        page.close()
        canvas = Image.new("RGB", (image.width, image.height + 26), "#222222")
        canvas.paste(image)
        label(canvas, f"PDF page {n}", 6, image.height + 3)
        save(canvas, path, quality)
print(json.dumps(outputs))
`;

const videoScript = pythonBase + String.raw`
import io
import subprocess
import imageio_ffmpeg

video, paths, frames = json.loads(sys.argv[1])
ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
w, h = 480, 270
for group, path in enumerate(paths):
    if cached(path):
        continue
    board = Image.new("RGB", (2 * w, 2 * (h + 26)), "#161616")
    for index, (ms, cue) in enumerate(frames[group * 4:group * 4 + 4]):
        result = subprocess.run([
            ffmpeg, "-hide_banner", "-loglevel", "error", "-ss", str(ms / 1000), "-i", video,
            "-map", "0:v:0", "-frames:v", "1", "-vf", f"scale={w}:{h}:force_original_aspect_ratio=decrease",
            "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1",
        ], stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True, timeout=30)
        x, y = index % 2 * w, index // 2 * (h + 26)
        with Image.open(io.BytesIO(result.stdout)) as frame:
            board.paste(frame, (x + (w - frame.width) // 2, y + (h - frame.height) // 2))
        seconds = ms // 1000
        label(board, f"{seconds // 60:02d}:{seconds % 60:02d}   cue #{cue}" if cue is not None
              else f"{seconds // 60:02d}:{seconds % 60:02d}", x + 6, y + h + 3)
    save(board, path, 75)
print(json.dumps(paths))
`;

async function render(script: string, args: unknown[], source: string): Promise<string[]> {
  try {
    const { stdout } = await run("python3", ["-c", script, JSON.stringify(args)], { timeout: 240_000 });
    return JSON.parse(stdout) as string[];
  } catch (cause) {
    const detail = cause instanceof Error && "stderr" in cause ? String(cause.stderr).trim() : String(cause);
    throw new Error(`Cannot render visual evidence from ${source}. ${detail}`, { cause });
  }
}

export async function renderPdfPages({ pdfPath, pages, outDir, maxWidth = 1024, quality = 75, readonlyRoots = [] }: PdfRenderOptions): Promise<string[]> {
  if (!pages.length) return [];
  const fingerprint = await mediaFingerprint(pdfPath);
  if (!fingerprint) return [];
  outDir = outputPath(outDir, readonlyRoots);
  const selected = sampleEvenly([...new Set(pages)].sort((a, b) => a - b), 6);
  const key = semanticHash([pdfScript, fingerprint, maxWidth, quality]);
  await mkdir(outDir, { recursive: true });
  return render(pdfScript, [resolve(pdfPath), outDir, key, selected, maxWidth, quality], pdfPath);
}

export async function renderVideoStoryboard({ videoPath, durationMs, cues, outDir, readonlyRoots = [] }: VideoStoryboardOptions): Promise<string[]> {
  const fingerprint = await mediaFingerprint(videoPath);
  if (!fingerprint) return [];
  if (!Number.isFinite(durationMs) || durationMs <= 0) throw new Error(`Invalid storyboard duration: ${videoPath}`);
  outDir = outputPath(outDir, readonlyRoots);
  const start = durationMs > 12_000 ? 12_000 : 0;
  const frames = Array.from({ length: 8 }, (_, index) => {
    const ms = Math.floor(start + (durationMs - start) * (index + 0.5) / 8);
    let best: number | undefined;
    let distance = Infinity;
    for (const [cueIndex, cue] of cues.entries()) {
      const delta = Math.abs(ms - (cue.startMs + cue.endMs) / 2);
      if (delta < distance) {
        distance = delta;
        best = cueIndex;
      }
    }
    return [ms, best ?? null];
  });
  const key = semanticHash([videoScript, fingerprint, frames]);
  const paths = [1, 2].map(index => outputPath(join(outDir, `${key}_board${index}.jpg`), readonlyRoots));
  await mkdir(outDir, { recursive: true });
  return render(videoScript, [resolve(videoPath), paths, frames], videoPath);
}
