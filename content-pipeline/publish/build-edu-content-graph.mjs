import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { exportKnowledgeGraphPackage, exportSeriesPackSlice, importSeriesPack, writeKnowledgeGraphSqlite } from '@education-software/knowledge-graph';
import { contentArgs, planSeriesAssetPaths, series, sha256File } from './lib/edu-content-layout.mjs';

const { contentRoot, runtimeDir, mediaRoot } = contentArgs();
const pkg = exportKnowledgeGraphPackage(join(runtimeDir, 'knowledge-graph.sqlite'));
const printable = new Set((pkg.exerciseSets ?? []).map(set => set.printableAssetId));
const plan = planSeriesAssetPaths(pkg.resourceAssets, printable, mediaRoot);
for (const asset of pkg.resourceAssets) {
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
for (const row of pkg.appearances) rewrite(row.sourceAnchor);
for (const trap of pkg.traps) trap.evidenceAnchors.forEach(rewrite);

const graphPath = join(contentRoot, 'global/knowledge-graph.sqlite');
writeKnowledgeGraphSqlite(graphPath, pkg);
const globalDb = new DatabaseSync(graphPath);
const rebuilt = new DatabaseSync(':memory:');
const generatedAt = new Date().toISOString();
const catalog = { schemaVersion: '1.0.0', generatedAt, downloadBaseUrl: '', series: [] };
try {
  globalDb.exec('VACUUM');
  for (const seriesKey of Object.keys(series)) {
    const slice = exportSeriesPackSlice(pkg, 'series:' + seriesKey);
    const dir = join(contentRoot, 'series', seriesKey);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'graph-slice.json');
    writeFileSync(file, JSON.stringify(slice));
    importSeriesPack(rebuilt, JSON.parse(readFileSync(file, 'utf8')));
    catalog.series.push({ ...slice.series, seriesKey, version: '1.0.0', generatedAt,
      coverRelPath: `series/${seriesKey}/cover.webp`, worksCount: slice.works.length,
      lessonsCount: slice.lessons.length, exerciseSetsCount: slice.exerciseSets.length });
  }
  for (const table of ['series', 'works', 'lessons', 'exercise_sets', 'learning_atoms', 'concepts', 'concept_atoms',
    'traps', 'graph_edges', 'atom_text_chunks', 'resource_assets', 'concept_stats', 'cross_subtype_lemma_links',
    'concept_aliases', 'trap_concepts', 'work_themes']) {
    const count = db => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
    const expected = count(globalDb), actual = count(rebuilt);
    if (actual !== expected) throw new Error(`切片重建失败 ${table}: ${actual} != ${expected}`);
  }
} finally {
  rebuilt.close();
  globalDb.close();
}

for (const entry of catalog.series) {
  const dir = join(contentRoot, 'series', entry.seriesKey);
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
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...entry, files }, null, 2));
  entry.manifestRelPath = `series/${entry.seriesKey}/manifest.json`;
}
writeFileSync(join(contentRoot, 'catalog.json'), JSON.stringify(catalog, null, 2));
