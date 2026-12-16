import { findQuestionPosition, loadBank, loadBankIndex, resourceUrl } from '../banks/index';
import { createAudioPlayer } from '../audio/index';
import { playSoundCue, type SoundCue } from '../audio/sfx';
import { gradeQuestion } from '@education-software/learner-engine/grading';
import { isPracticeBackupSnapshot } from '@education-software/learner-engine/backup';
import { parseSpokenOptionSelection } from '@education-software/learner-engine/voice-options';
import {
  captureSpokenOption, createExplanationSpeech, explanationSpeechSupported, readAiConfig,
  requestAiExplanation, voiceSelectionSupported,
} from '../ai/index';
import { createStorage } from '../storage/index';
import { debugLog } from '../debug';
import { recordLog } from '../log/index';
import { importBankJson, importBankZip } from '../banks/import';
import type {
  Attempt, AudioKind, BankEntry, KeyAction, LocalBankEntry, PracticeTheme, Question, QuestionState, Settings, WrongItem,
} from '@education-software/contracts/practice';
import type { Bank } from '../banks/index';
import type { AudioState } from '../audio/index';
import type { Offline, OfflineState } from '../offline/index';

interface Draft {
  revision: Question['revision'];
  selectedOptionIds: string[];
}

export type PracticeMode = 'normal' | 'wrong';

export interface PracticeState {
  banks: BankEntry[];
  bank: Bank | null;
  screen: 'home' | 'practice' | 'wrongBook' | 'settings' | 'summary';
  mode: PracticeMode;
  queue: number[];
  queueIndex: number;
  position: number;
  optionCursor: number;
  optionMoveToken: number;
  sessionAnswers: Record<string, boolean>;
  results: Map<string, QuestionState>;
  wrong: Map<string, WrongItem>;
  drafts: Record<string, Draft>;
  sessionResult: Attempt | null;
  stats: ReturnType<typeof calculateStats> | null;
  savedQuestionId?: string | null;
  importing: boolean;
  importOnline: boolean;
  importCount: number;
  storageStatus: string;
  settings: Settings;
  loading: boolean;
  submitting: boolean;
  error: string;
  notice: string;
  audio: AudioState;
  offline: OfflineState;
  voiceListening: boolean;
  voiceHint: string;
  aiLoading: boolean;
  aiExplanation: string;
  aiMessage: string;
  aiSpeaking: boolean;
}

export type Practice = ReturnType<typeof createPractice>;

export const defaultKeyMap: Record<KeyAction, string | null> = {
  optionPrevious: 'ArrowUp',
  optionNext: 'ArrowDown',
  optionToggle: 'Space',
  submit: 'Enter',
  previous: 'ArrowLeft',
  next: 'ArrowRight',
  replay: 'KeyR',
  aiAssist: 'KeyV',
  scrollUp: 'PageUp',
  scrollDown: 'PageDown',
  back: null,
  redo: null,
};

const defaultSettings: Settings = {
  fontSize: 42,
  theme: 'warm',
  soundEnabled: true,
  sessionSize: 10,
  autoQuestion: true,
  autoExplanation: true,
  rate: 1,
  lastBankId: null,
  keyMap: { ...defaultKeyMap },
};

const VALID_THEMES: PracticeTheme[] = ['light', 'warm', 'dark'];
const VALID_KEY_ACTIONS = new Set<KeyAction>(Object.keys(defaultKeyMap) as KeyAction[]);

function migrateKeyMap(raw: Record<string, string | null | undefined> | undefined): Partial<Record<KeyAction, string | null>> {
  if (!raw) return { ...defaultKeyMap };
  const hasLegacyOptions = ['optionA', 'optionB', 'optionC', 'optionD', 'optionE', 'optionF']
    .some((key) => raw[key] != null);
  const hasNewOptionNav = Boolean(raw.optionPrevious || raw.optionNext || raw.optionToggle);
  const migrated: Partial<Record<KeyAction, string | null>> = { ...defaultKeyMap };
  for (const action of VALID_KEY_ACTIONS) {
    if (action in raw) migrated[action] = raw[action] ?? null;
  }
  if (hasLegacyOptions && !hasNewOptionNav) {
    if (migrated.scrollUp === 'ArrowUp') migrated.scrollUp = defaultKeyMap.scrollUp;
    if (migrated.scrollDown === 'ArrowDown') migrated.scrollDown = defaultKeyMap.scrollDown;
    migrated.optionPrevious = defaultKeyMap.optionPrevious;
    migrated.optionNext = defaultKeyMap.optionNext;
    migrated.optionToggle = defaultKeyMap.optionToggle;
    if (!migrated.aiAssist) migrated.aiAssist = defaultKeyMap.aiAssist;
  }
  return migrated;
}

