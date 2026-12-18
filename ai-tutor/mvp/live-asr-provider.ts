import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { asRecord } from '@education-software/contracts/primitives';
import { WebSocket, WebSocketServer, type RawData } from 'ws';

export const MAX_LIVE_ASR_AUDIO_BYTES = 16 * 1024 * 1024;
export const DOUBAO_ASR_DEFAULT_URL = 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async';
export const DOUBAO_ASR_DEFAULT_RESOURCE_ID = 'volc.seedasr.sauc.duration';

export class LiveASRHTTPError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = 'LiveASRHTTPError';
  }
}

function header(req: IncomingMessage, name: string) {
  const value = req.headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

export async function readLiveASRAudio(req: IncomingMessage, maxBytes = MAX_LIVE_ASR_AUDIO_BYTES) {
  const contentType = String(header(req, 'content-type') || '').split(';', 1)[0].trim().toLowerCase();
  if (!contentType.startsWith('audio/')) {
    throw new LiveASRHTTPError(415, '语音转写只接受 audio/* 内容');
  }
  const declaredLength = Number(header(req, 'content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new LiveASRHTTPError(413, '语音片段超过大小限制');
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > maxBytes) throw new LiveASRHTTPError(413, '语音片段超过大小限制');
    chunks.push(buffer);
  }
  if (size === 0) throw new LiveASRHTTPError(400, '语音片段不能为空');
  return { bytes: Buffer.concat(chunks), contentType };
}

function numberTokens(text: string) {
  return String(text).match(/[+-]?\d+(?:[.,]\d+)?%?/gu) || [];
}

function hasNumberConflict(text: string, alternatives: string[]) {
  const primary = numberTokens(text);
  if (primary.length === 0) return false;
  return alternatives.some(alternative => {
    const candidate = numberTokens(alternative);
    return candidate.length !== primary.length || candidate.some((value, index) => value !== primary[index]);
  });
}

export function remoteCandidateFromResponse(input: unknown, confidenceThreshold = 0.75) {
  const data = asRecord(input);
  const text = typeof data?.text === 'string' ? data.text.trim() : '';
  if (!text) throw new LiveASRHTTPError(502, '语音转写 Provider 返回了空结果');
  const confidence = typeof data?.confidence === 'number' && data.confidence >= 0 && data.confidence <= 1
    ? Number(data.confidence)
    : null;
  const alternatives = Array.isArray(data?.alternatives)
    ? [...new Set(data.alternatives.filter((value): value is string => typeof value === 'string')
      .map(value => value.trim()).filter(value => value && value !== text))]
    : [];
  const confirmationReasons = [];
  if (confidence === null) confirmationReasons.push('confidence_unavailable');
  else if (confidence < confidenceThreshold) confirmationReasons.push('low_confidence');
  if (hasNumberConflict(text, alternatives)) confirmationReasons.push('critical_number_uncertain');
  return {
    text,
    confidence,
    alternatives,
    confirmationRequired: true,
    confirmationReasons,
    eligibleForHighWeightEvidence: false,
  };
}

const bundledFFmpeg = '/opt/dev-python/lib/python3.11/site-packages/imageio_ffmpeg/binaries/ffmpeg-linux-x86_64-v9.0.2';

export function transcodeAudioToWav(bytes: Buffer, contentType: string, ffmpegBin?: string): Promise<Buffer> {
  const bin = ffmpegBin || process.env.FFMPEG_PATH || (existsSync(bundledFFmpeg) ? bundledFFmpeg : 'ffmpeg');
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['-nostdin', '-loglevel', 'error', '-i', 'pipe:0', '-ac', '1', '-ar', '16000', '-f', 'wav', 'pipe:1']);
    const output: Buffer[] = [];
    let error = '';
    child.stdout.on('data', chunk => output.push(chunk));
    child.stderr.on('data', chunk => { error += chunk; });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve(Buffer.concat(output));
      else reject(new LiveASRHTTPError(422, `${contentType} 转码失败：${error.trim()}`));
    });
    child.stdin.end(bytes);
  });
}

type BufferedOptions = {
  transcodeImpl?: typeof transcodeAudioToWav;
  apiKey?: string; baseUrl: string; model: string; language?: string; prompt?: string; fetchImpl: typeof fetch;
  maxBytes?: number; confidenceThreshold?: number;
};

