import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

export const series = {
  pu1: ['power-up-aj-l1', 'power-up-l1'],
  peppa_s1: ['peppa-s1'],
  peppa_s2: ['peppa-s2'],
  raz_f: ['raz-f'],
  flyguy: ['fly-guy'],
};

export function resolveSeriesKey(id) {
  return Object.keys(series).find(key => id === `series:${key}` || series[key].includes(id));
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
  return { contentRoot, mediaRoot, runtimeDir, values };
}

export function readAssets(runtimeDir, videosOnly = false) {
  const db = new DatabaseSync(join(runtimeDir, 'knowledge-graph.sqlite'), { readOnly: true });
  try {
    const assets = db.prepare(`SELECT asset_id AS assetId, collection, media_kind AS mediaKind,
      local_rel_path AS localRelPath FROM resource_assets ${videosOnly ? "WHERE media_kind='video'" : ''}`).all();
    const printableAssetIds = new Set();
    if (!videosOnly) {
      for (const { id } of db.prepare("SELECT DISTINCT json_extract(data, '$.printableAssetId') AS id FROM exercise_sets").all()) {
        if (id) printableAssetIds.add(id);
      }
    }
    return { assets, printableAssetIds };
  } finally {
    db.close();
  }
}

export function planSeriesAssetPaths(assets, printableAssetIds, mediaRoot) {
  const plan = new Map();
  const audioGroups = new Map();
  function add(assetId, seriesKey, subdir, name, sourceKind = 'media') {
    plan.set(assetId, { seriesKey, subdir, targetRelPath: join('series', seriesKey, subdir, name), sourceKind });
  }
  for (const asset of assets) {
    const { assetId, collection, mediaKind, localRelPath } = asset;
    const key = resolveSeriesKey(collection);
    const name = basename(localRelPath);
    if (mediaKind === 'video' && key === 'pu1') {
      add(assetId, key, 'videos', name, 'transcode');
    } else if (mediaKind === 'video' && (key === 'peppa_s1' || key === 'peppa_s2')) {
      add(assetId, key, 'videos', name, 'video-cache');
    } else if (mediaKind === 'subtitle' && key === 'peppa_s1') {
      add(assetId, key, 'subtitles', name);
    } else if (mediaKind === 'audio' && (key === 'raz_f' || key === 'flyguy')) {
      add(assetId, key, 'audio', name);
    } else if (mediaKind === 'audio' && collection === 'power-up-l1') {
      if (!audioGroups.has(name)) audioGroups.set(name, []);
      audioGroups.get(name).push(asset);
    } else if ((mediaKind === 'pdf' || mediaKind === 'docx') && printableAssetIds.has(assetId)) {
      add(assetId, 'pu1', 'printable-pdfs', name);
    }
  }
  for (const [name, group] of audioGroups) {
    const byHash = Map.groupBy(group, asset => group.length === 1 ? '' : sha256File(join(mediaRoot, asset.localRelPath)));
    for (const matches of byHash.values()) {
      const parent = basename(dirname(matches[0].localRelPath));
      const target = byHash.size === 1 ? name : `${parent}__${name}`;
      for (const { assetId } of matches) add(assetId, 'pu1', 'audio', target);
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
