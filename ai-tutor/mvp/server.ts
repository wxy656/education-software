import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMidStageDiagnosisDispatcher, createOpenAiDiagnosticianLlm } from '@education-software/curriculum-planner';
import { AIHarness, createDefaultModelProviderSet } from '@education-software/ai-core';
import {
  explainWrongPracticeQuestion, type PracticeExplanationInput,
} from '@education-software/ai-core/practice-explainer';
import { asRecord, type LanguagePolicy } from '@education-software/contracts';
import { SqliteKnowledgeGraphClient } from '@education-software/knowledge-graph';
import { LocalDataError, LocalDataStore } from '../src/local-data/index.js';
import { DeterministicEvidenceEngine, exportWeakConceptsPracticeBank } from '@education-software/learner-engine';
import { DeterministicTutorRuntime } from '../src/tutor-runtime/index.js';
import { PostSessionCoordinator } from '../src/post-session/index.js';
import { PreSessionCoordinator } from '../src/pre-session/index.js';
import { DeterministicSessionPlanner } from '../src/session-planner/index.js';
import { CourseCatalog } from '../src/course-catalog/catalog.js';
import { processCloudCourses } from '../src/course-processing/cloud-pipeline.js';
import { CourseLibrary } from './course-library/service.js';
import { fileContentType, resolveLocalFile, serveLibraryMedia } from './course-library/http.js';
import { openCompanionHistory } from './companion-history.js';
import { companionRealtimeReadiness, createCompanionRealtimeProxy } from './companion-realtime-proxy.js';
import {
  createDoubaoASRProxy,
  transcribeBufferedLiveAudio, transcribeAudioBytes,
} from './live-asr-provider.js';
import {
  createDoubaoRealtimeProxy,
} from './realtime-dialog-provider.js';
import { createInSessionService } from './in-session-service.js';
import { createPostSessionService } from './post-session-service.js';
import { createPreSessionService } from './pre-session-service.js';
import { synthesizeRemoteTTS } from './tts-provider.js';
import { explainLiveScene, imageBytes } from './live-companion.js';
import { formatPrewarmBriefInjection } from './prompt-templates.js';
import { createCompanionControlPlane } from './companion-control-plane.js';
import { handleCompanionMcpRequest } from './companion-mcp.js';
import { createPlannerDraftStore, handlePlannerMcpRequest } from './planner-mcp.js';
import { DEFAULT_PU1_CURRICULUM_PROFILE } from '@education-software/curriculum-planner';
import { AGENT_ALLOWED_SCOPES, createMcpAuthorizer, type McpAgentId } from './mcp-authorizer.js';
import { createDshGateway, readPrewarmStream } from './dsh-gateway.js';
import {
  applyCrossOriginHeaders, createKnowledgeApi, isText, requestError, requireContract,
} from './knowledge-api.js';
import { createV2Api } from './v2-api.js';
import { createOfflineCheckinApi } from './offline-checkin-api.js';
import { createLearningView, getLearningPlan, unique, windowKeys } from './learning-view.js';
import { loadProfileRegistry, profileCatalog } from './profile-registry.js';
import { createProtocolApi, providerOptions } from './protocol-api.js';
import { createPipelineApi } from './pipeline-api.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, '..');
const root = path.basename(runtimeRoot) === 'dist' ? path.dirname(runtimeRoot) : runtimeRoot;
const publicDir = path.join(root, 'mvp', 'public');
const legacyViews = new Map([
  ['home', 'v02'], ['companion', 'v07'], ['live', 'v07'], ['classroom', 'v04'],
  ['parent', 'v08'], ['quick-log', 'v02'], ['ledger', 'v09'], ['library', 'v08'],
]);
const browserMediaModule = fileURLToPath(import.meta.resolve('@education-software/ai-core/media'));
const visualBufferModule = fileURLToPath(import.meta.resolve('@education-software/ai-core/visual-buffer'));
const companionContractModule = fileURLToPath(import.meta.resolve('@education-software/contracts/companion'));
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) {
  if (typeof process.loadEnvFile !== 'function') {
    throw new Error('当前 Node.js 不支持自动读取 .env，请升级 Node.js 或在外部设置环境变量');
  }
  process.loadEnvFile(envFile);
}

const resolveLocalPath = (value: string | undefined, fallback: string) => path.resolve(value || fallback);
const courseOutputRoot = resolveLocalPath(process.env.COURSE_OUTPUT_ROOT, path.join(root, 'output', 'course'));
const courseIndexFile = resolveLocalPath(process.env.COURSE_INDEX_FILE, path.join(courseOutputRoot, 'index.json'));
const learnerDatabaseFile = resolveLocalPath(
  process.env.LEARNER_DB_PATH,
  path.join(root, 'runtime-data', 'learner.sqlite'),
);
const localLearnerId = process.env.LOCAL_LEARNER_ID || undefined;
const tutorProfileFile = resolveLocalPath(
  process.env.TUTOR_PROFILE_FILE,
  path.join(root, 'profiles', 'tutors', 'primary-math-lower-grades.v1.json'),
);
const practiceBanksDir = resolveLocalPath(process.env.PRACTICE_BANKS_DIR, path.join(root, 'runtime-data', 'practice-banks'));
const learnerDataDir = path.dirname(learnerDatabaseFile);
const graphDbPath = resolveLocalPath(process.env.KNOWLEDGE_GRAPH_DB_PATH, path.join(learnerDataDir, 'knowledge-graph.sqlite'));
const contentRoot = process.env.CONTENT_ROOT || (path.basename(path.dirname(graphDbPath)) === 'global'
  ? path.dirname(path.dirname(graphDbPath)) : undefined);
