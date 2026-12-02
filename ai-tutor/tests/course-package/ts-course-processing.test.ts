import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CourseCatalog } from '../../src/course-catalog/catalog.js';

const run = promisify(execFile);
const tsx = fileURLToPath(import.meta.resolve('tsx/cli'));
const workspace = path.resolve(import.meta.dirname, '../..');
const writeJson = (file: string, value: unknown) => writeFile(file, JSON.stringify(value));
const readJson = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
const hash = async (file: string) => `sha256:${createHash('sha256').update(await readFile(file)).digest('hex')}`;

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ts-course-processing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = path.join(root, 'output');
  const index = path.join(output, 'index.json');
  const env = {
    ...process.env,
    PATH: path.join(root, 'no-executables'),
    COURSE_SCAN_ROOT: root,
    COURSE_OUTPUT_ROOT: output,
    COURSE_INDEX_FILE: index,
    COURSE_TRANSCRIPT_CORRECTIONS_FILE: '',
    COURSE_KNOWLEDGE_SEED_FILE: '',
    COURSE_SUBJECT: '',
    COURSE_LEVEL: '',
    COURSE_LANGUAGE: 'en',
    COURSE_ASR_LANGUAGE: '',
    COURSE_ASR_INITIAL_PROMPT: '',
    COURSE_ASR_PREPROCESS: 'false',
    OPENAI_API_KEY: '',
  };
  const cli = (args: string[], extraEnv: NodeJS.ProcessEnv = {}) =>
    run(process.execPath, ['--import', 'tsx', 'scripts/process-course.ts', ...args], {
      cwd: workspace, env: { ...env, ...extraEnv },
    });
  return { root, output, index, cli };
}

async function legacyCourse(root: string, output: string, name: string, archivedAsr = false) {
  const directory = path.join(output, name);
  const recording = path.join(root, `${name}.mp4`);
  const handout = path.join(root, `${name}.pdf`);
  const cue = { atMs: 1000, question: 'What changed?', reason: 'Pause after the explanation', evidenceStartMs: 125, evidenceEndMs: 950, quote: 'Old phrase' };
  await mkdir(directory, { recursive: true });
  await writeFile(recording, 'synthetic video');
  await writeFile(handout, 'synthetic handout');
  await writeJson(path.join(directory, 'manifest.json'), {
    lesson: name,
    sources: { videos: [{ path: recording }], pdfs: [{ path: handout }] },
  });
  await writeJson(path.join(directory, 'knowledge_points.json'), {
    lesson: name,
    knowledge_points: [{
      id: 'introduction', title: 'Introduction', video_start: '00:00:00.0625', video_end: 2.5,
      learning_goal: 'Identify the main idea', prerequisites: ['Prior concept', 'Prior concept'], question_cue: cue,
    }],
  });
  await writeJson(path.join(directory, 'transcript.json'), {
    source: 'fixture', segments: [{ id: 1, start: 0, end: 2.5, text: 'Old phrase' }],
  });
  await writeJson(path.join(directory, 'handout.json'), [{ page: 1, text: 'Prior concept' }]);
  if (archivedAsr) {
    await writeJson(path.join(directory, 'asr-transcript.v1.json'), { mode: 'course_batch', segments: [] });
    await writeJson(path.join(directory, 'asr-review.v1.json'), { segments: [] });
  }
  return { directory, recording, cue };
}