export async function transcribeAudioBytes(bytes: Buffer<ArrayBuffer>, contentType: string, options: BufferedOptions) {
  if (!options.apiKey) throw new LiveASRHTTPError(503, '未配置远端语音转写 Provider');
  const transcode = options.transcodeImpl ?? transcodeAudioToWav;
  const type = contentType.split(';', 1)[0].trim().toLowerCase();
  const ios = ['audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/aac'].includes(type);
  const form = new FormData();
  const extensions: Record<string, string> = {
    'audio/mpeg': 'mp3',
    'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/webm': 'webm',
  };
  form.append('model', options.model);
  const language = options.language?.trim().toLowerCase() || 'zh';
  if (language !== 'auto') form.append('language', language.split('-')[0]);
  const prompt = options.prompt?.trim();
  if (prompt) form.append('prompt', prompt.slice(0, 800));
  async function send(asWav: boolean) {
    const mime = asWav ? 'audio/wav' : type;
    const data = asWav ? new Uint8Array(await transcode(bytes, type)) : bytes;
    form.set('file', new Blob([data], { type: mime }), `learner.${extensions[mime] || 'audio'}`);
    return options.fetchImpl(`${options.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${options.apiKey}` },
      body: form,
    });
  }
  let response = await send(ios);
  if (!ios && type.startsWith('audio/') && [400, 415, 422].includes(response.status)) response = await send(true);
  if (!response.ok) {
    throw new LiveASRHTTPError(502, `远端语音转写 Provider 返回 ${response.status}`);
  }
  return remoteCandidateFromResponse(await response.json(), options.confidenceThreshold);
}

export async function transcribeBufferedLiveAudio(req: IncomingMessage, options: BufferedOptions) {
  const { bytes, contentType } = await readLiveASRAudio(req, options.maxBytes);
  const candidate = await transcribeAudioBytes(bytes, contentType, options);
  const sessionId = String(header(req, 'x-live-asr-session-id') || '').slice(0, 128);
  return {
    sessionId: sessionId || null,
    provider: {
      kind: 'remote_buffered',
      audioChunks: false,
      endpointDetection: false,
      intermediateResults: false,
    },
    ...candidate,
  };
}

const DOUBAO_MESSAGE = {
  clientFullRequest: 0x1,
  clientAudioOnlyRequest: 0x2,
  serverFullResponse: 0x9,
  serverErrorResponse: 0xf,
  positiveSequence: 0x1,
  negativeWithSequence: 0x3,
};

function doubaoHeader(messageType: number, flags: number) {
  return Buffer.from([0x11, (messageType << 4) | flags, 0x11, 0x00]);
}

function doubaoFrame(messageType: number, flags: number, sequence: number, payload: Buffer) {
  const compressed = gzipSync(payload);
  const frame = Buffer.alloc(12 + compressed.length);
  doubaoHeader(messageType, flags).copy(frame, 0);
  frame.writeInt32BE(sequence, 4);
  frame.writeUInt32BE(compressed.length, 8);
  compressed.copy(frame, 12);
  return frame;
}

function doubaoFullRequest(sequence: number, payload: object) {
  return doubaoFrame(
    DOUBAO_MESSAGE.clientFullRequest,
    DOUBAO_MESSAGE.positiveSequence,
    sequence,
    Buffer.from(JSON.stringify(payload)),
  );
}

function doubaoAudioRequest(sequence: number, audio: Buffer, last = false) {
  return doubaoFrame(
    DOUBAO_MESSAGE.clientAudioOnlyRequest,
    last ? DOUBAO_MESSAGE.negativeWithSequence : DOUBAO_MESSAGE.positiveSequence,
    last ? -sequence : sequence,
    audio,
  );
}

function frameBytes(data: RawData): Buffer {
  return Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
}

function parseDoubaoResponse(data: RawData) {
  const message = frameBytes(data);
  if (message.length < 4) throw new Error('豆包 ASR 返回了无效协议包');
  const headerSize = (message[0] & 0x0f) * 4;
  const messageType = message[1] >> 4;
  const flags = message[1] & 0x0f;
  const serialization = message[2] >> 4;
  const compression = message[2] & 0x0f;
  let offset = headerSize;
  let sequence;
  let event;
  if (flags & 0x1) {
    sequence = message.readInt32BE(offset);
    offset += 4;
  }
  const isLast = Boolean(flags & 0x2);
  if (flags & 0x4) {
    event = message.readInt32BE(offset);
    offset += 4;
  }
  let code = 0;
  if (messageType === DOUBAO_MESSAGE.serverFullResponse) {
    offset += 4;
  } else if (messageType === DOUBAO_MESSAGE.serverErrorResponse) {
    code = message.readInt32BE(offset);
    offset += 8;
  }
  if (offset > message.length) throw new Error('豆包 ASR 返回包长度异常');
  let payload = message.subarray(offset);
  if (compression === 0x1 && payload.length) payload = gunzipSync(payload);
  let body;
  if (serialization === 0x1 && payload.length) body = JSON.parse(payload.toString('utf8')) as unknown;
  return { messageType, code, event, isLast, sequence, body };
}

