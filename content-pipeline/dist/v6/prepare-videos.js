import { execFile } from "node:child_process";
import { mkdir, open, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { resolveFfmpegBinary, writeMediaAtomically } from "../atoms/media-ffmpeg.js";
import { outputPath } from "../output-path.js";
import { createLimiter } from "./task-scheduler.js";
// Match ensureBrowserPlayableVideo in workspace-api, including tail moov atoms.
async function mp4vSource(file, h264Only) {
    if (!/\.mp4$/i.test(file))
        return;
    const source = await open(file, "r");
    try {
        const { size, mtimeMs } = await source.stat();
        const chunk = 256 * 1024;
        const sample = Buffer.alloc(Math.min(size, 2 * chunk));
        const head = Math.min(size, chunk), tail = sample.length - head;
        await source.read(sample, 0, head, 0);
        if (tail)
            await source.read(sample, head, tail, size - tail);
        if (h264Only)
            return sample.includes("avc1") || sample.includes("avc3") ? undefined : mtimeMs;
        if (sample.includes("mp4v") && !["avc1", "avc3", "hvc1", "vp09", "av01"].some(tag => sample.includes(tag)))
            return mtimeMs;
    }
    finally {
        await source.close();
    }
}
export function videoCachePath(directory, assetId) {
    return join(directory, assetId.replace(/[^a-zA-Z0-9_-]+/g, "_") + ".mp4");
}
export async function probeVideoCompatibility(filePath, h264Only = false) {
    const sourceMtimeMs = await mp4vSource(filePath, h264Only);
    return { compatible: sourceMtimeMs === undefined, sourceMtimeMs };
}
export async function transcodeVideoToH264(sourcePath, targetPath) {
    const ffmpeg = resolveFfmpegBinary();
    if (!ffmpeg)
        throw new Error("ffmpeg unavailable");
    await writeMediaAtomically(targetPath, "video.mp4", async (temp) => {
        await promisify(execFile)(ffmpeg, ["-nostdin", "-loglevel", "error", "-y", "-i", sourcePath,
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-tune", "animation", "-threads", "4", "-pix_fmt", "yuv420p",
            "-c:a", "copy", "-movflags", "+faststart", temp]);
    });
}
export async function prepareVideosForBrowser({ graphDb, mediaRoot, videoCacheDir, concurrency = 2, seriesIds, force }) {
    const db = new DatabaseSync(graphDb, { readOnly: true });
    let videos;
    try {
        const filter = seriesIds ? `AND asset_id IN (
      SELECT a.data ->> '$.sourceAnchor.assetId' FROM learning_atoms a JOIN works w USING(work_id)
      WHERE w.series_id IN (SELECT value FROM json_each(?)))` : "";
        videos = db.prepare(`SELECT asset_id AS assetId, local_rel_path AS localRelPath
      FROM resource_assets WHERE media_kind = 'video' ${filter}`)
            .all(...(seriesIds ? [JSON.stringify(seriesIds)] : []));
    }
    finally {
        db.close();
    }
    const summary = { totalVideos: videos.length, skippedCompatible: 0, skippedCached: 0, transcoded: 0, failed: 0 };
    const directory = outputPath(videoCacheDir, [mediaRoot]);
    await mkdir(directory, { recursive: true });
    const limit = createLimiter(concurrency);
    await Promise.all(videos.map(({ assetId, localRelPath }) => limit(async () => {
        const file = join(mediaRoot, localRelPath);
        const target = videoCachePath(directory, assetId);
        try {
            const { sourceMtimeMs: mtime } = await probeVideoCompatibility(file);
            if (mtime === undefined)
                return summary.skippedCompatible++;
            const cached = await stat(target).catch(() => undefined);
            if (!force && cached && cached.size > 0 && cached.mtimeMs >= mtime)
                return summary.skippedCached++;
            await transcodeVideoToH264(file, target);
            summary.transcoded++;
        }
        catch (error) {
            summary.failed++;
            console.warn(`Cannot prepare ${assetId}: ${error instanceof Error ? error.message : error}`);
        }
    })));
    return summary;
}
