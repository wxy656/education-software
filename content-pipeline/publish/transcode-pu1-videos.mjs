import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { contentArgs, inspectMp4File, planSeriesAssetPaths, readAssets, resolveFfmpeg } from './lib/edu-content-layout.mjs';

const { contentRoot, runtimeDir, mediaRoot, preparedDir, series, values } = contentArgs({
  concurrency: { type: 'string', default: '2' },
  threads: { type: 'string', default: '4' },
  'verify-only': { type: 'boolean' },
});
const { assets, printableAssetIds, owners } = readAssets(runtimeDir, preparedDir, series);
const plan = planSeriesAssetPaths(assets, printableAssetIds, mediaRoot, owners);
const videos = assets.filter(a => a.mediaKind === 'video' && plan.has(a.assetId)).map(a => {
  const { seriesKey, targetRelPath } = plan.get(a.assetId);
  return { seriesKey, sourceKind: plan.get(a.assetId).sourceKind, src: join(mediaRoot, a.localRelPath), dst: join(contentRoot, targetRelPath) };
});
const courses = videos.filter(v => v.sourceKind === 'transcode');

function valid({ faststart, hasAvc1, hasMp4a }) {
  return faststart && hasAvc1 && hasMp4a;
}

async function transcode() {
  const concurrency = Number(values.concurrency);
  const threads = Number(values.threads);
  if (![concurrency, threads].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('--concurrency 和 --threads 必须为正整数');
  }
  for (const { dst } of courses) mkdirSync(dirname(dst), { recursive: true });
  const run = promisify(execFile);
  const queue = courses.values();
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
        console.log(`[${++done}/${courses.length}] ${name} | ${ratio} | ${((Date.now() - start) / 1000).toFixed(1)}s${skip ? ' 跳过' : ''}`);
      } catch (error) {
        failed++;
        console.error(`[${++done}/${courses.length}] ${name} 转码失败: ${error.message}`);
        rmSync(tmp, { force: true });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, courses.length) }, worker));
  if (failed) process.exitCode = 1;
}

function duration(path) {
  return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=nw=1:nk=1', path], { encoding: 'utf8' }));
}

function verify() {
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
  console.log(`封装合格: ${passed}/${videos.length}`);
  for (const { src, dst } of courses.slice(0, 4)) {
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
