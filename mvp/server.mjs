import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { tsImport } from 'tsx/esm/api';
import { CourseCatalog } from '../src/course-catalog/catalog.mjs';
import { CourseLibrary } from './course-library/service.mjs';
import { serveLibraryMedia } from './course-library/http.mjs';
import {
  createDoubaoASRProxy,
  transcribeBufferedLiveAudio,
} from './live-asr-provider.mjs';
import {
  createDoubaoRealtimeProxy,
} from './realtime-dialog-provider.mjs';
import { createInSessionService } from './in-session-service.mjs';
import { createPostSessionService } from './post-session-service.mjs';
import { createPreSessionService } from './pre-session-service.mjs';
import { synthesizeRemoteTTS } from './tts-provider.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const publicDir = path.join(here, 'public');
const contractsDir = path.join(root, 'contracts', 'schemas', 'v1');
const courseCatalogSchemaFile = path.join(root, 'contracts', 'course-catalog.schema.json');
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) {
  if (typeof process.loadEnvFile !== 'function') {
    throw new Error('当前 Node.js 不支持自动读取 .env，请升级 Node.js 或在外部设置环境变量');
  }
  process.loadEnvFile(envFile);
}

const resolveLocalPath = (value, fallback) => path.resolve(value || fallback);
const courseOutputRoot = resolveLocalPath(process.env.COURSE_OUTPUT_ROOT, path.join(root, 'output', 'course'));
const courseIndexFile = resolveLocalPath(process.env.COURSE_INDEX_FILE, path.join(courseOutputRoot, 'index.json'));
const learnerDatabaseFile = resolveLocalPath(
  process.env.LEARNER_DB_PATH,
  path.join(root, 'runtime-data', 'learner.sqlite'),
);
const localLearnerId = process.env.LOCAL_LEARNER_ID || 'learner_44444444-4444-4444-8444-444444444401';
const tutorProfileFile = resolveLocalPath(
  process.env.TUTOR_PROFILE_FILE,
  path.join(root, 'profiles', 'tutors', 'primary-math-lower-grades.v1.json'),
);
const port = Number(process.env.PORT || 4173);
const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
const transcribeModel = process.env.OPENAI_TRANSCRIBE_MODEL || 'whisper-1';
const ttsModel = process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts';
const ttsVoice = process.env.OPENAI_TTS_VOICE || 'alloy';
const doubaoASRProxy = createDoubaoASRProxy({
  apiKey: process.env.DOUBAO_ASR_API_KEY,
  url: process.env.DOUBAO_ASR_WS_URL,
  resourceId: process.env.DOUBAO_ASR_RESOURCE_ID,
  model: process.env.DOUBAO_ASR_MODEL,
});
const doubaoRealtimeProxy = createDoubaoRealtimeProxy({
  apiKey: process.env.DOUBAO_REALTIME_API_KEY || process.env.DOUBAO_ASR_API_KEY,
  url: process.env.DOUBAO_REALTIME_WS_URL,
  model: process.env.DOUBAO_REALTIME_MODEL,
  speaker: process.env.DOUBAO_REALTIME_SPEAKER,
  instructions: process.env.DOUBAO_REALTIME_INSTRUCTIONS,
  inputFormat: process.env.DOUBAO_REALTIME_INPUT_FORMAT,
  outputFormat: process.env.DOUBAO_REALTIME_OUTPUT_FORMAT,
});

async function loadTutorProfile() {
  const [profileText, schemaText] = await Promise.all([
    fsp.readFile(tutorProfileFile, 'utf8'),
    fsp.readFile(path.join(contractsDir, 'tutor-profile.schema.json'), 'utf8'),
  ]);
  const profile = JSON.parse(profileText);
  const schema = JSON.parse(schemaText);
  const validate = new Ajv2020({ allErrors: true, strict: true }).compile(schema);
  if (!validate(profile)) {
    const details = (validate.errors || []).map(error => `${error.instancePath || '/'} ${error.message}`).join('; ');
    throw new Error(`Tutor Profile 校验失败：${details}`);
  }
  return profile;
}

