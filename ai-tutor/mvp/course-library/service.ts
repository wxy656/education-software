import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { stages, stageLabels, processMockStage, validateMockResult, type MockStageResult } from './mock-processor.js';

const extensions = new Set(['.mp4', '.m4v', '.webm', '.mov', '.mkv', '.avi']);
type Stage = Exclude<typeof stages[number], 'publish'>;
type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
interface Job {
  id: string;
  videoId: string;
  batchId: string;
  status: JobStatus;
  stamp: string;
  stage: number;
  results: Partial<Record<Stage, MockStageResult>>;
  error?: string;
}
interface SourceVideo {
  relative: string;
  series: string;
  name: string;
  stamp: string;
  inode: string;
  size: number;
}
interface Video extends SourceVideo {
  id: string;
  observedAt: number;
  missing: boolean;
  stable: boolean;
  published?: { version: string; stamp: string; at: string };
}
interface LibraryOptions {
  root: string;
  output: string;
  database: string;
  processor?: typeof processMockStage;
}
type Selection = { videoId?: unknown; series?: unknown; force?: unknown };

const active = (job?: Job) => job?.status === 'queued' || job?.status === 'running';
const signature = (stat: Stats) => `${stat.size}:${stat.mtimeMs}`;
const sort = (a: string, b: string) => a.localeCompare(b, 'zh-CN', { numeric: true });
const fault = (message: string) => Object.assign(new Error(message), { statusCode: 400 });

export class CourseLibrary {
  private readonly root: string;
  private readonly output: string;
  private readonly processor: typeof processMockStage;
  private readonly db: DatabaseSync;
  private readonly state: { videos: Video[]; jobs: Job[] };
  private scanning?: Promise<ReturnType<CourseLibrary['view']>>;
  private worker?: Promise<void>;
  private runningId?: string;
  private controller?: AbortController;
  private series: string[] = [];
  private warnings: string[] = [];

  static async open(options: LibraryOptions) {
    await fs.mkdir(options.root, { recursive: true });
    await fs.mkdir(options.output, { recursive: true });
    await fs.mkdir(path.dirname(options.database), { recursive: true });
    const service = new CourseLibrary(options);
    await service.scan();
    service.kick();
    return service;
  }

  constructor({ root, output, database, processor = processMockStage }: LibraryOptions) {
    this.root = root;
    this.output = output;
    this.processor = processor;
    this.db = new DatabaseSync(database);
    this.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS library_state (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)');
    this.state = JSON.parse(this.db.prepare('SELECT data FROM library_state WHERE id=1').get()?.data as string ?? '{"videos":[],"jobs":[]}');
    for (const job of this.state.jobs) if (job.status === 'running') job.status = 'queued';
    this.save();
  }

