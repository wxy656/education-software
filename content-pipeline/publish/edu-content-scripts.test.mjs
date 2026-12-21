import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DEFAULT_ENGLISH_TAXONOMIES, exportKnowledgeGraphPackage, writeKnowledgeGraphSqlite } from '@education-software/knowledge-graph';
import { publishIncrementalContent } from './build-edu-content-graph.mjs';
import { inspectMp4File, planSeriesAssetPaths, sha256File } from './lib/edu-content-layout.mjs';

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'edu-content-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, path, data = path) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}

const assets = [
  ['aj', 'power-up-aj-l1', 'video', 'AJ/2--p4.mp4'],
  ['u5', 'power-up-l1', 'video', 'U5 跨学科视频.mp4'],
  ['pig:/1', 'peppa-s1', 'video', 'S01E01 - Mud.mp4'],
  ['pig2', 'peppa-s2', 'video', 'S02E01.mp4'],
  ['sub', 'peppa-s1', 'subtitle', 'S01E01.srt'],
  ['raz', 'raz-f', 'audio', 'F01-Book.mp3'],
  ['fly', 'fly-guy', 'audio', '01.Hi.mp3'],
  ['print', 'power-up-l1', 'pdf', 'tests/unit.pdf'],
  ['offline', 'power-up-l1', 'pdf', 'offline.pdf'],
  ['doc', 'power-up-l1', 'docx', 'unit.docx'],
  ['offline-doc', 'power-up-l1', 'docx', 'offline.docx'],
  ['a', 'power-up-l1', 'audio', 'A/shared.mp3'],
  ['b', 'power-up-l1', 'audio', 'B/shared.mp3'],
  ['c', 'power-up-l1', 'audio', 'A/test.mp3'],
  ['d', 'power-up-l1', 'audio', 'B/test.mp3'],
].map(([assetId, collection, mediaKind, localRelPath]) => ({ assetId, collection, mediaKind, localRelPath }));

function mediaFixture(root) {
  for (const { assetId, localRelPath } of assets) {
    if (['pig:/1', 'pig2'].includes(assetId)) continue;
    write(root, localRelPath, assetId === 'b' ? 'a' : assetId);
  }
}

test('保留 stem，按内容区分同名音频，仅保留被引用的打印 PDF 和 DOCX', t => {
  const root = tempRoot(t);
  mediaFixture(root);
  const plan = planSeriesAssetPaths(assets, new Set(['print', 'doc']), root);
  const path = id => plan.get(id).targetRelPath;
  assert.equal(path('aj'), 'series/pu1/videos/2--p4.mp4');
  assert.equal(path('u5'), 'series/pu1/videos/U5 跨学科视频.mp4');
  assert.equal(path('pig:/1'), 'series/peppa_s1/videos/S01E01 - Mud.mp4');
  assert.equal(path('a'), 'series/pu1/audio/shared.mp3');
  assert.equal(path('b'), path('a'));
  assert.equal(path('c'), 'series/pu1/audio/A__test.mp3');
  assert.equal(path('d'), 'series/pu1/audio/B__test.mp3');
  assert.equal(path('print'), 'series/pu1/printable-pdfs/unit.pdf');
  assert.equal(path('doc'), 'series/pu1/printable-pdfs/unit.docx');
  assert.equal(plan.has('offline'), false);
  assert.equal(plan.has('offline-doc'), false);
});

