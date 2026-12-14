import { formatPrewarmBriefInjection, renderPromptTemplate } from './prompt-templates.js';
import { asRecord } from '@education-software/contracts/primitives';
import type { CompanionControlPlane } from './companion-control-plane.js';

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const readOnlyTools = new Set(['get_session_brief', 'get_current_frame', 'lookup_graph_or_fts']);

type LiveCompanionConfig = {
  disableSideEffectTools?: boolean;
  sessionId?: string;
  controlPlane?: CompanionControlPlane;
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

export function imageBytes(dataUrl: unknown): number {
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
  if (!body || (body.mode !== 'camera' && body.mode !== 'screen' && body.mode !== 'web_player')) {
    throw new LiveCompanionError(400, '请选择摄像头或共享屏幕');
  }
  const { mode, imageDataUrl } = body;
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  const images = Array.isArray(body.imageDataUrls) && body.imageDataUrls.length
    ? body.imageDataUrls.slice(-3)
    : imageDataUrl === undefined ? [] : [imageDataUrl];
  const frameBytes = images.reduce<number>((total, image) => total + imageBytes(image), 0);
  const frameCaptured = Boolean(frameBytes);
  if (!question && !frameCaptured) throw new LiveCompanionError(400, '请提供问题或一张画面');

  const sessionId = config.sessionId ?? body.sessionId;
  if (sessionId !== undefined && typeof sessionId !== 'string') throw new LiveCompanionError(400, 'Invalid sessionId');
  const plane = config.controlPlane;
  if (plane && sessionId && images.length) plane.updateFrame(sessionId, { imageDataUrl: images.at(-1)!, note: question || undefined });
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
    : mode === 'web_player'
      ? '画面来自网页播放器。'
      : '画面来自共享屏幕，可能是浏览器、视频或游戏窗口。';
  const alignment = typeof body.alignmentInstructions === 'string' ? body.alignmentInstructions.trim() : '';
  const brief = plane && sessionId ? plane.getSession(sessionId)?.prewarmedBrief : undefined;
  let system = renderPromptTemplate('companion/turn-system.md', { source, alignment: alignment || '用简短易懂的中文口语回答。' });
  if (brief) system += '\n' + formatPrewarmBriefInjection(brief);
  const history = Array.isArray(body.history) ? body.history.slice(-10).flatMap(turn => {
    const entry = asRecord(turn);
    if ((entry?.role === 'user' || entry?.role === 'assistant') && typeof entry.text === 'string') {
      return [{ role: entry.role, content: entry.text }];
    }
    return [];
  }) : [];
  const prompt = question || '请讲解这张画面里最值得注意的内容。';
  const sceneHint = typeof body.sceneHint === 'string' && body.sceneHint.trim();
  const excerpt = typeof body.lessonExcerpt === 'string' && body.lessonExcerpt.trim();
  const text = [
    sceneHint && `学习者补充的场景：${sceneHint}`,
    excerpt && `当前进度附近的课程摘录（作为参考资料）：\n${excerpt}`,
    images.length > 1 && '画面按时间从早到晚排列，最后一张是提问时的画面。',
    prompt,
  ].filter(Boolean).join('\n');
  const messages: object[] = [
    { role: 'system', content: system },
    ...history,
    {
      role: 'user',
      content: [{ type: 'text', text }, ...images.map(url => ({ type: 'image_url', image_url: { url } }))],
    },
  ];
  const tools = plane && sessionId ? plane.getOpenAiTools().filter(tool =>
    !config.disableSideEffectTools || readOnlyTools.has(tool.function.name)) : undefined;
  const toolCalls: { name: string; result: object }[] = [];
  let reply: unknown;
  for (let round = 0; round < 4; round++) {
    let message;
    try {
      const response = await (config.fetchImpl ?? fetch)(`${config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: config.model, messages, tools }),
        signal: config.signal,
      });
      if (!response.ok) throw new LiveCompanionError(502, `讲解模型返回 HTTP ${response.status}`);
      message = (await response.json())?.choices?.[0]?.message;
    } catch (error) {
      if (config.signal?.aborted || error instanceof LiveCompanionError) throw error;
      throw new LiveCompanionError(502, '暂时无法连接讲解模型，请稍后重试');
    }
    reply = message?.content;
    if (!plane || !sessionId || !message?.tool_calls?.length) break;
    messages.push(message);
    const pendingFrameUrls: string[] = [];
    for (const call of message.tool_calls) {
      const { name, arguments: args } = call.function;
      if (config.disableSideEffectTools && !readOnlyTools.has(name)) throw new LiveCompanionError(502, '讲解模型请求了已禁用的工具');
      let result;
      try {
        result = await plane.callTool(sessionId, name, JSON.parse(args || '{}'));
      } catch (error) {
        if (!(error instanceof SyntaxError || (error instanceof Error && 'statusCode' in error))) throw error;
        result = { error: error.message };
      }
      toolCalls.push({ name, result });
      if (name === 'get_current_frame' && 'imageDataUrl' in result && typeof result.imageDataUrl === 'string') {
        const { imageDataUrl, ...meta } = result as Record<string, unknown> & { imageDataUrl: string };
        pendingFrameUrls.push(imageDataUrl);
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(meta) });
      } else {
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    if (pendingFrameUrls.length) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: '以下是刚刚获取的当前画面。' },
          ...pendingFrameUrls.map(url => ({ type: 'image_url', image_url: { url } })),
        ],
      });
    }
    if (toolCalls.some(call => 'silent' in call.result && call.result.silent)) {
      const speech = typeof reply === 'string' ? reply.trim() : '';
      return { mode: 'live' as const, reply: speech, silent: !speech, toolCalls, frameCaptured, frameBytes };
    }
  }
  if (typeof reply !== 'string' || !reply.trim()) throw new LiveCompanionError(502, '讲解模型没有返回文字');
  return { mode: 'live' as const, reply: reply.trim(), frameCaptured, frameBytes, ...(tools && { toolCalls }) };
}
