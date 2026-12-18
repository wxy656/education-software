import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asRecord, type GraphProtocolClient } from '@education-software/contracts';
import { companionRealtimeReadiness } from './companion-realtime-proxy.js';
import { isText, requestError } from './knowledge-api.js';
import { DOUBAO_TTS_DEFAULT_BASE_URL, DOUBAO_TTS_DEFAULT_MODEL, DOUBAO_TTS_DEFAULT_VOICE } from './tts-provider.js';

type SemanticMode = 'llm' | 'rule';
type LlmSettings = { baseUrl: string; model: string; apiKey?: string; apiKeyEnv?: string; timeoutMs?: number };
type TtsSettings = {
  provider?: 'auto' | 'doubao' | 'openai';
  mode?: 'auto' | 'remote' | 'browser';
  baseUrl?: string; model?: string; voice?: string; apiKey?: string; apiKeyEnv?: string;
};
type RuntimeKind = 'vision' | 'asr' | 'realtime';
type RuntimeSettings = Partial<Record<RuntimeKind, LlmSettings & { provider: 'openai' | 'doubao' }>>;
type PipelineConfig = RuntimeSettings & { concurrency?: number; semanticMode: SemanticMode; llm?: LlmSettings; tts?: TtsSettings };
type ImportJob = {
  jobId: string;
  status: 'running' | 'completed' | 'failed';
  semanticMode: SemanticMode;
  concurrency: number;
  model?: string;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number;
  logs: string;
  error?: string;
  summary?: unknown;
};

const defaultConcurrency = 4;
const maxConcurrency = 16;
const defaultKeyEnv = 'OPENAI_API_KEY';
const defaultTimeoutMs = 120_000;
const maxLogLength = 16_000;
const llmAdvice = '请配置可用的 OpenAI 模型，或将 semanticMode 切换为 "rule"。';
const stringValue = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const isMode = (value: unknown): value is SemanticMode => value === 'llm' || value === 'rule';
const effectiveKey = (llm?: LlmSettings) => llm?.apiKey || stringValue(process.env[llm?.apiKeyEnv || defaultKeyEnv]);

function isApiRoot(value: string) {
  if (!/^https?:\/\//i.test(value) || !URL.canParse(value)) return false;
  const { hostname, username, password, search, hash } = new URL(value);
  return Boolean(hostname && !username && !password && !search && !hash);
}

function parseConcurrency(value: unknown) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maxConcurrency) {
    throw requestError(`concurrency 必须为 1 至 ${maxConcurrency} 的整数。`);
  }
  return value;
}

const isTtsProvider = (value: unknown) => value === 'auto' || value === 'doubao' || value === 'openai';
const isTtsMode = (value: unknown) => value === 'auto' || value === 'remote' || value === 'browser';

function parseTts(value: unknown, previous?: TtsSettings): TtsSettings {
  const patch = asRecord(value);
  if (!patch) throw requestError('请检查 TTS 配置格式。');
  const tts = { ...previous };
  if (patch.provider !== undefined) {
    if (!isTtsProvider(patch.provider)) throw requestError('TTS 服务必须为 auto、doubao 或 openai。');
    tts.provider = patch.provider;
  }
  if (patch.mode !== undefined) {
    if (!isTtsMode(patch.mode)) throw requestError('TTS 模式必须为 auto、remote 或 browser。');
    tts.mode = patch.mode;
  }
  for (const field of ['baseUrl', 'model', 'voice', 'apiKey', 'apiKeyEnv'] as const) {
    if (patch[field] === undefined) continue;
    if (typeof patch[field] !== 'string') throw requestError('请检查 TTS 配置字段的格式。');
    tts[field] = patch[field].trim();
  }
  if (tts.baseUrl && !isApiRoot(tts.baseUrl)) throw requestError('TTS Base URL 必须是有效的 HTTP 或 HTTPS API 地址。');
  if (patch.clearApiKey === true || !tts.apiKey) delete tts.apiKey;
  return tts;
}