const readerPacksDir = resolveLocalPath(process.env.READER_PACKS_DIR, path.join(path.dirname(graphDbPath), 'reader-packs'));
const mediaRoot = resolveLocalPath(process.env.LOCAL_MEDIA_ROOT, contentRoot || path.join(learnerDataDir, 'media'));
const paperTasksFile = resolveLocalPath(process.env.PAPER_TASKS_FILE, path.join(learnerDataDir, 'paper-tasks.json'));
const reviewMediaDir = resolveLocalPath(process.env.REVIEW_MEDIA_DIR, path.join(learnerDataDir, 'review-media'));
const practiceAppDist = resolveLocalPath(process.env.PRACTICE_APP_DIST, path.join(root, '../practice-app/dist'));
const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || '127.0.0.1';
const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
const transcribeModel = process.env.OPENAI_TRANSCRIBE_MODEL || 'whisper-1';
const doubaoASRProxy = createDoubaoASRProxy({
  get apiKey() { return pipelineApi.runtimeModel('asr', 'doubao').apiKey; },
  url: process.env.DOUBAO_ASR_WS_URL,
  resourceId: process.env.DOUBAO_ASR_RESOURCE_ID,
  get model() { return pipelineApi.runtimeModel('asr', 'doubao').model; },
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
const preparedRoot = resolveLocalPath(process.env.PREPARED_MEDIA_DIR, path.join(path.dirname(graphDbPath), 'prepared-media'));
const preparedMediaDir = fs.existsSync(preparedRoot) ? preparedRoot : path.join(learnerDataDir, 'prepared-media');
const videoCacheRoot = resolveLocalPath(process.env.VIDEO_CACHE_DIR, path.join(path.dirname(graphDbPath), 'video-cache'));
const videoCacheDir = fs.existsSync(videoCacheRoot) ? videoCacheRoot : path.join(learnerDataDir, 'video-cache');

const profileRegistry = await loadProfileRegistry({ profilesDir: path.join(root, 'profiles'), defaultTutorProfileFile: tutorProfileFile });
const tutorProfile = profileRegistry.defaultTutorProfile;
const courseCatalog = fs.existsSync(courseIndexFile)
  ? await CourseCatalog.open({ indexPath: courseIndexFile })
  : new CourseCatalog();
const getDefaultCourseId = () => courseCatalog.defaultCourseId(process.env.COURSE_ID);
let appServices: ReturnType<typeof createAppServices> | undefined;

function createAppServices() {
  const store = LocalDataStore.open(learnerDatabaseFile);
  try {
    store.getOrCreateLocalLearner(localLearnerId, tutorProfile.scope.language);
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
      store,
      preSession: createPreSessionService({
        store,
        coordinator: new PreSessionCoordinator({
          planner: new DeterministicSessionPlanner(),
          aiHarness,
        }),
        courseCatalog,
        tutorProfile,
      }),
      inSession: createInSessionService({
        store,
        runtime: new DeterministicTutorRuntime(),
        aiHarness,
        courseCatalog,
        tutorProfile,
      }),
      postSession: createPostSessionService({
        store,
        runtime: new DeterministicTutorRuntime(),
        aiHarness,
        evidenceEngine: new DeterministicEvidenceEngine(),
        coordinator: new PostSessionCoordinator(),
        courseCatalog,
        tutorProfile,
      }),
    };
  } catch (error) {
    store.close();
    throw error;
  }
}

function getAppServices() {
  return appServices ??= createAppServices();
}

let knowledgeGraph: SqliteKnowledgeGraphClient | undefined;
function getGraph() {
  if (!knowledgeGraph && fs.existsSync(graphDbPath)) knowledgeGraph = SqliteKnowledgeGraphClient.open(graphDbPath);
  return knowledgeGraph;
}

function reloadGraph() {
  knowledgeGraph?.close();
  knowledgeGraph = undefined;
}

let companionService: Promise<ReturnType<typeof import('./companion-service.js').createCompanionService>> | undefined;
let companionHistory: ReturnType<typeof openCompanionHistory> | undefined;
const getCompanionHistory = () => companionHistory ??= openCompanionHistory(learnerDatabaseFile);

function getCompanionService() {
  return companionService ??= import('./companion-service.js').then(({ createCompanionService }) =>
    createCompanionService({
      controlPlane,
      onSessionClosed(id) {
        mcpAuthorizer.revokeBySession(id);
        const runId = prewarmRuns.get(id);
        if (runId) void dshGateway.cancelRun(runId);
        const turn = activeTurnRuns.get(id);
        activeTurnRuns.delete(id);
        if (turn) void cancelTurn(turn);
      },
      diagnosisDispatcher, courseCatalog, tutorProfile, profileRegistry, getGraph, learnerState: getAppServices().store.learnerState,
      readLearner: () => getAppServices().store.readLearner()!,
      readStoredCourses: () => {
        const { store } = getAppServices();
        return store.listCoursePackages().map(({ courseId }) => store.readCoursePackage(courseId)!);
      },
      speech: {
        get remoteTTS() { return pipelineApi.getTtsConfig().remoteTTS; },
        get remoteStreamingASR() { return Boolean(pipelineApi.runtimeModel('asr', 'doubao').apiKey); },
        get remoteBufferedASR() { return Boolean(pipelineApi.runtimeModel('asr', 'openai').apiKey); },
        browserFallback: true,
      },
      get realtime() { return companionRealtimeReadiness(pipelineApi.realtimeEnv()); },
      history: getCompanionHistory(),
    }),
  );
}

function practiceCourse(store: LocalDataStore, requestedCourseId: string | undefined) {
  const courseId = requestedCourseId ?? store.listCoursePackages()[0]?.courseId;
  if (!courseId) return undefined;
  if (courseCatalog.listCourses().some((course) => course.courseId === courseId)) return courseCatalog.loadCourse(courseId);
  const stored = store.readCoursePackage(courseId);
  if (!stored) throw Object.assign(new Error(`Course ${courseId} was not found`), { statusCode: 404 });
  return stored;
}

const send = (res: ServerResponse, status: number, body: unknown, type = 'application/json; charset=utf-8') => {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

async function jsonBody(req: IncomingMessage, maxBytes = 1024 * 1024) {
  const chunks: Buffer[] = [];
  let size = 0;
  const tooLarge = () => Object.assign(new Error('请求正文超过大小限制'), { statusCode: 413 });
  if (Number(req.headers['content-length']) > maxBytes) throw tooLarge();
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) {
      throw tooLarge();
    }
    chunks.push(bytes);
  }
  try {
    const body = asRecord(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
    if (body) return body;
  } catch {
    // Report malformed JSON and non-object bodies as request errors.
  }
  throw Object.assign(new Error('请求正文必须是 JSON 对象'), { statusCode: 400 });
}

const getStore = () => getAppServices().store;
const controlPlane = createCompanionControlPlane({ getGraph, getStore });
const mcpAuthorizer = createMcpAuthorizer();
const plannerDrafts = createPlannerDraftStore();
const dshGateway = createDshGateway({ authorizer: mcpAuthorizer });
const prewarmRuns = new Map<string, string>();
const activeTurnRuns = new Map<string, string>();
const turnControllers = new Map<string, AbortController>();
function cancelTurn(runId: string) {
  turnControllers.get(runId)?.abort();
  return dshGateway.cancelRun(runId);
}

const pipelineApi = createPipelineApi({
  root, learnerDataDir, graphDbPath, mediaRoot, getGraph, onGraphUpdated: reloadGraph, jsonBody, send,
});
const companionRealtimeProxy = createCompanionRealtimeProxy(() => pipelineApi.realtimeEnv(), { controlPlane });
const diagnosisDispatcher = createMidStageDiagnosisDispatcher({
  getGraph, getEvidence: () => getStore().learnerState, getMode: pipelineApi.getSemanticMode,
  getLlm: () => createOpenAiDiagnosticianLlm(providerOptions(pipelineApi.getLlm())),
});
const knowledgeApi = createKnowledgeApi({ diagnosisDispatcher, getStore, getGraph, practiceBanksDir, jsonBody, send });
const offlineCheckinApi = createOfflineCheckinApi({ diagnosisDispatcher, getStore, getGraph, jsonBody, send });
const protocolApi = createProtocolApi({
  practiceBanksDir, preparedMediaDir, mediaRoot,
  diagnosisDispatcher,
  getStore, getGraph, jsonBody, send, getSemanticMode: pipelineApi.getSemanticMode, getLlm: pipelineApi.getLlm,
});
type WorkspaceHandler = ReturnType<typeof import('./workspace-api.js').createWorkspaceApi>;
let workspaceApi: Promise<WorkspaceHandler> | undefined;
function getWorkspaceApi() {
  return workspaceApi ??= import('./workspace-api.js').then(({ createWorkspaceApi }) => createWorkspaceApi({
    getStore, getGraph, practiceBanksDir, mediaRoot, paperTasksFile, reviewMediaDir, jsonBody, send,
    videoCacheDir,
    companionHistory: { list: () => getCompanionHistory().list() },
  }));
}

async function explainPractice(req: IncomingMessage, res: ServerResponse, url: URL) {
  if (!applyCrossOriginHeaders(req, res, url, 'POST')) return;

  const body = await jsonBody(req);
  const question = asRecord(body.question);
  const isIdList = (value: unknown) => Array.isArray(value) && value.every(id => typeof id === 'string');
  if (typeof question?.stem !== 'string' || !question.stem.trim()
      || !Array.isArray(question.options) || !question.options.length
      || !question.options.every(option => typeof option?.id === 'string'
        && typeof option.label === 'string' && typeof option.text === 'string')
      || (question.explanation !== undefined && typeof question.explanation !== 'string')
      || !isIdList(body.selectedOptionIds) || !isIdList(body.correctOptionIds)) {
    return send(res, 400, { error: '请提供题干、选项、所选答案和正确答案' });
  }
  const { subjectId, languagePolicyId, languagePolicy } = body;
  if ((subjectId !== undefined && !isText(subjectId)) || (languagePolicyId !== undefined && !isText(languagePolicyId))) {
    throw requestError('Invalid practice subject or language policy');
  }
  if (languagePolicy !== undefined) requireContract('languagePolicy', languagePolicy);
  const resolved = profileRegistry.resolve({ subjectId, languagePolicyId });
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    const builtIn = typeof question.explanation === 'string' ? question.explanation.trim() : '';
    return send(res, 200, {
      mode: 'demo',
      explanation: `当前为演示模式。配置 OPENAI_API_KEY 后可使用 AI 讲解。${builtIn ? `题库解析：${builtIn}` : '本题暂无题库解析。'}`,
    });
  }

  const controller = new AbortController();
  const abortProvider = () => controller.abort();
  res.once('close', abortProvider);
  try {
    const input: PracticeExplanationInput = {
      question: question as unknown as PracticeExplanationInput['question'],
      selectedOptionIds: body.selectedOptionIds, correctOptionIds: body.correctOptionIds,
      subjectId: resolved.subjectId,
      languagePolicy: (languagePolicy as LanguagePolicy | undefined) ?? resolved.languagePolicy,
    };
    const result = await explainWrongPracticeQuestion(input, {
      mode: 'direct', baseUrl, apiKey, model, signal: controller.signal,
    });
    if (!controller.signal.aborted) return send(res, 200, result);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    res.off('close', abortProvider);
  }
}

