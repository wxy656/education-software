import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { formatAlignmentInstructions } from '@education-software/ai-core';
import { asRecord } from '@education-software/contracts';
import type { CompanionControlPlane } from './companion-control-plane.js';
import { imageBytes } from './live-companion.js';
import { formatPrewarmBriefInjection } from './prompt-templates.js';
import type {
  CompanionAlignmentPack, DirectorDirective, EngineEvent, ProactiveSpeakingMode,
} from '@education-software/contracts/companion';
import { DOUBAO_REALTIME_DEFAULT_URL, doubaoRealtimeSession } from './realtime-dialog-provider.js';

type Start = {
  type: 'start';
  alignment: CompanionAlignmentPack;
  instructions?: string;
  staticPrefix?: string;
  dynamicSuffix?: string;
  asrLanguage?: string;
  proactiveSpeaking?: ProactiveSpeakingMode;
};

type BrowserMessage = Start
  | { type: 'audio'; audio: string }
  | { type: 'frame'; imageDataUrl: string; note?: string }
  | { type: 'directive'; directive: DirectorDirective }
  | { type: 'text'; text: string }
  | { type: 'interrupt' | 'end' };

type ToolCall = { type?: string; name: string; call_id: string; arguments: string };
type ResponseRequest = { instructions?: string; speech?: string };
type UpstreamEvent = {
  type: string;
  delta?: string;
  transcript?: string;
  text?: string;
  message?: string;
  error?: { code?: string; message?: string };
  response?: { status?: string; output?: ToolCall[] };
  items?: ToolCall[];
} & Partial<ToolCall>;

const toolDefinitions = {
  report_attempt: ['记录学习者的一次实际作答，判定仅供导演参考。', { questionId: 'string', text: 'string' }],
  report_hint_used: ['给出预设题提示后报告题目和提示级别，级别从 1 开始。', { questionId: 'string', level: 'integer' }],
} as const;
type ToolName = keyof typeof toolDefinitions;

const checkpointTools = Object.entries(toolDefinitions).map(([name, [description, fields]]) => ({
  type: 'function', name, description,
  parameters: {
    type: 'object',
    properties: Object.fromEntries(Object.entries(fields).map(([field, type]) => [field, { type }])),
    required: Object.keys(fields),
    additionalProperties: false,
  },
}));

const unavailable = '未配置实时多模态模型，已保持常规伴学模式。';

