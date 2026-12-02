import { setTimeout as delay } from 'node:timers/promises';

export const stages = ['inspect', 'transcript', 'concepts', 'timeline', 'publish'] as const;
export const stageLabels = ['检查文件', '生成模拟字幕', '生成模拟知识点', '配置模拟时间轴', '校验并发布'];

type MockStage = Exclude<typeof stages[number], 'publish'>;
export interface MockStageResult {
  mode?: string;
  title?: string;
  note?: string;
  segments?: { start: number; end: number; text: string }[];
  concepts?: { id: string; title: string; start: number; end: number; description: string }[];
  questions?: { at: number; question: string; answer: string }[];
}

export async function processMockStage(stage: MockStage, { title, signal }: {
  title: string; file: string; signal: AbortSignal;
}): Promise<MockStageResult> {
  await delay(600, undefined, { signal });
  if (stage === 'inspect') return { mode: 'mock', title, note: '未执行媒体解码或内容分析' };
  if (stage === 'transcript') return { segments: [{ start: 0, end: 5, text: '【模拟字幕】这里只演示字幕显示，不是视频转写结果。' }] };
  if (stage === 'concepts') return { concepts: [{ id: 'mock-concept', title: '模拟知识点', start: 0, end: 5, description: '此内容用于验证流水线，与视频实际内容无关。' }] };
  if (stage === 'timeline') return { questions: [{ at: 2, question: '【模拟问题】你能看到字幕和知识点吗？', answer: '这是界面演示问题。' }] };
  throw new Error('未知模拟处理阶段');
}

export function validateMockResult(result: Partial<Record<MockStage, MockStageResult>>) {
  if (result.inspect?.mode !== 'mock' || !result.transcript?.segments?.length || !result.concepts?.concepts?.length || !result.timeline?.questions?.length) {
    throw new Error('模拟分析产物不完整');
  }
  for (const item of result.transcript.segments) {
    if (!(item.start >= 0 && item.end > item.start) || typeof item.text !== 'string') throw new Error('字幕格式无效');
  }
  for (const item of result.timeline.questions) {
    if (!Number.isFinite(item.at) || item.at < 0) throw new Error('提问时间无效');
  }
}