test('M3 builds five verified graph slices, offline references and tiered manifests', t => {
  const root = tempRoot(t);
  const runtime = join(root, 'runtime'), media = join(root, 'media'), out = join(root, 'out');
  mediaFixture(media);
  const keys = ['pu1', 'peppa_s1', 'peppa_s2', 'raz_f', 'flyguy'];
  const seriesId = 'series:pu1', workId = 'pu1_u1', atomId = 'lesson', conceptId = 'cat';
  const sourceAnchor = { assetId: 'aj', localRelPath: 'AJ/2--p4.mp4' };
  const source = join(runtime, 'knowledge-graph.sqlite');
  writeKnowledgeGraphSqlite(source, {
    schemaVersion: '1.0.0', generatedAt: new Date().toISOString(), taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
    series: keys.map(key => ({ seriesId: 'series:' + key, title: key, subjectId: 'english', genre: 'structured_textbook' })),
    resourceAssets: assets.map(a => ({ ...a, trustStatus: 'human_verified', archivedOffline: a.assetId === 'aj' })),
    works: [{ seriesId, workId, title: 'Unit', order: 1, themeIds: [], skillDimensionIds: [], strategyIds: [] }],
    atoms: [{ atomId, workId, order: 1, atomType: 'lecture_segment', origin: 'native', trustStatus: 'human_verified', sourceAnchor }],
    concepts: [{ conceptId, language: 'en', subtype: 'lexeme', prototype: 'cat' }], conceptAliases: [],
    appearances: [{ atomId, conceptId, sourceAnchor, clarity: 1, pedagogicalRole: 'systematic_teach' }],
    traps: [{ trapId: 'trap', description: 'cat', conceptIds: [conceptId], evidenceAnchors: [sourceAnchor] }], edges: [],
  });
  const video = 'series/pu1/videos/2--p4.mp4';
  write(out, video, 'avc1');
  write(out, 'series/pu1/cover.webp', 'cover');
  write(out, 'series/pu1/videos/skip.tmp.mp4');
  write(out, 'series/pu1/manifest.json');
  const build = () => execFileSync(process.execPath, [join(import.meta.dirname, 'build-edu-content-graph.mjs'),
    '--runtime-dir', runtime, '--media-root', media, '--content-root', out], { stdio: 'pipe' });
  build();
  const graph = exportKnowledgeGraphPackage(join(out, 'global/knowledge-graph.sqlite'));
  const asset = id => graph.resourceAssets.find(a => a.assetId === id);
  assert.equal(asset('aj').localRelPath, video);
  assert.equal(asset('aj').archivedOffline, undefined);
  assert.equal(asset('aj').sizeBytes, 4);
  assert.equal(asset('aj').sha256, sha256File(join(out, video)));
  assert.equal(asset('offline').archivedOffline, true);
  assert.equal(asset('offline-doc').archivedOffline, true);
  assert.equal(exportKnowledgeGraphPackage(source).atoms[0].sourceAnchor.localRelPath, sourceAnchor.localRelPath);
  for (const anchor of [graph.atoms[0].sourceAnchor, graph.appearances[0].sourceAnchor, graph.traps[0].evidenceAnchors[0]]) {
    assert.equal(anchor.localRelPath, video);
  }
  const read = path => JSON.parse(readFileSync(join(out, path), 'utf8'));
  const catalog = read('catalog.json');
  assert.equal(catalog.downloadBaseUrl, '');
  assert.deepEqual(catalog.series.map(s => s.seriesKey), keys);
  for (const entry of catalog.series) {
    const dir = join(out, 'series', entry.seriesKey);
    const manifest = read(entry.manifestRelPath);
    assert.equal(read('series/' + entry.seriesKey + '/graph-slice.json').seriesId, entry.seriesId);
    assert.equal(manifest.totalBytes, entry.totalBytes);
    assert.equal(manifest.videoBytes, entry.seriesId === seriesId ? 4 : 0);
    assert.equal(manifest.corePackBytes, statSync(join(dir, 'graph-slice.json')).size + (entry.seriesId === seriesId ? 5 : 0));
    assert.equal(manifest.totalBytes, manifest.corePackBytes + manifest.videoBytes);
    for (const file of manifest.files) {
      assert.equal(file.sha256, sha256File(join(dir, file.relPath)));
      assert.equal(file.tier, file.relPath.startsWith('videos/') ? 'video' : 'core');
    }
  }
  const incomplete = exportKnowledgeGraphPackage(source);
  incomplete.edges.push({ type: 'precedes', fromId: 'unknown', toId: workId });
  writeKnowledgeGraphSqlite(source, incomplete);
  assert.throws(build, /切片重建失败 graph_edges/);
});

function snapshot(root) {
  return readdirSync(root, { recursive: true }).sort().map(name => {
    const path = join(root, name);
    const stat = statSync(path);
    return [name, stat.mtimeMs, stat.isFile() && sha256File(path)];
  });
}

