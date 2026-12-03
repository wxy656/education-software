import type { Question } from '@education-software/contracts/practice';

export interface PracticeExplanationInput {
  question: Question;
  selectedOptionIds: string[];
  correctOptionIds: string[];
}

export type PracticeExplanationConfig = {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
} & (
  | { mode: 'direct'; baseUrl: string; apiKey: string; model: string }
  | { mode: 'proxy'; endpoint: string }
);

export interface PracticeExplanation {
  explanation: string;
  mode: 'live' | 'demo';
}

function tutorMessages({ question, selectedOptionIds, correctOptionIds }: PracticeExplanationInput) {
  const describe = (ids: string[]) => question.options
    .filter((option) => ids.includes(option.id))
    .map((option) => `${option.label}、${option.text}`).join('；');
  return [
    {
      role: 'system',
      content: '你是给孩子讲题的老师。用简单、鼓励的中文口语讲约120到180字，方便朗读。先说选错或漏选在哪里；如果答对了，就肯定答案。再简单讲清正确答案，最后给一句记忆小提示。以正确答案和题库解析为依据，不编造题外事实。只输出讲解正文。',
    },
    {
      role: 'user',
      content: [
        `题目：${question.stem}`,
        `所选答案：${describe(selectedOptionIds)}`,
        `正确答案：${describe(correctOptionIds)}`,
        question.explanation ? `题库解析：${question.explanation}` : '',
      ].filter(Boolean).join('\n'),
    },
  ];
}

export async function explainWrongPracticeQuestion(
  input: PracticeExplanationInput, config: PracticeExplanationConfig,
): Promise<PracticeExplanation> {
  const direct = config.mode === 'direct';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (direct) headers.Authorization = `Bearer ${config.apiKey}`;
  const response = await (config.fetchImpl ?? fetch)(
    direct ? `${config.baseUrl.replace(/\/+$/, '')}/chat/completions` : config.endpoint,
    {
      method: 'POST', headers, signal: config.signal,
      body: JSON.stringify(direct ? { model: config.model, messages: tutorMessages(input) } : input),
    },
  );
  if (!response.ok) throw new Error(`AI 讲解请求失败（HTTP ${response.status}）`);
  const data = await response.json();
  const mode = direct ? 'live' : data?.mode;
  const explanation = direct ? data?.choices?.[0]?.message?.content : data?.explanation;
  if ((mode !== 'live' && mode !== 'demo') || typeof explanation !== 'string' || !explanation.trim()) {
    throw new Error('AI 服务未返回讲解');
  }
  return { explanation: explanation.trim(), mode };
}