const formatMs = (value?: number) => {
  const seconds = Math.floor(Number(value || 0) / 1000);
  return [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60]
    .map(item => String(item).padStart(2, '0'))
    .join(':');
};

async function courseData(courseId: string | undefined) {
  if (!courseId) throw Object.assign(new Error('课程标识不可为空'), { statusCode: 400 });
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
  const pointsJson = asRecord(legacyKnowledge)?.knowledge_points;
  const legacyPoints = Array.isArray(pointsJson) ? pointsJson : [];
  const points = lesson.conceptIds.map((conceptId, index) => {
    const concept = concepts.get(conceptId);
    const segment = segments.get(conceptId);
    const legacy = asRecord(legacyPoints[index]) ?? {};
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
    transcript: asRecord(transcript)?.segments || [],
    handout: handout || [],
    coursePackage,
  };
}

async function serveVideo(req: IncomingMessage, res: ServerResponse, courseId: string | undefined) {
  if (!courseId) return send(res, 400, { error: '课程标识不可为空' });
  const videoMaterial = courseCatalog.loadCourse(courseId).materials.find(item => item.kind === 'video');
  if (!videoMaterial) return send(res, 404, { error: '没有找到课程视频绑定' });
  const file = courseCatalog.resolveBinding(courseId, videoMaterial.mediaRef);
  if (!fs.existsSync(file)) return send(res, 404, { error: '课程视频绑定的本地文件不存在' });
  return serveLibraryMedia(req, res, file);
}

async function serveStatic(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url || '/', `http://${req.headers.host}`);
  const pathname = decodeURIComponent(url.pathname);
  const entry = pathname === '/index.html' ? 'classroom' : pathname.slice(1).replace(/\.html$/, '');
  let view = legacyViews.get(entry);
  if (view) {
    const tab = url.searchParams.get('tab');
    if (entry === 'parent') view = tab === 'log' ? 'v02' : tab === 'progress' ? 'v09' : view;
    if (entry === 'live' && !url.searchParams.has('mode')) url.searchParams.append('mode', 'live');
    res.writeHead(302, { Location: '/#' + view + url.search });
    return res.end();
  }
  const relative = ['/', '/v2', '/v2/'].includes(pathname) ? 'v2/index.html' : pathname.replace(/^\/(legacy\/)?/, '');
  const modules = {
    'browser-media-sources.js': browserMediaModule,
    'visual-buffer.js': visualBufferModule,
    'companion-contract.js': companionContractModule,
  };
  const moduleFile = Object.hasOwn(modules, relative) ? modules[relative as keyof typeof modules] : undefined;
  const file = moduleFile ?? path.resolve(publicDir, relative);
  if (!moduleFile && !file.startsWith(publicDir + path.sep)) return send(res, 403, { error: 'forbidden' });
  try {
    const data = await fsp.readFile(file);
    res.writeHead(200, {
      'Content-Type': fileContentType(file),
      ...(relative.startsWith('v2/thumbs/') && { 'Cache-Control': 'public, max-age=86400' }),
    });
    // Give the shared media module a browser URL for its package import.
    res.end(file === browserMediaModule
      ? data.toString('utf8').replace('from "@education-software/contracts/companion"', 'from "/companion-contract.js"')
      : data);
  } catch { send(res, 404, { error: 'not found' }); }
}