test('M1 合并 WAL、迁移用户与系列文件，重复运行保持素材不变', t => {
  const root = tempRoot(t);
  const runtime = join(root, 'runtime');
  const media = join(root, 'media');
  const out = join(root, 'out');
  const thumbs = join(root, 'thumbs');
  const keys = ['pu1', 'peppa_s1', 'peppa_s2', 'raz_f', 'flyguy'];
  for (const key of keys) write(thumbs, `series-${key.replace('_', '-')}.webp`, key);
  mediaFixture(media);
  const before = snapshot(media);
  write(runtime, 'video-cache/pig_1.mp4', 'pig1');
  write(runtime, 'video-cache/pig2.mp4', 'pig2');
  const prepared = ['pu1', 'pu1-items', 'pu1-audio', 'peppa/peppa_s1', 'peppa/peppa_s2'];
  for (const dir of prepared) write(runtime, `prepared-media/${dir}/clip`, dir);
  const packs = ['raz_f', 'flyguy'].map(key => ({ workId: key + '_01', seriesId: 'series:' + key }));
  const generatedAt = '2026-12-16';
  write(runtime, 'reader-packs/index.json', JSON.stringify({ generatedAt, packs }));
  for (const { workId } of packs) {
    write(runtime, `reader-packs/${workId}.json`, '{}');
    write(runtime, `reader-packs/images/${workId}/1.jpg`, workId);
  }
  const extras = ['companion-history.sqlite', 'pipeline-config.json', 'paper-tasks.json', 'practice-banks/a.json', 'review-media/a.mp3'];
  for (const name of extras) write(runtime, name);
  const graph = new DatabaseSync(join(runtime, 'knowledge-graph.sqlite'));
  graph.exec('CREATE TABLE resource_assets(asset_id, collection, media_kind, local_rel_path); CREATE TABLE exercise_sets(data)');
  const insert = graph.prepare('INSERT INTO resource_assets VALUES (?, ?, ?, ?)');
  for (const a of assets) insert.run(a.assetId, a.collection, a.mediaKind, a.localRelPath);
  graph.prepare('INSERT INTO exercise_sets VALUES (?)').run(JSON.stringify({ printableAssetId: 'print' }));
  graph.close();
  const learner = new DatabaseSync(join(runtime, 'learner.sqlite'));
  t.after(() => learner.close());
  learner.exec('PRAGMA journal_mode=WAL');
  const tables = ['atom_progress_log', 'dimensional_mastery', 'word_lookup_signals', 'material_playlists'];
  for (const table of tables) learner.exec(`CREATE TABLE ${table}(v); INSERT INTO ${table} VALUES (1)`);
  const wal = join(runtime, 'learner.sqlite-wal');
  assert.ok(statSync(wal).size > 0);
  for (const suffix of ['-wal', '-shm']) write(out, 'user-data/learner.sqlite' + suffix, 'stale');
  const run = (...flags) => execFileSync(process.execPath, [join(import.meta.dirname, 'migrate-edu-content.mjs'),
    '--content-root', out, '--media-root', media, '--runtime-dir', runtime, '--thumbs-dir', thumbs, ...flags], { encoding: 'utf8' });
  assert.match(run(), /校验一致/);
  assert.equal(statSync(wal).size, 0);
  for (const suffix of ['-wal', '-shm']) assert.equal(existsSync(join(out, 'user-data/learner.sqlite' + suffix)), false);
  const db = new DatabaseSync(join(out, 'user-data/learner.sqlite'), { readOnly: true });
  for (const table of tables) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 1);
  db.close();
  const read = name => readFileSync(join(out, name), 'utf8');
  for (const name of extras) assert.equal(read('user-data/' + name), name);
  for (const key of keys) assert.equal(read(`series/${key}/cover.webp`), key);
  for (const dir of prepared) {
    const target = dir.startsWith('peppa/') ? dir.split('/')[1] + '/prepared-media' : 'pu1/prepared-media/' + dir;
    assert.equal(read(`series/${target}/clip`), dir);
  }
  for (const pack of packs) {
    const path = `series/${pack.seriesId.slice(7)}/reader-packs`;
    assert.deepEqual(JSON.parse(read(path + '/index.json')), { generatedAt, packs: [pack] });
    assert.equal(read(`${path}/${pack.workId}.json`), '{}');
    assert.equal(read(`${path}/images/${pack.workId}/1.jpg`), pack.workId);
    assert.equal(readdirSync(join(out, path, 'images')).length, 1);
  }
  assert.ok(existsSync(join(out, 'global')));
  assert.deepEqual(readdirSync(join(out, 'series/pu1/videos')), []);
  assert.equal(read('series/peppa_s1/videos/S01E01 - Mud.mp4'), 'pig1');
  assert.equal(read('series/peppa_s2/videos/S02E01.mp4'), 'pig2');
  assert.equal(read('series/peppa_s1/subtitles/S01E01.srt'), 'sub');
  assert.equal(read('series/raz_f/audio/F01-Book.mp3'), 'raz');
  assert.equal(read('series/flyguy/audio/01.Hi.mp3'), 'fly');
  assert.equal(read('series/pu1/printable-pdfs/unit.pdf'), 'print');
  assert.equal(read('series/pu1/audio/shared.mp3'), 'a');
  const migrated = snapshot(join(out, 'series'));
  run();
  assert.deepEqual(snapshot(join(out, 'series')), migrated);
  write(out, 'user-data/pipeline-config.json', 'changed');
  run('--skip-user-data');
  assert.equal(read('user-data/pipeline-config.json'), 'changed');
  assert.deepEqual(snapshot(media), before);
});

