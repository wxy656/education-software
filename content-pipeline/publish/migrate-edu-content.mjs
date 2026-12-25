import { deepStrictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { contentArgs, planSeriesAssetPaths, readAssets, repoRoot, safeCacheName, sha256File } from './lib/edu-content-layout.mjs';
import { resolveFfmpegBinary } from '../dist/atoms/media-ffmpeg.js';

function generateAutoCover(seriesDir, genre, mediaRoot, assets, seriesKey) {
  const dst = join(seriesDir, 'cover.webp');
  if (existsSync(dst)) return;
  const script = `
import os, sys, glob
from PIL import Image
dst, mode, src = sys.argv[1], sys.argv[2], sys.argv[3]
if mode == "image":
    img = Image.open(src).convert("RGB")
elif mode == "pdf":
    import pypdfium2
    with pypdfium2.PdfDocument(src) as pdf:
        bmp = pdf[0].render(scale=1.5)
        img = bmp.to_pil().convert("RGB")
        bmp.close()
else:
    sys.exit(1)
w, h = img.size
side = min(w, h)
img = img.crop(((w - side) // 2, (h - side) // 2, (w + side) // 2, (h + side) // 2)).resize((256, 256), Image.Resampling.LANCZOS)
tmp = dst + ".tmp.webp"
img.save(tmp, format="WEBP", quality=85)
os.replace(tmp, dst)
`;
  try {
    if (['graded_reader', 'chapter_book'].includes(genre)) {
      const imgs = join(seriesDir, 'reader-packs', 'images');
      if (existsSync(imgs)) {
        const firstBook = readdirSync(imgs).sort()[0];
        const firstCover = firstBook && readdirSync(join(imgs, firstBook)).sort().find(f => /^p00-.*\.jpg$/i.test(f));
        if (firstCover) {
          execFileSync('python3', ['-c', script, dst, 'image', join(imgs, firstBook, firstCover)], { stdio: 'pipe' });
          return;
        }
      }
    }
    if (genre === 'authentic_video') {
      const vids = join(seriesDir, 'videos');
      const firstVid = existsSync(vids) && readdirSync(vids).sort().find(f => /\.mp4$/i.test(f));
      if (firstVid) {
        const tmpJpg = dst + '.frame.jpg';
        const ffmpeg = resolveFfmpegBinary() || 'ffmpeg';
        execFileSync(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-ss', '12',
          '-i', join(vids, firstVid), '-frames:v', '1', '-q:v', '2', tmpJpg], { stdio: 'pipe' });
        if (existsSync(tmpJpg)) {
          try { execFileSync('python3', ['-c', script, dst, 'image', tmpJpg], { stdio: 'pipe' }); }
          finally { rmSync(tmpJpg, { force: true }); }
          return;
        }
      }
    }
    if (genre === 'structured_textbook') {
      const sb = assets?.find(a => a.mediaKind === 'pdf' && /学生用书|SB\.pdf|Student/i.test(a.localRelPath || ''));
      const pdfPath = sb && join(mediaRoot, sb.localRelPath);
      if (pdfPath && existsSync(pdfPath)) {
        execFileSync('python3', ['-c', script, dst, 'pdf', pdfPath], { stdio: 'pipe' });
        return;
      }
    }
  } catch (err) {
    console.warn(`[${seriesKey}] 自动生成封面失败: ${err.message}`);
  }
}

function copyAsset(src, dst) {
  if (statSync(dst, { throwIfNoEntry: false })?.size === statSync(src).size && sha256File(src) === sha256File(dst)) return;
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst + '.tmp');
  renameSync(dst + '.tmp', dst);
}

function copyTree(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const copy = entry.isDirectory() ? copyTree : copyAsset;
    copy(join(src, entry.name), join(dst, entry.name));
  }
}

function learnerCounts(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const counts = { tables: db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table'").get().n };
    for (const table of ['atom_progress_log', 'dimensional_mastery', 'word_lookup_signals', 'material_playlists']) {
      counts[table] = db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
    }
    return counts;
  } finally {
    db.close();
  }
}