function realtimeConfig(env: NodeJS.ProcessEnv) {
  const selected = env.COMPANION_REALTIME_PROVIDER;
  const openai = selected === 'openai' || (!selected && env.OPENAI_API_KEY && env.OPENAI_REALTIME_MODEL);
  if (openai) {
    if (!env.OPENAI_API_KEY) return;
    const model = env.OPENAI_REALTIME_MODEL || 'gpt-realtime';
    const url = URL.parse(env.OPENAI_REALTIME_WS_URL || env.OPENAI_BASE_URL || 'https://api.openai.com/v1');
    if (!url || !['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol)) return;
    if (!env.OPENAI_REALTIME_WS_URL) {
      url.pathname = `${url.pathname.replace(/\/$/, '')}/realtime`;
      url.protocol = url.protocol === 'http:' || url.protocol === 'ws:' ? 'ws:' : 'wss:';
      url.searchParams.set('model', model);
    }
    return {
      provider: 'openai', supportsVisionFrames: true, supportsProactive: true,
      url, headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
    } as const;
  }
  if ((!selected || selected === 'doubao') && env.DOUBAO_REALTIME_API_KEY) {
    const url = URL.parse(env.DOUBAO_REALTIME_WS_URL || DOUBAO_REALTIME_DEFAULT_URL);
    if (!url || !['ws:', 'wss:'].includes(url.protocol)) return;
    return {
      provider: 'doubao', supportsVisionFrames: false, supportsProactive: false,
      url,
      headers: { 'X-Api-Key': env.DOUBAO_REALTIME_API_KEY },
    } as const;
  }
}

export function companionRealtimeReadiness(env = process.env) {
  const config = realtimeConfig(env);
  if (!config) return {
    readiness: 'coming_soon',
    readinessNote: '配置 OPENAI_API_KEY 和 OPENAI_REALTIME_MODEL，或配置 DOUBAO_REALTIME_API_KEY，即可开启实时通话。',
  } as const;
  const { provider, supportsVisionFrames, supportsProactive } = config;
  return { readiness: 'ready', provider, supportsVisionFrames, supportsProactive } as const;
}

function parseJson<T>(data: RawData | string): T | undefined {
  try { return JSON.parse(String(data)) as T; } catch { return undefined; }
}

// The browser and Seeduplex send 16 kHz. OpenAI's PCM input uses 24 kHz.
function openAIResampler() {
  let previous = 0;
  let phase = 0;
  return (audio: string) => {
    const input = Buffer.from(audio, 'base64');
    const output = Buffer.alloc(Math.ceil(Math.floor(input.length / 2) * 1.5) * 2);
    let written = 0;
    for (let offset = 0; offset + 1 < input.length; offset += 2) {
      const sample = input.readInt16LE(offset);
      for (; phase < 3; phase += 2) {
        output.writeInt16LE(Math.round((previous * (2 - phase) + sample * (phase + 1)) / 3), written);
        written += 2;
      }
      phase -= 3;
      previous = sample;
    }
    return output.subarray(0, written).toString('base64');
  };
}

export function createCompanionRealtimeProxy(source: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv), { controlPlane }: { controlPlane: CompanionControlPlane }) {
  const tools = [
    ...checkpointTools,
    ...controlPlane.getOpenAiTools()
      .filter(tool => tool.function.name !== 'save_prewarm_brief')
      .map(tool => ({ type: tool.type, ...tool.function })),
  ];
  const server = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  server.on('connection', client => {
    const env = typeof source === 'function' ? source() : source;
    const config = realtimeConfig(env);
    const openai = config?.provider === 'openai';
    const resample = openAIResampler();
    let upstream: WebSocket | undefined;
    let ready = false;
    let closingSession = false;
    let closeTimer: NodeJS.Timeout | undefined;
    let prompt = '';
    let proactive: ProactiveSpeakingMode = 'off';
    let preparedQuestion = false;
    let lastActivity = Date.now();
    let busy = false;
    let learnerSpeaking = false;
    let interrupted = false;
    let pendingResponse: ResponseRequest | undefined;
    let sessionId: string;
    let learnerId: string;
    let toolTurn = { pending: new Set<Promise<void>>(), done: false, continueAfterTools: false };
    let scriptedSpeech: string | undefined;
    let learnerText = '';
    let tutorText = '';
    let eventId = 0;
    let currentStatus: string;
    const handledCalls = new Set<string>();
    const send = (message: object) => {
      if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
    };
    const forward = (message: object) => {
      if (upstream?.readyState === WebSocket.OPEN) {
        upstream.send(JSON.stringify(openai ? message : { ...message, event_id: `event_${++eventId}` }));
      }
    };
    const status = (status: Exclude<Extract<EngineEvent, { type: 'status' }>['status'], 'idle'>) => {
      if (currentStatus === status) return;
      currentStatus = status;
      send({ type: 'status', status });
    };
    const closeUpstream = () => {
      if (upstream && upstream.readyState < WebSocket.CLOSING) upstream.close();
    };
    function endUpstream() {
      if (closingSession) return;
      if (openai || !ready || upstream?.readyState !== WebSocket.OPEN) return closeUpstream();
      closingSession = true;
      forward({ type: 'session.close' });
      closeTimer = setTimeout(closeUpstream, 1500).unref();
    }
    function fail(message: string, code = 1011) {
      if (client.readyState !== WebSocket.OPEN) return;
      send({ type: 'error', message, recoverable: true });
      client.close(code);
      closeUpstream();
    }
    function createResponse(request: ResponseRequest = {}) {
      if (closingSession || client.readyState !== WebSocket.OPEN || upstream?.readyState !== WebSocket.OPEN) return;
      if (busy || learnerSpeaking) {
        pendingResponse = request;
        return;
      }
      busy = true;
      interrupted = false;
      status('thinking');
      if (request.speech) {
        scriptedSpeech = request.speech;
        forward({ type: 'speech_text_buffer.commit', text: request.speech });
      } else {
        forward({ type: 'response.create', ...(request.instructions && {
          response: { instructions: `${prompt}\n本轮导演任务：${request.instructions}` },
        }) });
      }
    }
    function addText(text: string, role: 'user' | 'system' = 'user') {
      const content = [{ type: 'input_text', text }];
      const message = { type: 'message', role, content };
      forward(openai
        ? { type: 'conversation.item.create', item: message }
        : { type: 'conversation.item.create', items: [
            { ...message, role: 'user', id: randomUUID() },
            { type: 'message', role: 'assistant', id: randomUUID(), content: [{ type: 'input_text', text: '收到。' }] },
          ] });
    }
    function handleDirective(directive: DirectorDirective) {
      const { kind } = directive;
      if (kind === 'set_proactive_mode') {
        proactive = directive.mode;
        lastActivity = Date.now();
      }
      if (kind === 'present_prepared_question') preparedQuestion = true;
      if (kind === 'clear_blackboard') {
        preparedQuestion = false;
        pendingResponse = undefined;
      }
      addText(`伴学导演指令：${JSON.stringify(directive)}`, 'system');
      if (kind === 'present_prepared_question') {
        createResponse(openai ? { instructions: '自然引出小黑板上的预设题，等学习者先思考。不要念出判定要点或答案。' }
          : { speech: `我们停一下，看看小黑板。 ${directive.card.body}` });
      } else if (kind === 'request_prepared_hint') {
        createResponse(openai ? { instructions: '使用导演刚提供的提示策略，只给这一级的一条提示，等学习者思考。不要揭示答案。' }
          : { speech: directive.fallbackText });
      }
    }
    function handleTool(call: ToolCall) {
      if (handledCalls.has(call.call_id)) return;
      handledCalls.add(call.call_id);
      const turn = toolTurn;
      const checkpoint = Object.hasOwn(toolDefinitions, call.name);
      turn.continueAfterTools ||= openai || !checkpoint;
      busy = true;
      const payload = asRecord(parseJson<unknown>(call.arguments));
      const complete = (result: object) => {
        if (turn !== toolTurn || interrupted || closingSession || client.readyState !== WebSocket.OPEN) return;
        if ('silent' in result && result.silent) turn.continueAfterTools = false;
        let payloadResult: object = result;
        let frameUrl: string | undefined;
        if (call.name === 'get_current_frame' && 'imageDataUrl' in result && typeof result.imageDataUrl === 'string') {
          const { imageDataUrl, ...meta } = result as Record<string, unknown> & { imageDataUrl: string };
          payloadResult = meta;
          frameUrl = imageDataUrl;
        }
        const output = JSON.stringify(payloadResult);
        forward(openai
          ? { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: call.call_id, output } }
          : { type: 'conversation.item.create', items: [
              { role: 'tool', call_id: call.call_id, content: [{ type: 'input_text', text: output }] },
            ] });
        if (frameUrl && openai && config?.supportsVisionFrames) {
          forward({
            type: 'conversation.item.create',
            item: { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: frameUrl }] },
          });
        }
      };
      if (payload && !checkpoint) {
        const execution = call.name === 'lookup_graph_or_fts' && !controlPlane.getSession(sessionId)
          ? controlPlane.lookupGraphOrFts({ ...payload, learnerId, sessionWorkId: undefined, sessionAtomId: undefined })
          : controlPlane.callTool(sessionId, call.name, payload);
        const pending = execution.then(complete, error => complete({ error: error.message }))
          .finally(() => turn.pending.delete(pending));
        turn.pending.add(pending);
        return;
      }
      const accepted = Boolean(payload && checkpoint);
      if (accepted) send({ type: 'tool_proposal', name: call.name as ToolName, payload });
      complete({ accepted });
    }
    function finishResponse() {
      const next = pendingResponse ?? (!interrupted && toolTurn.continueAfterTools ? {} : undefined);
      toolTurn = { pending: new Set(), done: false, continueAfterTools: false };
      busy = false;
      interrupted = false;
      pendingResponse = undefined;
      if (next) createResponse(next);
      else status(learnerSpeaking ? 'listening' : 'watching');
    }
    function onUpstream(data: RawData) {
      const event = parseJson<UpstreamEvent>(data);
      if (!event) return fail('实时模型返回了无效消息。');
      switch (event.type) {
        case 'error':
          if (event.error?.code === 'response_cancel_not_active') return;
          if (event.error?.code === 'conversation_already_has_active_response') return;
          return fail(event.error?.message || event.message || '实时模型返回错误。');
        case 'session.updated':
        case 'session.created':
          if (ready || (openai && event.type === 'session.created')) return;
          ready = true;
          lastActivity = Date.now();
          send({
            type: 'ready', provider: config!.provider,
            supportsVisionFrames: config!.supportsVisionFrames, supportsProactive: config!.supportsProactive,
          });
          return status('watching');
        case 'input_audio_buffer.speech_started':
        case 'conversation.item.input_audio_transcription.started':
          learnerSpeaking = true;
          lastActivity = Date.now();
          return status('listening');
        case 'input_audio_buffer.speech_stopped':
        case 'input_audio_buffer.committed':
          learnerSpeaking = false;
          return status('thinking');
        case 'conversation.item.input_audio_transcription.delta':
          learnerText += event.delta || '';
          return send({ type: 'transcript', role: 'learner', text: learnerText, final: false });
        case 'conversation.item.input_audio_transcription.completed':
          learnerSpeaking = false;
          lastActivity = Date.now();
          send({ type: 'transcript', role: 'learner', text: event.transcript || event.text || learnerText, final: true });
          learnerText = '';
          return;
        case 'conversation.item.input_audio_transcription.failed':
          learnerSpeaking = false;
          learnerText = '';
          if (!busy) status('watching');
          return;
        case 'response.created':
          if (toolTurn.done) toolTurn = { pending: new Set(), done: false, continueAfterTools: false };
          busy = true;
          tutorText = '';
          if (!interrupted) status('thinking');
          return;
        case 'response.output_audio.started':
        case 'response.output_audio.delta':
        case 'response.audio.delta':
          if (interrupted || learnerSpeaking) return;
          status('speaking');
          busy = true;
          if (event.delta) send({ type: 'audio', audio: event.delta });
          return;
        case 'response.output_audio_transcript.delta':
        case 'response.audio_transcript.delta':
        case 'response.output_text.delta':
        case 'response.text.delta':
          if (interrupted || learnerSpeaking) return;
          tutorText += event.delta || '';
          return send({ type: 'transcript', role: 'tutor', text: tutorText, final: false });
        case 'response.output_audio_transcript.done':
        case 'response.audio_transcript.done':
        case 'response.output_text.done':
        case 'response.text.done':
          if (interrupted || learnerSpeaking) return;
          send({ type: 'transcript', role: 'tutor', text: event.transcript || event.text || tutorText || scriptedSpeech || '', final: true });
          scriptedSpeech = undefined;
          return;
        case 'response.function_call_arguments.done':
          if (interrupted || toolTurn.done || closingSession || client.readyState !== WebSocket.OPEN) return;
          if (!openai && event.items) {
            event.items.forEach(handleTool);
          } else if (event.call_id) handleTool(event as ToolCall);
          return;
        case 'response.canceled':
        case 'response.done': {
          const cancelled = event.type === 'response.canceled' || event.response?.status === 'cancelled';
          if (cancelled) interrupted = true;
          if (toolTurn.done && !interrupted) return;
          if (openai && !interrupted && !closingSession && client.readyState === WebSocket.OPEN) {
            event.response?.output?.filter(item => item.type === 'function_call').forEach(handleTool);
          }
          if (scriptedSpeech && !interrupted && event.type === 'response.done') {
            send({ type: 'transcript', role: 'tutor', text: scriptedSpeech, final: true });
          }
          scriptedSpeech = undefined;
          tutorText = '';
          lastActivity = Date.now();
          const turn = toolTurn;
          if (interrupted || !turn.pending.size) return finishResponse();
          turn.done = true;
          void Promise.all(turn.pending).then(() => {
            if (turn === toolTurn && !closingSession && client.readyState === WebSocket.OPEN) finishResponse();
          });
          return;
        }
        case 'session.closed':
          if (closingSession) return closeUpstream();
          return fail('实时通话已结束。');
      }
    }
    function start({ alignment, instructions, staticPrefix, dynamicSuffix, asrLanguage, proactiveSpeaking }: Start) {
      if (!config) return fail(unavailable, 1000);
      if (!alignment) return fail('缺少伴学对齐信息。', 1008);
      sessionId = alignment.sessionId;
      learnerId = alignment.learnerBrief.learnerId;
      proactive = proactiveSpeaking ?? alignment.proactiveSpeaking;
      prompt = [
        staticPrefix || instructions || formatAlignmentInstructions(alignment),
        ...(dynamicSuffix ? [dynamicSuffix] : []),
        '导演指令中的判定要点只供内部参考。作答和提示报告由导演处理，舞台工具会直接展示内容。',
        '主动开口以导演最新模式为准，画面和播放位置更新只作为对话背景。',
      ].join('\n');
      const session = controlPlane.getSession(sessionId);
      if (session) {
        const base = prompt;
        if (session.prewarmedBrief) prompt = base + '\n' + formatPrewarmBriefInjection(session.prewarmedBrief);
        const unsubscribe = controlPlane.subscribeStage(sessionId, event => {
          if (event.type !== 'prewarm_ready') return;
          const next = base + '\n' + formatPrewarmBriefInjection(event.brief);
          if (prompt === next) return;
          prompt = next;
          if (openai && upstream?.readyState === WebSocket.OPEN) {
            forward({ type: 'session.update', session: { type: 'realtime', instructions: prompt } });
          }
        });
        client.once('close', unsubscribe);
      }
      upstream = new WebSocket(config.url, { headers: config.headers, perMessageDeflate: false, handshakeTimeout: 10_000 });
      upstream.on('open', () => {
        if (!openai) {
          forward({
            type: 'session.create',
            session: { ...doubaoRealtimeSession({
              instructions: prompt, model: env.DOUBAO_REALTIME_MODEL || undefined,
              speaker: env.DOUBAO_REALTIME_SPEAKER || undefined,
            }), tools },
            extension: { dialog: { extra: { strict_audit: true, enable_music: false } } },
          });
          return;
        }
        const format = { type: 'audio/pcm', rate: 24000 };
        const language = asrLanguage?.trim().toLowerCase();
        forward({
          type: 'session.update',
          session: {
            type: 'realtime', instructions: prompt, tools, output_modalities: ['audio'],
            audio: {
              input: {
                format, turn_detection: { type: 'server_vad' },
                transcription: { model: 'gpt-4o-mini-transcribe', ...(language && language !== 'auto' && {
                  language: language.split('-')[0],
                }) },
              },
              output: { format },
            },
          },
        });
      });
      upstream.on('message', onUpstream);
      upstream.on('error', () => fail('无法连接实时模型。'));
      upstream.on('close', () => {
        clearTimeout(closeTimer);
        if (!closingSession) fail('实时通话已断开。');
      });
    }

    function onBrowser(message: BrowserMessage) {
      if (message.type === 'start' && !upstream) return start(message);
      if (message.type === 'end') {
        endUpstream();
        client.close();
        return;
      }
      if (!ready) return;
      switch (message.type) {
        case 'audio':
          forward({ type: 'input_audio_buffer.append', audio: openai ? resample(message.audio) : message.audio });
          return;
        case 'frame': {
          if (controlPlane.getSession(sessionId)) {
            imageBytes(message.imageDataUrl);
            controlPlane.updateFrame(sessionId, { imageDataUrl: message.imageDataUrl, note: message.note });
          }
          if (!config?.supportsVisionFrames) return;
          const content = [{ type: 'input_image', image_url: message.imageDataUrl }, ...(message.note
            ? [{ type: 'input_text', text: message.note }] : [])];
          forward({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content } });
          const cooldown = proactive === 'active' ? 20_000 : 45_000;
          if (proactive !== 'off' && !busy && !learnerSpeaking && !preparedQuestion && Date.now() - lastActivity >= cooldown) {
            lastActivity = Date.now();
            createResponse({ instructions: '仅在最新画面出现值得提醒的学习重点时，主动说一句简短的话。其余时候保持安静。' });
          }
          return;
        }
        case 'directive':
          return handleDirective(message.directive);
        case 'text':
          addText(message.text);
          if (openai) createResponse();
          return;
        case 'interrupt':
          interrupted = busy;
          pendingResponse = undefined;
          toolTurn.continueAfterTools = false;
          lastActivity = Date.now();
          forward({ type: 'response.cancel' });
          if (openai) forward({ type: 'input_audio_buffer.clear' });
          if (toolTurn.done) finishResponse();
          currentStatus = '';
          return status(learnerSpeaking ? 'listening' : 'watching');
      }
    }
    client.on('message', data => {
      const message = parseJson<BrowserMessage>(data);
      if (!message) return fail('实时通话消息无效。', 1008);
      try { onBrowser(message); } catch { fail('实时通话消息无效。', 1008); }
    });
    client.on('error', closeUpstream);
    client.on('close', endUpstream);
  });
  return server;
}