test('增量发布按系列计划与试卷引用归档 PU2，并保留旧切片、媒体和用户目录', t => {
  const root = tempRoot(t);
  const runtimeDir = join(root, 'runtime'), mediaRoot = join(root, 'media');
  const contentRoot = join(root, 'content'), preparedDir = join(root, 'prepared');
  const graph = join(runtimeDir, 'knowledge-graph.sqlite');
  const publish = key => publishIncrementalContent({ runtimeDir, mediaRoot, contentRoot, preparedDir, series: [key] });
  const pkg = key => ({
    schemaVersion: '1.0.0', generatedAt: new Date().toISOString(), taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
    series: [{ seriesId: 'series:' + key, title: key, genre: 'structured_textbook', subjectId: 'english' }],
    works: [{ seriesId: 'series:' + key, workId: key, title: key, order: 1, themeIds: [], skillDimensionIds: [], strategyIds: [] }],
    resourceAssets: [], concepts: [], atoms: [], appearances: [], traps: [], edges: [], conceptAliases: [],
  });
  write(runtimeDir, 'prepared-media/pu1-items/old.webp');
  write(contentRoot, 'user-data/learner.sqlite', 'untouched');
  writeKnowledgeGraphSqlite(graph, pkg('pu1'));
  publish('pu1');
  const original = () => ['series/pu1', 'user-data'].map(path => snapshot(join(contentRoot, path)));
  const before = original();
  const next = pkg('pu2');
  write(preparedDir, 'series/pu2/series-plan.json', JSON.stringify({ seriesKey: 'pu2', collections: ['course-two'] }));
  for (const [id, collection, kind, path] of [['paper', 'other', 'pdf', 'tests/paper.pdf'],
    ['a', 'course-two', 'audio', 'unit1/play.mp3'], ['b', 'course-two', 'audio', 'unit2/play.mp3']]) {
    write(mediaRoot, path);
    next.resourceAssets.push({ assetId: id, mediaKind: kind, localRelPath: path, collection, trustStatus: 'human_verified' });
  }
  write(runtimeDir, 'prepared-media/pu2-audio/speech.mp3');
  next.exerciseSets = [{ setId: 'test', workId: 'pu2', unitId: 'pu2', seriesId: 'series:pu2', subjectId: 'english',
    unitTitle: 'Unit', title: 'Quiz', setKind: 'unit_paper', printableAssetId: 'paper', modalityCounts: { objective: 1 },
    itemCount: 1, conceptIds: [], skillDimensionIds: [], sections: [{ sectionNo: '1', title: 'Quiz', items: [{
      itemId: 'q', atomId: 'q', itemKey: 'q', order: 1, sectionNo: '1', itemNo: '1', modality: 'objective',
      interactionFormId: 'fill_in_blank', prompt: 'Fill', conceptIds: [], skillDimensionIds: [], sourceAnchor: { assetId: 'paper' },
    }] }] }];
  writeKnowledgeGraphSqlite(graph, next);
  const catalog = publish('pu2');
  assert.deepEqual(catalog.series.map(s => s.seriesKey), ['pu1', 'pu2']);
  assert.deepEqual(original(), before);
  const merged = exportKnowledgeGraphPackage(join(contentRoot, 'global/knowledge-graph.sqlite'));
  assert.deepEqual(merged.works.map(w => w.workId).sort(), ['pu1', 'pu2']);
  assert.equal(merged.exerciseSets[0].printableRelPath, 'series/pu2/printable-pdfs/paper.pdf');
  for (const path of ['printable-pdfs/paper.pdf', 'audio/unit1__play.mp3', 'audio/unit2__play.mp3',
    'prepared-media/pu2-audio/speech.mp3']) assert.ok(existsSync(join(contentRoot, 'series/pu2', path)));
});