const tutorProfile = await loadTutorProfile();
const courseCatalog = fs.existsSync(courseIndexFile) ? await CourseCatalog.open({
  indexPath: courseIndexFile,
  catalogSchemaPath: courseCatalogSchemaFile,
  coursePackageSchemaPath: path.join(contractsDir, 'course-package.schema.json'),
}) : new CourseCatalog(new Map(), new Map());
const defaultCourseId = courseCatalog.defaultCourseId(process.env.COURSE_ID);
const courseLibrary = await CourseLibrary.open({
  root: resolveLocalPath(process.env.COURSE_LIBRARY_ROOT, path.join(root, '../courses')),
  output: resolveLocalPath(process.env.COURSE_LIBRARY_OUTPUT, path.join(root, '../output/course-library')),
  database: resolveLocalPath(process.env.COURSE_LIBRARY_DB, path.join(root, '../runtime-data/course-library.sqlite')),
});
let localDataStore;
let appServicesPromise;

function getAppServices() {
  if (appServicesPromise) return appServicesPromise;
  appServicesPromise = tsImport('../src/app/mvp-runtime.ts', import.meta.url)
    .then(({
      AIHarness,
      LocalDataStore,
      createDefaultModelProviderSet,
      DeterministicEvidenceEngine,
      DeterministicTutorRuntime,
      PostSessionCoordinator,
      PreSessionCoordinator,
      DeterministicSessionPlanner,
    }) => {
      localDataStore = LocalDataStore.open(learnerDatabaseFile);
      if (!localDataStore.readLearner()) {
        localDataStore.initializeLearner({
          schemaVersion: '1.0.0',
          learnerId: localLearnerId,
          revision: 0,
          updatedAt: new Date().toISOString(),
          profile: {
            primaryLanguage: tutorProfile.scope.language,
            accessibilityNeeds: [],
          },
          conceptStates: [],
          observedMisconceptions: [],
          effectiveTeachingApproaches: [],
          interactionPreferences: [],
        });
      }
      const modelProviders = createDefaultModelProviderSet({
        ...(process.env.OPENAI_API_KEY
          ? {
              remote: {
                baseUrl,
                apiKey: process.env.OPENAI_API_KEY,
                modelRef: model,
                fetch,
              },
            }
          : {}),
      });
      const aiHarness = new AIHarness({ providers: modelProviders });
      return {
        preSession: createPreSessionService({
          store: localDataStore,
          coordinator: new PreSessionCoordinator({
            planner: new DeterministicSessionPlanner(),
            aiHarness,
          }),
          courseCatalog,
          tutorProfile,
        }),
        inSession: createInSessionService({
          store: localDataStore,
          runtime: new DeterministicTutorRuntime(),
          aiHarness,
          courseCatalog,
          tutorProfile,
        }),
        postSession: createPostSessionService({
          store: localDataStore,
          runtime: new DeterministicTutorRuntime(),
          aiHarness,
          evidenceEngine: new DeterministicEvidenceEngine(),
          coordinator: new PostSessionCoordinator(),
          courseCatalog,
          tutorProfile,
        }),
      };
    })
    .catch((error) => {
      localDataStore?.close();
      localDataStore = undefined;
      appServicesPromise = undefined;
      throw error;
    });
  return appServicesPromise;
}

async function getPreSessionService() {
  return (await getAppServices()).preSession;
}

async function getInSessionService() {
  return (await getAppServices()).inSession;
}

async function getPostSessionService() {
  return (await getAppServices()).postSession;
}

const send = (res, status, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

async function jsonBody(req, maxBytes = 1024 * 1024) {
  let data = '';
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > maxBytes) {
      const error = new Error('请求正文超过大小限制');
      error.statusCode = 413;
      throw error;
    }
    data += chunk;
  }
  return JSON.parse(data || '{}');
}

const formatMs = (value) => {
  const seconds = Math.floor(Number(value || 0) / 1000);
  return [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60]
    .map(item => String(item).padStart(2, '0'))
    .join(':');
};

