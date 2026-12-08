import { explainWrongPracticeQuestion } from '@education-software/ai-core/practice-explainer';
import { ENGLISH_EARLY_NATIVE_LANGUAGE_POLICY } from '@education-software/ai-core/subjects';
import type { PracticeExplanationInput } from '@education-software/ai-core/practice-explainer';
import type { BankData, Question } from '@education-software/contracts/practice';

export interface AiConfig {
  mode: 'direct' | 'proxy';
  baseUrl: string;
  apiKey: string;
  model: string;
  proxyUrl: string;
}

const CONFIG_KEY = 'shuati.aiConfig.v1';

export function resolveBankLocale(bankMeta?: BankData['meta'], question?: Question): string {
  return question?.audioLocale || bankMeta?.language || 'zh-CN';
}

export function resolvePracticeAiContext(bankMeta?: BankData['meta']) {
  if (bankMeta?.subjectId === 'english' || bankMeta?.language?.toLowerCase().startsWith('en')) {
    return { subjectId: 'english', languagePolicy: ENGLISH_EARLY_NATIVE_LANGUAGE_POLICY };
  }
  return {};
}

export function readAiConfig(): AiConfig | null {
  try {
    const config: AiConfig | null = JSON.parse(localStorage.getItem(CONFIG_KEY) ?? 'null');
    if (config?.mode === 'direct' && config.baseUrl && config.apiKey && config.model) return config;
    if (config?.mode === 'proxy' && config.proxyUrl) return config;
  } catch {
    // Practice remains available when localStorage is unavailable.
  }
  return null;
}

export function saveAiConfig(config: AiConfig | null) {
  if (config) localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
  else localStorage.removeItem(CONFIG_KEY);
}

export function requestAiExplanation(input: PracticeExplanationInput, config: AiConfig, signal: AbortSignal) {
  if (config.mode === 'direct') {
    return explainWrongPracticeQuestion(input, { ...config, mode: 'direct', signal });
  }
  const endpoint = new URL(config.proxyUrl);
  if (endpoint.pathname === '/') endpoint.pathname = '/api/practice/explain';
  return explainWrongPracticeQuestion(input, { mode: 'proxy', endpoint: endpoint.href, signal });
}

interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  abort(): void;
}

const browser = window as Window & {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
};
const SpeechRecognition = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
export const voiceSelectionSupported = Boolean(SpeechRecognition);
export const explanationSpeechSupported = Boolean(window.speechSynthesis && window.SpeechSynthesisUtterance);

export async function captureSpokenOption(signal: AbortSignal, lang = 'zh-CN') {
  if (!SpeechRecognition) throw new Error('当前浏览器不支持语音选答案。');
  signal.throwIfAborted();
  const recognition = new SpeechRecognition();
  recognition.lang = lang;
  recognition.continuous = false;
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;
  return new Promise<string>((resolve, reject) => {
    const finish = (transcript = '', error?: unknown) => {
      recognition.onresult = recognition.onerror = recognition.onend = null;
      signal.removeEventListener('abort', cancel);
      if (error) reject(error);
      else resolve(transcript);
    };
    const cancel = () => {
      finish('', signal.reason);
      recognition.abort();
    };
    recognition.onresult = (event) => finish(event.results[0]?.[0]?.transcript ?? '');
    recognition.onerror = ({ error }) => {
      if (error === 'no-speech') finish();
      else finish('', new Error(error === 'not-allowed' || error === 'service-not-allowed'
        ? '请允许使用麦克风，或直接点击选项。' : '语音识别暂不可用，请重试或直接点击选项。'));
    };
    recognition.onend = () => finish();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      recognition.start();
    } catch {
      finish('', new Error('无法启动语音识别，请重试或直接点击选项。'));
    }
  });
}

export function createExplanationSpeech(onFinish: (failed: boolean) => void) {
  let active: SpeechSynthesisUtterance | null = null;
  function stop() {
    if (!active) return;
    active = null;
    window.speechSynthesis.cancel();
  }

  function speak(text: string, rate: number, lang = 'zh-CN') {
    const utterance = new SpeechSynthesisUtterance(text);
    const finish = (failed: boolean) => {
      if (active !== utterance) return;
      active = null;
      onFinish(failed);
    };
    active = utterance;
    utterance.lang = lang;
    utterance.rate = rate;
    utterance.onend = () => finish(false);
    utterance.onerror = () => finish(true);
    try {
      window.speechSynthesis.speak(utterance);
    } catch {
      finish(true);
    }
  }
  return { speak, stop };
}
