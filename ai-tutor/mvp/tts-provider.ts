export const MAX_TTS_TEXT_CHARS = 4_000;
export const MAX_TTS_AUDIO_BYTES = 16 * 1024 * 1024;

export const DOUBAO_TTS_DEFAULT_BASE_URL = 'https://voice.cn-beijing.volces.com/api/v3';
export const DOUBAO_TTS_DEFAULT_MODEL = 'doubao-seed-tts-3.0';
export const DOUBAO_TTS_DEFAULT_VOICE = 'multi_female_tuanzi_v3_uranus_bigtts';

export class TTSHTTPError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message);
    this.name = 'TTSHTTPError';
  }
}

function audioContentType(response: Response) {
  return String(response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
}

async function readDoubaoAudio(response: Response, maxAudioBytes: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    while (reader) {
      const { value, done } = await reader.read();
      const lines = (pending + (value ?? '')).split('\n');
      pending = done ? '' : lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        let event;
        try { event = JSON.parse(line); }
        catch { throw new TTSHTTPError(502, 'invalid_audio_type', '豆包 TTS 返回了无效数据'); }
        if (event?.event === 'error') throw new TTSHTTPError(502, 'provider_http_error', '豆包 TTS 合成失败');
        if (event?.event !== 'audio' || typeof event.audio !== 'string' || !event.audio) continue;
        const chunk = Buffer.from(event.audio, 'base64');
        size += chunk.length;
        if (size > maxAudioBytes) throw new TTSHTTPError(502, 'audio_too_large', '远端 TTS 音频超过大小限制');
        chunks.push(chunk);
      }
      if (done) break;
    }
  } catch (error) {
    await reader?.cancel().catch(() => {});
    throw error;
  }
  return Buffer.concat(chunks, size);
}

export async function synthesizeRemoteTTS(request: { text?: unknown }, options: {
  provider?: 'openai' | 'doubao';
  apiKey?: string; baseUrl: string; model: string; voice: string; fetchImpl: typeof fetch;
  maxTextChars?: number; maxAudioBytes?: number; signal?: AbortSignal;
}) {
  const text = typeof request.text === 'string' ? request.text.trim() : '';
  if (!text) throw new TTSHTTPError(400, 'invalid_text', '朗读文字不能为空');
  if (text.length > (options.maxTextChars ?? MAX_TTS_TEXT_CHARS)) {
    throw new TTSHTTPError(413, 'text_too_long', '朗读文字超过长度限制');
  }
  if (!options.apiKey) {
    throw new TTSHTTPError(503, 'provider_unavailable', '未配置远端 TTS Provider');
  }

  const { provider = 'openai', baseUrl, apiKey, model, voice, signal } = options;
  const maxAudioBytes = options.maxAudioBytes ?? MAX_TTS_AUDIO_BYTES;
  let bytes: Buffer;
  let contentType: string;
  try {
    const response = provider === 'doubao'
      ? await options.fetchImpl(`${baseUrl}/text-to-speech/${encodeURIComponent(voice)}/streaming`, {
          method: 'POST', signal,
          headers: { 'Content-Type': 'application/json', 'X-Api-Key': apiKey },
          body: JSON.stringify({ text, model_id: model, enable_subtitle: false }),
        })
      : await options.fetchImpl(`${baseUrl}/audio/speech`, {
          method: 'POST', signal,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model, voice, input: text, response_format: 'mp3' }),
        });
    if (!response.ok) {
      throw new TTSHTTPError(502, 'provider_http_error', `远端 TTS Provider 返回 ${response.status}`);
    }
    if (provider === 'doubao') {
      contentType = 'audio/mpeg';
      bytes = await readDoubaoAudio(response, maxAudioBytes);
    } else {
      contentType = audioContentType(response);
      if (!contentType.startsWith('audio/')) {
        throw new TTSHTTPError(502, 'invalid_audio_type', '远端 TTS Provider 没有返回音频');
      }
      const declaredLength = Number(response.headers.get('content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > maxAudioBytes) {
        throw new TTSHTTPError(502, 'audio_too_large', '远端 TTS 音频超过大小限制');
      }
      bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.byteLength > maxAudioBytes) {
        throw new TTSHTTPError(502, 'audio_too_large', '远端 TTS 音频超过大小限制');
      }
    }
  } catch (error) {
    if (error instanceof TTSHTTPError) throw error;
    if (error instanceof Error && error.name === 'AbortError') {
      throw new TTSHTTPError(499, 'cancelled', 'TTS 请求已取消');
    }
    throw new TTSHTTPError(502, 'provider_network_error', '远端 TTS Provider 连接失败');
  }
  if (!bytes.length) throw new TTSHTTPError(502, 'empty_audio', '远端 TTS Provider 返回了空音频');
  return {
    bytes, contentType,
    provider: { kind: 'remote_tts', provider, modelRef: model, supportsCancellation: true },
  };
}
