import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { resolveFfmpegBinary } from "../atoms/media-ffmpeg.js";
import { outputPath } from "../output-path.js";
import { createLimiter } from "./task-scheduler.js";

// Match ensureBrowserPlayableVideo in workspace-api, including tail moov atoms.
async function mp4vSource(file: string) {
  if (!/\.mp4$/i.test(file)) return;
  const source = await open(file, "r");
  try {
    const { size, mtimeMs } = await source.stat();
    const chunk = 256 * 1024;
    const sample = Buffer.alloc(Math.min(size, 2 * chunk));
    const head = Math.min(size, chunk), tail = sample.length - head;
    await source.read(sample, 0, head, 0);
    if (tail) await source.read(sample, head, tail, size - tail);
    if (sample.includes("mp4v") && !["avc1", "avc3", "hvc1", "vp09", "av01"].some(tag => sample.includes(tag))) return mtimeMs;
  } finally {
    await source.close();
  }
}

export async function prepareVideosForBrowser({ graphDb, mediaRoot, videoCacheDir, concurrency = 2, seriesIds, force }: {
  graphDb: string; mediaRoot: string; videoCacheDir: string; concurrency?: number; seriesIds?: readonly string[]; force?: boolean;
}) {
  const db = new DatabaseSync(graphDb, { readOnly: true });
  let videos;
  try {
    const filter = seriesIds ? `AND asset_id IN (
      SELECT a.data ->> '$.sourceAnchor.assetId' FROM learning_atoms a JOIN works w USING(work_id)
      WHERE w.series_id IN (SELECT value FROM json_each(?)))` : "";
    videos = db.prepare(`SELECT asset_id AS assetId, local_rel_path AS localRelPath
      FROM resource_assets WHERE media_kind = 'video' ${filter}`)
      .all(...(seriesIds ? [JSON.stringify(seriesIds)] : [])) as { assetId: string; localRelPath: string }[];
  } finally {
    db.close();
  }
  const summary = { totalVideos: videos.length, skippedCompatible: 0, skippedCached: 0, transcoded: 0, failed: 0 };
  const directory = outputPath(videoCacheDir, [mediaRoot]);
  await mkdir(directory, { recursive: true });
  const limit = createLimiter(concurrency);
  let ffmpeg: string | undefined;
  await Promise.all(videos.map(({ assetId, localRelPath }) => limit(async () => {
    const file = join(mediaRoot, localRelPath);
    const target = join(directory, assetId.replace(/[^a-zA-Z0-9_-]+/g, "_") + ".mp4");
    const temp = target + "." + randomUUID() + ".mp4";
    try {
      const mtime = await mp4vSource(file);
      if (mtime === undefined) return summary.skippedCompatible++;
      const cached = await stat(target).catch(() => undefined);
      if (!force && cached && cached.size > 0 && cached.mtimeMs >= mtime) return summary.skippedCached++;
      ffmpeg ??= resolveFfmpegBinary();
      if (!ffmpeg) throw new Error("ffmpeg unavailable");
      await promisify(execFile)(ffmpeg, ["-nostdin", "-loglevel", "error", "-y", "-i", file,
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-tune", "animation", "-threads", "4", "-pix_fmt", "yuv420p",
        "-c:a", "copy", "-movflags", "+faststart", temp]);
      await rename(temp, target);
      summary.transcoded++;
    } catch (error) {
      summary.failed++;
      console.warn(`Cannot prepare ${assetId}: ${error instanceof Error ? error.message : error}`);
      await rm(temp, { force: true });
    }
  })));
  return summary;
}
