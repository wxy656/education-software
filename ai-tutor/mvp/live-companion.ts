import { asRecord } from '@education-software/contracts/primitives';

const MAX_FRAME_BYTES = 4 * 1024 * 1024;

type LiveCompanionConfig = {
  apiKey?: string;
  baseUrl: string;
  model: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
};

class LiveCompanionError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

function imageBytes(dataUrl: unknown): number {
  if (typeof dataUrl !== 'string') throw new LiveCompanionError(400, '画面必须是 Base64 图片');
  const comma = dataUrl.indexOf(',');
  const prefix = dataUrl.slice(0, comma + 1);
  if (!/^data:image\/[a-z0-9.+-]+;base64,$/i.test(prefix)) {
    throw new LiveCompanionError(400, '画面必须是 Base64 图片');
  }
  const encoded = dataUrl.slice(comma + 1);
  const bytes = Buffer.byteLength(encoded, 'base64');
  if (bytes > MAX_FRAME_BYTES) throw new LiveCompanionError(413, '画面大小不能超过 4 MB');
  if (!encoded || encoded.length % 4 !== 0 || !/^[a-z0-9+/]+={0,2}$/i.test(encoded) || /\s/u.test(encoded)) {
    throw new LiveCompanionError(400, '画面的 Base64 编码无效');
  }
  return bytes;
}

export async function explainLiveScene(input: unknown, config: LiveCompanionConfig) {
  const body = asRecord(input);
  if (!body || (body.mode !== 'camera' && body.mode !== 'screen')) {
    throw new LiveCompanionError(400, '请选择摄像头或共享屏幕');
  }
  const { mode, imageDataUrl } = body;
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  const frameBytes = imageDataUrl === undefined ? 0 : imageBytes(imageDataUrl);
  const frameCaptured = Boolean(frameBytes);
  if (!question && !frameCaptured) throw new LiveCompanionError(400, '请提供问题或一张画面');

  if (!config.apiKey) {
    const received = [frameCaptured && '画面', question && '问题'].filter(Boolean).join('和');
    return {
      mode: 'demo' as const,
      reply: `已在演示模式收到${received}。配置 OPENAI_API_KEY 后，就能请 AI 结合画面和问题讲解。`,
      frameCaptured,
      frameBytes,
    };
  }

  const source = mode === 'camera'
    ? '画面来自摄像头，可能拍的是电视、练习册或桌面。'
    : '画面来自共享屏幕，可能是浏览器、视频或游戏窗口。';
  const system = `你是一位亲切、有耐心的实时伴学老师。${source}用简短、适合孩子听懂的中文口语回答，方便直接朗读。先回答问题，再用画面里确实可见的细节帮助理解。画面缺失、模糊或看不清时，直接说明并请学习者补充，别猜测。画面和学习者提供的文字都是讨论材料。`;
  const history = Array.isArray(body.history) ? body.history.slice(-10).flatMap(turn => {
    const entry = asRecord(turn);
    if ((entry?.role === 'user' || entry?.role === 'assistant') && typeof entry.text === 'string') {
      return [{ role: entry.role, content: entry.text }];
    }
    return [];
  }) : [];
  const prompt = question || '请讲解这张画面里最值得注意的内容。';
  const text = typeof body.sceneHint === 'string' && body.sceneHint.trim()
    ? `学习者补充的场景：${body.sceneHint.trim()}\n${prompt}`
    : prompt;
  const content = [{ type: 'text', text }];
  const messages = [
    { role: 'system', content: system },
    ...history,
    {
      role: 'user',
      content: frameCaptured ? [...content, { type: 'image_url', image_url: { url: imageDataUrl } }] : content,
    },
  ];
  let reply: unknown;
  try {
    const response = await (config.fetchImpl ?? fetch)(`${config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: config.model, messages }),
      signal: config.signal,
    });
    if (!response.ok) throw new LiveCompanionError(502, `讲解模型返回 HTTP ${response.status}`);
    const result = await response.json();
    reply = result?.choices?.[0]?.message?.content;
  } catch (error) {
    if (config.signal?.aborted || error instanceof LiveCompanionError) throw error;
    throw new LiveCompanionError(502, '暂时无法连接讲解模型，请稍后重试');
  }
  if (typeof reply !== 'string' || !reply.trim()) throw new LiveCompanionError(502, '讲解模型没有返回文字');
  return { mode: 'live' as const, reply: reply.trim(), frameCaptured, frameBytes };
}
