import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { exportKnowledgeGraphPackage, exportSeriesPackSlice } from '@education-software/knowledge-graph';
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const legacyCollections = {
  pu1: ['power-up-aj-l1', 'power-up-l1'],
  peppa_s1: ['peppa-s1'],
  peppa_s2: ['peppa-s2'],
  raz_f: ['raz-f'],
  flyguy: ['fly-guy'],
};

const legacyGenres = {
  pu1: 'structured_textbook', peppa_s1: 'authentic_video', peppa_s2: 'authentic_video',
  raz_f: 'graded_reader', flyguy: 'chapter_book',
};

export function contentLayout(pkg, preparedDir, selection) {
  const ids = typeof selection === 'string' ? selection.split(',').map(id => id.trim()) : selection;
  const plans = new Map();
  const root = preparedDir && join(preparedDir, 'series');
  if (root && existsSync(root)) for (const key of readdirSync(root)) {
    const file = join(root, key, 'series-plan.json');
    if (!existsSync(file)) continue;
    const plan = JSON.parse(readFileSync(file, 'utf8'));
    plans.set(plan.seriesId ?? 'series:' + key, plan);
  }
  const series = pkg.series.map(({ seriesId, genre }) => {
    const key = seriesId.replace(/^series:/, '');
    const plan = plans.get(seriesId);
    const seriesKey = plan?.seriesKey ?? key;
    if (!/^[a-zA-Z0-9_-]+$/.test(seriesKey)) throw new Error(`Invalid series key: ${seriesKey}`);
    return { seriesId, seriesKey, genre, collections: plan?.collections ?? legacyCollections[key] ?? [],
      cover: plan?.publish?.coverSourceRelPath };
  });
  const selected = series.filter(s => !ids || ids.includes(s.seriesKey) || ids.includes(s.seriesId));
  for (const id of ids ?? []) {
    if (!selected.some(s => s.seriesKey === id || s.seriesId === id)) throw new Error(`Unknown series: ${id}`);
  }
  const owners = new Map();
  const works = new Map(pkg.works.map(w => [w.workId, w.seriesId]));
  const refs = new Map();
  for (const atom of pkg.atoms) refs.set(atom.sourceAnchor.assetId, works.get(atom.workId));
  for (const lesson of pkg.lessons ?? []) if (lesson.mediaAssetId) refs.set(lesson.mediaAssetId, lesson.seriesId);
  for (const set of pkg.exerciseSets ?? []) if (set.printableAssetId) refs.set(set.printableAssetId, set.seriesId);
  for (const s of selected) {
    const slice = exportSeriesPackSlice(pkg, s.seriesId, s);
    for (const a of slice.resourceAssets) {
      if (!refs.has(a.assetId) || refs.get(a.assetId) === s.seriesId) owners.set(a.assetId, s);
    }
  }
  return { series, selected, owners, assets: pkg.resourceAssets,
    printableAssetIds: new Set((pkg.exerciseSets ?? []).map(set => set.printableAssetId).filter(Boolean)) };
}

export function safeCacheName(assetId) {
  return assetId.replace(/[^a-zA-Z0-9_-]+/g, '_');
}

export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export const repoRoot = resolve(import.meta.dirname, '../../..');

export function contentArgs(options) {
  const { values } = parseArgs({ options: {
    series: { type: 'string' }, 'prepared-dir': { type: 'string' },
    'thumbs-dir': { type: 'string', default: join(repoRoot, 'ai-tutor/mvp/public/v2/thumbs') },
    'content-root': { type: 'string', default: '/data/edu-content' },
    'runtime-dir': { type: 'string', default: join(repoRoot, 'runtime-data/english-v6') },
    'media-root': { type: 'string', default: '/data/英语资料' },
    ...options,
  } });
  const contentRoot = resolve(values['content-root']);
  const mediaRoot = resolve(values['media-root']);
  const runtimeDir = resolve(values['runtime-dir']);
  for (const source of [mediaRoot, runtimeDir]) {
    if (contentRoot === source || contentRoot.startsWith(source + sep)) {
      throw new Error(`输出目录不能位于源目录内: ${source}`);
    }
  }
  return { contentRoot, mediaRoot, runtimeDir, values, series: values.series, preparedDir: values['prepared-dir'], thumbsDir: values['thumbs-dir'] };
}

