import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  compileCompanionAlignmentPack, createCameraMediaSource, createScreenCaptureMediaSource,
  createVisualContextBuffer, createWebPlayerMediaSource, formatAlignmentInstructions,
} from '@education-software/ai-core';
import type { CoursePackage, LearnerModel, SessionPlan, TutorProfile } from '@education-software/contracts';
import { COMPANION_SCENE_PRESETS, DEFAULT_INPUT_CAPABILITIES } from '@education-software/contracts/companion';
import { explainLiveScene } from '../../mvp/live-companion.js';
import { LocalDataStore } from '../../src/local-data/index.js';
import { DeterministicSessionPlanner } from '../../src/session-planner/index.js';

const workspace = path.resolve(import.meta.dirname, '../..');
const profileFile = path.join(workspace, 'profiles/tutors/default.v1.json');

test('V2 browser modules parse as ES modules', async () => {
  const dir = path.join(workspace, 'mvp/public/v2');
  const modules = (await readdir(dir)).filter(file => file.endsWith('.js'));
  assert.ok(modules.includes('app.js'));
  for (const file of modules) {
    const input = await readFile(path.join(dir, file));
    execFileSync(process.execPath, ['--input-type=module', '--check'], { input });
  }
});

const coursePackage: CoursePackage = JSON.parse(
  await readFile(path.join(workspace, 'tests/fixtures/generality/workplace-english.course-package.v1.json'), 'utf8'),
);
const tutorProfile: TutorProfile = JSON.parse(await readFile(profileFile, 'utf8'));
const { courseId, title } = coursePackage.course;
const [lesson] = coursePackage.lessons;
const [segment] = coursePackage.mediaSegments;
const [concept] = coursePackage.concepts;
const [material] = coursePackage.materials;
const question = 'How could you clarify this deadline politely?';
segment.questionCue = {
  atMs: 8000, question, reason: 'The example has finished.',
  evidenceStartMs: 5000, evidenceEndMs: 8000, quote: 'Please send it by Friday.',
  assessmentBasis: { revision: 'fixture-v1', criteria: 'Ask for the exact time politely.', sourceRefs: concept.sourceRefs },
};

const learnerModel: LearnerModel = {
  schemaVersion: '1.0.0',
  learnerId: 'learner_99999999-9999-4999-8999-999999999901',
  revision: 1,
  updatedAt: coursePackage.generatedAt,
  profile: { primaryLanguage: 'zh-CN', accessibilityNeeds: ['短句'] },
  conceptStates: [{ conceptId: concept.conceptId, status: 'unstable', confidence: 0.4, evidenceIds: [] }],
  observedMisconceptions: [],
  effectiveTeachingApproaches: [{ value: '比较两种表达', evidenceIds: ['evidence_99999999-9999-4999-8999-999999999902'] }],
  interactionPreferences: [],
};
const input = {
  learnerModel, tutorProfile, coursePackage, scenePreset: 'watch_lesson', inputKind: 'web_player',
  proactiveSpeaking: 'off', parentNote: '  多给一点思考时间。  ',
} as const;

async function plan(): Promise<SessionPlan> {
  const result = await new DeterministicSessionPlanner().createPlan({
    learnerModel, tutorProfile, coursePackage, lessonId: lesson.lessonId, plannerPolicyVersion: 'fixture-v1',
  });
  assert.equal(result.ok, true);
  return result.value;
}

