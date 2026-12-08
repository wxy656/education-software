import type { LanguagePolicy, SubjectAdapter, SubjectAdapterRegistry } from '@education-software/contracts';
import type { Question } from '@education-software/contracts/practice';
import { createDefaultSubjectAdapterRegistry, ENGLISH_EARLY_NATIVE_LANGUAGE_POLICY } from './subjects/index.js';

export interface PracticeExplanationInput {
  question: Question;
  selectedOptionIds: string[];
  correctOptionIds: string[];
  subjectId?: string;
  languagePolicy?: LanguagePolicy;
  subjectAdapter?: SubjectAdapter;
  subjectRegistry?: SubjectAdapterRegistry;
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

export function buildPracticeExplainerMessages(
  input: PracticeExplanationInput,
): Array<{ role: 'system' | 'user'; content: string }> {
  const { question, selectedOptionIds, correctOptionIds, languagePolicy, subjectAdapter } = input;
  if (languagePolicy || subjectAdapter) {
    const adapter = subjectAdapter
      ?? (input.subjectRegistry ?? createDefaultSubjectAdapterRegistry()).require(input.subjectId ?? 'english');
    const labels = (ids: string[]) => question.options.filter(({ id }) => ids.includes(id)).map(({ label }) => label);
    const { systemPrompt, userPrompt } = adapter.buildPracticeExplainerPrompt({
      policy: languagePolicy ?? ENGLISH_EARLY_NATIVE_LANGUAGE_POLICY,
      questionStem: question.stem,
      optionsSummary: question.options.map(({ label, text }) => `${label}: ${text}`).join(', '),
      selectedLabels: labels(selectedOptionIds),
      correctLabels: labels(correctOptionIds),
      explanation: question.explanation,
    });
    return [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }];
  }

  const describe = (ids: string[]) => question.options
    .filter((option) => ids.includes(option.id))
    .map((option) => `${option.label}、${option.text}`).join('；');
  return [
    {
      role: 'system',
      content: '你是讲解练习题的老师。用简单、鼓励的中文口语讲约120到180字，方便朗读。先说选错或漏选在哪里；如果答对了，就肯定答案。再简单讲清正确答案，最后给一句记忆小提示。以正确答案和题库解析为依据，不编造题外事实。只输出讲解正文。',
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
  const { question, selectedOptionIds, correctOptionIds, subjectId, languagePolicy } = input;
  const payload = direct ? { model: config.model, messages: buildPracticeExplainerMessages(input) } : {
    question,
    selectedOptionIds,
    correctOptionIds,
    ...(subjectId ? { subjectId } : {}),
    ...(languagePolicy ? { languagePolicy } : {}),
  };
  const response = await (config.fetchImpl ?? fetch)(
    direct ? `${config.baseUrl.replace(/\/+$/, '')}/chat/completions` : config.endpoint,
    {
      method: 'POST', headers, signal: config.signal,
      body: JSON.stringify(payload),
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