async function servePractice(req: IncomingMessage, res: ServerResponse, pathname: string) {
  if (pathname === '/practice') {
    res.writeHead(302, { Location: '/practice/' });
    return res.end();
  }
  let relative: string;
  try { relative = decodeURIComponent(pathname.slice('/practice/'.length)) || 'index.html'; }
  catch { throw requestError('Invalid practice file path'); }
  const file = resolveLocalFile(practiceAppDist, relative);
  if (file === null) throw requestError('Practice file is outside the serving directory', 403);
  if (!fs.existsSync(practiceAppDist)) throw requestError('Practice app build not found. Run npm run build:practice.', 404);
  if (!file) throw requestError('Practice file not found', 404);
  return serveLibraryMedia(req, res, file, { 'Content-Type': fileContentType(relative) });
}

const ADVISOR_CONTEXT_STRING_KEYS = new Set([
  'source', 'selectedStageGroup', 'focusReferenceNodeId', 'focusTargetLevel', 'completedSeriesId',
]);

function parseAdvisorContext(raw: unknown): Record<string, string | boolean> | undefined {
  if (raw === undefined) return undefined;
  const rec = asRecord(raw);
  if (!rec) throw requestError('Invalid advisor context');
  const parsed: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(rec)) {
    if (/url$/i.test(key)) throw requestError('Invalid advisor context');
    if (value === undefined) continue;
    if (key === 'applyModalityShift') {
      if (typeof value !== 'boolean') throw requestError('Invalid advisor context');
      parsed[key] = value;
    } else if (ADVISOR_CONTEXT_STRING_KEYS.has(key)) {
      if (!isText(value)) throw requestError('Invalid advisor context');
      parsed[key] = value;
    } else {
      throw requestError('Invalid advisor context');
    }
  }
  return Object.keys(parsed).length ? parsed : undefined;
}

async function advisorChat(req: IncomingMessage, res: ServerResponse, input?: Record<string, unknown> & { learnerId: string }) {
  const unavailable = () => send(res, 503, { error: '学习规划顾问服务未启动，您仍可直接在本页表单调整排课。' });
  if (!dshGateway.isConfigured()) return unavailable();
  const body = input ?? await jsonBody(req);
  const { subjectId = 'english', text, clarificationResponse } = body;
  const conversationId = input ? body.sessionId : body.conversationId;
  if (!isText(conversationId) || !isText(subjectId)) throw requestError('Invalid advisor session');
  const context = parseAdvisorContext(body.context);
  const learnerId = input?.learnerId ?? getStore().readLearner()!.learnerId;
  const actor = { memberId: learnerId, role: 'guardian' as const };
  const target = { learnerId, autonomyTier: 'guided_child' as const, sessionId: conversationId, subjectId,
    curriculumId: subjectId === 'english' ? DEFAULT_PU1_CURRICULUM_PROFILE.curriculumId : undefined };
  const runId = crypto.randomUUID();
  const controller = new AbortController();
  res.once('close', () => {
    if (!res.writableEnded) {
      controller.abort();
      void dshGateway.cancelRun(runId);
    }
  });
  const { token, caller } = dshGateway.issueAgentToken({ actor, target, agentId: 'learning-advisor', ttlMs: 120000 });
  try {
    const upstream = await dshGateway.proxySse('/v1/advisor/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
      body: JSON.stringify({ runId, conversationId, text, clarificationResponse, actor, target, mcpToken: token, ...(context && { context }) }),
    });
    if (!upstream.ok && input) return unavailable();
    if (!upstream.ok) return send(res, upstream.status, await upstream.json());
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    const reader = upstream.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
    return res.end();
  } catch (error) {
    if (controller.signal.aborted) return;
    if (res.headersSent) return res.destroy(error as Error);
    if (error instanceof TypeError) return unavailable();
    throw error;
  } finally {
    mcpAuthorizer.revokeToken(caller.tokenId);
  }
}

