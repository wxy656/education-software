import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { contentArgs, inspectMp4File, planSeriesAssetPaths, readAssets, resolveFfmpeg } from './lib/edu-content-layout.mjs';

const { contentRoot, runtimeDir, mediaRoot, values } = contentArgs({
  concurrency: { type: 'string', default: '2' },
  threads: { type: 'string', default: '4' },
  'verify-only': { type: 'boolean' },
});
const { assets, printableAssetIds } = readAssets(runtimeDir, true);
const plan = planSeriesAssetPaths(assets, printableAssetIds, mediaRoot);
const videos = assets.filter(a => plan.has(a.assetId)).map(a => {
  const { seriesKey, targetRelPath } = plan.get(a.assetId);
  return { seriesKey, collection: a.collection, src: join(mediaRoot, a.localRelPath), dst: join(contentRoot, targetRelPath) };
});
const pu1 = videos.filter(v => v.seriesKey === 'pu1');

function valid({ faststart, hasAvc1, hasMp4a }) {
  return faststart && hasAvc1 && hasMp4a;
}

async function transcode() {
  const concurrency = Number(values.concurrency);
  const threads = Number(values.threads);
  if (![concurrency, threads].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('--concurrency 和 --threads 必须为正整数');
  }
  mkdirSync(join(contentRoot, 'series/pu1/videos'), { recursive: true });
  const run = promisify(execFile);
  const queue = pu1.values();
  let ffmpeg, done = 0, failed = 0;
  async function worker() {
    for (const { src, dst } of queue) {
      const start = Date.now();
      const tmp = dst + '.tmp.mp4';
      const name = basename(dst);
      try {
        const skip = statSync(dst, { throwIfNoEntry: false })?.size && valid(inspectMp4File(dst));
        if (!skip) {
          ffmpeg ??= resolveFfmpeg();
          await run(ffmpeg, ['-nostdin', '-y', '-i', src, '-c:v', 'libx264', '-preset', 'veryfast',
            '-crf', '25', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '1', '-b:a', '64k',
            '-ar', '44100', '-movflags', '+faststart', '-threads', String(threads), tmp],
          { maxBuffer: 16 * 1024 * 1024 });
          if (!valid(inspectMp4File(tmp))) throw new Error('转码产物封装不合格');
          renameSync(tmp, dst);
        }
        const orig = statSync(src, { throwIfNoEntry: false })?.size;
        const size = statSync(dst).size;
        const ratio = orig ? `${(orig / 1e6).toFixed(2)}MB -> ${(size / 1e6).toFixed(2)}MB (${(100 * size / orig).toFixed(1)}%)` : '原片缺失';
        console.log(`[${++done}/${pu1.length}] ${name} | ${ratio} | ${((Date.now() - start) / 1000).toFixed(1)}s${skip ? ' 跳过' : ''}`);
      } catch (error) {
        failed++;
        console.error(`[${++done}/${pu1.length}] ${name} 转码失败: ${error.message}`);
        rmSync(tmp, { force: true });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, pu1.length) }, worker));
  if (failed) process.exitCode = 1;
}

function duration(path) {
  return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=nw=1:nk=1', path], { encoding: 'utf8' }));
}

function verify() {
  for (const [key, expected] of Object.entries({ pu1: 63, peppa_s1: 52, peppa_s2: 52 })) {
    const paths = new Set(videos.filter(v => v.seriesKey === key).map(v => v.dst));
    console.log(`${key} 视频路径: ${paths.size}/${expected}`);
    if (paths.size !== expected) process.exitCode = 1;
  }
  let passed = 0;
  for (const { dst } of videos) {
    try {
      const result = inspectMp4File(dst);
      console.log(dst, JSON.stringify(result));
      if (valid(result)) passed++;
      else process.exitCode = 1;
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
  console.log(`封装合格: ${passed}/167`);
  const samples = pu1.filter(v => v.collection === 'power-up-aj-l1')
    .sort((a, b) => basename(a.src).localeCompare(basename(b.src), 'zh', { numeric: true })).slice(0, 3);
  const u5 = pu1.find(v => basename(v.src) === 'U5 跨学科视频.mp4');
  if (samples.length !== 3 || !u5) {
    console.error('时长抽检缺少 AJ 或 U5 视频');
    process.exitCode = 1;
  }
  if (u5) samples.push(u5);
  for (const { src, dst } of samples) {
    try {
      const original = duration(src);
      const output = duration(dst);
      const diff = Math.abs(original - output);
      console.log(`${basename(dst)}: ${original}s -> ${output}s, 差值 ${diff.toFixed(6)}s`);
      if (!(diff < 1)) process.exitCode = 1;
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}

if (values['verify-only']) verify();
else await transcode();