test('alignment attaches a prepared lesson only in planned mode and carries evidence-backed approaches', async () => {
  const sessionPlan = await plan();
  const planned = compileCompanionAlignmentPack({ ...input, sessionPlan, mode: 'planned' });
  assert.equal(planned.sessionId, sessionPlan.sessionId);
  assert.deepEqual(planned.lessonContext, {
    courseId, lessonId: lesson.lessonId, title: lesson.title, objectives: concept.learningObjectives,
    keyPointsSummary: concept.title, preparedQuestionIds: [segment.mediaSegmentId],
  });
  assert.deepEqual(planned.learnerBrief.weakConcepts, [
    { conceptId: concept.conceptId, title: concept.title, note: '理解还不稳定' },
  ]);
  assert.deepEqual(planned.learnerBrief.effectiveApproaches, ['比较两种表达']);
  assert.deepEqual(planned.inputCapabilities, DEFAULT_INPUT_CAPABILITIES.web_player);
  assert.equal(planned.parentNote, '多给一点思考时间。');

  const adhoc = compileCompanionAlignmentPack({
    ...input, sessionPlan, mode: 'adhoc', inputKind: 'camera', scenePreset: 'homework_coach', parentNote: '  ',
  });
  assert.notEqual(adhoc.sessionId, sessionPlan.sessionId);
  assert.equal(adhoc.lessonContext, undefined);
  assert.equal(adhoc.parentNote, undefined);
  assert.deepEqual(adhoc.inputCapabilities, DEFAULT_INPUT_CAPABILITIES.camera);
});

test('Chinese instructions include policy, scene, history and planned context', async () => {
  const planned = compileCompanionAlignmentPack({ ...input, mode: 'planned', sessionPlan: await plan() });
  const instructions = formatAlignmentInstructions(planned);
  for (const phrase of [
    '陪看网课', '比较两种表达', '短句', '多给一点思考时间。', lesson.title,
    '只在学习者提问', '最终答案', tutorProfile.hintLadder[0].strategy,
  ]) assert.ok(instructions.includes(phrase), phrase);

  const adhoc = compileCompanionAlignmentPack({ ...input, mode: 'adhoc', scenePreset: 'free_explore', proactiveSpeaking: 'gentle' });
  const informal = formatAlignmentInstructions(adhoc);
  assert.match(informal, /自由探索/);
  assert.match(informal, /自然停顿/);
  assert.doesNotMatch(informal, /备课伴学|本课重点/);
});

test('browser sources expose capabilities and adapt video frames and playback events', async context => {
  const expectedFrame = new Blob(['synthetic-frame'], { type: 'image/jpeg' });
  const drawImage = context.mock.fn();
  const canvas = {
    width: 0, height: 0, getContext: () => ({ drawImage }),
    toBlob(callback: BlobCallback, type: string) {
      assert.equal(type, 'image/jpeg');
      callback(expectedFrame);
    },
  };
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => canvas } });
  context.after(() => {
    if (oldDocument) Object.defineProperty(globalThis, 'document', oldDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const video = Object.assign(new EventTarget(), {
    currentTime: 0, readyState: 0, videoWidth: 1920, videoHeight: 1080, playsInline: false,
    play: context.mock.fn(async () => {}), pause: context.mock.fn(),
  });
  const web = createWebPlayerMediaSource(video as unknown as HTMLVideoElement, { maxDimension: 640 });
  const screen = createScreenCaptureMediaSource({ includeAudio: true });
  const camera = createCameraMediaSource({ includeAudio: true });
  assert.deepEqual(web.capabilities, DEFAULT_INPUT_CAPABILITIES.web_player);
  assert.deepEqual(screen.capabilities, DEFAULT_INPUT_CAPABILITIES.screen_capture);
  assert.equal(createScreenCaptureMediaSource().capabilities.hasSystemAudio, false);
  assert.deepEqual(camera.capabilities, DEFAULT_INPUT_CAPABILITIES.camera);
  assert.equal(screen.playback, undefined);
  assert.equal(camera.getVideoStream(), null);
  assert.equal(web.getVideoStream(), null);
  assert.equal(await web.captureFrame(), null);
  await web.start();
  assert.equal(video.playsInline, true);
  video.readyState = 2;
  assert.equal(await web.captureFrame(), expectedFrame);
  assert.deepEqual(drawImage.mock.calls[0].arguments, [video, 0, 0, 640, 360]);

  const onUpdate = context.mock.fn((_positionMs: number) => {});
  const onEnded = context.mock.fn();
  const removeUpdate = web.playback.onTimeUpdate(onUpdate);
  const removeEnded = web.playback.onEnded(onEnded);
  web.playback.seek(8250);
  assert.equal(video.currentTime, 8.25);
  assert.equal(web.playback.getCurrentTimeMs(), 8250);
  const dispatchPlaybackEvents = () => {
    video.dispatchEvent(new Event('timeupdate'));
    video.dispatchEvent(new Event('ended'));
  };
  dispatchPlaybackEvents();
  removeUpdate();
  removeEnded();
  dispatchPlaybackEvents();
  assert.deepEqual(onUpdate.mock.calls.map(call => call.arguments), [[8250]]);
  assert.equal(onEnded.mock.callCount(), 1);
  await web.playback.play();
  web.playback.pause();
  web.stop();
  assert.equal(video.play.mock.callCount(), 1);
  assert.equal(video.pause.mock.callCount(), 2);
});

test('visual buffer samples every three seconds and retains the latest three frames', async context => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  let captured = 0;
  const captureFrame = context.mock.fn(async () => new Blob([String(++captured)]));
  const buffer = createVisualContextBuffer({ captureFrame });
  buffer.start();
  buffer.start();
  await Promise.resolve();
  assert.equal(captureFrame.mock.callCount(), 1);
  context.mock.timers.tick(2999);
  assert.equal(captureFrame.mock.callCount(), 1);
  for (const elapsed of [2, 3000, 3000, 3000]) {
    context.mock.timers.tick(elapsed);
    await Promise.resolve();
  }
  assert.deepEqual(await Promise.all(buffer.getRecentFrames().map(frame => frame.text())), ['3', '4', '5']);
  buffer.stop();
  context.mock.timers.tick(3000);
  assert.equal(captureFrame.mock.callCount(), 5);
  buffer.clear();
  assert.deepEqual(buffer.getRecentFrames(), []);
});