function parseConfig(value: unknown, previous?: PipelineConfig): PipelineConfig {
  const input = asRecord(value);
  const semanticMode = input?.semanticMode ?? previous?.semanticMode;
  if (!input || !isMode(semanticMode)) throw requestError('semanticMode 必须为 "llm" 或 "rule"。');
  const concurrency = input.concurrency === undefined ? previous?.concurrency : parseConcurrency(input.concurrency);
  const tts = input.tts === undefined ? previous?.tts : parseTts(input.tts, previous?.tts);
  const config: PipelineConfig = { ...previous, semanticMode, tts, concurrency };
  if (input.llm !== undefined) config.llm = parseModel(input.llm, previous?.llm);
  for (const kind of ['vision', 'asr', 'realtime'] as const) {
    if (input[kind] === undefined) continue;
    const patch = asRecord(input[kind]);
    const provider = patch?.provider ?? previous?.[kind]?.provider ?? 'openai';
    if (provider !== 'openai' && provider !== 'doubao') throw requestError('Invalid provider');
    config[kind] = { ...parseModel(patch, provider === previous?.[kind]?.provider ? previous[kind] : undefined), provider };
  }
  return config;
}

function parseModel(value: unknown, previous?: LlmSettings) {
  const patch = asRecord(value);
  const textFields = ['baseUrl', 'model', 'apiKey', 'apiKeyEnv'] as const;
  if (!patch || textFields.some(field => patch[field] !== undefined && typeof patch[field] !== 'string')
      || (patch.clearApiKey !== undefined && typeof patch.clearApiKey !== 'boolean')) {
    throw requestError('请检查 OpenAI 配置字段的格式。');
  }
  const llm = { baseUrl: '', model: '', ...previous };
  for (const field of textFields) {
    if (patch[field] !== undefined) llm[field] = stringValue(patch[field]);
  }
  if (llm.baseUrl && !isApiRoot(llm.baseUrl)) throw requestError('baseUrl 必须是有效的 HTTP 或 HTTPS API 地址。');
  if (patch.timeoutMs !== undefined) {
    if (typeof patch.timeoutMs !== 'number' || !Number.isInteger(patch.timeoutMs)
        || patch.timeoutMs < 1 || patch.timeoutMs > 2_147_483_647) {
      throw requestError('timeoutMs 必须是 1 到 2147483647 之间的整数。');
    }
    llm.timeoutMs = patch.timeoutMs;
  }
  if (patch.clearApiKey || !llm.apiKey) delete llm.apiKey;
  return llm;
}

function readOptionalJson(file: string): unknown {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function readConfig(configPath: string): PipelineConfig {
  try {
    const saved = readOptionalJson(configPath);
    return saved === undefined ? {
      semanticMode: 'rule',
      llm: {
        baseUrl: stringValue(process.env.OPENAI_BASE_URL) || 'https://api.openai.com/v1',
        model: stringValue(process.env.OPENAI_MODEL) || 'gpt-4o-mini',
        apiKeyEnv: defaultKeyEnv, timeoutMs: defaultTimeoutMs,
      },
    } : parseConfig(saved);
  } catch {
    throw requestError(`无法读取语义配置 ${configPath}。请检查文件格式和权限。`);
  }
}

export function getSemanticState(configPath: string): PipelineConfig {
  const saved = readConfig(configPath);
  const override = process.env.PIPELINE_SEMANTIC_MODE;
  return isMode(override) ? { ...saved, semanticMode: override } : saved;
}

function resolveStrictOpenAiConfig(llm?: LlmSettings) {
  const apiKey = effectiveKey(llm);
  if (!llm || !isApiRoot(llm.baseUrl) || !llm.model || !apiKey) {
    throw requestError(`LLM 模式需要有效的 baseUrl、model 和 apiKey（也可通过 apiKeyEnv 设置）。${llmAdvice}`);
  }
  return { baseUrl: llm.baseUrl.replace(/\/+$/, ''), model: llm.model, apiKey, timeoutMs: llm.timeoutMs ?? defaultTimeoutMs };
}

export function openAiUnavailable(detail: string) {
  return requestError(`${detail}。${llmAdvice}`, 503);
}

export async function testOpenAiConnection(settings?: LlmSettings) {
  const { baseUrl, apiKey } = resolveStrictOpenAiConfig(settings);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw openAiUnavailable('无法连接 OpenAI 接口 /models');
  }
  if (!response.ok) throw openAiUnavailable(`OpenAI 接口 /models 返回 HTTP ${response.status}`);
  const data = asRecord(await response.json().catch(() => null))?.data;
  if (!Array.isArray(data) || !data.every(entry => isText(asRecord(entry)?.id))) {
    throw openAiUnavailable('OpenAI 接口 /models 返回的模型列表无效');
  }
  return { ok: true, models: data.map(({ id }) => id as string) };
}

