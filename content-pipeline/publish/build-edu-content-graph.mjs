import { execFileSync } from 'node:child_process';
import { renameSync, rmSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { exportKnowledgeGraphPackage, exportSeriesPackSlice, importSeriesPack, SqliteKnowledgeGraphClient, writeKnowledgeGraphSqlite } from '@education-software/knowledge-graph';
import { contentArgs, contentLayout, planSeriesAssetPaths, sha256File } from './lib/edu-content-layout.mjs';
import { migrateSeriesMedia } from './migrate-edu-content.mjs';
import { cleanSeriesCache } from '../dist/pipeline/clean-cache.js';

function writeAtomic(path, data) {
  writeFileSync(path + '.tmp', data);
  renameSync(path + '.tmp', path);
}

export function publishIncrementalContent(options) {
  const { contentRoot, runtimeDir, mediaRoot, preparedDir, series = options.seriesIds ?? options.seriesKeys } = options;
  const runtimeGraph = join(runtimeDir, 'knowledge-graph.sqlite');
  const pkg = exportKnowledgeGraphPackage(runtimeGraph);
  const layout = contentLayout(pkg, preparedDir, series);
  const { selected, assets, printableAssetIds, owners } = layout;
  const graphPath = join(contentRoot, 'global/knowledge-graph.sqlite');
  const catalogPath = join(contentRoot, 'catalog.json');
  const previous = series && existsSync(catalogPath) ? JSON.parse(readFileSync(catalogPath, 'utf8')) : undefined;
  const generatedAt = new Date().toISOString();
  const catalog = { schemaVersion: '1.0.0', downloadBaseUrl: '', ...previous, generatedAt, series: [] };
  const retained = new Map();
  for (const entry of previous?.series ?? []) {
    if (selected.some(s => s.seriesId === entry.seriesId)) continue;
    const path = join(contentRoot, 'series', entry.seriesKey, 'graph-slice.json');
    retained.set(entry.seriesId, { entry, json: readFileSync(path, 'utf8') });
    catalog.series.push(entry);
  }
  const runtime = SqliteKnowledgeGraphClient.open(runtimeGraph);
  const alignments = [];
  try {
    for (const { seriesId } of selected) alignments.push(...runtime.getSeriesReferenceAlignments(seriesId));
  } finally {
    runtime.close();
  }
  if (series && existsSync(graphPath)) {
    const published = new DatabaseSync(graphPath, { readOnly: true });
    try {
      const client = new SqliteKnowledgeGraphClient(published);
      for (const { id } of published.prepare('SELECT series_id AS id FROM series').all()) {
        if (retained.has(id)) alignments.push(...client.getSeriesReferenceAlignments(id));
        else if (!selected.some(s => s.seriesId === id)) throw new Error(`Missing published slice for ${id}`);
      }
    } finally {
      published.close();
    }
  }
  for (const row of pkg.series) {
    if (!selected.some(s => s.seriesId === row.seriesId) && !retained.has(row.seriesId)) {
      throw new Error(`Missing published slice for ${row.seriesId}`);
    }
  }
  const retainedKeys = new Set(catalog.series.map(entry => entry.seriesKey));
  for (const asset of assets) {
    if (asset.localRelPath?.startsWith('series/') && retainedKeys.has(asset.localRelPath.split('/')[1])) {
      owners.delete(asset.assetId);
    }
  }
  const plan = options.graphOnly ? planSeriesAssetPaths(assets, printableAssetIds, mediaRoot, owners)
    : migrateSeriesMedia(options, layout);
  if (!options.graphOnly && [...plan.values()].some(item => item.sourceKind === 'transcode')) {
    execFileSync(process.execPath, [join(import.meta.dirname, 'transcode-pu1-videos.mjs'), '--content-root', contentRoot,
      '--runtime-dir', runtimeDir, '--media-root', mediaRoot, '--series', selected.map(s => s.seriesKey).join(','),
      ...(preparedDir ? ['--prepared-dir', preparedDir] : [])], { stdio: 'inherit' });
  }
  for (const asset of pkg.resourceAssets) {
    if (!layout.owners.has(asset.assetId)) continue;
    const target = plan.get(asset.assetId);
    if (!target) {
      if (['pdf', 'docx'].includes(asset.mediaKind)) asset.archivedOffline = true;
      continue;
    }
    asset.localRelPath = target.targetRelPath.split(sep).join('/');
    delete asset.archivedOffline;
    const file = join(contentRoot, asset.localRelPath);
    if (existsSync(file)) {
      asset.sha256 = sha256File(file);
      asset.sizeBytes = statSync(file).size;
    }
  }
  function rewrite(anchor) {
    const target = plan.get(anchor.assetId);
    if (anchor.localRelPath && target) anchor.localRelPath = target.targetRelPath.split(sep).join('/');
  }
  for (const atom of pkg.atoms) {
    rewrite(atom.sourceAnchor);
    if (atom.preparedAdaptationDraft) rewrite(atom.preparedAdaptationDraft.sourceAnchor);
    for (const slice of atom.preparedMediaSlices ?? []) rewrite(slice.sourceAnchor);
  }
  for (const set of pkg.exerciseSets ?? []) {
    const printable = plan.get(set.printableAssetId);
    if (printable) set.printableRelPath = printable.targetRelPath;
    for (const section of set.sections) for (const item of section.items) rewrite(item.sourceAnchor);
  }
  for (const row of pkg.appearances) rewrite(row.sourceAnchor);
  for (const trap of pkg.traps) trap.evidenceAnchors.forEach(rewrite);

  const selectedIds = new Set(selected.map(s => s.seriesId));
  const pkgSeriesIds = new Set(pkg.series.map(s => s.seriesId));
  const mergedPkg = series ? {
    ...pkg,
    lessons: [
      ...(pkg.lessons ?? []).filter(l => selectedIds.has(l.seriesId)),
      ...[...retained.entries()].filter(([id]) => pkgSeriesIds.has(id)).flatMap(([, { json }]) => JSON.parse(json).lessons ?? []),
    ],
    exerciseSets: [
      ...(pkg.exerciseSets ?? []).filter(s => selectedIds.has(s.seriesId)),
      ...[...retained.entries()].filter(([id]) => pkgSeriesIds.has(id)).flatMap(([, { json }]) => JSON.parse(json).exerciseSets ?? []),
    ],
  } : pkg;
  const updated = new Map();
  const slices = new Map();
  for (const descriptor of layout.series) {
    const { seriesId, seriesKey } = descriptor;
    const slice = exportSeriesPackSlice(mergedPkg, seriesId, descriptor);
    slices.set(seriesId, slice);
    const old = retained.get(seriesId);
    const json = JSON.stringify(slice);
    if (old?.json === json) continue;
    updated.set(seriesId, json);
    const coverRelPath = `series/${seriesKey}/cover.webp`;
    const entry = old?.entry ?? { seriesKey, version: '1.0.0',
      ...(existsSync(join(contentRoot, coverRelPath)) && { coverRelPath }) };
    Object.assign(entry, slice.series, { generatedAt, worksCount: slice.works.length,
      lessonsCount: slice.lessons.length, exerciseSetsCount: slice.exerciseSets.length });
    if (!old) catalog.series.push(entry);
  }
  const stage = graphPath + '.tmp';
  writeKnowledgeGraphSqlite(stage, mergedPkg, alignments);
  const globalDb = new DatabaseSync(stage);
  const rebuilt = new DatabaseSync(':memory:');
  try {
    for (const [id, { json }] of retained) {
      if (slices.has(id)) continue;
      const slice = JSON.parse(json);
      importSeriesPack(globalDb, slice);
      importSeriesPack(rebuilt, slice);
    }
    for (const slice of slices.values()) importSeriesPack(rebuilt, slice);
    for (const table of ['series', 'works', 'lessons', 'exercise_sets', 'learning_atoms', 'concepts', 'concept_atoms',
      'traps', 'graph_edges', 'atom_text_chunks', 'resource_assets', 'concept_stats', 'cross_subtype_lemma_links',
      'concept_aliases', 'trap_concepts', 'work_themes']) {
      const count = db => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
      const expected = count(globalDb), actual = count(rebuilt);
      if (actual !== expected) throw new Error(`切片重建失败 ${table}: ${actual} != ${expected}`);
    }
  } catch (error) {
    rmSync(stage);
    throw error;
  } finally {
    rebuilt.close();
    globalDb.close();
  }
  for (const entry of catalog.series) {
    if (!updated.has(entry.seriesId)) continue;
    const dir = join(contentRoot, 'series', entry.seriesKey);
    mkdirSync(dir, { recursive: true });
    const slicePath = join(dir, 'graph-slice.json');
    writeAtomic(slicePath, updated.get(entry.seriesId));
    if (retained.has(entry.seriesId)) {
      const manifestPath = join(dir, 'manifest.json');
      const { files } = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const file = files.find(f => f.relPath === 'graph-slice.json');
      const bytes = statSync(slicePath).size;
      entry.corePackBytes += bytes - file.bytes;
      entry.totalBytes = entry.corePackBytes + entry.videoBytes;
      Object.assign(file, { bytes, sha256: sha256File(slicePath) });
      const { manifestRelPath, ...metadata } = entry;
      writeAtomic(manifestPath, JSON.stringify({ ...metadata, files }, null, 2));
      continue;
    }
    const files = [];
    let corePackBytes = 0, videoBytes = 0;
    for (const name of readdirSync(dir, { recursive: true }).sort()) {
      if (name === 'manifest.json' || name.includes('.tmp')) continue;
      const path = join(dir, name);
      const stat = statSync(path);
      if (!stat.isFile()) continue;
      const relPath = name.split(sep).join('/');
      const tier = relPath.startsWith('videos/') ? 'video' : 'core';
      files.push({ relPath, bytes: stat.size, sha256: sha256File(path), tier });
      if (tier === 'video') videoBytes += stat.size;
      else corePackBytes += stat.size;
    }
    Object.assign(entry, { corePackBytes, videoBytes, totalBytes: corePackBytes + videoBytes });
    writeAtomic(join(dir, 'manifest.json'), JSON.stringify({ ...entry, files }, null, 2));
    entry.manifestRelPath = `series/${entry.seriesKey}/manifest.json`;
  }

  renameSync(stage, graphPath);
  writeAtomic(catalogPath, JSON.stringify(catalog, null, 2));
  if (!options.graphOnly && options.cleanCache !== false) {
    for (const { seriesKey } of selected) {
      const { freedBytes } = cleanSeriesCache({ seriesKey, seriesRuntimeDir: runtimeDir, contentRoot });
      console.log(`[${seriesKey}] 清理缓存释放 ${(freedBytes / 1024 ** 2).toFixed(2)} MiB`);
    }
  }
  return catalog;
}

if (import.meta.main) {
  const options = contentArgs({ 'no-clean-cache': { type: 'boolean' } });
  publishIncrementalContent({ ...options, graphOnly: !options.series, cleanCache: !options.values['no-clean-cache'] });
}