test('live explanation passes the alignment into the provider system prompt', async () => {
  const alignmentInstructions = '陪看网课。先给学习者思考时间。';
  const fetchImpl: typeof fetch = async (_url, init) => {
    const { messages } = JSON.parse(String(init?.body));
    assert.equal(messages[0].role, 'system');
    assert.match(messages[0].content, /网页播放器/);
    assert.ok(messages[0].content.endsWith(alignmentInstructions));
    return Response.json({ choices: [{ message: { content: '我们可以先找出重点。' } }] });
  };
  const reply = await explainLiveScene({ mode: 'web_player', question, alignmentInstructions }, {
    apiKey: 'synthetic-key', baseUrl: 'http://unused.local', model: 'fixture', fetchImpl,
  });
  assert.equal(reply.mode, 'live');
  assert.equal(reply.reply, '我们可以先找出重点。');
});

test('live explanation sends the newest three frames in order and includes the lesson excerpt', async () => {
  const images = ['old', 'previous', 'recent', 'current'].map(text =>
    `data:image/jpeg;base64,${Buffer.from(text).toString('base64')}`);
  const lessonExcerpt = 'Please send it by Friday. Could you confirm the time?';
  const fetchImpl: typeof fetch = async (_url, init) => {
    const { messages } = JSON.parse(String(init?.body));
    const [text, ...frames] = messages.at(-1).content;
    assert.ok(text.text.includes(lessonExcerpt));
    assert.ok(text.text.includes(question));
    assert.deepEqual(frames, images.slice(-3).map(url => ({ type: 'image_url', image_url: { url } })));
    return Response.json({ choices: [{ message: { content: 'Ask what time on Friday.' } }] });
  };
  const reply = await explainLiveScene({ mode: 'web_player', question, imageDataUrls: images, lessonExcerpt }, {
    apiKey: 'synthetic-key', baseUrl: 'http://unused.local', model: 'fixture', fetchImpl,
  });
  assert.equal(reply.frameCaptured, true);
  assert.equal(reply.frameBytes, 21);
});

async function writeCatalogFixture(directory: string) {
  const indexFile = path.join(directory, 'index.json');
  await Promise.all([
    writeFile(path.join(directory, 'video.mp4'), 'synthetic-video'),
    writeFile(path.join(directory, 'course.json'), JSON.stringify(coursePackage)),
    writeFile(indexFile, JSON.stringify({
      schemaVersion: '1.0.0', generatedAt: coursePackage.generatedAt,
      courses: [{
        courseId, title, lessonId: lesson.lessonId, packagePath: 'course.json',
        bindings: [
          { ref: material.mediaRef, kind: 'video', path: 'video.mp4' },
          { ref: material.source.ref, kind: 'source_material', path: 'video.mp4' },
        ],
      }],
    })),
  ]);
  return indexFile;
}

