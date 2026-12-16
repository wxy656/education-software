import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { resolveFfmpegBinary } from "../src/atoms/media-ffmpeg.js";
import { prepareVideosForBrowser } from "../src/v6/prepare-videos.js";

test("browser cache skips compatible codecs, detects tail mp4v and reuses sanitized filenames", async t => {
  const root = mkdtempSync(join(tmpdir(), "videos-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mediaRoot = join(root, "media"), videoCacheDir = join(root, "cache"), graphDb = join(root, "graph.sqlite");
  mkdirSync(mediaRoot);
  mkdirSync(videoCacheDir);
  const db = new DatabaseSync(graphDb);
  db.exec(`
    CREATE TABLE resource_assets(asset_id, local_rel_path, media_kind);
    INSERT INTO resource_assets VALUES ('old:/clip','old.mp4','video'),('new','new.mp4','video');
    CREATE TABLE works(work_id, series_id);
    INSERT INTO works VALUES ('one','series:test');
    CREATE TABLE learning_atoms(work_id, data);
    INSERT INTO learning_atoms VALUES ('one','{"sourceAnchor":{"assetId":"old:/clip"}}');
  `);
  db.close();
  const old = join(mediaRoot, "old.mp4"), cache = join(videoCacheDir, "old_clip.mp4");
  writeFileSync(join(mediaRoot, "new.mp4"), "mp4v avc1");
  writeFileSync(old, Buffer.concat([Buffer.alloc(600000), Buffer.from("mp4v")]));
  writeFileSync(cache, "cached");
  const options = { graphDb, mediaRoot, videoCacheDir };
  assert.deepEqual(await prepareVideosForBrowser(options),
    { totalVideos: 2, skippedCompatible: 1, skippedCached: 1, transcoded: 0, failed: 0 });
  const ffmpeg = resolveFfmpegBinary();
  if (!ffmpeg) return;
  execFileSync(ffmpeg, ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=size=64x64:duration=0.2", "-c:v", "mpeg4", old]);
  assert.deepEqual(await prepareVideosForBrowser({ ...options, force: true, seriesIds: ["series:test"] }),
    { totalVideos: 1, skippedCompatible: 0, skippedCached: 0, transcoded: 1, failed: 0 });
  const bytes = readFileSync(cache);
  assert.ok(bytes.includes("avc1") && bytes.indexOf("moov") < bytes.indexOf("mdat"));
});