async function courseData(courseId) {
  const coursePackage = courseCatalog.loadCourse(courseId);
  const lesson = coursePackage.lessons.find(item => item.lessonId === courseCatalog.listCourses().find(item => item.courseId === courseId)?.lessonId);
  if (!lesson) throw new Error(`Course ${courseId} has no selected lesson`);
  const [legacyKnowledge, transcript, handout] = await Promise.all([
    courseCatalog.readBoundJson(courseId, 'knowledge', { required: false }),
    courseCatalog.readBoundJson(courseId, 'transcript', { required: false }),
    courseCatalog.readBoundJson(courseId, 'handout', { required: false }),
  ]);
  const concepts = new Map(coursePackage.concepts.map(item => [item.conceptId, item]));
  const segments = new Map();
  for (const segment of coursePackage.mediaSegments) {
    for (const conceptId of segment.conceptIds) {
      if (!segments.has(conceptId)) segments.set(conceptId, segment);
    }
  }
  const legacyPoints = legacyKnowledge?.knowledge_points || [];
  const points = lesson.conceptIds.map((conceptId, index) => {
    const concept = concepts.get(conceptId);
    const segment = segments.get(conceptId);
    const legacy = legacyPoints[index] || {};
    return {
      id: conceptId,
      conceptId,
      mediaSegmentId: segment?.mediaSegmentId,
      title: concept?.title || legacy.title || 'Course concept',
      learning_goal: concept?.learningObjectives?.[0] || legacy.learning_goal || '',
      video_start: formatMs(segment?.startMs),
      video_end: formatMs(segment?.endMs),
      required_pause: Boolean(legacy.required_pause),
      intervention_prompt: legacy.intervention_prompt || '',
      explanation_primary: legacy.explanation_primary || '',
      explanation_alternative: legacy.explanation_alternative || '',
      common_mistakes: Array.isArray(legacy.common_mistakes) ? legacy.common_mistakes : [],
      micro_practice: Array.isArray(legacy.micro_practice) ? legacy.micro_practice : [],
      mastery_rule: legacy.mastery_rule || '',
    };
  });
  return {
    courseId,
    lessonId: lesson.lessonId,
    title: coursePackage.course.title,
    video: `/media/video?courseId=${encodeURIComponent(courseId)}`,
    points,
    transcript: transcript?.segments || [],
    handout: handout || [],
    coursePackage,
  };
}

async function serveVideo(req, res, courseId) {
  const coursePackage = courseCatalog.loadCourse(courseId);
  const videoMaterial = coursePackage.materials.find(item => item.kind === 'video');
  if (!videoMaterial) return send(res, 404, { error: '没有找到课程视频绑定' });
  const file = courseCatalog.resolveBinding(courseId, videoMaterial.mediaRef);
  if (!fs.existsSync(file)) return send(res, 404, { error: '课程视频绑定的本地文件不存在' });
  const stat = await fsp.stat(file);
  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': stat.size, 'Accept-Ranges': 'bytes' });
    return fs.createReadStream(file).pipe(res);
  }
  const [startText, endText] = range.replace('bytes=', '').split('-');
  const start = Number(startText) || 0;
  const end = endText ? Number(endText) : stat.size - 1;
  const safeEnd = Math.min(end, stat.size - 1);
  res.writeHead(206, {
    'Content-Range': `bytes ${start}-${safeEnd}/${stat.size}`,
    'Accept-Ranges': 'bytes', 'Content-Length': safeEnd - start + 1, 'Content-Type': 'video/mp4',
  });
  fs.createReadStream(file, { start, end: safeEnd }).pipe(res);
}

async function serveStatic(req, res) {
  const pathname = decodeURIComponent(new URL(req.url, `http://${req.headers.host}`).pathname);
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(publicDir, relative);
  if (!file.startsWith(publicDir)) return send(res, 403, { error: 'forbidden' });
  try {
    const data = await fsp.readFile(file);
    const ext = path.extname(file).toLowerCase();
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
    res.end(data);
  } catch { send(res, 404, { error: 'not found' }); }
}