async function startServer(context: TestContext, directory: string, options: {
  program?: string;
  env?: NodeJS.ProcessEnv;
} = {}) {
  const args = options.program ? ['--input-type=module', '--eval', options.program] : ['dist/mvp/server.js'];
  const child = spawn(process.execPath, args, {
    cwd: workspace,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, PORT: '0', OPENAI_API_KEY: '', DOUBAO_ASR_API_KEY: '', COURSE_LIBRARY_MODE: 'mock',
      OPENAI_REALTIME_MODEL: '', DOUBAO_REALTIME_API_KEY: '', COMPANION_REALTIME_PROVIDER: '',
      TUTOR_PROFILE_FILE: profileFile,
      COURSE_INDEX_FILE: path.join(directory, 'index.json'), COURSE_LIBRARY_ROOT: directory,
      COURSE_LIBRARY_OUTPUT: path.join(directory, 'output'),
      COURSE_LIBRARY_DB: path.join(directory, 'library.sqlite'), LEARNER_DB_PATH: path.join(directory, 'learner.sqlite'),
      ...options.env,
    },
  });
  const closed = once(child, 'close');
  const stop = async () => { child.kill(); await closed; };
  context.after(stop);
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  const deadline = Date.now() + 60_000;
  const originPattern = /http:\/\/127\.0\.0\.1:\d+/;
  while (!originPattern.test(logs) && child.exitCode === null && Date.now() < deadline) await delay(30);
  const origin = logs.match(originPattern)?.[0];
  assert.ok(origin, logs);

  async function call(route: string, body?: unknown, status = 200) {
    const response = await fetch(origin + route, {
      signal: AbortSignal.timeout(4000),
      ...(body === undefined ? {} : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }),
    });
    assert.equal(response.status, status, route);
    return response;
  }
  return { call, stop };
}

