import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { tsImport } from 'tsx/esm/api';
import { CourseCatalog } from '../src/course-catalog/catalog.mjs';
import { transcribeBufferedLiveAudio } from './live-asr-provider.mjs';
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
const courseCatalog = await CourseCatalog.open({
  indexPath: courseIndexFile,
  catalogSchemaPath: courseCatalogSchemaFile,
  coursePackageSchemaPath: path.join(contractsDir, 'course-package.schema.json'),
});
const defaultCourseId = courseCatalog.defaultCourseId(process.env.COURSE_ID);
let localDataStore;
let preSessionServicePromise;

function getPreSessionService() {
  if (preSessionServicePromise) return preSessionServicePromise;
  preSessionServicePromise = tsImport('../src/app/pre-session-runtime.ts', import.meta.url)
    .then(({
      AIHarness,
      LocalDataStore,
      createDefaultModelProviderSet,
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
      return createPreSessionService({
        store: localDataStore,
        coordinator: new PreSessionCoordinator({
          planner: new DeterministicSessionPlanner(),
          aiHarness: new AIHarness({ providers: modelProviders }),
        }),
        courseCatalog,
        tutorProfile,
      });
    })
    .catch((error) => {
      localDataStore?.close();
      localDataStore = undefined;
      preSessionServicePromise = undefined;
      throw error;
    });
  return preSessionServicePromise;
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

function demoReply(question, point, quiz = false) {
  if (quiz && point?.micro_practice?.length) {
    const q = point.micro_practice[Math.min(1, point.micro_practice.length - 1)];
    return `我们来试一道小题：${q.question}\n\n你先自己想一想，直接告诉我答案或说说你的想法。`;
  }
  const title = point?.title || '当前知识点';
  return `我们现在学习的是“${title}”。你问的是：${question}\n\n先不要急着看答案。你可以先告诉我：你已经理解了哪一步，具体卡在哪一步？我们一步一步来。\n\n如果你已经有答案，也可以直接说出来，我会帮你检查，并换一种方式解释。`;
}

function tutorPolicyPrompt(profile) {
  const methods = profile.teachingMethods.map((item, index) => `${index + 1}. ${item}`).join('\n');
  const hints = profile.hintLadder.map(item => `第 ${item.level} 级提示：${item.strategy}`).join('\n');
  const triggers = profile.interventionPolicy.allowedTriggers.join('、');
  const evidence = profile.masteryPolicy.acceptedEvidenceTypes.join('、');
  return [
    `你是本次课程的一对一助教，使用“${profile.title}”教学策略。`,
    `表达语气：${profile.communication.tone}。`,
    `回答长度：${profile.communication.responseLength}；语言复杂度：${profile.communication.languageComplexity}。`,
    `反馈方式：${profile.communication.feedbackStyle}。`,
    `教学方法：\n${methods}`,
    `提示阶梯：\n${hints}`,
    `允许主动介入的条件：${triggers}。`,
    `掌握判断至少需要 ${profile.masteryPolicy.minimumIndependentSuccesses} 次独立成功；可接受证据类型：${evidence}；${profile.masteryPolicy.requireTransferTask ? '需要变式或迁移任务。' : '不强制要求迁移任务。'}`,
  ].join('\n');
}

async function answerWithAI({ question, point, timestamp, currentSubtitle = '', history = [], quiz = false }) {
  if (!process.env.OPENAI_API_KEY) return { answer: demoReply(question, point, quiz), mode: 'demo' };
  const practice = (point?.micro_practice || []).map(x => `${x.type}：${x.question}（答案：${x.answer}；提示：${x.hint}）`).join('\n');
  const system = `${tutorPolicyPrompt(tutorProfile)}\n当前知识点：${point?.title || '未指定'}。\n教学目标：${point?.learning_goal || ''}\n常见错误：${(point?.common_mistakes || []).join('；')}\n当前视频时间：${timestamp || ''}\n当前字幕：${currentSubtitle || '无'}\n课程准备的练习：\n${practice || '无'}${quiz ? '\n这次请优先出一道只考当前知识点的练习，不要混入多个新知识点。' : ''}`;
  const messages = [
    { role: 'system', content: system },
    ...history.slice(-8).map(x => ({ role: x.role === 'assistant' ? 'assistant' : 'user', content: x.content })),
    { role: 'user', content: question || '请根据当前知识点开始辅导。' },
  ];
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: JSON.stringify({ model, temperature: 0.3, messages }),
  });
  if (!response.ok) throw new Error(`AI接口返回 ${response.status}: ${await response.text()}`);
  const data = await response.json();
  return { answer: data.choices?.[0]?.message?.content || 'AI没有返回内容。', mode: 'openai' };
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
    if (requestUrl.pathname === '/api/courses') {
      return send(res, 200, { courses: courseCatalog.listCourses(), defaultCourseId });
    }
    if (requestUrl.pathname === '/api/speech/capabilities') {
      return send(res, 200, {
        remoteBuffered: Boolean(process.env.OPENAI_API_KEY),
        remoteStreaming: false,
        remoteTTS: Boolean(process.env.OPENAI_API_KEY),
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
    if (requestUrl.pathname === '/api/course') return send(res, 200, await courseData(requestedCourseId));
    if (requestUrl.pathname === '/media/video') return serveVideo(req, res, requestedCourseId);
    if (requestUrl.pathname === '/api/chat' && req.method === 'POST') {
      const body = await jsonBody(req);
      return send(res, 200, await answerWithAI(body));
    }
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

server.listen(port, '127.0.0.1', () => {
  console.log(`学习MVP已启动：http://127.0.0.1:${port}`);
  console.log(`Tutor Profile：${tutorProfile.title} (${tutorProfile.profileVersion})`);
  console.log(`课程目录：${courseCatalog.listCourses().length} 门；默认课程：${defaultCourseId}`);
  console.log(process.env.OPENAI_API_KEY ? `AI模式：OpenAI (${model})` : 'AI模式：演示模式（设置 OPENAI_API_KEY 后启用真实AI）');
});

server.on('close', () => localDataStore?.close());