function calculateStats(bank: Bank, results: Map<string, QuestionState>) {
  let correct = 0;
  let incorrect = 0;
  for (const question of bank.questions) {
    const result = results.get(question.id);
    if (result?.revision !== question.revision) continue;
    if (result.isCorrect) correct += 1;
    else incorrect += 1;
  }
  const completed = correct + incorrect;
  return {
    total: bank.questions.length,
    completed,
    remaining: bank.questions.length - completed,
    correct,
    incorrect,
    accuracy: completed ? `${(correct / completed * 100).toFixed(1)}%` : '—',
  };
}

export function createPractice(offline: Offline) {
  const storage = createStorage();
  const listeners = new Set<(state: PracticeState) => void>();
  const state: PracticeState = {
    banks: [], bank: null, screen: 'home', mode: 'normal',
    queue: [], queueIndex: 0, position: 0, optionCursor: 0, optionMoveToken: 0,
    sessionAnswers: {},
    results: new Map(), wrong: new Map(), drafts: {}, sessionResult: null, stats: null,
    importing: false, importOnline: false, importCount: 0, storageStatus: '',
    settings: { ...defaultSettings, keyMap: { ...defaultKeyMap } }, loading: false, submitting: false,
    error: '', notice: '',
    audio: { status: 'idle', kind: null, message: '' },
    offline: { ...offline.state },
    voiceListening: false, voiceHint: '',
    aiLoading: false, aiExplanation: '', aiMessage: '', aiSpeaking: false,
  };
  let voiceCapture: AbortController | null = null;
  let aiRequest: AbortController | null = null;
  let progressWrites = Promise.resolve();
  let settingsWrites = Promise.resolve();
  const notify = () => listeners.forEach((listener) => listener(state));
  const cue = (kind: SoundCue) => {
    if (state.settings.soundEnabled) playSoundCue(kind);
  };
  offline.subscribe((status) => {
    state.offline = status;
    notify();
  });
  const currentQuestion = () => state.bank?.questions[state.position] ?? null;
  const currentResult = () => {
    const question = currentQuestion();
    const result = state.sessionResult;
    return result?.questionId === question?.id && result?.revision === question?.revision ? result : null;
  };
  const currentDraft = () => {
    const question = currentQuestion();
    const draft = question && state.drafts[question.id];
    return draft?.revision === question?.revision ? draft : null;
  };
  const isHomeOrSettings = () => state.screen === 'home' || state.screen === 'settings';
  const player = createAudioPlayer((details) => {
    if (state.screen !== 'practice' || state.bank?.bankId !== details.bankId ||
        currentQuestion()?.id !== details.questionId) return;
    state.audio = { status: details.status, kind: details.kind, message: details.message };
    notify();
  });
  const speech = createExplanationSpeech((failed) => {
    state.aiSpeaking = false;
    if (failed) state.aiMessage = '无法朗读 AI 讲解，请查看文字。';
    notify();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    const active = state.voiceListening || state.aiSpeaking;
    stopVoiceCapture();
    stopAiSpeech();
    player.stop();
    if (active) notify();
  });

  function stopVoiceCapture() {
    voiceCapture?.abort();
    voiceCapture = null;
    state.voiceListening = false;
  }

  function stopAiSpeech() {
    speech.stop();
    state.aiSpeaking = false;
  }

  function resetQuestionExtras() {
    stopVoiceCapture();
    stopAiSpeech();
    aiRequest?.abort();
    aiRequest = null;
    state.voiceHint = state.aiExplanation = state.aiMessage = '';
    state.aiLoading = false;
  }

  function playAudio(kind: AudioKind, automatic = false) {
    const question = currentQuestion();
    if (!question || state.screen !== 'practice') return;
    stopVoiceCapture();
    stopAiSpeech();
    const path = question.audio?.[kind];
    player.play({
      bankId: state.bank!.bankId, questionId: question.id, kind,
      url: path ? resourceUrl(path).href : null, rate: state.settings.rate, automatic,
    });
  }

  function progressSnapshot() {
    return {
      bankId: state.bank!.bankId,
      questionId: state.mode === 'wrong'
        ? (state.savedQuestionId ?? null)
        : (currentQuestion()?.id ?? null),
    };
  }

  function saveProgress() {
    if (state.mode === 'wrong' || !state.bank) return;
    const snapshot = progressSnapshot();
    progressWrites = progressWrites.catch(() => {}).then(() => storage.saveProgress(snapshot));
    progressWrites.catch((error) => {
      if (state.bank?.bankId === snapshot.bankId) {
        state.error = `进度保存失败：${error.message}`;
        notify();
      }
      debugLog('进度保存失败', { bankId: snapshot.bankId, questionId: snapshot.questionId, error: error.message });
      recordLog('进度保存失败', { bankId: snapshot.bankId, questionId: snapshot.questionId, error: error.message });
    });
  }

  async function loadSelectedBank(entry: BankEntry, keepScreen = false) {
    const bank = await loadBank(entry);
    const saved = await storage.readBankState(entry.bankId);
    state.bank = bank;
    state.results = new Map(saved.states.map((item) => [item.questionId, item]));
    state.wrong = new Map(saved.wrong.map((item) => [item.questionId, item]));
    state.drafts = {};
    state.sessionResult = null;
    state.mode = 'normal';
    state.queue = [];
    state.queueIndex = 0;
    state.position = 0;
    state.sessionAnswers = {};
    state.stats = calculateStats(bank, state.results);
    state.savedQuestionId = saved.progress?.questionId ?? null;
    if (!keepScreen) state.screen = 'home';
    state.notice = '';
    state.audio = { status: 'idle', kind: null, message: '' };
    offline.selectBank(bank);
    debugLog('题库恢复', {
      bankId: bank.bankId,
      version: bank.version,
      questionId: state.savedQuestionId,
      completed: state.stats.completed,
    });
    recordLog('题库恢复', {
      bankId: bank.bankId,
      version: bank.version,
      questionId: state.savedQuestionId,
      completed: state.stats.completed,
    });
  }

  async function initialize() {
    state.loading = true;
    notify();
    try {
      const [settings, builtIn, catalog] = await Promise.all([
        storage.readSettings(), loadBankIndex().catch(() => []), storage.readCatalog(),
      ]);
      const banks = [...builtIn.filter((item) => !catalog.some((local) => local.bankId === item.bankId)), ...catalog];
      const savedSettings = settings ?? {};
      const theme = VALID_THEMES.includes(savedSettings.theme as PracticeTheme)
        ? (savedSettings.theme as PracticeTheme)
        : defaultSettings.theme;
      const rawSessionSize = savedSettings.sessionSize;
      const sessionSize = typeof rawSessionSize === 'number' && Number.isInteger(rawSessionSize) && rawSessionSize >= 0
        ? rawSessionSize
        : defaultSettings.sessionSize;
      state.settings = {
        ...defaultSettings,
        ...savedSettings,
        theme,
        soundEnabled: savedSettings.soundEnabled ?? defaultSettings.soundEnabled,
        sessionSize,
        fontSize: Math.max(32, Math.min(80, savedSettings.fontSize ?? defaultSettings.fontSize)),
        keyMap: migrateKeyMap(savedSettings.keyMap as Record<string, string | null | undefined> | undefined),
      };
      state.banks = banks;
      const entry = banks.find((bank) => bank.bankId === state.settings.lastBankId) ?? banks[0];
      if (entry) await loadSelectedBank(entry);
      state.error = '';
    } catch (error) {
      const { message } = error as Error;
      state.error = `加载失败：${message}`;
      recordLog('初始化失败', { error: message });
    } finally {
      state.loading = false;
      notify();
    }
  }

  async function selectBank(bankId: string) {
    if (state.loading || state.submitting) return;
    const entry = state.banks.find((bank) => bank.bankId === bankId);
    if (!entry) return;
    player.stop();
    state.loading = true;
    state.error = '';
    notify();
    try {
      await progressWrites.catch(() => {});
      await loadSelectedBank(entry);
      state.settings = { ...state.settings, lastBankId: bankId };
      const snapshot = state.settings;
      settingsWrites = settingsWrites.catch(() => {}).then(() => storage.saveSettings(snapshot));
      await settingsWrites;
    } catch (error) {
      const { message } = error as Error;
      state.error = `切换题库失败：${message}`;
      recordLog('切换题库失败', { bankId, error: message });
    } finally {
      state.loading = false;
      notify();
    }
  }

  function activeWrongIndices() {
    if (!state.bank) return [];
    const indices: number[] = [];
    for (const [index, question] of state.bank.questions.entries()) {
      const item = state.wrong.get(question.id);
      if (item?.active && item.revision === question.revision) indices.push(index);
    }
    return indices;
  }

  function enterQueueIndex(index: number) {
    const position = state.queue[index];
    if (position === undefined || !state.bank?.questions[position] || state.submitting) return;
    resetQuestionExtras();
    player.stop();
    state.queueIndex = index;
    state.position = position;
    state.optionCursor = 0;
    state.screen = 'practice';
    state.drafts = {};
    state.sessionResult = null;
    state.error = '';
    state.audio = { status: 'idle', kind: null, message: '' };
    const question = currentQuestion()!;
    if (state.mode === 'normal') {
      state.savedQuestionId = question.id;
      saveProgress();
    }
    debugLog('进入题目', {
      bankId: state.bank.bankId,
      version: state.bank.version,
      mode: state.mode,
      queueIndex: index,
      queueLength: state.queue.length,
      questionId: question.id,
      type: question.type,
      selectedOptionIds: [],
      submitted: false,
    });
    recordLog('进入题目', {
      bankId: state.bank.bankId,
      mode: state.mode,
      questionId: question.id,
      type: question.type,
    });
    notify();
    if (state.settings.autoQuestion) playAudio('question', true);
  }

  function startNormalQueueFrom(startPos: number) {
    if (!state.bank?.questions.length) return;
    const total = state.bank.questions.length;
    const clamped = Math.max(0, Math.min(total - 1, startPos));
    state.mode = 'normal';
    state.sessionAnswers = {};
    if (state.settings.sessionSize > 0) {
      const end = Math.min(total, clamped + state.settings.sessionSize);
      state.queue = Array.from({ length: end - clamped }, (_, offset) => clamped + offset);
      enterQueueIndex(0);
    } else {
      state.queue = Array.from({ length: total }, (_, index) => index);
      enterQueueIndex(clamped);
    }
  }

  function start() {
    if (!state.bank?.questions.length || state.loading) return;
    const savedPosition = state.bank.positionById.get(state.savedQuestionId!);
    state.notice = state.savedQuestionId && savedPosition === undefined
      ? '上次浏览的题目已移除，已从第一题开始。' : '';
    startNormalQueueFrom(savedPosition ?? 0);
  }

  function startWrongPractice(limit?: number) {
    if (!state.bank || state.loading || state.submitting) return;
    const indices = activeWrongIndices();
    if (!indices.length) {
      state.notice = '目前没有错题。';
      notify();
      return;
    }
    const queue = limit && limit > 0 ? indices.slice(0, limit) : indices;
    state.mode = 'wrong';
    state.queue = queue;
    state.sessionAnswers = {};
    state.notice = '';
    enterQueueIndex(0);
  }

  function sessionWrongIndices() {
    if (!state.bank) return [];
    return state.queue.filter((position) => {
      const question = state.bank?.questions[position];
      return question ? state.sessionAnswers[question.id] === false : false;
    });
  }

  function startSessionWrongPractice() {
    const indices = sessionWrongIndices();
    if (!indices.length || state.loading || state.submitting) return;
    state.mode = 'wrong';
    state.queue = indices;
    state.sessionAnswers = {};
    state.notice = '';
    enterQueueIndex(0);
  }

  function hasMoreAfterGroup() {
    if (!state.bank || state.mode !== 'normal' || !state.queue.length) return false;
    return state.queue[state.queue.length - 1] + 1 < state.bank.questions.length;
  }

  function continueNextGroup() {
    if (!hasMoreAfterGroup() || state.loading || state.submitting) return;
    const nextStart = state.queue[state.queue.length - 1] + 1;
    state.notice = '';
    startNormalQueueFrom(nextStart);
  }

  function finishSession() {
    if (state.submitting) return;
    resetQuestionExtras();
    player.stop();
    if (state.mode === 'normal' && hasMoreAfterGroup() && state.bank) {
      const nextQuestion = state.bank.questions[state.queue[state.queue.length - 1] + 1];
      if (nextQuestion) {
        state.savedQuestionId = nextQuestion.id;
        progressWrites = progressWrites.catch(() => {}).then(() => storage.saveProgress({
          bankId: state.bank!.bankId,
          questionId: nextQuestion.id,
        }));
      }
    }
    state.screen = 'summary';
    state.drafts = {};
    state.sessionResult = null;
    state.error = '';
    state.notice = '';
    cue('complete');
    notify();
  }

  async function resetFromStart() {
    if (!state.bank?.questions.length || state.loading || state.submitting) return;
    player.stop();
    state.loading = true;
    notify();
    try {
      await progressWrites.catch(() => {});
      await storage.resetBank(state.bank.bankId, state.bank.questions[0].id);
      state.results = new Map();
      state.drafts = {};
      state.sessionResult = null;
      state.sessionAnswers = {};
      state.stats = calculateStats(state.bank, state.results);
      state.savedQuestionId = state.bank.questions[0].id;
      state.notice = '';
      startNormalQueueFrom(0);
    } catch (error) {
      state.error = `从头开始失败：${(error as Error).message}`;
    } finally {
      state.loading = false;
      notify();
    }
  }

  function jumpToNumber(displayNumber: string) {
    if (!state.bank || state.loading || state.submitting) return;
    const position = findQuestionPosition(state.bank, displayNumber.trim());
    if (position < 0) {
      state.error = `找不到题号「${displayNumber}」`;
      notify();
      return;
    }
    state.notice = '';
    startNormalQueueFrom(position);
  }

  function move(offset: number) {
    if (state.submitting) return;
    const nextIndex = state.queueIndex + offset;
    if (nextIndex >= state.queue.length) {
      if (currentResult()) {
        finishSession();
        return;
      }
      state.notice = '已经是本组最后一题。';
      notify();
      return;
    }
    if (nextIndex < 0) {
      state.notice = '已经是本组第一题。';
      notify();
      return;
    }
    state.notice = '';
    enterQueueIndex(nextIndex);
  }

  function backToBanks() {
    if (state.submitting) return;
    resetQuestionExtras();
    player.stop();
    state.screen = 'home';
    state.drafts = {};
    state.sessionResult = null;
    state.error = '';
    state.notice = '';
    if (state.mode === 'normal') saveProgress();
    notify();
  }

  function openWrongBook() {
    if (!isHomeOrSettings() || !state.bank || state.loading) return;
    state.screen = 'wrongBook';
    state.error = '';
    state.notice = '';
    notify();
  }

  function closeWrongBook() {
    state.screen = 'home';
    state.error = '';
    state.notice = '';
    notify();
  }

  function openSettings() {
    if (state.loading || state.submitting) return;
    resetQuestionExtras();
    player.stop();
    state.screen = 'settings';
    state.error = '';
    state.notice = '';
    notify();
  }

  function closeSettings() {
    if (state.importing) return;
    state.screen = 'home';
    state.error = '';
    state.notice = '';
    notify();
  }

  async function removeWrong(questionIds: string[]) {
    const updatedAt = new Date().toISOString();
    const items = questionIds.map((questionId) => state.wrong.get(questionId))
      .filter((item): item is WrongItem => Boolean(item?.active))
      .map((item) => ({ ...item, active: false, updatedAt }));
    if (!items.length) return;
    try {
      await storage.setWrong(items);
      for (const item of items) state.wrong.set(item.questionId, item);
      notify();
      return true;
    } catch (error) {
      state.error = `移除错题失败：${(error as Error).message}`;
      notify();
      return false;
    }
  }

  function selectOption(optionId: string) {
    const question = currentQuestion();
    if (currentResult() || !question?.options.some((option) => option.id === optionId) || state.submitting) return;
    const selected = currentDraft()?.selectedOptionIds ?? [];
    const selectedOptionIds = question.type === 'single'
      ? [optionId]
      : selected.includes(optionId) ? selected.filter((id) => id !== optionId) : [...selected, optionId];
    setDraftSelection(question, selectedOptionIds, optionId);
    state.voiceHint = '';
    cue('toggle');
    notify();
  }

  function setDraftSelection(question: Question, selectedOptionIds: string[], focusId = selectedOptionIds[0]) {
    state.drafts = { ...state.drafts, [question.id]: { revision: question.revision, selectedOptionIds } };
    if (focusId) {
      const idx = question.options.findIndex((option) => option.id === focusId);
      if (idx >= 0) state.optionCursor = idx;
    }
    state.error = '';
  }

  async function listenForOption() {
    const question = currentQuestion();
    if (!voiceSelectionSupported || state.screen !== 'practice' || !question || currentResult()
        || state.submitting) return;
    if (voiceCapture) {
      stopVoiceCapture();
      state.voiceHint = '已停止收音。';
      notify();
      return;
    }
    player.stop();
    const controller = new AbortController();
    voiceCapture = controller;
    state.voiceListening = true;
    state.voiceHint = '';
    notify();
    let transcript: string;
    try {
      transcript = await captureSpokenOption(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return;
      stopVoiceCapture();
      state.voiceHint = (error as Error).message;
      notify();
      return;
    }
    if (controller.signal.aborted) return;
    voiceCapture = null;
    state.voiceListening = false;
    const selection = parseSpokenOptionSelection(transcript, question.options, question.type);
    if (selection.kind === 'select') {
      setDraftSelection(question, selection.optionIds);
      const labels = selection.optionIds.map(id => question.options.find(option => option.id === id)?.label ?? id);
      state.voiceHint = `听到「${transcript.trim()}」→ 已选 ${labels.join('、')}，确认后按提交`;
      cue('toggle');
    } else if (selection.kind === 'submit') {
      if (currentDraft()?.selectedOptionIds.length) return submit();
      state.voiceHint = '请先选答案，再说“提交”。';
    } else if (selection.kind === 'clear') {
      setDraftSelection(question, []);
      state.voiceHint = '已清空，请重新选择。';
    } else {
      state.voiceHint = '没听清你选了哪个，请试着说“选第二个”，或直接按键选择。';
    }
    notify();
  }

  async function explainAnswer({ autoSpeak = false } = {}) {
    const question = currentQuestion();
    const result = currentResult();
    if (!question || !result || aiRequest || state.aiExplanation) return;
    if (!navigator.onLine) {
      state.aiMessage = '当前离线，无法请求 AI 讲解，请先查看内置解析';
      notify();
      return;
    }
    const config = readAiConfig();
    if (!config) {
      state.aiMessage = '请家长在“家长设置 → AI 讲解设置”中完成配置。';
      notify();
      return;
    }
    const controller = new AbortController();
    aiRequest = controller;
    state.aiLoading = true;
    state.aiMessage = '';
    notify();
    let loaded = false;
    try {
      const { explanation } = await requestAiExplanation({
        question, selectedOptionIds: result.selectedOptionIds, correctOptionIds: question.correctOptionIds,
      }, config, controller.signal);
      if (!controller.signal.aborted) {
        state.aiExplanation = explanation;
        loaded = true;
      }
    } catch {
      if (!controller.signal.aborted) state.aiMessage = '暂时无法获取 AI 讲解，请检查设置或稍后重试。';
    } finally {
      if (!controller.signal.aborted) {
        aiRequest = null;
        state.aiLoading = false;
        notify();
        if (loaded && autoSpeak && explanationSpeechSupported) toggleAiSpeech();
      }
    }
  }

  function toggleAiSpeech() {
    if (!state.aiExplanation || !explanationSpeechSupported) return;
    if (state.aiSpeaking) stopAiSpeech();
    else {
      player.stop();
      state.aiMessage = '';
      state.aiSpeaking = true;
      speech.speak(state.aiExplanation, state.settings.rate);
    }
    notify();
  }

  function triggerAiAssist() {
    if (state.screen !== 'practice' || state.submitting) return;
    if (!currentResult()) {
      if (!voiceSelectionSupported) {
        state.voiceHint = '当前浏览器不支持语音选答案。';
        notify();
        return;
      }
      void listenForOption();
      return;
    }
    if (state.aiLoading) return;
    if (!state.aiExplanation) void explainAnswer({ autoSpeak: true });
    else toggleAiSpeech();
  }

  async function submit() {
    const question = currentQuestion();
    const draft = currentDraft();
    if (!question || state.submitting) return;
    if (!draft?.selectedOptionIds.length) {
      state.notice = '请先勾选一个选项，再提交。';
      notify();
      return;
    }
    stopVoiceCapture();
    state.voiceHint = '';
    player.stop();
    const graded = gradeQuestion(question, draft.selectedOptionIds);
    const attempt: Attempt = {
      bankId: state.bank!.bankId,
      questionId: question.id, revision: question.revision,
      selectedOptionIds: graded.selectedOptionIds,
      isCorrect: graded.isCorrect, submittedAt: new Date().toISOString(),
    };
    const progress = progressSnapshot();
    state.submitting = true;
    state.error = '';
    state.notice = '';
    notify();
    debugLog('提交判题', {
      bankId: attempt.bankId,
      questionId: question.id, selectedOptionIds: graded.selectedOptionIds,
      correctOptionIds: graded.correctOptionIds, isCorrect: graded.isCorrect,
    });
    recordLog('提交判题', {
      bankId: attempt.bankId,
      questionId: question.id, selected: graded.selectedOptionIds.join(','),
      correct: graded.correctOptionIds.join(','), isCorrect: graded.isCorrect,
    });
    let saved = false;
    try {
      await progressWrites.catch(() => {});
      await storage.saveAttempt(attempt, progress);
      state.drafts = {};
      state.sessionResult = attempt;
      state.sessionAnswers = { ...state.sessionAnswers, [question.id]: attempt.isCorrect };
      state.results.set(question.id, {
        bankId: attempt.bankId, questionId: question.id, revision: question.revision,
        isCorrect: attempt.isCorrect, submittedAt: attempt.submittedAt,
      });
      if (!attempt.isCorrect) state.wrong.set(question.id, {
        bankId: attempt.bankId, questionId: question.id, revision: question.revision,
        active: true, updatedAt: attempt.submittedAt,
      });
      state.stats = calculateStats(state.bank!, state.results);
      saved = true;
      debugLog('作答已保存', {
        bankId: attempt.bankId,
        questionId: question.id, result: attempt.isCorrect,
        completed: state.stats.completed, correct: state.stats.correct, incorrect: state.stats.incorrect,
      });
      recordLog('作答已保存', {
        bankId: attempt.bankId,
        questionId: question.id, isCorrect: attempt.isCorrect,
        completed: state.stats.completed, correct: state.stats.correct, incorrect: state.stats.incorrect,
      });
    } catch (error) {
      const { message } = error as Error;
      state.error = `保存失败，请重试：${message}`;
      debugLog('作答保存失败', { questionId: question.id, error: message });
      recordLog('作答保存失败', { questionId: question.id, error: message });
    } finally {
      state.submitting = false;
      notify();
      if (saved) {
        cue(attempt.isCorrect ? 'correct' : 'incorrect');
        if (state.settings.autoExplanation) playAudio('explanation', true);
      }
    }
  }

  function redo() {
    const question = currentQuestion();
    if (!question || !currentResult() || state.submitting) return;
    resetQuestionExtras();
    player.stop();
    state.sessionResult = null;
    state.drafts = { [question.id]: { revision: question.revision, selectedOptionIds: [] } };
    state.optionCursor = 0;
    state.error = '';
    notify();
  }

  function updateSettings(changes: Partial<Settings>) {
    state.settings = { ...state.settings, ...changes };
    const snapshot = state.settings;
    settingsWrites = settingsWrites.catch(() => {}).then(() => storage.saveSettings(snapshot));
    settingsWrites.catch((error) => {
      state.error = `设置保存失败：${error.message}`;
      recordLog('设置保存失败', { error: error.message });
      notify();
    });
    notify();
  }

  function changeFontSize(delta: number) {
    updateSettings({ fontSize: Math.max(32, Math.min(80, state.settings.fontSize + delta)) });
  }

  function setTheme(theme: PracticeTheme) {
    if (!VALID_THEMES.includes(theme)) return;
    updateSettings({ theme });
  }

  function setSoundEnabled(soundEnabled: boolean) {
    updateSettings({ soundEnabled });
    if (soundEnabled) playSoundCue('toggle');
  }

  function setSessionSize(sessionSize: number) {
    if (!Number.isInteger(sessionSize) || sessionSize < 0) return;
    updateSettings({ sessionSize });
  }

  function setKeyBinding(action: KeyAction, code: string) {
    if (!VALID_KEY_ACTIONS.has(action)) return;
    const keyMap = { ...state.settings.keyMap };
    for (const name of Object.keys(keyMap) as KeyAction[]) {
      if (keyMap[name] === code) keyMap[name] = null;
    }
    keyMap[action] = code;
    updateSettings({ keyMap });
  }

  function clearKeyBinding(action: KeyAction) {
    if (!VALID_KEY_ACTIONS.has(action)) return;
    const keyMap = { ...state.settings.keyMap, [action]: null };
    updateSettings({ keyMap });
  }

  function resetKeyBindings() {
    updateSettings({ keyMap: { ...defaultKeyMap } });
  }

  function performAction(action: KeyAction) {
    if (state.screen === 'summary') {
      if (action === 'submit' || action === 'next') {
        if (hasMoreAfterGroup()) continueNextGroup();
        else backToBanks();
      } else if (action === 'back') {
        backToBanks();
      }
      return;
    }
    if (state.screen !== 'practice') return;
    switch (action) {
      case 'optionPrevious':
      case 'optionNext': {
        const length = currentQuestion()?.options.length ?? 0;
        if (!currentResult() && length) {
          state.optionCursor = (state.optionCursor + (action === 'optionNext' ? 1 : length - 1)) % length;
          state.optionMoveToken += 1;
          cue('move');
          notify();
        }
        break;
      }
      case 'optionToggle': {
        const option = currentQuestion()?.options[state.optionCursor];
        if (option) selectOption(option.id);
        break;
      }
      case 'submit':
        if (currentResult()) move(1);
        else void submit();
        break;
      case 'previous': move(-1); break;
      case 'next': move(1); break;
      case 'replay': playAudio(currentResult() ? 'explanation' : 'question'); break;
      case 'aiAssist': triggerAiAssist(); break;
      case 'back': backToBanks(); break;
      case 'redo': redo(); break;
    }
  }

  function setAutoPlay(kind: AudioKind, enabled: boolean) {
    updateSettings({ [kind === 'question' ? 'autoQuestion' : 'autoExplanation']: enabled });
  }

  function changeRate(rate: number) {
    player.setRate(rate);
    updateSettings({ rate });
  }

  async function exportBackup() {
    state.notice = '';
    try {
      await Promise.allSettled([progressWrites, settingsWrites]);
      const snapshot = await storage.exportSnapshot();
      state.error = '';
      state.notice = '学习备份已导出。';
      return new Blob([JSON.stringify(snapshot)], { type: 'application/json' });
    } catch (error) {
      state.error = `导出学习备份失败：${(error as Error).message}`;
    } finally {
      notify();
    }
  }

  async function importBackup(file: Blob) {
    if (!isHomeOrSettings() || state.loading || state.importing) return;
    state.loading = true;
    state.error = '';
    state.notice = '';
    notify();
    try {
      const incoming: unknown = JSON.parse(await file.text());
      if (!isPracticeBackupSnapshot(incoming)) throw new Error('无效的学习备份文件');
      await progressWrites.catch(() => {});
      await storage.importSnapshot(incoming);
      const entry = state.banks.find((bank) => bank.bankId === state.bank?.bankId);
      if (entry) await loadSelectedBank(entry, state.screen === 'settings');
      state.notice = '学习备份已导入。';
    } catch (error) {
      state.error = `导入学习备份失败：${(error as Error).message}`;
    } finally {
      state.loading = false;
      notify();
    }
  }

  async function installBank(fileOrUrl: Blob | string) {
    if (!isHomeOrSettings() || state.loading || state.importing || state.submitting) return;
    state.importing = true;
    state.importOnline = typeof fileOrUrl === 'string';
    state.importCount = 0;
    state.error = '';
    notify();
    try {
      const source = typeof fileOrUrl === 'string' ? await fetch(fileOrUrl, { cache: 'no-store' }) : fileOrUrl;
      if (source instanceof Response && !source.ok) throw new Error(`下载失败：HTTP ${source.status}`);
      const entry = source instanceof File && /\.json$/i.test(source.name)
        ? await importBankJson(source, storage)
        : await importBankZip(source, storage, (count) => {
          state.importCount = count;
          notify();
        });
      const previous = state.banks.find((item): item is LocalBankEntry => item.bankId === entry.bankId && Boolean(item.local));
      const builtIn = await loadBankIndex().catch(() => []);
      const catalog = await storage.readCatalog();
      state.banks = [...builtIn.filter((item) => !catalog.some((local) => local.bankId === item.bankId)), ...catalog];
      await loadSelectedBank(entry, state.screen === 'settings');
      const persisted = await navigator.storage?.persist?.().catch(() => false);
      const estimate = await navigator.storage?.estimate?.().catch(() => null);
      state.storageStatus = `${estimate ? `本机已使用约 ${Math.round((estimate.usage ?? 0) / 1048576)} MiB；` : ''}${persisted
        ? '浏览器已允许持久存储。' : '浏览器未承诺永久保留，学习记录可能丢失。'}`;
      state.notice = `${entry.name} 已导入，本机可离线练习。${previous ? '旧版学习记录仍保留。' : ''}`;
      recordLog('题库导入完成', {
        bankId: entry.bankId, version: entry.version, count: entry.questionCount,
      });
      if (previous && previous.cacheName !== entry.cacheName) await caches.delete(previous.cacheName);
    } catch (error) {
      const { message } = error as Error;
      state.error = `导入题库失败：${message}`;
      recordLog('题库导入失败', { error: message });
    } finally {
      state.importing = false;
      notify();
    }
  }

  async function deleteLocalBank() {
    if (!state.bank?.local || !isHomeOrSettings() || state.loading || state.importing) return;
    const { bankId, cacheName } = state.bank;
    const onSettings = state.screen === 'settings';
    try {
      await storage.removeCatalog(bankId);
      await caches.delete(cacheName);
      await initialize();
      if (onSettings) state.screen = 'settings';
      state.notice = '本机题库资源已删除，学习记录仍保留。';
      notify();
    } catch (error) {
      state.error = `删除题库失败：${(error as Error).message}`;
      notify();
    }
  }

  return {
    state, subscribe: (listener: (state: PracticeState) => void) => listeners.add(listener), currentQuestion, currentResult, currentDraft,
    activeWrongIndices, sessionWrongIndices, hasMoreAfterGroup,
    initialize, selectBank, start, startWrongPractice, startSessionWrongPractice,
    continueNextGroup, finishSession, resetFromStart, jumpToNumber, move, backToBanks,
    openWrongBook, closeWrongBook, openSettings, closeSettings, removeWrong,
    selectOption, submit, redo, changeFontSize, setTheme, setSoundEnabled, setSessionSize,
    listenForOption, explainAnswer, toggleAiSpeech, triggerAiAssist,
    setKeyBinding, clearKeyBinding, resetKeyBindings, performAction,
    playQuestion: () => playAudio('question'), playExplanation: () => playAudio('explanation'),
    setAutoPlay, changeRate, installBank, deleteLocalBank, exportBackup, importBackup,
    activateUpdate: () => {
      if (isHomeOrSettings() && !state.submitting) offline.activateUpdate();
    },
  };
}
