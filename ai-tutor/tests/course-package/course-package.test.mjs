import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { CourseCatalog } from '../../src/course-catalog/catalog.js';

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve('.');

async function writeJson(filePath, value) {
  await writeFile(filePath, JSON.stringify(value), 'utf8');
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'));
}

async function availablePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = address.port;
  server.close();
  await once(server, 'close');
  return port;
}

async function waitForServer(child) {
  let output = '';
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const timeout = setTimeout(() => child.kill('SIGTERM'), 15_000);
  try {
    for await (const chunk of child.stdout) {
      output += chunk.toString();
      if (output.includes('学习MVP已启动')) return;
    }
    throw new Error(`MVP exited before startup: ${output}${stderr}`);
  } finally {
    clearTimeout(timeout);
  }
}

function entitySnapshot(coursePackage) {
  return {
    courseId: coursePackage.course.courseId,
    lessonIds: coursePackage.lessons.map(item => item.lessonId),
    conceptIds: coursePackage.concepts.map(item => item.conceptId),
    segmentIds: coursePackage.mediaSegments.map(item => item.mediaSegmentId),
    materialIds: coursePackage.materials.map(item => item.materialId),
  };
}

test('two synthetic course directories migrate to stable packages and load without server code changes', async (context) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'interactive-learning-catalog-'));
  context.after(async () => rm(temporaryRoot, { recursive: true, force: true }));
  const sourceRoot = path.join(temporaryRoot, 'source');
  const outputRoot = path.join(temporaryRoot, 'output');
  const indexPath = path.join(outputRoot, 'index.json');
  const courseNames = ['course-a', 'course-b'];

  for (const [courseIndex, courseName] of courseNames.entries()) {
    const sourceDirectory = path.join(sourceRoot, courseName);
    const outputDirectory = path.join(outputRoot, courseName);
    await mkdir(sourceDirectory, { recursive: true });
    await mkdir(outputDirectory, { recursive: true });
    await writeFile(path.join(sourceDirectory, 'video.mp4'), `video-${courseName}`);
    await writeJson(path.join(outputDirectory, 'knowledge_points.json'), {
      lesson: `Synthetic ${courseName}`,
      knowledge_points: [
        {
          id: `point-${courseIndex + 1}`,
          title: `Concept ${courseIndex + 1}`,
          video_start: '00:00:00',
          video_end: '00:00:10',
          learning_goal: `Objective ${courseIndex + 1}`,
          prerequisites: [`Prior ${courseIndex + 1}`],
          common_mistakes: [],
          micro_practice: [],
        },
      ],
    });
    await writeJson(path.join(outputDirectory, 'transcript.json'), {
      source: 'synthetic-source',
      language: 'en',
      model: 'synthetic',
      segments: [
        {
          id: 1,
          start: 0,
          end: 10,
          original_text: `raw ${courseName}`,
          text: `reviewed ${courseName}`,
        },
      ],
    });
    if (courseIndex === 1) {
      await writeJson(path.join(outputDirectory, 'asr-transcript.v1.json'), {
        schemaVersion: '1.0.0',
        transcriptId: `transcript_00000000-0000-4000-8000-00000000000${courseIndex + 1}`,
        mode: 'course_batch',
        providerId: 'provider_00000000-0000-4000-8000-000000000010',
        modelRef: 'synthetic/batch-asr',
        audioRef: `fixture-audio://course-${courseIndex + 1}`,
        language: 'en',
        createdAt: '2026-08-24T00:00:00Z',
        glossaryRefs: [],
        segments: [
          {
            transcriptSegmentId: `transcript_segment_00000000-0000-4000-8000-00000000000${courseIndex + 1}`,
            startMs: 0,
            endMs: 10000,
            originalText: `raw course-${courseIndex + 1}`,
            finalText: `reviewed course-${courseIndex + 1}`,
            alternatives: [],
            revisions: [],
            reviewRequired: false,
            reviewReasons: [],
            confirmation: { status: 'unconfirmed' },
          },
        ],
      });
      await writeJson(path.join(outputDirectory, 'asr-review.v1.json'), {
        schemaVersion: '1.0.0',
        transcriptId: `transcript_00000000-0000-4000-8000-00000000000${courseIndex + 1}`,
        sourceFingerprint: `sha256:${'0'.repeat(64)}`,
        reviewedAt: null,
        segments: [],
      });
    }
  }

  const processorArguments = [
    'process_course.py',
    '--root',
    sourceRoot,
    '--output',
    outputRoot,
    '--index',
    indexPath,
    '--skip-video',
    '--skip-pdf',
    '--course-subject',
    'synthetic-subject',
    '--course-language',
    'en',
  ];
  const processorEnvironment = {
    ...process.env,
    COURSE_KNOWLEDGE_SEED_FILE: '',
    COURSE_TRANSCRIPT_CORRECTIONS_FILE: '',
    COURSE_INDEX_FILE: indexPath,
  };
  await execFileAsync('python3', processorArguments, {
    cwd: repositoryRoot,
    env: processorEnvironment,
  });

  let catalog = await CourseCatalog.open({ indexPath });
  const listed = catalog.listCourses();
  assert.equal(listed.length, 2);
  const firstSnapshots = new Map();
  for (const course of listed) {
    const coursePackage = catalog.loadCourse(course.courseId);
    firstSnapshots.set(course.title, entitySnapshot(coursePackage));
    assert.equal(JSON.stringify(coursePackage).includes(temporaryRoot), false);
    assert.ok(coursePackage.sources.some(source => source.kind === 'video'));
    assert.ok(coursePackage.sources.some(source => source.kind === 'subtitle'));
    assert.ok(coursePackage.sources.some(source => source.kind === 'manual_annotation'));
    const transcript = await catalog.readBoundJson(course.courseId, 'transcript');
    assert.match(transcript.segments[0].original_text, /^raw course-/);
    if (course.title === 'Synthetic course-b') {
      const asrTranscript = await catalog.readBoundJson(course.courseId, 'asr_transcript');
      assert.equal(asrTranscript.mode, 'course_batch');
      assert.equal(catalog.bindingByKind(course.courseId, 'asr_review').endsWith('asr-review.v1.json'), true);
    }
    const videoPath = catalog.bindingByKind(course.courseId, 'video');
    assert.match(videoPath, /video\.mp4$/);
    const videoSource = coursePackage.sources.find(source => source.kind === 'video');
    assert.equal(catalog.resolveBinding(course.courseId, videoSource.ref), videoPath);
  }

  const localIndex = await readJson(indexPath);
  assert.equal(localIndex.courses.every(course => !path.isAbsolute(course.packagePath)), true);
  const invalidIndexPath = path.join(outputRoot, 'invalid-index.json');
  const invalidIndex = structuredClone(localIndex);
  invalidIndex.courses[0].packagePath = path.join(
    outputRoot,
    courseNames[0],
    'course-package.v1.json',
  );
  await writeJson(invalidIndexPath, invalidIndex);
  await assert.rejects(
    CourseCatalog.open({ indexPath: invalidIndexPath }),
    /Course catalog validation failed/,
  );

  await execFileAsync('python3', processorArguments, {
    cwd: repositoryRoot,
    env: processorEnvironment,
  });
  catalog = await CourseCatalog.open({ indexPath });
  for (const course of catalog.listCourses()) {
    assert.deepEqual(entitySnapshot(catalog.loadCourse(course.courseId)), firstSnapshots.get(course.title));
  }

  const correctionsPath = path.join(temporaryRoot, 'corrections.json');
  await writeJson(correctionsPath, { 'raw course-a': 'normalized course-a' });
  await execFileAsync(
    'python3',
    [
      'process_course.py',
      '--root',
      sourceRoot,
      '--output',
      outputRoot,
      '--normalize-only',
      '--package-dir',
      path.join(outputRoot, 'course-a'),
      '--transcript-corrections',
      correctionsPath,
    ],
    { cwd: repositoryRoot, env: processorEnvironment },
  );
  const correctedTranscript = await readJson(path.join(outputRoot, 'course-a', 'transcript.json'));
  assert.equal(correctedTranscript.segments[0].original_text, 'raw course-a');
  assert.equal(correctedTranscript.segments[0].text, 'normalized course-a');

  const port = await availablePort();
  const child = spawn(process.execPath, ['dist/mvp/server.js'], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      PORT: String(port),
      COURSE_INDEX_FILE: indexPath,
      COURSE_ID: listed[1].courseId,
      OPENAI_API_KEY: '',
      COURSE_LIBRARY_ROOT: path.join(temporaryRoot, 'library'),
      COURSE_LIBRARY_OUTPUT: path.join(temporaryRoot, 'library-output'),
      COURSE_LIBRARY_DB: path.join(temporaryRoot, 'library.sqlite'),
      LEARNER_DB_PATH: path.join(temporaryRoot, 'learner.sqlite'),
      TUTOR_PROFILE_FILE: path.join(
        repositoryRoot,
        'profiles',
        'tutors',
        'default.v1.json',
      ),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  context.after(() => child.kill('SIGTERM'));
  await waitForServer(child);
  const coursesResponse = await fetch(`http://127.0.0.1:${port}/api/courses`);
  const coursesBody = await coursesResponse.json();
  assert.equal(coursesBody.courses.length, 2);
  assert.equal(coursesBody.defaultCourseId, listed[1].courseId);
  const classroomRedirect = await fetch(`http://127.0.0.1:${port}/classroom`, { redirect: 'manual' });
  assert.equal(classroomRedirect.status, 302);
  assert.equal(classroomRedirect.headers.get('location'), '/#v04');
  const page = await (await fetch(`http://127.0.0.1:${port}/legacy/index.html`)).text();
  assert.match(page, /id="courseTree"/);
  for (const course of coursesBody.courses) {
    const response = await fetch(
      `http://127.0.0.1:${port}/api/course?courseId=${encodeURIComponent(course.courseId)}`,
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.courseId, course.courseId);
    assert.equal(body.points.length, 1);
    assert.match(body.video, new RegExp(encodeURIComponent(course.courseId)));
  }
  child.kill('SIGTERM');
  await once(child, 'exit');
});