  save() {
    this.db.prepare('INSERT INTO library_state(id,data) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(JSON.stringify(this.state));
  }

  async scan() {
    if (this.scanning) return this.scanning;
    this.scanning = this.scanFiles().finally(() => { this.scanning = undefined; });
    return this.scanning;
  }

  async scanFiles() {
    const found: SourceVideo[] = [];
    const warnings = [];
    const series = [];
    for (const folder of await fs.readdir(this.root, { withFileTypes: true })) {
      if (!folder.isDirectory()) {
        if (extensions.has(path.extname(folder.name).toLowerCase())) warnings.push(`${folder.name}：请放进课程系列文件夹`);
        continue;
      }
      series.push(folder.name);
      for (const file of await fs.readdir(path.join(this.root, folder.name), { withFileTypes: true })) {
        if (file.isDirectory()) { warnings.push(`${folder.name}/${file.name}：只支持两层目录`); continue; }
        if (!file.isFile() || !extensions.has(path.extname(file.name).toLowerCase())) continue;
        const relative = path.join(folder.name, file.name);
        const stat = await fs.stat(path.join(this.root, relative));
        found.push({ relative, series: folder.name, name: file.name, stamp: signature(stat), inode: `${stat.dev}:${stat.ino}`, size: stat.size });
      }
    }
    const paths = new Set(found.map(item => item.relative));
    for (const video of this.state.videos) video.missing = !paths.has(video.relative);
    for (const item of found) {
      let video = this.state.videos.find(v => v.relative === item.relative);
      if (!video) video = this.state.videos.find(v => v.missing && v.inode === item.inode && v.stamp === item.stamp);
      if (!video) {
        video = { ...item, id: randomUUID(), observedAt: Date.now(), missing: false, stable: false };
        this.state.videos.push(video);
      }
      if (video.stamp !== item.stamp) video.observedAt = Date.now();
      Object.assign(video, item, { missing: false });
      video.stable = item.size > 0 && Date.now() - video.observedAt >= 2000;
    }
    this.series = [...new Set([...series, ...this.state.videos.map(v => v.series)])].sort(sort);
    this.warnings = warnings;
    this.save();
    return this.view();
  }

  latest(id: string) { return this.state.jobs.findLast(job => job.videoId === id); }
  video(id: unknown) {
    const video = this.state.videos.find(v => v.id === id);
    if (!video) throw fault('视频不存在');
    return video;
  }

  view() {
    return {
      mode: 'mock', root: this.root, warnings: this.warnings || [], stages: stageLabels,
      series: (this.series || []).map(name => ({ name, videos: this.state.videos.filter(v => v.series === name).sort((a, b) => sort(a.name, b.name)).map(v => {
        const job = this.latest(v.id);
        const status = v.missing ? 'missing' : !v.stable ? 'copying' : job && active(job) ? job.status : job?.status === 'failed' || job?.status === 'cancelled' ? job.status : v.published?.stamp === v.stamp ? 'ready' : v.published ? 'changed' : 'new';
        return { id: v.id, name: v.name, status, playable: Boolean(v.published && !v.missing), job: job && { id: job.id, status: job.status, stage: job.stage, label: stageLabels[job.stage], error: job.error }, publishedAt: v.published?.at };
      }) })),
    };
  }

  async enqueue({ videoId, series, force = false }: Selection) {
    await this.scan();
    if (!videoId && typeof series !== 'string') throw fault('请选择视频或课程系列');
    const videos = videoId ? [this.video(videoId)] : this.state.videos.filter(v => v.series === series);
    if (!videos.length) throw fault('没有可分析的视频');
    const batchId = randomUUID();
    for (const video of videos) {
      if (video.missing || !video.stable) {
        if (videoId) throw fault('文件缺失或仍在复制，请稍后刷新');
        continue;
      }
      const previous = this.latest(video.id);
      if (active(previous) || (!force && video.published?.stamp === video.stamp && !['failed', 'cancelled'].includes(previous?.status ?? ''))) continue;
      const reusable = !force && previous?.stamp === video.stamp ? structuredClone(previous?.results) : {};
      this.state.jobs.push({ id: randomUUID(), videoId: video.id, batchId, status: 'queued', stage: 0, stamp: video.stamp, results: reusable || {} });
    }
    this.save();
    this.kick();
    return this.view();
  }

  cancel({ videoId, series }: Selection) {
    if (!videoId && typeof series !== 'string') throw fault('请选择视频或课程系列');
    const ids = new Set(videoId ? [this.video(videoId).id] : this.state.videos.filter(v => v.series === series).map(v => v.id));
    for (const job of this.state.jobs) {
      if (!ids.has(job.videoId) || !active(job)) continue;
      job.status = 'cancelled';
      if (this.runningId === job.id) this.controller?.abort();
    }
    this.save();
    return this.view();
  }

  kick() {
    if (this.worker) return;
    this.worker = this.run().finally(() => {
      this.worker = undefined;
      if (this.state.jobs.some(job => job.status === 'queued')) this.kick();
    });
  }

  async checkedFile(video: Video, stamp: string) {
    const file = await fs.realpath(path.join(this.root, video.relative));
    const root = await fs.realpath(this.root);
    if (!file.startsWith(root + path.sep)) throw fault('视频路径超出课程目录');
    const stat = await fs.stat(file);
    if (!stat.isFile() || signature(stat) !== stamp) throw fault('视频已变化，请刷新目录后重新分析');
    return file;
  }

  async run() {
    for (let job; (job = this.state.jobs.find(j => j.status === 'queued'));) {
      this.runningId = job.id;
      this.controller = new AbortController();
      const signal = this.controller.signal;
      try {
        const video = this.video(job.videoId);
        job.status = 'running';
        this.save();
        const file = await this.checkedFile(video, job.stamp);
        for (let index = 0; index < stages.length - 1; index++) {
          signal.throwIfAborted();
          job.stage = index;
          this.save();
          const stage = stages[index] as Stage;
          if (!job.results[stage]) job.results[stage] = await this.processor(stage, { title: video.name, file, signal });
          signal.throwIfAborted();
          this.save();
        }
        job.stage = stages.length - 1;
        this.save();
        validateMockResult(job.results);
        await this.checkedFile(video, job.stamp);
        const directory = path.join(this.output, video.id);
        await fs.mkdir(directory, { recursive: true });
        const artifact = { mode: 'mock', version: job.id, videoId: video.id, ...job.results };
        const target = path.join(directory, `${job.id}.json`);
        await fs.writeFile(`${target}.tmp`, JSON.stringify(artifact, null, 2));
        signal.throwIfAborted();
        await fs.rename(`${target}.tmp`, target);
        signal.throwIfAborted();
        video.published = { version: job.id, stamp: job.stamp, at: new Date().toISOString() };
        job.status = 'completed';
      } catch (error) {
        if (signal.aborted) job.status = 'cancelled';
        else { job.status = 'failed'; job.error = error instanceof Error && 'code' in error && error.code === 'ENOENT' ? '视频文件不存在，请刷新目录' : String(error instanceof Error ? error.message : error); }
      }
      this.save();
    }
    this.runningId = undefined;
  }

  async preview(id: string | null) {
    const video = this.video(id);
    if (!video.published) throw fault('请先完成分析');
    return JSON.parse(await fs.readFile(path.join(this.output, video.id, `${video.published.version}.json`), 'utf8'));
  }

  async media(id: string | null) {
    const video = this.video(id);
    return this.checkedFile(video, video.stamp);
  }
}