const preparedSources = [
  ['pu1', 'Power Up 1', 'structured_textbook', '02-powerup/pu1-catalog.json', '06-selection-and-extraction/pu1-full-pedagogy.json'],
  ['peppa_s1', 'Peppa Pig · Season 1', 'authentic_video', '03-peppa/peppa-s1-manifest.json'],
  ['peppa_s2', 'Peppa Pig · Season 2', 'authentic_video', '03-peppa/peppa-s2-manifest.json'],
  ['raz_f', 'Reading A–Z · Level F', 'graded_reader', '04-raz-f/raz-f-manifest.json',
    '04-raz-f/lesson-plans.json', '04-raz-f/quizzes.json', '04-raz-f/worksheets-index.json'],
  ['flyguy', 'Fly Guy', 'chapter_book', '05-flyguy/flyguy-manifest.json'],
];

function importableSeries(directory?: string) {
  if (!directory) return [];
  const root = path.join(directory, 'series');
  if (existsSync(root)) return readdirSync(root).sort().flatMap(key => {
    const file = path.join(root, key, 'series-plan.json');
    if (!existsSync(file)) return [];
    const { seriesId, title, genre, subjectId } = JSON.parse(readFileSync(file, 'utf8'));
    return [{ seriesId, title, genre, subjectId }];
  });
  if (!existsSync(path.join(directory, '01-inventory/resource-assets.json'))) return [];
  return preparedSources.filter(([, , , ...files]) => files.every(file => existsSync(path.join(directory, file))))
    .map(([id, title, genre]) => ({ seriesId: `series:${id}`, title, genre, subjectId: 'english' }));
}

function importIds(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(id => isText(id) && !id.includes(','))) {
    throw requestError(`${field} 必须是有效的标识列表。`);
  }
  return [...new Set(value.map(id => id.trim()))];
}