const server = http.createServer(async (req, res) => {
  try {
    const requestUrl = new URL(req.url, `http://${req.headers.host}`);
    const requestedCourseId = requestUrl.searchParams.get('courseId') || defaultCourseId;
    if (requestUrl.pathname === '/api/library' && req.method === 'GET') {
      return send(res, 200, await courseLibrary.scan());
    }
    if (requestUrl.pathname === '/api/library/analyze' && req.method === 'POST') {
      return send(res, 202, await courseLibrary.enqueue(await jsonBody(req, 4096)));
    }
    if (requestUrl.pathname === '/api/library/cancel' && req.method === 'POST') {
      return send(res, 200, courseLibrary.cancel(await jsonBody(req, 4096)));
    }
    if (requestUrl.pathname === '/api/library/preview' && req.method === 'GET') {
      return send(res, 200, await courseLibrary.preview(requestUrl.searchParams.get('id')));
    }
    if (requestUrl.pathname === '/media/library' && ['GET', 'HEAD'].includes(req.method)) {
      return await serveLibraryMedia(req, res, await courseLibrary.media(requestUrl.searchParams.get('id')));
    }
    if (requestUrl.pathname === '/api/courses') {
      return send(res, 200, { courses: courseCatalog.listCourses(), defaultCourseId });
    }
    if (requestUrl.pathname === '/api/speech/capabilities') {
      return send(res, 200, {
        remoteBuffered: Boolean(process.env.OPENAI_API_KEY),
        remoteStreaming: Boolean(process.env.DOUBAO_ASR_API_KEY),
        voiceInteractionMode: process.env.VOICE_INTERACTION_MODE || 'asr_llm_browser_tts',
        realtimeDialog: Boolean(process.env.DOUBAO_REALTIME_API_KEY || process.env.DOUBAO_ASR_API_KEY),
        // 暂时停用远程 TTS，语音输出直接使用浏览器 SpeechSynthesis。
        remoteTTS: false,
        highWeightEvidenceEnabled: false,
      });
    }
    if (requestUrl.pathname === '/api/pre-session/prepare' && req.method === 'POST') {
      const body = await jsonBody(req, 16 * 1024);
      const courseId = typeof body.courseId === 'string' && body.courseId
        ? body.courseId
        : requestedCourseId;
      const controller = new AbortController();
      const abortPreparation = () => controller.abort();
      req.once('aborted', abortPreparation);
      res.once('close', abortPreparation);
      try {
        const preSessionService = await getPreSessionService();
        return send(
          res,
          200,
          await preSessionService.prepare(courseId, { signal: controller.signal }),
        );
      } finally {
        req.off('aborted', abortPreparation);
        res.off('close', abortPreparation);
      }
    }
    if (requestUrl.pathname === '/api/pre-session/respond' && req.method === 'POST') {
      const body = await jsonBody(req, 16 * 1024);
      const preSessionService = await getPreSessionService();
      return send(res, 200, preSessionService.respond(body));
    }
    if (requestUrl.pathname === '/api/pre-session/start' && req.method === 'POST') {
      const body = await jsonBody(req, 4 * 1024);
      const preSessionService = await getPreSessionService();
      return send(res, 200, preSessionService.start(body));
    }
    if (requestUrl.pathname === '/api/in-session/restore') {
      const inSessionService = await getInSessionService();
      return send(res, 200, inSessionService.restore(requestedCourseId));
    }
    if (requestUrl.pathname.startsWith('/api/in-session/') && req.method === 'POST') {
      const operation = requestUrl.pathname.slice('/api/in-session/'.length);
      const body = await jsonBody(req, 32 * 1024);
      const inSessionService = await getInSessionService();
      if (operation === 'progress') return send(res, 200, inSessionService.progress(body));
      if (operation === 'listen') return send(res, 200, inSessionService.listen(body));
      if (operation === 'dialogue') return send(res, 200, inSessionService.dialogue(body));
      if (operation === 'intervene') return send(res, 200, inSessionService.intervene(body));
      if (operation === 'hint') return send(res, 200, inSessionService.hint(body));
      if (operation === 'respond') return send(res, 200, inSessionService.respond(body));
      if (operation === 'review') return send(res, 200, inSessionService.review(body));
      if (operation === 'resume') return send(res, 200, inSessionService.resume(body));
      if (operation === 'input' || operation === 'question' || operation === 'practice') {
        const controller = new AbortController();
        const abortTask = () => controller.abort();
        req.once('aborted', abortTask);
        res.once('close', abortTask);
        try {
          if (operation !== 'practice' && req.headers.accept?.includes('text/event-stream')) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
            res.flushHeaders();
            const emit = message => { if (!res.destroyed) res.write(`data: ${JSON.stringify(message)}\n\n`); };
            try {
              const value = await inSessionService.input(body, {
                signal: controller.signal,
                onTextDelta: text => emit({ type: 'delta', text }),
                onStreamReset: () => emit({ type: 'reset' }),
              });
              emit({ type: 'complete', state: value });
            } catch (error) {
              if (!controller.signal.aborted) emit({ type: 'error', message: error.message });
            }
            return res.end();
          }
          const value = operation !== 'practice'
            ? await inSessionService.input(body, { signal: controller.signal })
            : await inSessionService.practice(body, { signal: controller.signal });
          return send(res, 200, value);
        } finally {
          req.off('aborted', abortTask);
          res.off('close', abortTask);
        }
      }
      return send(res, 404, { error: '课中操作不存在' });
    }
    if (requestUrl.pathname === '/api/post-session/restore') {
      const postSessionService = await getPostSessionService();
      return send(res, 200, postSessionService.restore(requestedCourseId));
    }
    if (requestUrl.pathname.startsWith('/api/post-session/') && req.method === 'POST') {
      const operation = requestUrl.pathname.slice('/api/post-session/'.length);
      const body = await jsonBody(req, 32 * 1024);
      const postSessionService = await getPostSessionService();
      if (operation === 'start') return send(res, 200, postSessionService.start(body));
      if (operation === 'hint') return send(res, 200, postSessionService.hint(body));
      if (operation === 'next') return send(res, 200, postSessionService.next(body));
      if (operation === 'respond' || operation === 'finish') {
        const controller = new AbortController();
        const abortTask = () => controller.abort();
        req.once('aborted', abortTask);
        res.once('close', abortTask);
        try {
          const value = operation === 'respond'
            ? await postSessionService.respond(body, { signal: controller.signal })
            : await postSessionService.finish(body, { signal: controller.signal });
          return send(res, 200, value);
        } finally {
          req.off('aborted', abortTask);
          res.off('close', abortTask);
        }
      }
      return send(res, 404, { error: '课后操作不存在' });
    }
    if (requestUrl.pathname === '/api/course') return send(res, 200, await courseData(requestedCourseId));
    if (requestUrl.pathname === '/media/video') return serveVideo(req, res, requestedCourseId);
    if (requestUrl.pathname === '/api/transcribe' && req.method === 'POST') {
      return send(res, 200, await transcribeBufferedLiveAudio(req, {
        apiKey: process.env.OPENAI_API_KEY,
        baseUrl,
        model: transcribeModel,
        language: 'zh',
        fetchImpl: fetch,
      }));
    }
    if (requestUrl.pathname === '/api/speak' && req.method === 'POST') {
      const body = await jsonBody(req, 32 * 1024);
      const controller = new AbortController();
      const abortProvider = () => controller.abort();
      req.once('aborted', abortProvider);
      res.once('close', abortProvider);
      try {
        const speech = await synthesizeRemoteTTS(body, {
          apiKey: process.env.OPENAI_API_KEY,
          baseUrl,
          model: ttsModel,
          voice: ttsVoice,
          fetchImpl: fetch,
          signal: controller.signal,
        });
        res.writeHead(200, {
          'Content-Type': speech.contentType,
          'Content-Length': speech.bytes.byteLength,
          'Cache-Control': 'no-store',
          'X-TTS-Provider': speech.provider.kind,
        });
        return res.end(speech.bytes);
      } finally {
        req.off('aborted', abortProvider);
        res.off('close', abortProvider);
      }
    }
    return serveStatic(req, res);
  } catch (error) {
    console.error(error);
    send(res, Number(error.statusCode) || 500, { error: error.message || 'server error' });
  }
});

server.on('upgrade', (req, socket, head) => {
  const pathname = new URL(req.url || '/', `http://${req.headers.host}`).pathname;
  if (pathname !== '/api/transcribe/stream') {
    if (pathname === '/api/realtime/dialogue') {
      doubaoRealtimeProxy.handleUpgrade(req, socket, head, client => {
        doubaoRealtimeProxy.emit('connection', client, req);
      });
      return;
    }
    socket.destroy();
    return;
  }
  doubaoASRProxy.handleUpgrade(req, socket, head, client => {
    doubaoASRProxy.emit('connection', client, req);
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`学习MVP已启动：http://127.0.0.1:${port}`);
  console.log(`Tutor Profile：${tutorProfile.title} (${tutorProfile.profileVersion})`);
  console.log(`课程目录：${courseCatalog.listCourses().length} 门；默认课程：${defaultCourseId}`);
  console.log(process.env.OPENAI_API_KEY ? `AI模式：OpenAI (${model})` : 'AI模式：演示模式（设置 OPENAI_API_KEY 后启用真实AI）');
});

server.on('close', () => localDataStore?.close());