test('migrates multiple existing courses and preserves legacy identities, hashes and bindings', async t => {
  const { root, output, index, cli } = await fixture(t);
  const first = await legacyCourse(root, output, 'A lesson', true);
  const second = await legacyCourse(root, output, 'B lesson');
  const identityFile = path.join(first.directory, 'course-package.identity.v1.json');
  const courseId = 'course_11111111-1111-4111-8111-111111111111';
  const lessonId = 'lesson_22222222-2222-4222-8222-222222222222';
  await writeJson(identityFile, { schemaVersion: '1.0.0', courseId, lessonId, materials: {}, concepts: {}, segments: {} });

  for (const course of [second, first]) {
    await cli(['--migrate-existing'], { COURSE_PACKAGE_DIR: course.directory });
  }
  const catalog = await CourseCatalog.open({ indexPath: index });
  assert.deepEqual(catalog.listCourses().map(item => item.title), ['A lesson', 'B lesson']);
  const pkg = catalog.loadCourse(courseId);
  assert.equal(pkg.lessons[0]?.lessonId, lessonId);
  assert.equal(pkg.mediaSegments[0]?.startMs, 62);
  assert.deepEqual(pkg.mediaSegments[0]?.questionCue, first.cue);
  assert.equal(pkg.concepts[1]?.prerequisiteConceptIds.length, 1);
  assert.equal(JSON.stringify(pkg).includes(root), false);
  assert.equal(catalog.bindingByKind(courseId, 'video'), first.recording);
  assert.equal(catalog.bindingByKind(courseId, 'handout'), path.join(first.directory, 'handout.json'));
  assert.match(pkg.mediaSegments[0]!.transcriptRefs[0]!, /\/transcript\/asr-v1#range=62-2500$/);
  assert.equal(catalog.bindingByKind(courseId, 'asr_review'), path.join(first.directory, 'asr-review.v1.json'));
  const raw = await catalog.readBoundJson(courseId, 'transcript') as { segments: { original_text: string }[] };
  assert.equal(raw.segments[0]?.original_text, 'Old phrase');
  for (const kind of ['knowledge', 'transcript', 'asr_transcript', 'asr_review']) {
    const file = catalog.bindingByKind(courseId, kind)!;
    const source = pkg.sources.find(item => item.contentHash && catalog.resolveBinding(courseId, item.ref) === file);
    assert.match(source!.ref, /^course-artifact:\/\//);
    assert.equal(source?.contentHash, await hash(file));
  }
  const catalogJson = await readJson(index);
  assert.ok(catalogJson.courses.every((entry: { packagePath: string }) => !path.isAbsolute(entry.packagePath)));

  const identities = await Promise.all([first, second].map(item =>
    readJson(path.join(item.directory, 'course-package.identity.v1.json'))));
  for (const [index, course] of [first, second].entries()) {
    await cli(['--migrate-existing', '--package-dir', course.directory]);
    assert.deepEqual(await readJson(path.join(course.directory, 'course-package.identity.v1.json')), identities[index]);
  }
  assert.deepEqual((await CourseCatalog.open({ indexPath: index })).listCourses(), catalog.listCourses());
});

test('normalizes from raw originals on each run and republishes the transcript hash', async t => {
  const { root, output, index, cli } = await fixture(t);
  const { directory } = await legacyCourse(root, output, 'Normalize lesson', true);
  const corrections = path.join(root, 'corrections.json');
  const transcriptFile = path.join(directory, 'transcript.json');
  const archivedFile = path.join(directory, 'asr-transcript.v1.json');
  const archived = await readFile(archivedFile);
  const contextFile = path.join(directory, 'course_context.json');
  await writeJson(contextFile, { lesson: 'Normalize lesson', transcript: [] });
  await writeJson(transcriptFile, {
    segments: [
      { id: 1, start: 0, end: 2.5, text: 'Old phrase' },
      { id: 2, start: 2.5, end: 3, text: 'Human edit', original_text: 'Old phrase', confirmation: { status: 'human_confirmed' } },
    ],
  });
  for (const [replacement, config] of [
    ['Corrected', { 'Old phrase': 'Corrected' }],
    ['Final $&', {
      schemaVersion: '1.0.0', glossary: ['Final'], rules: [
        { from: 'Old phrase', to: 'Final $&', kind: 'course_glossary', source: 'fixture', reason: 'test correction' },
      ],
    }],
  ] as const) {
    await writeJson(corrections, config);
    await cli(['--normalize-only'], { COURSE_PACKAGE_DIR: directory, COURSE_TRANSCRIPT_CORRECTIONS_FILE: corrections });
    const transcript = await readJson(transcriptFile);
    assert.deepEqual(transcript.segments.map((segment: { original_text: string; text: string }) =>
      [segment.original_text, segment.text]), [['Old phrase', replacement], ['Old phrase', 'Human edit']]);
    assert.equal(await readFile(path.join(directory, 'transcript.txt'), 'utf8'), `${replacement}\nHuman edit\n`);
    assert.match(await readFile(path.join(directory, 'transcript.srt'), 'utf8'), /00:00:00,000 --> 00:00:02,500/);
    assert.equal((await readJson(contextFile)).transcript[0].text, replacement);
    const catalog = await CourseCatalog.open({ indexPath: index });
    const [course] = catalog.listCourses();
    const subtitle = catalog.loadCourse(course!.courseId).materials.find(item => item.kind === 'subtitle')!;
    assert.match(subtitle.mediaRef, /\/transcript\/raw$/);
    assert.equal(subtitle.source.contentHash, await hash(transcriptFile));
    assert.equal(catalog.bindingByKind(course!.courseId, 'asr_transcript'), archivedFile);
    assert.deepEqual(await readFile(archivedFile), archived);
  }
});

test('calls both cloud endpoints and publishes an MVP-readable course with only Node', async t => {
  const { root, output, index, cli } = await fixture(t);
  const lesson = path.join(root, 'Cloud lesson');
  await mkdir(lesson);
  await writeFile(path.join(lesson, 'recording.wav'), 'synthetic audio');
  await writeFile(path.join(lesson, 'handout.pdf'), '%PDF-1.7 synthetic');
  const analysis = { summary: 'A short lesson', pages: [{ page: 1, text: 'The main idea' }] };
  const requests: { url?: string; headers: Headers; body: Buffer }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(name, value);
    }
    requests.push({ url: req.url, headers, body: Buffer.concat(chunks) });
    res.setHeader('Content-Type', 'application/json');
    switch (req.url) {
      case '/v1/audio/transcriptions':
        res.end(JSON.stringify({ language: 'english', duration: 4, segments: [{ start: 0.125, end: 3.5, text: '  Raw cloud phrase ' }] }));
        break;
      case '/v1/chat/completions':
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(analysis) } }] }));
        break;
      default:
        res.statusCode = 404;
        res.end('{}');
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const corrections = path.join(root, 'corrections.json');
  await writeJson(corrections, { 'Raw cloud phrase': 'Corrected cloud phrase' });
  const cloud = {
    OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1/`,
    OPENAI_API_KEY: 'mock-key',
    OPENAI_TRANSCRIBE_MODEL: 'mock-timed-asr',
    OPENAI_MODEL: 'mock-handout',
    COURSE_TRANSCRIPT_CORRECTIONS_FILE: corrections,
  };
  await cli([], cloud);
  assert.deepEqual(requests.map(item => item.url), ['/v1/audio/transcriptions', '/v1/chat/completions']);
  assert.ok(requests.every(item => item.headers.get('authorization') === 'Bearer mock-key'));
  const [audio, handout] = requests;
  const form = await new Response(new Uint8Array(audio!.body), { headers: audio!.headers }).formData();
  assert.equal(form.get('model'), 'mock-timed-asr');
  assert.equal(form.get('response_format'), 'verbose_json');
  assert.equal(form.get('timestamp_granularities[]'), 'segment');
  const upload = form.get('file');
  assert.ok(upload instanceof File);
  assert.equal(upload.name, 'recording.wav');
  assert.equal(await upload.text(), 'synthetic audio');
  const chat = JSON.parse(handout!.body.toString('utf8'));
  assert.equal(chat.model, 'mock-handout');
  assert.deepEqual(chat.messages[1].content[1], {
    type: 'file', file: { filename: 'handout.pdf', file_data: `data:application/pdf;base64,${Buffer.from('%PDF-1.7 synthetic').toString('base64')}` },
  });

  const catalog = await CourseCatalog.open({ indexPath: index });
  const [course] = catalog.listCourses();
  assert.equal(course?.title, 'Cloud lesson');
  const pkg = catalog.loadCourse(course!.courseId);
  assert.equal(pkg.mediaSegments[0]?.endMs, 4000);
  assert.ok(pkg.sources.some(source => source.revision === 'transcript-overview'));
  const directory = path.join(output, 'Cloud lesson');
  const transcript = await readJson(path.join(directory, 'transcript.json'));
  assert.equal(transcript.segments[0].original_text, '  Raw cloud phrase ');
  assert.equal(transcript.segments[0].text, 'Corrected cloud phrase');
  assert.equal(await readFile(path.join(directory, 'transcript.txt'), 'utf8'), 'Corrected cloud phrase\n');
  assert.match(await readFile(path.join(directory, 'transcript.srt'), 'utf8'), /00:00:00,125 --> 00:00:03,500/);
  assert.deepEqual(await readJson(path.join(directory, 'handout_ocr.json')), analysis.pages);
  assert.deepEqual(await catalog.readBoundJson(course!.courseId, 'handout'), analysis.pages);
  const context = await readJson(path.join(directory, 'course_context.json'));
  assert.deepEqual(context.handout, analysis);
  assert.deepEqual(context.transcript, [{ start: 0.125, end: 3.5, text: 'Corrected cloud phrase' }]);

  await cli(['--course-dir', lesson, '--skip-video', '--skip-pdf']);
  assert.equal(requests.length, 2);
  assert.deepEqual((await CourseCatalog.open({ indexPath: index })).listCourses(), catalog.listCourses());
  await assert.rejects(cli(['--input', lesson, '--skip-video']), /Set OPENAI_API_KEY/);
  assert.equal(requests.length, 2);
});

test('source and compiled CLIs both print help and exit zero', async () => {
  for (const args of [[tsx, 'scripts/process-course.ts'], ['dist/scripts/process-course.js']]) {
    const { stdout, stderr } = await run(process.execPath, [...args, '--help'], { cwd: workspace });
    assert.match(stdout, /Usage: .*course:process/);
    assert.match(stdout, /--migrate-existing/);
    assert.match(stdout, /--normalize-only/);
    assert.equal(stderr, '');
  }
});
