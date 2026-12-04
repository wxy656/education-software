import { execFile } from 'node:child_process';
import { openAsBlob } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { asRecord } from '@education-software/contracts';
import { isoNow, jsonText, readJson, withWriteLock } from './io.js';
import {
  HANDOUT_FILE, KNOWLEDGE_FILE, OVERVIEW_FILE, migrateCourseOutput, writeCourseCatalog,
  type CourseProfileOptions, type MigratedCourse,
} from './package.js';
import { isTimedSegment, loadCorrections, prepareTranscript, readTranscript, transcriptContext, type Transcript } from './transcript.js';

const execFileAsync = promisify(execFile);
const videoExtensions = new Set(['.mp4', '.mkv', '.mov', '.avi', '.m4v']);
const audioExtensions = new Set(['.mp3', '.mpga', '.wav', '.m4a', '.flac', '.ogg', '.webm']);
const handoutExtensions = new Set(['.pdf', '.txt', '.md', '.json']);
const extension = (file: string) => path.extname(file).toLowerCase();
const isRecording = (file: string) => videoExtensions.has(extension(file)) || audioExtensions.has(extension(file));

export interface CloudPipelineOptions {
  input: string;
  singleCourse?: boolean;
  outputRoot: string;
  indexFile: string;
  outputDirectory?: string;
  lessonTitle?: string;
  signal?: AbortSignal;
  publish?: (course: MigratedCourse) => Promise<void>;
  skipVideo?: boolean;
  skipPdf?: boolean;
  correctionsFile?: string;
  knowledgeSeed?: string;
  profile?: CourseProfileOptions;
  apiKey?: string;
  baseUrl?: string;
  transcribeModel?: string;
  model?: string;
  asrLanguage?: string;
  asrPrompt?: string;
  preprocessAudio?: boolean;
  ffmpeg?: string;
  fetch?: typeof fetch;
  transcribe?: (recording: string) => Promise<Transcript>;
}

interface LessonInput {
  directory: string;
  recording: string;
  handout?: string;
}

async function findLesson(directory: string, explicit?: string): Promise<LessonInput | undefined> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries.filter(entry => entry.isFile() || entry.isSymbolicLink()).map(entry => path.join(directory, entry.name)).sort();
  const recording = explicit && isRecording(explicit) ? explicit
    : files.find(file => videoExtensions.has(extension(file))) ?? files.find(isRecording);
  if (!recording) return;
  const handouts = files.filter(file => handoutExtensions.has(extension(file)));
  const stem = (file: string) => path.parse(file).name;
  const singleRecording = files.filter(isRecording).length === 1;
  const handout = explicit && handoutExtensions.has(extension(explicit)) ? explicit
    : handouts.find(file => stem(file) === stem(recording)) ??
      (!explicit || singleRecording ? handouts.find(file => extension(file) === '.pdf') ?? handouts[0] : undefined);
  return { directory, recording, handout };
}

async function discoverLessons(input: string, singleCourse: boolean): Promise<LessonInput[]> {
  const absolute = path.resolve(input);
  if ((await stat(absolute)).isFile()) {
    if (!isRecording(absolute) && !handoutExtensions.has(extension(absolute))) {
      throw new Error(`Unsupported course input: ${absolute}`);
    }
    const lesson = await findLesson(path.dirname(absolute), absolute);
    return lesson ? [lesson] : [];
  }
  const directories = [absolute];
  if (!singleCourse) {
    const entries = await readdir(absolute, { withFileTypes: true });
    directories.push(...entries.filter(entry => entry.isDirectory()).map(entry => path.join(absolute, entry.name)).sort());
  }
  const lessons = await Promise.all(directories.map(directory => findLesson(directory)));
  return lessons.filter(lesson => lesson !== undefined);
}

function requireApiKey(options: CloudPipelineOptions) {
  if (!options.apiKey?.trim()) {
    throw new Error('Set OPENAI_API_KEY in your environment or ai-tutor/.env for cloud processing, or skip the relevant stage with --skip-video or --skip-pdf.');
  }
  return options.apiKey.trim();
}

