import { deepStrictEqual } from 'node:assert/strict';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { contentArgs, planSeriesAssetPaths, readAssets, repoRoot, safeCacheName, sha256File } from './lib/edu-content-layout.mjs';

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
    if (!index || !['graded_reader', 'chapter_book'].includes(genre)) continue;
    const packs = index.packs.filter(pack => pack.seriesId === seriesId);
    if (!packs.length) continue;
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
  return plan;
}

if (import.meta.main) {
  const options = contentArgs({ 'skip-user-data': { type: 'boolean' } });
  if (options.series === undefined && !options.values['skip-user-data']) {
    migrateUserData(options.runtimeDir, join(options.contentRoot, 'user-data'));
  }
  migrateSeriesMedia(options);
}
