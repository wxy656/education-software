import { deepStrictEqual } from 'node:assert/strict';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { contentArgs, planSeriesAssetPaths, readAssets, repoRoot, resolveSeriesKey, safeCacheName, series } from './lib/edu-content-layout.mjs';

const { contentRoot, runtimeDir, mediaRoot, values } = contentArgs({
  'thumbs-dir': { type: 'string', default: join(repoRoot, 'ai-tutor/mvp/public/v2/thumbs') },
  'skip-user-data': { type: 'boolean' },
});
const userDir = join(contentRoot, 'user-data');
const seriesDir = join(contentRoot, 'series');

function copyAsset(src, dst) {
  if (statSync(dst, { throwIfNoEntry: false })?.size === statSync(src).size) return;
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

function migrateUserData() {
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

mkdirSync(join(contentRoot, 'global'), { recursive: true });
mkdirSync(userDir, { recursive: true });
for (const key of Object.keys(series)) {
  copyAsset(join(values['thumbs-dir'], `series-${key.replaceAll('_', '-')}.webp`), join(seriesDir, key, 'cover.webp'));
}
mkdirSync(join(seriesDir, 'pu1/videos'), { recursive: true });
if (!values['skip-user-data']) migrateUserData();

const { assets, printableAssetIds } = readAssets(runtimeDir);
const plan = planSeriesAssetPaths(assets, printableAssetIds, mediaRoot);
const excluded = [...printableAssetIds].filter(id => plan.get(id)?.subdir !== 'printable-pdfs');
console.log(`打印文件（PDF/DOCX）: ${printableAssetIds.size - excluded.length}/${printableAssetIds.size}`);
if (excluded.length) console.warn('未匹配到 PDF 或 DOCX 的打印引用', excluded);
for (const { assetId, localRelPath } of assets) {
  const item = plan.get(assetId);
  if (!item || item.sourceKind === 'transcode') continue;
  const src = item.sourceKind === 'video-cache'
    ? join(runtimeDir, 'video-cache', safeCacheName(assetId) + '.mp4')
    : join(mediaRoot, localRelPath);
  copyAsset(src, join(contentRoot, item.targetRelPath));
}

const prepared = join(runtimeDir, 'prepared-media');
for (const dir of ['pu1', 'pu1-items', 'pu1-audio']) {
  copyTree(join(prepared, dir), join(seriesDir, 'pu1/prepared-media', dir));
}
for (const key of ['peppa_s1', 'peppa_s2']) {
  copyTree(join(prepared, 'peppa', key), join(seriesDir, key, 'prepared-media'));
}

const readerRoot = join(runtimeDir, 'reader-packs');
const index = JSON.parse(readFileSync(join(readerRoot, 'index.json'), 'utf8'));
for (const key of ['raz_f', 'flyguy']) {
  const dst = join(seriesDir, key, 'reader-packs');
  mkdirSync(dst, { recursive: true });
  const packs = index.packs.filter(pack => resolveSeriesKey(pack.seriesId) === key);
  for (const { workId } of packs) {
    copyAsset(join(readerRoot, workId + '.json'), join(dst, workId + '.json'));
    copyTree(join(readerRoot, 'images', workId), join(dst, 'images', workId));
  }
  const path = join(dst, 'index.json');
  const json = JSON.stringify({ generatedAt: index.generatedAt, packs }, null, 2) + '\n';
  if (!existsSync(path) || readFileSync(path, 'utf8') !== json) {
    writeFileSync(path + '.tmp', json);
    renameSync(path + '.tmp', path);
  }
}

for (const key of Object.keys(series)) {
  const files = readdirSync(join(seriesDir, key), { recursive: true, withFileTypes: true }).filter(f => f.isFile());
  const bytes = files.reduce((sum, f) => sum + statSync(join(f.parentPath, f.name)).size, 0);
  console.log(`${key}: ${files.length} 个文件, ${bytes} 字节`);
}