async function post(options: CloudPipelineOptions, endpoint: string, body: FormData | string): Promise<unknown> {
  const base = (options.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const response = await (options.fetch ?? fetch)(`${base}${endpoint}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${requireApiKey(options)}`,
      ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}),
    },
    body,
    signal: options.signal,
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw new Error(`Cloud API ${endpoint} returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  return response.json();
}

async function transcribeRecording(recording: string, options: CloudPipelineOptions, prompt: string): Promise<Transcript> {
  const model = options.transcribeModel || 'whisper-1';
  const diarize = model === 'gpt-4o-transcribe-diarize';
  const upload = async (file: string) => {
    const body = new FormData();
    body.set('file', await openAsBlob(file), path.basename(file));
    body.set('model', model);
    body.set('response_format', diarize ? 'diarized_json' : 'verbose_json');
    if (diarize) body.set('chunking_strategy', 'auto');
    else body.set('timestamp_granularities[]', 'segment');
    if (options.asrLanguage) body.set('language', options.asrLanguage);
    if (prompt && !diarize) body.set('prompt', prompt);
    const result = asRecord(await post(options, '/audio/transcriptions', body));
    const duration = result?.duration;
    const segments = result?.segments;
    const text = result?.text;
    const timed = Array.isArray(segments) && segments.length
      ? segments
      : typeof text === 'string' && typeof duration === 'number' && duration > 0
        ? [{ start: 0, end: duration, text }]
        : [];
    if (!timed.length || !timed.every(isTimedSegment)) {
      throw new Error(`Transcription model ${model} must return timed segments or text with a duration.`);
    }
    return {
      source: path.basename(recording), language: result?.language ?? options.asrLanguage ?? 'und', model,
      segments: timed.map(({ start, end, text }, index) => ({ id: index + 1, start, end, text })),
      ...(typeof duration === 'number' ? { duration_seconds: duration } : {}),
    };
  };
  if (!options.preprocessAudio && !videoExtensions.has(extension(recording))) return upload(recording);
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'course-audio-'));
  const audio = path.join(temporary, 'audio.mp3');
  try {
    try {
      await execFileAsync(options.ffmpeg || 'ffmpeg', [
        '-nostdin', '-loglevel', 'error', '-i', recording, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '64k', audio,
      ], { signal: options.signal });
    } catch (error) {
      throw new Error(`FFmpeg could not extract audio from ${recording}. Install FFmpeg or set FFMPEG_PATH. ${(error as Error).message}`, { cause: error });
    }
    return await upload(audio);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

interface HandoutPage { page: number; text: string }
interface HandoutAnalysis { summary: string; pages: HandoutPage[] }

function isHandoutPage(value: unknown): value is HandoutPage {
  const page = asRecord(value);
  return typeof page?.page === 'number' && Number.isInteger(page.page) && page.page > 0 && typeof page.text === 'string';
}

async function analyzeHandout(file: string, options: CloudPipelineOptions): Promise<HandoutAnalysis> {
  const name = path.basename(file);
  const bytes = await readFile(file);
  const content = extension(file) === '.pdf'
    ? { type: 'file', file: { filename: name, file_data: `data:application/pdf;base64,${bytes.toString('base64')}` } }
    : { type: 'text', text: bytes.toString('utf8') };
  const response = asRecord(await post(options, '/chat/completions', JSON.stringify({
    model: options.model || 'gpt-4o-mini',
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: 'Extract the handout as JSON with a summary string and pages, an array of { "page": 1, "text": "..." }. Use one-based page numbers, preserve the source language and text, and do not invent content.' },
      { role: 'user', content: [{ type: 'text', text: `Analyze this course handout: ${name}` }, content] },
    ],
  })));
  const choices = response?.choices;
  const reply = Array.isArray(choices) ? asRecord(asRecord(choices[0])?.message)?.content : undefined;
  const analysis = typeof reply === 'string' ? asRecord(JSON.parse(reply)) : undefined;
  if (typeof analysis?.summary !== 'string' || !Array.isArray(analysis.pages) || !analysis.pages.every(isHandoutPage)) {
    throw new Error('Cloud handout analysis must return a summary and pages with page numbers and text.');
  }
  return { summary: analysis.summary, pages: analysis.pages };
}

async function prepareCourseContext(
  directory: string,
  lesson: string,
  transcript: Transcript | undefined,
  handout: HandoutAnalysis | undefined,
  seed: unknown,
  updates: Record<string, string>,
) {
  const reviewed = seed ?? await readJson(path.join(directory, KNOWLEDGE_FILE), true);
  let knowledge = reviewed;
  if (seed !== undefined) {
    updates[KNOWLEDGE_FILE] = jsonText(seed);
  }
  if (!reviewed && transcript) {
    const duration = transcript.segments.reduce((end, segment) => Math.max(end, segment.end),
      typeof transcript.duration_seconds === 'number' ? transcript.duration_seconds : 0);
    if (duration > 0) {
      knowledge = {
        lesson,
        knowledge_points: [{ id: 'lesson-overview', title: lesson, video_start: 0, video_end: duration }],
      };
      updates[OVERVIEW_FILE] = jsonText(knowledge);
    }
  }
  knowledge ??= await readJson(path.join(directory, OVERVIEW_FILE), true);
  updates['course_context.json'] = jsonText({
    lesson,
    transcript: transcriptContext(transcript),
    handout: handout ?? { summary: '', pages: [] },
    knowledge_points: asRecord(knowledge)?.knowledge_points ?? [],
  });
}

export async function processCloudCourses(options: CloudPipelineOptions) {
  options.signal?.throwIfAborted();
  const lessons = await discoverLessons(options.input, options.singleCourse ?? false);
  if (!lessons.length) throw new Error(`No course folders with a video or audio recording found in ${options.input}.`);
  if ((!options.skipVideo && !options.transcribe) || (!options.skipPdf && lessons.some(lesson => lesson.handout))) {
    requireApiKey(options);
  }
  const corrections = await loadCorrections(options.correctionsFile);
  const seed = options.knowledgeSeed ? await readJson(options.knowledgeSeed) : undefined;
  const prompt = [options.asrPrompt, corrections.glossary.join(', ')].filter(Boolean).join('\n');
  const courses = lessons.map(lesson => {
    const { directory } = lesson;
    const name = path.basename(directory).replace(/[<>:"/\\|?*]+/g, '_').replace(/^[ .]+|[ .]+$/g, '') || 'course';
    return { ...lesson, output: options.outputDirectory ?? path.join(options.outputRoot, name) };
  });
  if (new Set(courses.map(course => course.output)).size !== courses.length) {
    throw new Error('Multiple lesson folders map to the same output directory.');
  }

  for (const { directory, recording, handout: handoutPath, output } of courses) {
    options.signal?.throwIfAborted();
    await mkdir(output, { recursive: true });
    await withWriteLock(path.join(output, '.course-processing.lock'), async () => {
      const lesson = options.lessonTitle ?? path.basename(directory);
      const previous = asRecord(await readJson(path.join(output, 'manifest.json'), true));
      const previousFiles = asRecord(previous?.files);
      const recorded = !options.skipVideo
        ? await (options.transcribe?.(recording) ?? transcribeRecording(recording, options, prompt))
        : undefined;
      const prepared = recorded && prepareTranscript(recorded, corrections);
      const transcript = prepared?.transcript ?? await readTranscript(output, true);
      const updates = prepared?.files ?? {};
      let handoutFile = previousFiles?.handout_data === HANDOUT_FILE ? HANDOUT_FILE : 'handout.json';
      let handout: HandoutAnalysis | undefined;
      if (handoutPath && !options.skipPdf) {
        handout = await analyzeHandout(handoutPath, options);
        handoutFile = HANDOUT_FILE;
      } else if (handoutPath) {
        const pages = await readJson(path.join(output, handoutFile), true);
        if (Array.isArray(pages)) {
          const context = asRecord(await readJson(path.join(output, 'course_context.json'), true));
          const summary = asRecord(context?.handout)?.summary;
          handout = { summary: typeof summary === 'string' ? summary : '', pages };
        }
      }
      if (handout && !options.skipPdf) updates[HANDOUT_FILE] = jsonText(handout.pages);
      await prepareCourseContext(output, lesson, transcript, handout, seed, updates);

      const manifest = {
        generated_at: isoNow(), lesson, source_folder: directory,
        sources: { videos: [{ path: recording }], pdfs: handoutPath ? [{ path: handoutPath }] : [] },
        files: {
          ai_context: 'course_context.json', transcript_data: 'transcript.json', subtitles: 'transcript.srt',
          transcript: recorded || previousFiles?.transcript !== 'transcript.md' ? 'transcript.txt' : 'transcript.md',
          asr_transcript: recorded || previousFiles?.asr_transcript === null ? null : undefined,
          handout_data: handoutFile,
        },
      };
      updates['manifest.json'] = jsonText(manifest);
      options.signal?.throwIfAborted();
      const course = await migrateCourseOutput(output, manifest, options.profile, updates);
      options.signal?.throwIfAborted();
      if (options.publish) await options.publish(course);
      else await writeCourseCatalog(options.indexFile, [course]);
    });
  }
  return lessons.length;
}