function doubaoTextFromBody(body: unknown) {
  const result = asRecord(asRecord(body)?.result);
  const text = typeof result?.text === 'string' ? result.text.trim() : '';
  const utterances = Array.isArray(result?.utterances) ? result.utterances : [];
  const definite = utterances.some(item => asRecord(item)?.definite === true);
  return { text, definite };
}

export function createDoubaoASRProxy(options: { apiKey?: string; url?: string; resourceId?: string; model?: string } = {}) {
  const server = new WebSocketServer({ noServer: true });
  server.on('connection', client => {
    const apiKey = options.apiKey || '';
    const url = options.url || DOUBAO_ASR_DEFAULT_URL;
    const resourceId = options.resourceId || DOUBAO_ASR_DEFAULT_RESOURCE_ID;
    const model = options.model || 'bigmodel';
    let sequence = 1;
    let stopped = false;
    let stopRequested = false;
    let upstreamReady = false;
    const pendingAudio: Buffer[] = [];
    let latestText = '';
    let latestDefinite = false;

    const sendClient = (message: object) => {
      if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
    };
    const fail = (message: string) => {
      sendClient({ type: 'error', message });
      if (client.readyState === WebSocket.OPEN) client.close(1011);
    };
    const closeUpstream = () => {
      if (upstream && upstream.readyState < WebSocket.CLOSING) upstream.close();
    };

    if (!apiKey) {
      fail('未配置豆包实时语音识别 API Key');
      return;
    }

    const upstream = new WebSocket(url, {
      headers: {
        'X-Api-Key': apiKey,
        'X-Api-Resource-Id': resourceId,
        'X-Api-Request-Id': randomUUID(),
      },
    });
    upstream.binaryType = 'nodebuffer';
    upstream.once('open', () => {
      upstream.send(doubaoFullRequest(sequence++, {
        user: { uid: 'interactive-learning' },
        audio: { format: 'pcm', codec: 'raw', rate: 16000, bits: 16, channel: 1 },
        request: {
          model_name: model,
          enable_nonstream: true,
          enable_itn: true,
          enable_punc: true,
          enable_ddc: false,
          show_utterances: true,
          result_type: 'full',
          end_window_size: 800,
        },
      }));
    });
    upstream.on('message', data => {
      try {
        const response = parseDoubaoResponse(data);
        if (response.code !== 0) {
          fail(`豆包实时语音识别失败（${response.code}）`);
          return;
        }
        if (!upstreamReady) {
          upstreamReady = true;
          sendClient({ type: 'ready' });
          if (upstream.readyState === WebSocket.OPEN) {
            for (const frame of pendingAudio.splice(0)) upstream.send(frame);
          }
          if (stopRequested) upstream.send(doubaoAudioRequest(sequence++, Buffer.alloc(0), true));
        }
        const result = doubaoTextFromBody(response.body);
        if (result.text) {
          latestText = result.text;
          latestDefinite = result.definite;
          sendClient({ type: 'result', text: result.text, definite: result.definite });
        }
        if (stopped && response.isLast) {
          sendClient({ type: 'complete', text: latestText, definite: latestDefinite });
          client.close();
        }
      } catch (error) {
        fail(error instanceof Error ? error.message : '豆包实时语音识别返回异常');
      }
    });
    upstream.on('error', () => fail('豆包实时语音识别连接失败'));
    upstream.on('close', () => {
      if (!stopped && client.readyState === WebSocket.OPEN) fail('豆包实时语音识别连接已关闭');
    });

    client.on('message', (data, isBinary) => {
      if (!isBinary || !upstream || upstream.readyState !== WebSocket.OPEN || stopped) return;
      const frame = doubaoAudioRequest(sequence++, frameBytes(data));
      if (upstreamReady) upstream.send(frame);
      else pendingAudio.push(frame);
    });
    client.on('close', () => closeUpstream());
    client.on('error', () => closeUpstream());
    client.on('message', (data, isBinary) => {
      if (isBinary) return;
      let message;
      try { message = asRecord(JSON.parse(String(data))); } catch { return fail('实时语音控制消息无效'); }
      if (message?.type !== 'stop' || stopped || !upstream || upstream.readyState !== WebSocket.OPEN) return;
      stopped = true;
      if (upstreamReady) upstream.send(doubaoAudioRequest(sequence++, Buffer.alloc(0), true));
      else stopRequested = true;
    });
  });

  return server;
}
