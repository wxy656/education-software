export const MAX_LIVE_ASR_AUDIO_BYTES = 16 * 1024 * 1024;

export class LiveASRHTTPError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = 'LiveASRHTTPError';
    this.statusCode = statusCode;
  }
}

function header(req, name) {
  const value = req.headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

export async function readLiveASRAudio(req, maxBytes = MAX_LIVE_ASR_AUDIO_BYTES) {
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

function numberTokens(text) {
  return String(text).match(/[+-]?\d+(?:[.,]\d+)?%?/gu) || [];
}

function hasNumberConflict(text, alternatives) {
  const primary = numberTokens(text);
  if (primary.length === 0) return false;
  return alternatives.some(alternative => {
    const candidate = numberTokens(alternative);
    return candidate.length !== primary.length || candidate.some((value, index) => value !== primary[index]);
  });
}

export function remoteCandidateFromResponse(data, confidenceThreshold = 0.75) {
  const text = String(data?.text || '').trim();
  if (!text) throw new LiveASRHTTPError(502, '语音转写 Provider 返回了空结果');
  const confidence = Number.isFinite(data?.confidence) && data.confidence >= 0 && data.confidence <= 1
    ? Number(data.confidence)
    : null;
  const alternatives = Array.isArray(data?.alternatives)
    ? [...new Set(data.alternatives.map(value => String(value).trim()).filter(value => value && value !== text))]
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

export async function transcribeBufferedLiveAudio(req, options) {
  if (!options.apiKey) throw new LiveASRHTTPError(503, '未配置远端语音转写 Provider');
  const { bytes, contentType } = await readLiveASRAudio(req, options.maxBytes);
  const blob = new Blob([bytes], { type: contentType });
  const form = new FormData();
  form.append('file', blob, contentType === 'audio/webm' ? 'learner.webm' : 'learner-audio');
  form.append('model', options.model);
  form.append('language', options.language || 'zh');
  const response = await options.fetchImpl(`${options.baseUrl}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${options.apiKey}` },
    body: form,
  });
  if (!response.ok) {
    throw new LiveASRHTTPError(502, `远端语音转写 Provider 返回 ${response.status}`);
  }
  const candidate = remoteCandidateFromResponse(await response.json(), options.confidenceThreshold);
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