export function createPipelineApi({ root, learnerDataDir, graphDbPath, mediaRoot, getGraph, onGraphUpdated, jsonBody, send }: {
  root: string;
  learnerDataDir: string;
  graphDbPath: string;
  mediaRoot: string;
  getGraph: () => GraphProtocolClient | undefined;
  onGraphUpdated: () => void;
  jsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  send: (res: ServerResponse, status: number, body: unknown) => void;
}) {
  const configPath = path.resolve(process.env.PIPELINE_CONFIG_PATH || path.join(learnerDataDir, 'pipeline-config.json'));
  const defaultPreparedDir = path.resolve(root, '../../_local-data/english-prepared');
  const preparedDir = () => process.env.PREPARED_ENGLISH_DIR
    ? path.resolve(process.env.PREPARED_ENGLISH_DIR) : existsSync(defaultPreparedDir) ? defaultPreparedDir : undefined;
  const graphDirectory = path.dirname(graphDbPath);
  const graphFilename = 'knowledge-graph.sqlite';
  const graphOutDir = path.basename(graphDbPath) === graphFilename ? graphDirectory : `${graphDbPath}.build`;
  const metaFile = 'build-meta.json';
  const buildMeta = () => readOptionalJson(path.join(graphDirectory, metaFile)) ?? null;
  const repoRoot = path.resolve(root, '..');
  const pipelineDir = path.join(repoRoot, 'content-pipeline');
  const jobs: ImportJob[] = [];
  let startingImport = false;
  const importBusy = () => startingImport || jobs[0]?.status === 'running';
  const semanticState = () => getSemanticState(configPath);

  function writeConfig(config: PipelineConfig) {
    const directory = path.dirname(configPath);
    mkdirSync(directory, { recursive: true });
    const staging = mkdtempSync(path.join(directory, '.pipeline-config-'));
    try {
      const tempFile = path.join(staging, 'config.json');
      writeFileSync(tempFile, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
      renameSync(tempFile, configPath);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  function getTtsConfig({ tts: saved } = semanticState()) {
    const env = process.env;
    const mode = saved?.mode ?? (isTtsMode(env.TTS_MODE) ? env.TTS_MODE : 'auto');
    const provider = saved?.provider ?? (isTtsProvider(env.TTS_PROVIDER) ? env.TTS_PROVIDER : 'auto');
    let resolvedProvider: 'doubao' | 'openai';
    if (provider !== 'auto') resolvedProvider = provider;
    else {
      const volcUrl = !saved?.baseUrl || /(^|\.)(volces|bytedance)\.com$/i.test(new URL(saved.baseUrl).hostname);
      resolvedProvider = volcUrl && (env.DOUBAO_TTS_API_KEY || env.DOUBAO_ASR_API_KEY)
        && !env.OPENAI_TTS_BASE_URL && !env.OPENAI_TTS_API_KEY ? 'doubao' : 'openai';
    }
    const doubao = resolvedProvider === 'doubao';
    const apiKeyEnv = saved?.apiKeyEnv || (doubao ? 'DOUBAO_TTS_API_KEY' : 'OPENAI_TTS_API_KEY');
    const envApiKey = stringValue(env[apiKeyEnv]) || stringValue(doubao ? env.DOUBAO_ASR_API_KEY : env.OPENAI_API_KEY);
    const apiKey = saved?.apiKey || envApiKey;
    const baseUrl = saved?.baseUrl || (doubao
      ? env.DOUBAO_TTS_BASE_URL || DOUBAO_TTS_DEFAULT_BASE_URL
      : env.OPENAI_TTS_BASE_URL || env.OPENAI_BASE_URL || 'https://api.openai.com/v1');
    return {
      mode, provider, resolvedProvider, apiKeyEnv, apiKey, hasEnvApiKey: Boolean(envApiKey),
      remoteTTS: mode !== 'browser' && Boolean(apiKey),
      baseUrl: baseUrl.replace(/\/$/, ''),
      model: saved?.model || (doubao ? env.DOUBAO_TTS_MODEL || DOUBAO_TTS_DEFAULT_MODEL : env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts'),
      voice: saved?.voice || (doubao ? env.DOUBAO_TTS_VOICE || DOUBAO_TTS_DEFAULT_VOICE : env.OPENAI_TTS_VOICE || 'alloy'),
    };
  }

  function publicConfigView() {
    const config = semanticState();
    const { semanticMode, llm, concurrency = defaultConcurrency } = config;
    const { apiKey, ...tts } = getTtsConfig(config);
    const { baseUrl = '', model = '', apiKeyEnv = defaultKeyEnv, timeoutMs = defaultTimeoutMs } = llm ?? {};
    return {
      configPath, semanticMode, concurrency, maxConcurrency,
      tts: {
        ...tts, hasApiKey: Boolean(apiKey), hasInlineApiKey: Boolean(config.tts?.apiKey),
      },
      llm: {
        baseUrl, model, apiKeyEnv: apiKeyEnv || defaultKeyEnv, timeoutMs, hasApiKey: Boolean(effectiveKey(llm)),
        hasInlineApiKey: Boolean(llm?.apiKey), hasEnvApiKey: Boolean(stringValue(process.env[apiKeyEnv || defaultKeyEnv])),
      },
    };
  }

  function updateConfig(body: Record<string, unknown>) {
    if (importBusy()) throw requestError('请在图谱导入完成后保存语义配置。', 409);
    writeConfig(parseConfig(body, readConfig(configPath)));
  }

  function runtimeModel(kind: RuntimeKind, provider?: 'openai' | 'doubao') {
    const saved = semanticState()[kind];
    const env = process.env;
    provider ??= saved?.provider ?? (kind === 'realtime' ? companionRealtimeReadiness().provider
      : kind === 'asr' && env.DOUBAO_ASR_API_KEY ? 'doubao' : undefined) ?? 'openai';
    const config = provider === saved?.provider ? saved : undefined;
    const doubao = provider === 'doubao';
    const prefix = provider.toUpperCase() + '_' + kind.toUpperCase();
    const model = config?.model || env[prefix + '_MODEL'] || (kind === 'asr'
      ? doubao ? 'bigmodel' : env.OPENAI_TRANSCRIBE_MODEL || 'whisper-1'
      : kind === 'vision' ? env.OPENAI_MODEL || 'gpt-4o-mini' : doubao ? '' : 'gpt-realtime');
    const apiKey = config?.apiKey || env[config?.apiKeyEnv || (doubao ? prefix + '_API_KEY' : defaultKeyEnv)];
    const baseUrl = config?.baseUrl || env[prefix + '_BASE_URL'] || (doubao ? '' : env.OPENAI_BASE_URL || 'https://api.openai.com/v1');
    return { provider, model, baseUrl, apiKey };
  }

  function realtimeEnv() {
    const saved = semanticState().realtime;
    if (!saved) return process.env;
    const { provider, model, baseUrl, apiKey } = runtimeModel('realtime');
    return { ...process.env, COMPANION_REALTIME_PROVIDER: provider, OPENAI_BASE_URL: baseUrl,
      [provider === 'openai' ? 'OPENAI_API_KEY' : 'DOUBAO_REALTIME_API_KEY']: apiKey,
      [provider.toUpperCase() + '_REALTIME_MODEL']: model };
  }

  function providers(patch?: Record<string, unknown>) {
    if (patch) updateConfig(patch);
    const { semanticMode, llm: llmView, tts: ttsView } = publicConfigView();
    const { hasInlineApiKey: _inline, hasEnvApiKey: _env, ...llm } = llmView;
    const { hasInlineApiKey: _ttsInline, hasEnvApiKey: _ttsEnv, ...tts } = ttsView;
    const realtime = companionRealtimeReadiness(realtimeEnv());
    const view = (kind: RuntimeKind) => {
      const { apiKey, ...fields } = runtimeModel(kind);
      return { ...fields, hasApiKey: Boolean(apiKey), ready: Boolean(apiKey && fields.model) };
    };
    return { semanticMode, llm: { ...llm, ready: Boolean(llm.hasApiKey && llm.model && llm.baseUrl) },
      tts: { ...tts, ready: tts.remoteTTS }, vision: view('vision'), asr: view('asr'),
      realtime: { ...view('realtime'), ...realtime, ready: realtime.readiness === 'ready' } };
  }

  async function startImport(body: Record<string, unknown>) {
    if (importBusy()) throw requestError('已有图谱导入任务正在运行。', 409);
    startingImport = true;
    try {
      const { semanticMode, llm: settings, concurrency: savedConcurrency = defaultConcurrency } = semanticState();
      const concurrency = body.concurrency === undefined ? savedConcurrency : parseConcurrency(body.concurrency);
      const llm = semanticMode === 'llm' ? resolveStrictOpenAiConfig(settings) : undefined;
      if (llm) await testOpenAiConnection(llm);

      const { slice = 'small', mediaMode = 'real', preparedDir: preparedOverride, mediaRoot: mediaOverride } = body;
      if ((slice !== 'small' && slice !== 'full') || (mediaMode !== 'real' && mediaMode !== 'synthetic')
          || (preparedOverride !== undefined && !isText(preparedOverride))
          || (mediaOverride !== undefined && !isText(mediaOverride))) {
        throw requestError('请检查导入范围、媒体模式和资料路径。');
      }
      const sourceDir = isText(preparedOverride) ? path.resolve(preparedOverride) : preparedDir();
      if (!sourceDir || !statSync(sourceDir, { throwIfNoEntry: false })?.isDirectory()) {
        throw requestError('找不到预处理资料目录。请设置 PREPARED_ENGLISH_DIR 或提供 preparedDir。');
      }
      const selected = importIds(body.seriesIds, 'seriesIds');
      const workIds = importIds(body.workIds, 'workIds');
      const seriesIds = selected.length ? selected : importableSeries(sourceDir).map(series => series.seriesId);
      if (!existsSync(configPath)) writeConfig({ semanticMode, llm: settings });

      const compiled = path.join(pipelineDir, 'dist', 'v6', 'graph-cli.js');
      const command = existsSync(compiled) ? [compiled] : [
        '--import', fileURLToPath(import.meta.resolve('tsx')), path.join(pipelineDir, 'src', 'v6', 'graph-cli.ts'),
      ];
      const child = spawn(process.execPath, [
        ...command, 'run-all', '--config', configPath, '--semantic-mode', semanticMode,
        '--prepared-dir', sourceDir, '--media-root', isText(mediaOverride) ? path.resolve(mediaOverride) : mediaRoot,
        '--out-dir', graphOutDir, '--slice', slice, '--media-mode', mediaMode, '--concurrency', String(concurrency),
        ...(seriesIds.length ? ['--series', seriesIds.join(',')] : []),
        ...(workIds.length ? ['--work-ids', workIds.join(',')] : []),
      ], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
      const job: ImportJob = {
        jobId: randomUUID(), status: 'running', semanticMode, concurrency, model: llm?.model, startedAt: new Date().toISOString(), logs: '',
      };
      jobs.unshift(job);
      if (jobs.length > 10) jobs.pop();
      const append = (chunk: string) => {
        const logs = job.logs + chunk;
        job.logs = (llm ? logs.replaceAll(llm.apiKey, '[已隐藏]') : logs).slice(-maxLogLength);
      };
      child.stdout.setEncoding('utf8').on('data', append);
      child.stderr.setEncoding('utf8').on('data', append);
      child.once('error', error => { append(error.message); job.error = '无法启动图谱构建进程。'; });
      child.once('close', (code, signal) => {
        job.finishedAt = new Date().toISOString();
        job.exitCode = code ?? undefined;
        try {
          if (code !== 0) throw new Error(job.error ?? `图谱构建失败（${signal ?? `退出码 ${code}`}）。请查看任务日志。`);
          if (graphOutDir !== graphDirectory) {
            const qualityReport = path.join(graphOutDir, 'quality-report.json');
            if (existsSync(qualityReport)) renameSync(qualityReport, path.join(graphDirectory, 'quality-report.json'));
            renameSync(path.join(graphOutDir, metaFile), path.join(graphDirectory, metaFile));
            renameSync(path.join(graphOutDir, graphFilename), graphDbPath);
          }
          onGraphUpdated();
          job.summary = buildMeta();
          job.status = 'completed';
        } catch (error) {
          job.status = 'failed';
          job.error = (error as Error).message;
        }
      });
      return job;
    } finally {
      startingImport = false;
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL) {
    const route = url.pathname;
    if (!route.startsWith('/api/pipeline/')) return false;
    if (req.headers.origin && req.headers.origin !== url.origin) throw requestError('Origin is not allowed', 403);
    const respond = (body: unknown, status = 200) => {
      send(res, status, body);
      return true;
    };
    if (route === '/api/pipeline/config') {
      if (req.method === 'GET') return respond({
        ...publicConfigView(), preparedDir: preparedDir() ?? null, mediaRoot, graphDbPath, buildMeta: buildMeta(),
      });
      if (req.method === 'PUT' || req.method === 'POST') {
        const body = await jsonBody(req);
        if (req.method === 'PUT' && !isMode(body.semanticMode)) throw requestError('semanticMode 必须为 "llm" 或 "rule"。');
        updateConfig(body);
        return respond(publicConfigView());
      }
    }
    if (route === '/api/pipeline/config/test' && req.method === 'POST') {
      const config = parseConfig(await jsonBody(req), semanticState());
      return respond(await testOpenAiConnection(config.llm));
    }
    if (route === '/api/pipeline/series' && req.method === 'GET') {
      const graph = getGraph();
      const mountedSeries = graph ? await Promise.all((await graph.listSeries()).map(async series => ({
        ...series, workCount: (await graph.getProgression({ seriesId: series.seriesId })).length,
      }))) : [];
      return respond({ mountedSeries, importableSeries: importableSeries(preparedDir()), buildMeta: buildMeta(), jobs });
    }
    if (route === '/api/pipeline/import' && req.method === 'POST') return respond({ job: await startImport(await jsonBody(req)) }, 202);
    if (route === '/api/pipeline/jobs' && req.method === 'GET') return respond({ jobs });
    if (route.startsWith('/api/pipeline/jobs/') && req.method === 'GET') {
      const job = jobs.find(entry => entry.jobId === route.slice('/api/pipeline/jobs/'.length));
      if (!job) throw requestError('找不到导入任务。', 404);
      return respond({ job });
    }
    return false;
  }

  return {
    handle, providers, runtimeModel, realtimeEnv, getTtsConfig, getSemanticMode: () => semanticState().semanticMode,
    getLlm: () => resolveStrictOpenAiConfig(semanticState().llm),
  };
}