function migrateUserData(runtimeDir, userDir) {
  mkdirSync(userDir, { recursive: true });
  const src = join(runtimeDir, 'learner.sqlite');
  const dst = join(userDir, 'learner.sqlite');
  const db = new DatabaseSync(`${pathToFileURL(src)}?mode=rw`);
  try {
    if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) {
      throw new Error('learner.sqlite 正被占用，请先停止 ai-tutor');
    }
  } finally {
    db.close();
  }
  copyFileSync(src, dst + '.tmp');
  for (const suffix of ['-wal', '-shm']) rmSync(dst + suffix, { force: true });
  renameSync(dst + '.tmp', dst);
  const counts = learnerCounts(src);
  deepStrictEqual(learnerCounts(`${pathToFileURL(dst)}?immutable=1`), counts);
  console.log('learner.sqlite 源库与目标库校验一致', counts);
  for (const name of ['companion-history.sqlite', 'pipeline-config.json', 'paper-tasks.json', 'practice-banks', 'review-media']) {
    const path = join(runtimeDir, name);
    if (existsSync(path)) cpSync(path, join(userDir, name), { recursive: true });
  }
}

export function migrateSeriesMedia({ contentRoot, mediaRoot, runtimeDir, preparedDir, series,
  thumbsDir = join(repoRoot, 'ai-tutor/mvp/public/v2/thumbs') }, layout = readAssets(runtimeDir, preparedDir, series)) {
  mkdirSync(join(contentRoot, 'global'), { recursive: true });
  const { assets, printableAssetIds, selected, owners } = layout;
  const plan = planSeriesAssetPaths(assets, printableAssetIds, mediaRoot, owners);
  for (const { assetId, localRelPath } of assets) {
    const item = plan.get(assetId);
    if (!item) continue;
    const dst = join(contentRoot, item.targetRelPath);
    if (item.sourceKind === 'transcode') {
      mkdirSync(dirname(dst), { recursive: true });
      continue;
    }
    const cache = join(runtimeDir, 'video-cache', safeCacheName(assetId) + '.mp4');
    const cached = item.sourceKind === 'video-cache' && existsSync(cache);
    if (item.sourceKind === 'video-cache' && !cached && existsSync(dst)) continue;
    copyAsset(cached ? cache : join(mediaRoot, localRelPath), dst);
  }
  const prepared = join(runtimeDir, 'prepared-media');
  const readerRoot = join(runtimeDir, 'reader-packs');
  const indexPath = join(readerRoot, 'index.json');
  const index = existsSync(indexPath) && JSON.parse(readFileSync(indexPath, 'utf8'));
  for (const { seriesKey: key, seriesId, genre, cover } of selected) {
    const dir = join(contentRoot, 'series', key);
    const thumbnail = join(thumbsDir, `series-${key.replaceAll('_', '-')}.webp`);
    const src = cover && [mediaRoot, preparedDir].filter(Boolean).map(root => join(root, cover)).find(existsSync);
    if (src || existsSync(thumbnail)) copyAsset(src || thumbnail, join(dir, 'cover.webp'));
    for (const name of [key, key + '-items', key + '-audio']) {
      if (existsSync(join(prepared, name))) copyTree(join(prepared, name), join(dir, 'prepared-media', name));
    }
    const peppa = join(prepared, 'peppa', key);
    if (existsSync(peppa)) copyTree(peppa, join(dir, 'prepared-media'));
    if (index && ['graded_reader', 'chapter_book'].includes(genre)) {
      const packs = index.packs.filter(pack => pack.seriesId === seriesId);
      if (packs.length) {
        const dst = join(dir, 'reader-packs');
        for (const { workId } of packs) {
          copyAsset(join(readerRoot, workId + '.json'), join(dst, workId + '.json'));
          const images = join(readerRoot, 'images', workId);
          if (existsSync(images)) copyTree(images, join(dst, 'images', workId));
        }
        const path = join(dst, 'index.json');
        const json = JSON.stringify({ generatedAt: index.generatedAt, packs }, null, 2) + '\n';
        if (!existsSync(path) || readFileSync(path, 'utf8') !== json) {
          writeFileSync(path + '.tmp', json);
          renameSync(path + '.tmp', path);
        }
      }
    }
    if (!existsSync(join(dir, 'cover.webp'))) {
      const owned = assets.filter(a => owners?.get(a.assetId)?.seriesKey === key);
      generateAutoCover(dir, genre, mediaRoot, owned, key);
    }
  }
  return plan;
}

if (import.meta.main) {
  const options = contentArgs({ 'skip-user-data': { type: 'boolean' } });
  if (options.series === undefined && !options.values['skip-user-data']) {
    migrateUserData(options.runtimeDir, join(options.contentRoot, 'user-data'));
  }
  migrateSeriesMedia(options);
}
