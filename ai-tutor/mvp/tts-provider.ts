export const MAX_TTS_TEXT_CHARS = 4_000;
export const MAX_TTS_AUDIO_BYTES = 16 * 1024 * 1024;

export class TTSHTTPError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message);
    this.name = 'TTSHTTPError';
  }
}

function audioContentType(response: Response) {
  return String(response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
}

export async function synthesizeRemoteTTS(request: { text?: unknown }, options: {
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

  let response;
  try {
    response = await options.fetchImpl(`${options.baseUrl}/audio/speech`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${options.apiKey}`,
      },
      body: JSON.stringify({
        model: options.model,
        voice: options.voice,
        input: text,
        response_format: 'mp3',
      }),
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new TTSHTTPError(499, 'cancelled', 'TTS 请求已取消');
    }
    throw new TTSHTTPError(502, 'provider_network_error', '远端 TTS Provider 连接失败');
  }
  if (!response.ok) {
    throw new TTSHTTPError(502, 'provider_http_error', `远端 TTS Provider 返回 ${response.status}`);
  }

  const contentType = audioContentType(response);
  if (!contentType.startsWith('audio/')) {
    throw new TTSHTTPError(502, 'invalid_audio_type', '远端 TTS Provider 没有返回音频');
  }
  const maxAudioBytes = options.maxAudioBytes ?? MAX_TTS_AUDIO_BYTES;
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxAudioBytes) {
    throw new TTSHTTPError(502, 'audio_too_large', '远端 TTS 音频超过大小限制');
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength === 0) {
    throw new TTSHTTPError(502, 'empty_audio', '远端 TTS Provider 返回了空音频');
  }
  if (bytes.byteLength > maxAudioBytes) {
    throw new TTSHTTPError(502, 'audio_too_large', '远端 TTS 音频超过大小限制');
  }
  return {
    bytes,
    contentType,
    provider: {
      kind: 'remote_tts',
      modelRef: options.model,
      supportsCancellation: true,
    },
  };
}