test('增量发布 PU2 同步 PU1 的跨系列投影边并通过全切片重建，保留 PU1 媒体', t => {
  const root = tempRoot(t);
  const runtimeDir = join(root, 'runtime'), mediaRoot = join(root, 'media'), contentRoot = join(root, 'content');
  const graph = join(runtimeDir, 'knowledge-graph.sqlite');
  const globalGraph = join(contentRoot, 'global/knowledge-graph.sqlite');
  const publish = key => publishIncrementalContent({ runtimeDir, mediaRoot, contentRoot, series: [key] });
  const dir = join(contentRoot, 'series/pu1');
  const read = name => JSON.parse(readFileSync(join(dir, name), 'utf8'));
  write(mediaRoot, 'lesson.mp3');
  writeKnowledgeGraphSqlite(graph, {
    schemaVersion: '1.0.0', generatedAt: new Date().toISOString(), taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
    series: [{ seriesId: 'series:pu1', title: 'PU1', genre: 'structured_textbook', subjectId: 'english' }],
    works: [{ seriesId: 'series:pu1', workId: 'pu1', title: 'PU1', order: 1, themeIds: [], skillDimensionIds: [], strategyIds: [] }],
    resourceAssets: [{ assetId: 'audio', collection: 'power-up-l1', mediaKind: 'audio', localRelPath: 'lesson.mp3',
      trustStatus: 'human_verified' }],
    concepts: [], atoms: [], appearances: [], traps: [], edges: [], conceptAliases: [],
  });
  publish('pu1');
  const before = snapshot(join(dir, 'audio'));
  const original = read('graph-slice.json');
  const next = exportKnowledgeGraphPackage(globalGraph);
  next.series.push({ ...next.series[0], seriesId: 'series:pu2', title: 'PU2' });
  next.works.push({ ...next.works[0], seriesId: 'series:pu2', workId: 'pu2', title: 'PU2' });
  const edge = { type: 'precedes', fromId: 'pu1', toId: 'pu2', sourceSeriesIds: ['series:pu1'] };
  next.edges.push(edge);
  writeKnowledgeGraphSqlite(graph, next);
  const catalog = publish('pu2');
  assert.deepEqual(snapshot(join(dir, 'audio')), before);
  const slice = read('graph-slice.json');
  assert.deepEqual(slice.resourceAssets, original.resourceAssets);
  assert.deepEqual(slice.edges, [edge]);
  assert.deepEqual(exportKnowledgeGraphPackage(globalGraph).edges, [edge]);
  const manifest = read('manifest.json');
  const file = manifest.files.find(f => f.relPath === 'graph-slice.json');
  assert.equal(file.sha256, sha256File(join(dir, file.relPath)));
  assert.equal(file.bytes, statSync(join(dir, file.relPath)).size);
  assert.equal(catalog.series.find(s => s.seriesKey === 'pu1').totalBytes, manifest.files.reduce((n, f) => n + f.bytes, 0));
});

function box(type, payload, large = false) {
  const header = Buffer.alloc(large ? 16 : 8);
  const size = header.length + payload.length;
  header.writeUInt32BE(large ? 1 : size);
  header.write(type, 4);
  if (large) header.writeBigUInt64BE(BigInt(size), 8);
  return Buffer.concat([header, Buffer.from(payload)]);
}

test('MP4 解析普通和 largesize box，仅在 moov 内识别编码', t => {
  const root = tempRoot(t);
  const inspect = (...boxes) => {
    write(root, 'video.mp4', Buffer.concat(boxes));
    return inspectMp4File(join(root, 'video.mp4'));
  };
  const moov = box('moov', 'avc1mp4a', true);
  const mdat = box('mdat', 'avc1mp4a');
  assert.deepEqual(inspect(moov, mdat), { moovOffset: 0, mdatOffset: 24, faststart: true, hasAvc1: true, hasMp4a: true });
  assert.equal(inspect(mdat, moov).faststart, false);
  const result = inspect(box('moov', 'avc3'), mdat);
  assert.equal(result.hasAvc1, true);
  assert.equal(result.hasMp4a, false);
  assert.equal(inspect(box('moov', 'hvc1'), mdat).hasAvc1, false);
});
