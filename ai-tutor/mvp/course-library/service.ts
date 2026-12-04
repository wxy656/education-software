import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { processCloudCourses, type CloudPipelineOptions } from '../../src/course-processing/cloud-pipeline.js';
import { readJson } from '../../src/course-processing/io.js';
import { COURSE_PACKAGE_FILE, IDENTITY_FILE, writeCourseCatalog } from '../../src/course-processing/package.js';
import { stages, stageLabels, processMockStage, validateMockResult, type MockStageResult } from './mock-processor.js';

const extensions = new Set(['.mp4', '.m4v', '.webm', '.mov', '.mkv', '.avi']);
type Stage = Exclude<typeof stages[number], 'publish'>;
type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
type ProcessingMode = 'mock' | 'real';
interface Job {
  id: string;
  videoId: string;
  batchId: string;
  status: JobStatus;
  stamp: string;
  stage: number;
  results: Partial<Record<Stage, MockStageResult>>;
  mode?: ProcessingMode;
  courseId?: string;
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
  published?: { version: string; stamp: string; at: string; courseId?: string };
}
type RealProcessing = {
  options: Omit<CloudPipelineOptions, 'input' | 'outputRoot'>;
  processCourses?: typeof processCloudCourses;
  refreshCatalog: () => Promise<void>;
};
interface LibraryOptions {
  root: string;
  output: string;
  database: string;
  processor?: typeof processMockStage;
  mode?: ProcessingMode;
  real?: RealProcessing;
}
type Selection = { videoId?: unknown; series?: unknown; force?: unknown; mode?: unknown };

const active = (job?: Job) => job?.status === 'queued' || job?.status === 'running';
const signature = (stat: Stats) => `${stat.size}:${stat.mtimeMs}`;
const sort = (a: string, b: string) => a.localeCompare(b, 'zh-CN', { numeric: true });
const fault = (message: string) => Object.assign(new Error(message), { statusCode: 400 });

export class CourseLibrary {
  private readonly root: string;
  private readonly output: string;
  private readonly processor: typeof processMockStage;
  private readonly mode: ProcessingMode;
  private readonly real?: RealProcessing;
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

  constructor({ root, output, database, processor = processMockStage, mode = 'mock', real }: LibraryOptions) {
    this.root = root;
    this.output = output;
    this.processor = processor;
    this.mode = real ? mode : 'mock';
    this.real = real;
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
      mode: this.mode, root: this.root, warnings: this.warnings || [], stages: stageLabels,
      series: (this.series || []).map(name => ({ name, videos: this.state.videos.filter(v => v.series === name).sort((a, b) => sort(a.name, b.name)).map(v => {
        const job = this.latest(v.id);
        const status = v.missing ? 'missing' : !v.stable ? 'copying' : job && active(job) ? job.status : job?.status === 'failed' || job?.status === 'cancelled' ? job.status : v.published?.stamp === v.stamp ? 'ready' : v.published ? 'changed' : 'new';
        return {
          id: v.id, name: v.name, status, playable: Boolean(v.published && !v.missing),
          job: job && {
            id: job.id, status: job.status, stage: job.stage, error: job.error,
            label: job.mode === 'real' && job.stage === 1 ? '转写视频并生成课程包' : stageLabels[job.stage],
          },
          publishedAt: v.published?.at, courseId: v.published?.courseId,
        };
      }) })),
    };
  }

  async enqueue({ videoId, series, force = false, mode = this.mode }: Selection) {
    await this.scan();
    if (!videoId && typeof series !== 'string') throw fault('请选择视频或课程系列');
    const videos = videoId ? [this.video(videoId)] : this.state.videos.filter(v => v.series === series);
    if (!videos.length) throw fault('没有可分析的视频');
    const batchId = randomUUID();
    const processingMode = mode === 'real' && this.real ? 'real' : 'mock';
    for (const video of videos) {
      if (video.missing || !video.stable) {
        if (videoId) throw fault('文件缺失或仍在复制，请稍后刷新');
        continue;
      }
      const previous = this.latest(video.id);
      const publishedMode = video.published?.courseId ? 'real' : 'mock';
      if (active(previous) || (!force && video.published?.stamp === video.stamp && publishedMode === processingMode
          && !['failed', 'cancelled'].includes(previous?.status ?? ''))) continue;
      const reusable = !force && previous?.stamp === video.stamp && processingMode === 'mock'
        ? structuredClone(previous.results) : {};
      this.state.jobs.push({
        id: randomUUID(), videoId: video.id, batchId, status: 'queued', stage: 0, stamp: video.stamp,
        mode: processingMode, results: reusable,
      });
    }
    this.save();
    this.kick();
    return this.view();
  }

  cancel({ videoId, series }: Selection) {
    if (!videoId && typeof series !== 'string') throw fault('请选择视频或课程系列');
    const ids = new Set(videoId ? [this.video(videoId).id] : this.state.videos.filter(v => v.series === series).map(v => v.id));
    for (const job of this.state.jobs) {
      if (!ids.has(job.videoId) || !active(job) || (job.mode === 'real' && job.stage === stages.length - 1)) continue;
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

  private async processReal(job: Job, video: Video, file: string, signal: AbortSignal) {
    if (!this.real) throw fault('真实课程处理需要配置 OPENAI_API_KEY');
    const { options, processCourses = processCloudCourses, refreshCatalog } = this.real;
    const outputRoot = path.join(this.output, video.id);
    const outputDirectory = path.join(outputRoot, job.id);
    if (job.courseId) {
      const index = await readJson(options.indexFile, true) as { courses: { courseId: string; packagePath: string }[] } | undefined;
      const published = index?.courses.find(course => course.courseId === job.courseId);
      if (published && path.resolve(path.dirname(options.indexFile), published.packagePath) === path.join(outputDirectory, COURSE_PACKAGE_FILE)) {
        await refreshCatalog();
        return;
      }
    }
    const previous = this.state.jobs.findLast(item => item !== job && item.videoId === video.id && item.courseId);
    await fs.mkdir(outputDirectory, { recursive: true });
    await fs.rm(path.join(outputDirectory, '.course-processing.lock'), { force: true });
    if (previous) {
      await fs.copyFile(path.join(outputRoot, previous.id, IDENTITY_FILE), path.join(outputDirectory, IDENTITY_FILE));
    }
    job.stage = 1;
    this.save();
    await processCourses({
      ...options, input: file, outputRoot, outputDirectory, signal, singleCourse: true,
      lessonTitle: path.parse(video.name).name,
      publish: async course => {
        await this.checkedFile(video, job.stamp);
        signal.throwIfAborted();
        job.stage = stages.length - 1;
        // Persist the course identity before publishing so a restarted job can reuse it.
        job.courseId = course.courseId;
        this.save();
        await writeCourseCatalog(options.indexFile, [course]);
        await refreshCatalog();
      },
    });
  }

  private async processMock(job: Job, video: Video, file: string, signal: AbortSignal) {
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
        if (job.mode === 'real') await this.processReal(job, video, file, signal);
        else await this.processMock(job, video, file, signal);
        video.published = {
          version: job.id, stamp: job.stamp, at: new Date().toISOString(),
          courseId: job.courseId,
        };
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
    if (video.published.courseId) return { mode: 'real', courseId: video.published.courseId };
    return JSON.parse(await fs.readFile(path.join(this.output, video.id, `${video.published.version}.json`), 'utf8'));
  }

  async media(id: string | null) {
    const video = this.video(id);
    return this.checkedFile(video, video.stamp);
  }
}