export function readAssets(runtimeDir, preparedDir, selection) {
  const db = new DatabaseSync(join(runtimeDir, 'knowledge-graph.sqlite'), { readOnly: true });
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='series'").get()) {
      return contentLayout(exportKnowledgeGraphPackage(join(runtimeDir, 'knowledge-graph.sqlite')), preparedDir, selection);
    }
    const assets = db.prepare(`SELECT asset_id AS assetId, collection, media_kind AS mediaKind,
      local_rel_path AS localRelPath FROM resource_assets`).all();
    const printableAssetIds = new Set();
    for (const { id } of db.prepare("SELECT DISTINCT json_extract(data, '$.printableAssetId') AS id FROM exercise_sets").all()) {
      if (id) printableAssetIds.add(id);
    }
    const selected = Object.entries(legacyGenres).map(([seriesKey, genre]) => ({ seriesKey, genre, seriesId: 'series:' + seriesKey }));
    return { assets, printableAssetIds, selected };
  } finally {
    db.close();
  }
}

export function planSeriesAssetPaths(assets, printableAssetIds, mediaRoot, owners) {
  const plan = new Map();
  const audioGroups = new Map();
  function add(assetId, seriesKey, subdir, name, sourceKind = 'media') {
    plan.set(assetId, { seriesKey, subdir, targetRelPath: join('series', seriesKey, subdir, name), sourceKind });
  }
  for (const asset of assets) {
    const { assetId, collection, mediaKind, localRelPath } = asset;
    const owner = owners?.get(assetId);
    const key = owners ? owner?.seriesKey : Object.keys(legacyCollections).find(k => legacyCollections[k].includes(collection));
    if (!key) continue;
    const genre = owner?.genre ?? legacyGenres[key];
    const name = basename(localRelPath);
    if (mediaKind === 'video') {
      add(assetId, key, 'videos', name, genre === 'structured_textbook' ? 'transcode' : 'video-cache');
    } else if (mediaKind === 'subtitle') {
      add(assetId, key, 'subtitles', name);
    } else if (mediaKind === 'audio') {
      const group = join(key, name);
      if (!audioGroups.has(group)) audioGroups.set(group, []);
      audioGroups.get(group).push(asset);
    } else if ((mediaKind === 'pdf' || mediaKind === 'docx') && printableAssetIds.has(assetId)) {
      add(assetId, key, 'printable-pdfs', name);
    }
  }
  for (const [groupPath, group] of audioGroups) {
    const key = dirname(groupPath), name = basename(groupPath);
    const byHash = Map.groupBy(group, asset => group.length === 1 ? '' : sha256File(join(mediaRoot, asset.localRelPath)));
    const used = new Set();
    for (const [hash, matches] of byHash) {
      const parent = basename(dirname(matches[0].localRelPath));
      let target = byHash.size === 1 ? name : `${parent}__${name}`;
      if (used.has(target)) target = `${hash}__${name}`;
      used.add(target);
      for (const { assetId } of matches) add(assetId, key, 'audio', target);
    }
  }
  return plan;
}

export function inspectMp4File(filePath) {
  const fd = openSync(filePath, 'r');
  let moovOffset = -1, mdatOffset = -1, hasAvc1 = false, hasMp4a = false;
  try {
    const length = fstatSync(fd).size;
    const header = Buffer.alloc(16);
    for (let offset = 0; offset + 8 <= length;) {
      if (readSync(fd, header, 0, 8, offset) !== 8) break;
      const type = header.toString('latin1', 4, 8);
      let size = header.readUInt32BE() || length - offset;
      const headerSize = size === 1 ? 16 : 8;
      if (size === 1) {
        if (readSync(fd, header, 8, 8, offset + 8) !== 8) break;
        size = Number(header.readBigUInt64BE(8));
      }
      if (size < headerSize || offset + size > length) break;
      if (type === 'mdat' && mdatOffset < 0) mdatOffset = offset;
      if (type === 'moov' && moovOffset < 0) {
        moovOffset = offset;
        const buffer = Buffer.alloc(Math.min(size - headerSize, 1024 * 1024));
        for (let pos = offset + headerSize; pos + 4 <= offset + size;) {
          const n = readSync(fd, buffer, 0, Math.min(buffer.length, offset + size - pos), pos);
          if (n < 4) break;
          const chunk = buffer.subarray(0, n);
          hasAvc1 ||= chunk.includes('avc1') || chunk.includes('avc3');
          hasMp4a ||= chunk.includes('mp4a');
          if (hasAvc1 && hasMp4a) break;
          pos += n - 3;
        }
      }
      offset += size;
    }
  } finally {
    closeSync(fd);
  }
  return { moovOffset, mdatOffset, faststart: moovOffset >= 0 && mdatOffset >= 0 && moovOffset < mdatOffset, hasAvc1, hasMp4a };
}

export function resolveFfmpeg() {
  for (const bin of [process.env.FFMPEG_PATH, '/opt/dev-python/lib/python3.11/site-packages/imageio_ffmpeg/binaries/ffmpeg-linux-x86_64-v9.0.2', 'ffmpeg']) {
    if (bin && spawnSync(bin, ['-version'], { stdio: 'ignore' }).status === 0) return bin;
  }
  throw new Error('未找到可执行的 FFmpeg');
}