test('compiled server serves the workbench and preserves wrap-ups and mastery across a restart', async context => {
  const directory = await mkdtemp(path.join(tmpdir(), 'companion-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await writeCatalogFixture(directory);
  const localStore = LocalDataStore.open(path.join(directory, 'learner.sqlite'));
  localStore.initializeLearner(learnerModel);
  localStore.close();
  const { call, stop } = await startServer(context, directory);
  const assets = [
    ['/companion', 'text/html', /V3\.1/], ['/legacy/companion.html', 'text/html', /\/companion\.js/],
    ['/companion.css', 'text/css', /\.blackboard/], ['/companion.js', 'text/javascript', /api\/companion\/align/],
    ['/browser-media-sources.js', 'text/javascript', /from "\/companion-contract\.js"/],
    ['/visual-buffer.js', 'text/javascript', /createVisualContextBuffer/],
    ['/companion-contract.js', 'text/javascript', /DEFAULT_INPUT_CAPABILITIES/],
    ['/', 'text/html', /id="app"/], ['/parent', 'text/html', /\/v2\/app.js/],
    ['/classroom', 'text/html', /\/v2\/styles.css/],
  ] as const;
  for (const [url, mime, content] of assets) {
    const response = await call(url);
    assert.ok(response.headers.get('content-type')?.startsWith(mime), url);
    assert.match(await response.text(), content, url);
  }

  const bootstrap = await (await call('/api/companion/bootstrap')).json();
  assert.deepEqual(bootstrap.inputSources, DEFAULT_INPUT_CAPABILITIES);
  assert.deepEqual(bootstrap.scenePresets, COMPANION_SCENE_PRESETS);
  assert.equal(bootstrap.engines.realtime_multimodal.readiness, 'coming_soon');
  assert.equal(bootstrap.engines.structured_harness.readiness, 'experimental');
  assert.equal(bootstrap.tutorProfile.title, tutorProfile.title);
  assert.equal(bootstrap.learnerBrief.weakConcepts[0].title, concept.title);
  assert.deepEqual(bootstrap.learnerBrief.effectiveApproaches, ['比较两种表达']);
  assert.deepEqual(bootstrap.speech, {
    remoteTTS: false, remoteStreamingASR: false, remoteBufferedASR: false, browserFallback: true,
  });
  assert.deepEqual(bootstrap.stageSlots, []);
  assert.equal(bootstrap.courses[0].preparedQuestionCount, 1);
  assert.equal(await (await call(bootstrap.courses[0].videoUrl)).text(), 'synthetic-video');

  const config = { inputKind: 'web_player', mode: 'planned', scenePreset: 'watch_lesson', courseId };
  const { alignment, instructions, preparedQuestions, interactionPolicy } = await (await call('/api/companion/align', config)).json();
  assert.equal(interactionPolicy.midVideoCheckpoints[0].checkpointId, segment.mediaSegmentId);
  assert.equal(interactionPolicy.midVideoCheckpoints[0].prompt, question);
  assert.equal(interactionPolicy.postWatchWrapUp, false);
  assert.equal(interactionPolicy.prewarmPolicy, 'none');
  assert.deepEqual(alignment.lessonContext.preparedQuestionIds, [segment.mediaSegmentId]);
  assert.ok(instructions.includes(lesson.title));
  assert.deepEqual(preparedQuestions.map(({ atMs, endMs, card }: { atMs: number; endMs: number; card: { body: string } }) =>
    [atMs, endMs, card.body]), [[8000, 18000, question]]);
  await call('/api/companion/align', { ...config, courseId: 'missing' }, 404);
  await call('/api/companion/align', { ...config, inputKind: 'toString' }, 400);
  const adhoc = await (await call('/api/companion/align', {
    ...config, inputKind: 'camera', mode: 'adhoc', scenePreset: 'homework_coach',
  })).json();
  assert.equal(adhoc.alignment.lessonContext, undefined);
  assert.equal(adhoc.interactionPolicy.readingPatienceMs, 1000);
  assert.deepEqual(adhoc.preparedQuestions, []);

  const durationMs = 43_000;
  const questionId = segment.mediaSegmentId;
  const wrapUpBody = {
    sessionId: alignment.sessionId, alignment, durationMs,
    turns: [
      { role: 'learner', text: '这个表达怎么用？' },
      { role: 'tutor', text: '可以先礼貌确认。' },
      { role: 'director', text: question, questionId, event: 'presented' },
      { role: 'director', text: question, questionId, event: 'hint' },
      { role: 'director', text: 'Ask for the exact time.', questionId, event: 'attempt' },
      { role: 'director', text: question, questionId, event: 'skipped' },
      { role: 'learner', text: '这里为什么用这个词？' },
      { role: 'tutor', text: '已收到问题。', demo: true },
    ],
  };
  const result = await (await call('/api/companion/wrap-up', wrapUpBody)).json();
  assert.equal(result.sessionId, alignment.sessionId);
  assert.equal(result.durationMs, durationMs);
  assert.match(result.summaryForParent, /备课伴学/);
  assert.deepEqual(result.discussedTopics, ['这个表达怎么用？']);
  assert.deepEqual(result.unresolvedQuestions, ['这里为什么用这个词？', question]);
  assert.match(result.proposedObservations[0], /提示 1 次，跳过 1 道/);
  assert.match(result.proposedObservations[1], /实时对话记录到 1 次作答/);
  assert.deepEqual(result.candidateEvidenceIds, []);
  const unplanned = await (await call('/api/companion/wrap-up', {
    sessionId: adhoc.alignment.sessionId, alignment: adhoc.alignment, title: '一起看手工教程', durationMs, turns: [],
  })).json();
  assert.match(unplanned.summaryForParent, /随心伴学/);
  assert.deepEqual(unplanned.proposedObservations, []);
  await call('/api/companion/wrap-up', { ...wrapUpBody, durationMs: -1 }, 400);
  await call('/api/companion/wrap-up', wrapUpBody);
  const readHistory = async (get = call) => (await get('/api/companion/history')).json();
  const archive = await readHistory();
  assert.deepEqual(archive.conceptStates, [{ ...learnerModel.conceptStates[0], title: concept.title }]);
  assert.deepEqual(archive.effectiveApproaches, ['比较两种表达']);
  assert.deepEqual(archive.records.map((record: { sessionId: string }) => record.sessionId),
    [adhoc.alignment.sessionId, alignment.sessionId]);
  assert.equal(archive.records[0].title, '一起看手工教程');
  const { candidateEvidenceIds: _, ...savedSummary } = result;
  assert.ok(Number.isFinite(Date.parse(archive.records[1].createdAt)));
  assert.deepEqual(archive.records[1], {
    ...savedSummary, createdAt: archive.records[1].createdAt, title: lesson.title, mode: 'planned', inputKind: 'web_player',
  });
  await stop();
  const restarted = await startServer(context, directory);
  assert.deepEqual(await readHistory(restarted.call), archive);
});

test('real library processing publishes into the running catalog and aligns with the new transcript', async context => {
  const directory = await mkdtemp(path.join(tmpdir(), 'companion-library-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await writeCatalogFixture(directory);
  const series = path.join(directory, 'Synthetic Series');
  await mkdir(series);
  await Promise.all([
    writeFile(path.join(series, 'Lesson A.mp4'), 'synthetic-recording'),
    writeFile(path.join(series, 'Lesson A.txt'), 'synthetic handout'),
    writeFile(path.join(series, 'Lesson B.mp4'), 'unselected-recording'),
  ]);
  const segments = [{ start: 0, end: 12, text: 'A synthetic course transcript.' }];
  const { call } = await startServer(context, directory, {
    env: { OPENAI_API_KEY: 'synthetic-key' },
    program: `
      import assert from 'node:assert/strict';
      import { readFile } from 'node:fs/promises';
      import { startServer } from './dist/mvp/server.js';
      import { processCloudCourses } from './dist/src/course-processing/cloud-pipeline.js';
      await startServer({
        processCourses: options => processCloudCourses({
          ...options,
          transcribe: async input => {
            assert.equal(await readFile(input, 'utf8'), 'synthetic-recording');
            return { segments: ${JSON.stringify(segments)} };
          },
          fetch: async (_url, init) => {
            assert.match(init.body, /synthetic handout/);
            return Response.json({ choices: [{ message: { content: JSON.stringify({
              summary: 'Summary', pages: [{ page: 1, text: 'synthetic handout' }],
            }) } }] });
          },
        }),
      });
    `,
  });
  const bootstrap = async () => (await call('/api/companion/bootstrap')).json();
  const before = await bootstrap();
  assert.deepEqual(before.courses.map((item: { courseId: string }) => item.courseId), [courseId]);
  assert.deepEqual(before.speech, {
    remoteTTS: true, remoteStreamingASR: false, remoteBufferedASR: true, browserFallback: true,
  });
  const findVideo = async () => {
    const { mode, series } = await (await call('/api/library')).json();
    assert.equal(mode, 'mock');
    return series.find((item: { name: string }) => item.name === 'Synthetic Series').videos[0];
  };
  let video = await findVideo();
  const waitForVideo = async (status: string) => {
    const deadline = Date.now() + 6000;
    while (video.status !== status && Date.now() < deadline) {
      await delay(50);
      video = await findVideo();
      assert.notEqual(video.status, 'failed', video.job?.error);
    }
    assert.equal(video.status, status);
  };
  await waitForVideo('new');
  await call('/api/library/analyze', { videoId: video.id, mode: 'real' }, 202);
  await waitForVideo('ready');
  const { courses } = await bootstrap();
  const published = courses.find((item: { courseId: string }) => item.courseId === video.courseId);
  assert.equal(courses.length, 2);
  assert.equal(published.title, 'Lesson A');
  assert.equal(await (await call(published.videoUrl)).text(), 'synthetic-recording');
  const params = new URLSearchParams({ inputKind: 'web_player', mode: 'planned', courseId: video.courseId });
  const aligned = await (await call(`/api/companion/align?${params}`)).json();
  assert.deepEqual(aligned.transcript, segments);
  const course = await (await call(`/api/course?courseId=${video.courseId}`)).json();
  assert.deepEqual(course.handout, [{ page: 1, text: 'synthetic handout' }]);
});