async function speak(req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>, preview = false) {
  const controller = new AbortController();
  const abortProvider = () => controller.abort();
  req.once('aborted', abortProvider);
  res.once('close', abortProvider);
  try {
    const { resolvedProvider, apiKey, baseUrl, model, voice, remoteTTS } = pipelineApi.getTtsConfig();
    const speech = await synthesizeRemoteTTS(body, {
      provider: resolvedProvider, apiKey: preview && !remoteTTS ? undefined : apiKey, baseUrl, model, voice,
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

function resolvePreparedMedia(relative: string) {
  const file = resolveLocalFile(preparedMediaDir, relative);
  if (file !== undefined || !contentRoot) return file;
  const peppa = relative.match(/^peppa\/([a-zA-Z0-9_-]+)\/(.+)$/);
  if (peppa) return resolveLocalFile(path.join(contentRoot, 'series', peppa[1], 'prepared-media'), peppa[2]);
  const match = relative.match(/^([a-zA-Z0-9_-]+?)(?:-items|-audio)?\//);
  if (match) return resolveLocalFile(path.join(contentRoot, 'series', match[1], 'prepared-media'), relative);
}

const v2Api = createV2Api({
  getStore, getGraph, getCompanionService, practiceBanksDir, readerPacksDir, contentRoot, pipelineApi,
  offlineCheckinApi, advisorChat, speak, jsonBody, send,
  async transcribe(audio, mimeType) {
    const config = pipelineApi.runtimeModel('asr', 'openai');
    return (await transcribeAudioBytes(Buffer.from(audio), mimeType.split(';')[0], { ...config, language: 'en', fetchImpl: fetch })).text;
  },
});

async function handleRequest(courseLibrary: CourseLibrary, req: IncomingMessage, res: ServerResponse) {
  try {
    const protocol = (req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http';
    const requestUrl = new URL(req.url || '/', `${protocol}://${req.headers.host}`);
    const rawPath = req.url?.startsWith('/') ? req.url.split('?')[0] : requestUrl.pathname;
    if (requestUrl.pathname.startsWith('/api/v2/') || rawPath.startsWith('/api/v2/reader-packs/')) {
      return await v2Api(req, res, requestUrl);
    }
    if (rawPath.startsWith('/api/workspace/') || requestUrl.pathname.startsWith('/api/assets/')) {
      const workspace = await getWorkspaceApi();
      if (await workspace(req, res, requestUrl)) return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && (rawPath === '/practice' || rawPath.startsWith('/practice/'))) {
      return await servePractice(req, res, rawPath);
    }
    if (await knowledgeApi(req, res, requestUrl)) return;
    if (await offlineCheckinApi(req, res, requestUrl)) return;
    if (await pipelineApi.handle(req, res, requestUrl)) return;
    if (await protocolApi(req, res, requestUrl)) return;
    const defaultCourseId = getDefaultCourseId();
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
    if (requestUrl.pathname === '/media/library' && (req.method === 'GET' || req.method === 'HEAD')) {
      return await serveLibraryMedia(req, res, await courseLibrary.media(requestUrl.searchParams.get('id')));
    }
    if (requestUrl.pathname === '/api/courses') {
      return send(res, 200, { courses: courseCatalog.listCourses(), defaultCourseId });
    }
    if (requestUrl.pathname === '/api/practice/explain' && (req.method === 'POST' || req.method === 'OPTIONS')) {
      return await explainPractice(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/profiles' && (req.method === 'GET' || req.method === 'OPTIONS')) {
      if (!applyCrossOriginHeaders(req, res, requestUrl, 'GET')) return;
      return send(res, 200, { defaultTutorProfileId: tutorProfile.tutorProfileId, ...profileCatalog(profileRegistry) });
    }
    if (requestUrl.pathname === '/api/practice/import' && req.method === 'POST') {
      const snapshot = await jsonBody(req, 32 * 1024 * 1024);
      const { store } = getAppServices();
      const coursePackage = practiceCourse(store, requestedCourseId);
      try {
        return send(res, 200, store.importPracticeSnapshot(snapshot, { coursePackage }));
      } catch (error) {
        if (error instanceof LocalDataError && error.code === 'invalid_data') {
          return send(res, 400, { error: error.message });
        }
        throw error;
      }
    }
    if (requestUrl.pathname === '/api/practice/summary' && req.method === 'GET') {
      return send(res, 200, getAppServices().store.readPracticeSummary());
    }
    if (requestUrl.pathname === '/api/practice/export-bank' && req.method === 'GET') {
      const { store } = getAppServices();
      const coursePackage = practiceCourse(store, requestedCourseId);
      if (!coursePackage) return send(res, 404, { error: '没有可导出题库的课程' });
      return send(res, 200, exportWeakConceptsPracticeBank({
        coursePackage, learnerModel: store.readLearner()!, now: new Date().toISOString(),
      }));
    }
    if (requestUrl.pathname === '/api/speech/capabilities') {
      const tts = pipelineApi.getTtsConfig();
      return send(res, 200, {
        remoteBuffered: Boolean(pipelineApi.runtimeModel('asr', 'openai').apiKey),
        remoteStreaming: Boolean(pipelineApi.runtimeModel('asr', 'doubao').apiKey),
        voiceInteractionMode: process.env.VOICE_INTERACTION_MODE || 'asr_llm_browser_tts',
        realtimeDialog: Boolean(process.env.DOUBAO_REALTIME_API_KEY || process.env.DOUBAO_ASR_API_KEY),
        remoteTTS: tts.remoteTTS,
        ttsProvider: tts.resolvedProvider,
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
        const preSessionService = getAppServices().preSession;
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
      const preSessionService = getAppServices().preSession;
      return send(res, 200, preSessionService.respond(body));
    }
    if (requestUrl.pathname === '/api/pre-session/start' && req.method === 'POST') {
      const body = await jsonBody(req, 4 * 1024);
      const preSessionService = getAppServices().preSession;
      return send(res, 200, preSessionService.start(body));
    }
    if (requestUrl.pathname === '/api/in-session/restore') {
      const inSessionService = getAppServices().inSession;
      return send(res, 200, inSessionService.restore(requestedCourseId));
    }
    if (requestUrl.pathname.startsWith('/api/in-session/') && req.method === 'POST') {
      const operation = requestUrl.pathname.slice('/api/in-session/'.length);
      const body = await jsonBody(req, 32 * 1024);
      const inSessionService = getAppServices().inSession;
      if (operation === 'progress') return send(res, 200, inSessionService.progress(body));
      if (operation === 'listen') return send(res, 200, inSessionService.listen(body));
      if (operation === 'dialogue') return send(res, 200, inSessionService.dialogue(body));
      if (operation === 'intervene') return send(res, 200, inSessionService.intervene(body));
      if (operation === 'hint') return send(res, 200, inSessionService.hint(body));
      if (operation === 'review') return send(res, 200, inSessionService.review(body));
      if (operation === 'resume') return send(res, 200, inSessionService.resume(body));
      if (operation === 'respond') body.intent = 'answer';
      if (operation === 'input' || operation === 'question' || operation === 'practice' || operation === 'respond') {
        const controller = new AbortController();
        const abortTask = () => controller.abort();
        req.once('aborted', abortTask);
        res.once('close', abortTask);
        try {
          if (operation !== 'practice' && req.headers.accept?.includes('text/event-stream')) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
            res.flushHeaders();
            const emit = (message: object) => { if (!res.destroyed) res.write(`data: ${JSON.stringify(message)}\n\n`); };
            try {
              const value = await inSessionService.input(body, {
                signal: controller.signal,
                onTextDelta: text => emit({ type: 'delta', text }),
                onStreamReset: () => emit({ type: 'reset' }),
              });
              emit({ type: 'complete', state: value });
            } catch (error) {
              if (!controller.signal.aborted) emit({ type: 'error', message: error instanceof Error ? error.message : String(error) });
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
      const postSessionService = getAppServices().postSession;
      return send(res, 200, postSessionService.restore(requestedCourseId));
    }
    if (requestUrl.pathname.startsWith('/api/post-session/') && req.method === 'POST') {
      const operation = requestUrl.pathname.slice('/api/post-session/'.length);
      const body = await jsonBody(req, 32 * 1024);
      const postSessionService = getAppServices().postSession;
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
    if (requestUrl.pathname === '/media/video') return await serveVideo(req, res, requestedCourseId);
    if (requestUrl.pathname === '/api/dsh/health' && req.method === 'GET') {
      return send(res, 200, await dshGateway.checkHealth());
    }
    const cancel = requestUrl.pathname.match(/^\/api\/dsh\/runs\/([^/]+)\/cancel$/);
    if (cancel && req.method === 'POST') {
      return send(res, 200, await cancelTurn(decodeURIComponent(cancel[1])));
    }
    if (requestUrl.pathname === '/api/planner/mcp') {
      return await handlePlannerMcpRequest(req, res, requestUrl, {
        drafts: plannerDrafts, getGraph, getEvidence: () => getStore().learnerState,
      }, mcpAuthorizer, jsonBody, send);
    }
    const draftPath = /^\/api\/planner\/drafts\/([^/]+)$/.exec(requestUrl.pathname);
    if (draftPath && req.method === 'GET') {
      const draft = plannerDrafts.get(draftPath[1], getStore().readLearner()!.learnerId);
      return draft ? send(res, 200, draft) : send(res, 404, { error: '草案不存在或已过期' });
    }
    if (requestUrl.pathname === '/api/planner/mcp/token' && req.method === 'POST') {
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) {
        return send(res, 403, { error: 'Forbidden' });
      }
      const { role = 'guardian', autonomyTier = 'guided_child' } = await jsonBody(req);
      if ((role !== 'guardian' && role !== 'learner') ||
          (autonomyTier !== 'guided_child' && autonomyTier !== 'teen' && autonomyTier !== 'self_directed_adult')) {
        throw requestError('Invalid role or autonomyTier');
      }
      const learnerId = getStore().readLearner()!.learnerId;
      return send(res, 200, mcpAuthorizer.issueToken({ agentId: 'learning-advisor',
        actor: { memberId: learnerId, role }, target: { learnerId, autonomyTier } }));
    }
    if (requestUrl.pathname === '/api/advisor/chat' && req.method === 'POST') {
      if (req.headers.origin && req.headers.origin !== requestUrl.origin) throw requestError('Forbidden', 403);
      return await advisorChat(req, res);
    }
    if (requestUrl.pathname === '/api/companion/mcp/token' && req.method === 'POST') {
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) {
        return send(res, 403, { error: 'Forbidden' });
      }
      const { sessionId, agentId } = await jsonBody(req);
      if (typeof sessionId !== 'string' || typeof agentId !== 'string' || !Object.hasOwn(AGENT_ALLOWED_SCOPES, agentId)) {
        return send(res, 400, { error: 'Invalid sessionId or agentId' });
      }
      const session = controlPlane.getSession(sessionId);
      if (!session) return send(res, 404, { error: 'Unknown session' });
      return send(res, 200, mcpAuthorizer.issueToken({
        actor: { memberId: session.learnerId, role: 'learner' },
        target: { sessionId, learnerId: session.learnerId, autonomyTier: 'guided_child' },
        agentId: agentId as McpAgentId,
      }));
    }
    if (requestUrl.pathname === '/api/companion/mcp') {
      return await handleCompanionMcpRequest(req, res, requestUrl, controlPlane, mcpAuthorizer, jsonBody, send);
    }
    const sessionRoute = requestUrl.pathname.match(/^\/api\/companion\/sessions\/([^/]+)\/(events|frame|prewarm)$/);
    if (sessionRoute) {
      let id: string;
      try { id = decodeURIComponent(sessionRoute[1]); }
      catch { throw requestError('Invalid sessionId'); }
      if (sessionRoute[2] === 'prewarm' && (req.method === 'GET' || req.method === 'POST')) {
        const session = controlPlane.getSession(id);
        if (!session) return send(res, 404, { error: 'Unknown session' });
        const { prewarmedBrief: brief, prewarmState: progress, sessionVersion, learnerId, subjectId, curriculumId, genre, checkinId } = session;
        const active = prewarmRuns.get(id);
        if (req.method === 'GET') {
          const status = brief || progress?.stage === 'ready' ? 'ready' : progress?.stage === 'failed' ? 'failed' : active ? 'running' : 'idle';
          return send(res, 200, { status, progress, brief });
        }
        if (brief) return send(res, 200, { status: 'ready', brief });
        if (active) return send(res, 202, { status: 'running', runId: active, progress });
        if (!dshGateway.isConfigured()) return send(res, 200, { status: 'unavailable' });
        const target = { learnerId, subjectId, curriculumId, autonomyTier: 'guided_child' as const };
        const { token } = dshGateway.issueAgentToken({
          agentId: 'companion-prewarm', actor: { memberId: learnerId, role: 'learner' }, target: { ...target, sessionId: id },
        });
        const runId = crypto.randomUUID();
        const queued = { runId, sessionVersion, stage: 'queued' as const, label: '老师正在为你备课中…', percent: 0 };
        prewarmRuns.set(id, runId);
        controlPlane.emitPrewarmProgress(id, queued);
        const response = await dshGateway.proxySse('/v1/prewarm', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ runId, sessionId: id, sessionVersion, target, genre, checkinId, mcpToken: token }),
        }).catch(error => {
          prewarmRuns.delete(id);
          session.prewarmState = undefined;
          if (error instanceof TypeError) return null;
          throw error;
        });
        if (!response) return send(res, 200, { status: 'unavailable' });
        const fail = (error: Error) => controlPlane.emitPrewarmProgress(id, {
          ...queued, stage: 'failed', label: '备课失败', error: error.message,
        });
        if (!response.ok) {
          prewarmRuns.delete(id);
          fail(new Error(`DSH HTTP ${response.status}`));
          return send(res, 502, { error: session.prewarmState?.error });
        }
        void readPrewarmStream(response, event => controlPlane.emitPrewarmProgress(id, event))
          .catch(fail).finally(() => prewarmRuns.delete(id));
        return send(res, 202, { status: 'started', runId, sessionVersion, progress: session.prewarmState });
      }
      if (sessionRoute[2] === 'events' && req.method === 'GET') {
        const unsubscribe = controlPlane.subscribeStage(id, event => res.write('data: ' + JSON.stringify(event) + '\n\n'));
        req.once('close', unsubscribe);
        res.once('close', unsubscribe);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.flushHeaders();
        const session = controlPlane.getSession(id)!;
        if (session.prewarmedBrief) res.write('data: ' + JSON.stringify({ type: 'prewarm_ready', brief: session.prewarmedBrief }) + '\n\n');
        else if (session.prewarmState) res.write('data: ' + JSON.stringify({ type: 'prewarm_progress', progress: session.prewarmState }) + '\n\n');
        return;
      }
      if (sessionRoute[2] === 'frame' && req.method === 'POST') {
        const { imageDataUrl, note } = await jsonBody(req, 6 * 1024 * 1024);
        if (!isText(imageDataUrl) || (note !== undefined && typeof note !== 'string')) throw requestError('Invalid frame');
        imageBytes(imageDataUrl);
        controlPlane.updateFrame(id, { imageDataUrl, note });
        return send(res, 200, { ok: true });
      }
    }
    const mediaPrefix = '/api/companion/prepared-media/';
    if (rawPath.startsWith(mediaPrefix) && (req.method === 'GET' || req.method === 'HEAD')) {
      let relative;
      try { relative = decodeURIComponent(rawPath.slice(mediaPrefix.length)); }
      catch { throw requestError('Invalid media path'); }
      const file = resolvePreparedMedia(relative);
      if (file === null) throw requestError('Invalid media path', 403);
      if (!file || !/\.(mp3|webp|png|jpe?g|m4a|wav)$/i.test(file)) throw requestError('Media not found', 404);
      return await serveLibraryMedia(req, res, file, { 'Cache-Control': 'private, max-age=86400' });
    }
    if (requestUrl.pathname === '/api/companion/bootstrap' && req.method === 'GET') {
      return send(res, 200, await (await getCompanionService()).bootstrap());
    }
    if (requestUrl.pathname === '/api/companion/align' && (req.method === 'POST' || req.method === 'GET')) {
      const companion = await getCompanionService();
      const body = req.method === 'POST' ? await jsonBody(req, 16 * 1024) : Object.fromEntries(requestUrl.searchParams);
      return send(res, 200, await companion.align(body));
    }
    if (requestUrl.pathname === '/api/companion/wrap-up' && req.method === 'POST') {
      const companion = await getCompanionService();
      const body = await jsonBody(req);
      return send(res, 200, await companion.wrapUp(body));
    }
    if (requestUrl.pathname === '/api/companion/graph-lookup' && req.method === 'GET') {
      const companion = await getCompanionService();
      return send(res, 200, await companion.lookupGraph(Object.fromEntries(requestUrl.searchParams)));
    }
    if (requestUrl.pathname === '/api/companion/history' && req.method === 'GET') {
      return send(res, 200, (await getCompanionService()).history());
    }
    if (requestUrl.pathname === '/api/live/capabilities' && req.method === 'GET') {
      const vision = pipelineApi.runtimeModel('vision');
      return send(res, 200, {
        visionAvailable: Boolean(vision.apiKey),
        model: vision.model,
        realtimeVoiceAvailable: Boolean(process.env.DOUBAO_REALTIME_API_KEY || process.env.DOUBAO_ASR_API_KEY),
        ttsAvailable: pipelineApi.getTtsConfig().remoteTTS,
        asrAvailable: Boolean(pipelineApi.runtimeModel('asr').apiKey),
      });
    }
    if (requestUrl.pathname === '/api/companion/turns' && req.method === 'POST') {
      const body = await jsonBody(req, 6 * 1024 * 1024);
      const { sessionId, imageDataUrls = [], turnId = crypto.randomUUID(), mode } = body;
      const text = body.text ?? body.question;
      if (typeof text !== 'string' || !text.trim() || typeof turnId !== 'string' || !turnId.trim()
        || (sessionId !== undefined && typeof sessionId !== 'string')
        || (mode !== 'camera' && mode !== 'screen' && mode !== 'web_player') || !Array.isArray(imageDataUrls)) {
        throw requestError('Invalid companion turn');
      }
      const session = sessionId ? controlPlane.getSession(sessionId) : undefined;
      const controller = new AbortController();
      const { signal } = controller;
      const live = (disableSideEffectTools = false) => explainLiveScene({ ...body, question: text }, {
        controlPlane: session ? controlPlane : undefined, ...pipelineApi.runtimeModel('vision'), signal, disableSideEffectTools,
      });
      const runId = crypto.randomUUID();
      let tokenId: string | undefined;
      const emit = (event: object) => res.write('data: ' + JSON.stringify(event) + '\n\n');
      res.once('close', () => {
        if (res.writableEnded) return;
        controller.abort();
        if (sessionId && activeTurnRuns.get(sessionId) === runId) void dshGateway.cancelRun(runId);
      });
      try {
        if (!sessionId || !session || !dshGateway.isConfigured()) return send(res, 200, await live());
        if (imageDataUrls.length) {
          imageDataUrls.forEach(imageBytes);
          controlPlane.updateFrame(sessionId, { imageDataUrl: imageDataUrls.at(-1), note: text });
        }
        const previous = activeTurnRuns.get(sessionId);
        activeTurnRuns.set(sessionId, runId);
        turnControllers.set(runId, controller);
        if (previous) await cancelTurn(previous);
        signal.throwIfAborted();
        const { learnerId, subjectId, curriculumId, genre, memoryBrief, prewarmedBrief } = session;
        const target = { learnerId, subjectId, curriculumId, autonomyTier: 'guided_child' as const };
        const { token, caller } = dshGateway.issueAgentToken({
          agentId: 'companion-deep', actor: { memberId: learnerId, role: 'learner' }, target: { ...target, sessionId },
        });
        tokenId = caller.tokenId;
        const systemExtra = [body.alignmentInstructions, body.sceneHint, body.lessonExcerpt,
          prewarmedBrief && formatPrewarmBriefInjection(prewarmedBrief)].filter(Boolean).join('\n');
        const upstream = await dshGateway.proxySse('/v1/companion/turns', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.any([signal, AbortSignal.timeout(65000)]),
          body: JSON.stringify({ runId, turnId, sessionId, target, genre, text, imageDataUrls, memoryBrief, systemExtra, mcpToken: token }),
        }).catch(error => {
          if (error instanceof TypeError || error.name === 'TimeoutError') return null;
          throw error;
        });
        signal.throwIfAborted();
        if (!upstream?.ok) {
          await upstream?.body?.cancel();
          return send(res, 200, { ...await live(), fallback: true });
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
        emit({ type: 'meta', runId, turnId });
        let pending = '';
        let hasText = false;
        const actions: string[] = [];
        const fallback = async (sideEffects: string[]) => {
          const result = await live(sideEffects.length > 0);
          emit({ type: 'complete', runId, turnId, ...result, fallback: true, sideEffects });
        };
        const reader = upstream.body!.pipeThrough(new TextDecoderStream()).getReader();
        for (;;) {
          const chunk = await reader.read().catch(error => {
            if (error instanceof TypeError || error.name === 'TimeoutError') return null;
            throw error;
          });
          signal.throwIfAborted();
          if (!chunk || chunk.done) {
            if (hasText) throw new Error('深度伴学连接已中断');
            await fallback(actions);
            return res.end();
          }
          const { value } = chunk;
          const lines = (pending + value).split(/\r?\n/);
          pending = lines.pop()!;
          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const event = JSON.parse(line.slice(5));
            if (event.type === 'delta' && event.text.trim()) hasText = true;
            if (event.type === 'tool' && event.sideEffect) actions.push(event.name);
            if (event.type === 'error' && !hasText && event.message !== 'cancelled') {
              await fallback(event.sideEffects);
            } else emit(event);
            if (event.type === 'complete' || event.type === 'error') {
              await reader.cancel();
              return res.end();
            }
          }
        }
      } catch (error) {
        if (signal.aborted) {
          if (res.destroyed) return;
          if (!res.headersSent) return send(res, 409, { error: 'cancelled' });
          emit({ type: 'error', runId, turnId, message: 'cancelled' });
          return res.end();
        }
        if (!res.headersSent) throw error;
        emit({ type: 'error', runId, turnId, message: error instanceof Error ? error.message : String(error) });
        return res.end();
      } finally {
        if (tokenId) mcpAuthorizer.revokeToken(tokenId);
        turnControllers.delete(runId);
        if (sessionId && activeTurnRuns.get(sessionId) === runId) activeTurnRuns.delete(sessionId);
      }
    }
    if (requestUrl.pathname === '/api/live/explain' && req.method === 'POST') {
      const body = await jsonBody(req, 6 * 1024 * 1024);
      const controller = new AbortController();
      const abortProvider = () => controller.abort();
      res.once('close', abortProvider);
      try {
        const result = await explainLiveScene(body, {
          controlPlane,
          ...pipelineApi.runtimeModel('vision'), signal: controller.signal,
        });
        return send(res, 200, result);
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        return;
      } finally {
        res.off('close', abortProvider);
      }
    }
    if (requestUrl.pathname === '/api/transcribe' && req.method === 'POST') {
      const audioParam = (query: string, header: string) => {
        const value = req.headers[header];
        return requestUrl.searchParams.get(query) ?? (Array.isArray(value) ? value[0] : value);
      };
      const { languagePolicy } = profileRegistry.resolve({ languagePolicyId: audioParam('languagePolicyId', 'x-language-policy-id') });
      const language = audioParam('language', 'x-asr-language') ?? languagePolicy?.asrLanguage;
      const curriculumId = audioParam('curriculumId', 'x-curriculum-id');
      let prompt = audioParam('prompt', 'x-asr-prompt');
      if (prompt === undefined && curriculumId) {
        const store = getStore();
        const learnerId = store.readLearner()!.learnerId;
        const [{ plan }, { customConcepts }] = await Promise.all([
          getLearningPlan(store.learnerState, learnerId, curriculumId), store.learnerState.queryLearnerSnapshot({ learnerId }),
        ]);
        if (plan) {
          const units = await createLearningView(getGraph(), customConcepts, plan).unitsForKeys(windowKeys(plan.activeKnowledgeWindow));
          prompt = unique(units.map(unit => unit.displayText)).join(', ');
        }
      }
      return send(res, 200, await transcribeBufferedLiveAudio(req, {
        ...pipelineApi.runtimeModel('asr', 'openai'),
        language, prompt,
        fetchImpl: fetch,
      }));
    }
    if (requestUrl.pathname === '/api/speak' && req.method === 'POST') {
      const body = await jsonBody(req, 32 * 1024);
      return await speak(req, res, body);
    }
    return await serveStatic(req, res);
  } catch (error) {
    console.error(error);
    const statusCode = error instanceof Error && 'statusCode' in error ? Number(error.statusCode) : 500;
    if (statusCode === 413 && !req.complete) {
      res.setHeader('Connection', 'close');
      req.resume();
      await new Promise<void>(resolve => {
        const done = () => resolve();
        req.once('end', done);
        req.once('close', done);
        req.once('error', done);
      });
    }
    send(res, statusCode || 500, { error: error instanceof Error ? error.message : 'server error' });
  }
}

function upgrade(req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) {
  const pathname = new URL(req.url || '/', `http://${req.headers.host}`).pathname;
  const proxy = pathname === '/api/companion/realtime' ? companionRealtimeProxy
    : pathname === '/api/realtime/dialogue' ? doubaoRealtimeProxy
    : pathname === '/api/transcribe/stream' ? doubaoASRProxy : undefined;
  if (!proxy) return socket.destroy();
  proxy.handleUpgrade(req, socket, head, client => {
    proxy.emit('connection', client, req);
  });
}

export async function startServer({ processCourses = processCloudCourses } = {}) {
  const { HTTPS_CERT_FILE: certFile, HTTPS_KEY_FILE: keyFile } = process.env;
  if (Boolean(certFile) !== Boolean(keyFile)) {
    throw new Error('Set both HTTPS_CERT_FILE and HTTPS_KEY_FILE to enable HTTPS.');
  }
  const tls = certFile && keyFile
    ? await Promise.all([fsp.readFile(certFile), fsp.readFile(keyFile)]).then(([cert, key]) => ({ cert, key }))
    : undefined;
  const apiKey = process.env.OPENAI_API_KEY;
  const courseLibrary = await CourseLibrary.open({
    root: resolveLocalPath(process.env.COURSE_LIBRARY_ROOT, path.join(root, '../courses')),
    output: resolveLocalPath(process.env.COURSE_LIBRARY_OUTPUT, path.join(root, '../output/course-library')),
    database: resolveLocalPath(process.env.COURSE_LIBRARY_DB, path.join(root, '../runtime-data/course-library.sqlite')),
    mode: process.env.COURSE_LIBRARY_MODE === 'real' ? 'real' : 'mock',
    real: apiKey ? {
      options: {
        indexFile: courseIndexFile, apiKey, baseUrl, model, transcribeModel,
        preprocessAudio: true,
        asrLanguage: process.env.COURSE_ASR_LANGUAGE,
        asrPrompt: process.env.COURSE_ASR_INITIAL_PROMPT,
        ffmpeg: process.env.FFMPEG_PATH,
        profile: {
          subject: process.env.COURSE_SUBJECT,
          level: process.env.COURSE_LEVEL,
          language: process.env.COURSE_LANGUAGE,
        },
      },
      processCourses,
      refreshCatalog: () => courseCatalog.refresh(courseIndexFile),
    } : undefined,
  });
  const handler = (req: IncomingMessage, res: ServerResponse) => handleRequest(courseLibrary, req, res);
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  server.on('upgrade', upgrade);
  server.on('close', () => {
    appServices?.store.close();
    companionHistory?.close();
    reloadGraph();
    appServices = companionService = companionHistory = undefined;
  });
  return server.listen(port, host, () => {
    if (fs.existsSync(graphDbPath)) setImmediate(() => {
      const graph = getGraph();
      if (graph) createLearningView(graph);
    });
    const address = server.address();
    const actualPort = address && typeof address !== 'string' ? address.port : port;
    const protocol = tls ? 'https' : 'http';
    console.log(`学习MVP已启动：${protocol}://${host}:${actualPort}`);
    console.log(`Tutor Profile：${tutorProfile.title} (${tutorProfile.profileVersion})`);
    console.log(`课程目录：${courseCatalog.listCourses().length} 门；默认课程：${getDefaultCourseId()}`);
    console.log(apiKey ? `AI模式：OpenAI (${model})` : 'AI模式：演示模式（设置 OPENAI_API_KEY 后启用真实AI）');
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await startServer();
