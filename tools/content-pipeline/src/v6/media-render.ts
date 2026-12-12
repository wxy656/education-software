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
  foldedSpreads?: boolean;
  rotations?: Record<number, number>;
  maxPerSheet?: number;
  maxWidth?: number;
  quality?: number;
  readonlyRoots?: readonly string[];
}
export interface VideoStoryboardOptions {
  videoPath: string;
  durationMs: number;
  cues: readonly (Pick<Cue, "startMs" | "endMs"> & Partial<Pick<Cue, "index" | "isIntro">>)[];
  outDir: string;
  readonlyRoots?: readonly string[];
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
pdf_path, out_dir, key, pages, width, quality, rotations, limit, folded = json.loads(sys.argv[1])

def render_page(page, rotation):
    w, h = page.get_size()
    bitmap = page.render(scale=min(width / w, 1.5 * width / h), rotation=180 if rotation == 180 else 0)
    image = bitmap.to_pil().convert("RGB")
    bitmap.close()
    return image

with pypdfium2.PdfDocument(pdf_path) as pdf:
    outputs = []
    for offset in range(0, len(pages), limit):
        group = pages[offset:offset+limit]
        path = os.path.join(out_dir, f"{key}_p{group[0]}.jpg")
        outputs.append(path)
        if cached(path):
            continue
        images = []
        for n in group:
            if not 1 <= n <= len(pdf):
                raise ValueError(f"PDF page {n} is outside 1..{len(pdf)}")
            page = pdf[n - 1]
            image = render_page(page, rotations.get(str(n)))
            if folded and n < len(pdf) and n+1 not in pages:
                other = pdf[n]
                a, b = page.get_cropbox(), other.get_cropbox()
                if a[2] == b[0] or a[1] == b[3]:
                    right = render_page(other, 0)
                    spread = Image.new("RGB", (image.width + right.width, max(image.height, right.height)), "white")
                    spread.paste(image)
                    spread.paste(right, (image.width, 0))
                    spread.thumbnail((width, width), Image.Resampling.LANCZOS)
                    image = spread
                other.close()
            images.append(image)
            page.close()
        cols = 1 if limit == 1 else 2
        rows = 1 if limit == 1 else max(2, (len(group)+1)//2)
        w = max(image.width for image in images)
        h = max(image.height for image in images) + 26
        canvas = Image.new("RGB", (cols*w, rows*h), "#222222")
        for i, image in enumerate(images):
            x, y = i % cols * w, i // cols * h
            canvas.paste(image, (x, y))
            label(canvas, f"PDF page {group[i]}", x+6, y+h-23)
        save(canvas, path, quality)
print(json.dumps(outputs))
`;

const videoScript = pythonBase + String.raw`
import io
import subprocess
import shutil

video, paths, frames = json.loads(sys.argv[1])
ffmpeg = shutil.which("ffmpeg")
if not ffmpeg:
    import imageio_ffmpeg
    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
w, h = 480, 270
for group, path in enumerate(paths):
    if cached(path):
        continue
    board = Image.new("RGB", (4 * w, 2 * (h + 26)), "#161616")
    for index, (ms, cue) in enumerate(frames[group * 8:group * 8 + 8]):
        result = subprocess.run([
            ffmpeg, "-hide_banner", "-loglevel", "error", "-ss", str(ms / 1000), "-i", video,
            "-map", "0:v:0", "-frames:v", "1", "-vf", f"scale={w}:{h}:force_original_aspect_ratio=decrease",
            "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1",
        ], stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True, timeout=30)
        x, y = index % 4 * w, index // 4 * (h + 26)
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

export function renderPdfPages(options: PdfRenderOptions) {
  return renderPdfContactSheets({ ...options, maxPerSheet: 1 });
}

export async function renderPdfContactSheets({ pdfPath, pages, outDir, rotations = {}, maxPerSheet = 6,
  foldedSpreads = false, maxWidth = 1024, quality = 75, readonlyRoots = [] }: PdfRenderOptions): Promise<string[]> {
  if (!pages.length) return [];
  const fingerprint = await mediaFingerprint(pdfPath);
  if (!fingerprint) return [];
  outDir = outputPath(outDir, readonlyRoots);
  const key = semanticHash([pdfScript, fingerprint, pages, rotations, maxPerSheet, maxWidth, quality, foldedSpreads]);
  await mkdir(outDir, { recursive: true });
  return render(pdfScript, [resolve(pdfPath), outDir, key, pages, maxWidth, quality, rotations, maxPerSheet, foldedSpreads], pdfPath);
}

export async function renderVideoStoryboard({ videoPath, durationMs, cues, outDir, readonlyRoots = [] }: VideoStoryboardOptions): Promise<string[]> {
  const fingerprint = await mediaFingerprint(videoPath);
  if (!fingerprint) return [];
  if (!Number.isFinite(durationMs) || durationMs <= 0) throw new Error(`Invalid storyboard duration: ${videoPath}`);
  outDir = outputPath(outDir, readonlyRoots);
  cues = cues.filter(cue => !cue.isIntro);
  const start = cues[0]?.startMs ?? 0;
  const frames = Array.from({ length: 16 }, (_, index) => {
    const ms = Math.floor(start + (durationMs - start) * index / 16);
    let best: number | undefined;
    let distance = Infinity;
    for (const [cueIndex, cue] of cues.entries()) {
      const delta = Math.abs(ms - (cue.startMs + cue.endMs) / 2);
      if (delta < distance) {
        distance = delta;
        best = cue.index ?? cueIndex;
      }
    }
    return [ms, best ?? null];
  });
  const key = semanticHash([videoScript, fingerprint, frames]);
  const paths = [1, 2].map(index => outputPath(join(outDir, `${key}_board${index}.jpg`), readonlyRoots));
  await mkdir(outDir, { recursive: true });
  return render(videoScript, [resolve(videoPath), paths, frames], videoPath);
}
