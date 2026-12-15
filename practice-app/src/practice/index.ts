import { buildTieredQueue, canJumpToPosition, injectReserveOnWrong, type TieredQueue } from './tiered-queue';
import { findQuestionPosition, loadBank, loadBankIndex, resourceUrl } from '../banks/index';
import { createAudioPlayer } from '../audio/index';
import { gradeQuestion } from '@education-software/learner-engine/grading';
import { isPracticeBackupSnapshot } from '@education-software/learner-engine/backup';
import { parseSpokenOptionSelection } from '@education-software/learner-engine/voice-options';
import {
  captureSpokenOption, createExplanationSpeech, explanationSpeechSupported, readAiConfig,
  requestAiExplanation, resolveBankLocale, resolvePracticeAiContext, voiceSelectionSupported,
} from '../ai/index';
import { createStorage } from '../storage/index';
import { debugLog } from '../debug';
import { recordLog } from '../log/index';
import { importBankJson, importBankZip } from '../banks/import';
import {
  readBankQueueHints, saveBankQueueHints,
  detectSameOriginSync, fetchTodayPractice, readLanSyncConfig, saveLanSyncConfig, syncAttemptsToServer, type LanSyncConfig,
} from '../sync/index';
import type {
  Attempt, AudioKind, BankEntry, KeyAction, Question, QuestionState, Settings, WrongItem,
} from '@education-software/contracts/practice';
import type { Bank } from '../banks/index';
import type { AudioState } from '../audio/index';
import type { Offline, OfflineState } from '../offline/index';

interface Draft {
  revision: Question['revision'];
  selectedOptionIds: string[];
}

export interface PracticeState {
  banks: BankEntry[];
  bank: Bank | null;
  screen: 'home' | 'practice' | 'wrongBook' | 'settings';
  todayBankIds: string[];
  position: number;
  optionCursor: number;
  results: Map<string, QuestionState>;
  wrong: Map<string, WrongItem>;
  drafts: Record<string, Draft>;
  sessionResult: Attempt | null;
  stats: ReturnType<typeof calculateStats> | null;
  savedQuestionId?: string | null;
  importing: boolean;
  importOnline: boolean;
  importCount: number;
  syncing: boolean;
  syncConnected: boolean;
  syncMessage: string;
  syncError: string;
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

const defaultSettings: Settings = {
  fontSize: 42,
  autoQuestion: true,
  autoExplanation: true,
  rate: 1,
  lastBankId: null,
  keyMap: {
    optionA: 'KeyA', optionB: 'KeyB', optionC: 'KeyC',
    optionD: 'KeyD', optionE: 'KeyE', optionF: 'KeyF',
    previous: 'ArrowLeft', next: 'ArrowRight', replay: 'KeyR',
    submit: 'Enter',
    scrollUp: 'ArrowUp', scrollDown: 'ArrowDown',
    optionPrevious: null, optionNext: null, optionToggle: null,
  },
};

function calculateStats(bank: Bank, results: Map<string, QuestionState>, queue: TieredQueue | null = null) {
  let correct = 0;
  let incorrect = 0;
  const targets = queue ? queue.positions.map(index => bank.questions[index]).filter(Boolean) : bank.questions;
  for (const question of targets) {
    const result = results.get(question.id);
    if (result?.revision !== question.revision) continue;
    if (result.isCorrect) correct += 1;
    else incorrect += 1;
  }
  const completed = correct + incorrect;
  return {
    total: targets.length,
    completed,
    correct,
    incorrect,
    accuracy: completed ? `${(correct / completed * 100).toFixed(1)}%` : '—',
  };
}

export function createPractice(offline: Offline) {
  const storage = createStorage();
  const listeners = new Set<(state: PracticeState) => void>();
  const state: PracticeState = {
    banks: [], bank: null, screen: 'home', todayBankIds: [], position: 0, optionCursor: 0,
    results: new Map(), wrong: new Map(), drafts: {}, sessionResult: null, stats: null,
    importing: false, importOnline: false, importCount: 0, storageStatus: '',
    syncing: false, syncConnected: false, syncMessage: '', syncError: '',
    settings: { ...defaultSettings }, loading: false, submitting: false,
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
  let tieredQueue: TieredQueue | null = null;
  let reviewPositions: number[] = [];
  let waitingForWorker = import.meta.env.PROD && Boolean(navigator.serviceWorker) && !navigator.serviceWorker.controller;
  const notify = () => listeners.forEach((listener) => listener(state));
  offline.subscribe((status) => {
    state.offline = status;
    notify();
  });
  const currentQuestion = () => state.bank?.questions[state.position] ?? null;
  const wrongQuestions = () => state.bank?.questions.filter((question) => {
    const item = state.wrong.get(question.id);
    return item?.active && item.revision === question.revision;
  }) ?? [];
  const navigation = () => reviewPositions.length
    ? { index: reviewPositions.indexOf(state.position), total: reviewPositions.length, reviewing: true }
    : tieredQueue
      ? { index: tieredQueue.positions.indexOf(state.position), total: tieredQueue.positions.length, reviewing: false }
      : { index: state.position, total: state.bank?.questions.length ?? 0, reviewing: false };
  const inBankMenu = () => state.screen === 'home' || state.screen === 'settings';
  const localMediaPending = () => Boolean(waitingForWorker && state.bank?.local &&
    !navigator.serviceWorker.controller && !state.offline.error && (state.offline.audioTotal || state.offline.imageTotal));
  if (waitingForWorker) setTimeout(() => {
    // Cached question text remains available if the worker stalls or is bypassed.
    const pending = localMediaPending();
    waitingForWorker = false;
    if (pending) notify();
  }, 8000);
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
  const player = createAudioPlayer((details) => {
    if (state.screen !== 'practice' || state.bank?.bankId !== details.bankId ||
        currentQuestion()?.id !== details.questionId) return;
    const { status, kind, message, repeatCount } = details;
    state.audio = { status, kind, message, repeatCount };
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

  function playAudio(kind: AudioKind, automatic = false, repeatCount = 1) {
    const question = currentQuestion();
    if (!question || state.screen !== 'practice') return;
    stopVoiceCapture();
    stopAiSpeech();
    const path = question.audio?.[kind];
    player.play({
      bankId: state.bank!.bankId, questionId: question.id, kind,
      url: path ? resourceUrl(path).href : null, rate: state.settings.rate, automatic, repeatCount,
    });
  }

  function playOptionAudio(optionId: string, force = false) {
    const question = currentQuestion();
    if (!question || state.screen !== 'practice' || (!force && question.readOptionsOnFocus !== true)) return;
    const path = question.options.find((option) => option.id === optionId)?.audio;
    if (!path) return;
    stopVoiceCapture();
    stopAiSpeech();
    player.play({
      bankId: state.bank!.bankId, questionId: question.id, kind: 'option',
      url: resourceUrl(path).href, rate: state.settings.rate, automatic: false,
    });
  }

  function progressSnapshot() {
    return { bankId: state.bank!.bankId, questionId: reviewPositions.length
      ? state.savedQuestionId ?? null : currentQuestion()?.id ?? null };
  }

  function saveProgress() {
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

  async function loadSelectedBank(entry: BankEntry) {
    const bank = await loadBank(entry);
    const saved = await storage.readBankState(entry.bankId);
    const previous = state.bank;
    state.bank = bank;
    tieredQueue = buildTieredQueue(bank, readBankQueueHints(bank.bankId));
    state.results = new Map(saved.states.map((item) => [item.questionId, item]));
    state.wrong = new Map(saved.wrong.map((item) => [item.questionId, item]));
    state.drafts = {};
    state.sessionResult = null;
    state.position = 0;
    state.stats = calculateStats(bank, state.results, tieredQueue);
    state.savedQuestionId = saved.progress?.questionId ?? null;
    state.notice = '';
    state.audio = { status: 'idle', kind: null, message: '' };
    offline.selectBank(bank);
    if (previous?.local && !state.banks.some(item => item.local && item.cacheName === previous.cacheName)) {
      void caches.delete(previous.cacheName).catch(() => {});
    }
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

  async function loadCatalog() {
    const [builtIn, catalog] = await Promise.all([loadBankIndex().catch(() => []), storage.readCatalog()]);
    return [...builtIn.filter(item => !catalog.some(local => local.bankId === item.bankId)), ...catalog];
  }

  async function initialize() {
    state.loading = true;
    notify();
    try {
      const [settings, banks] = await Promise.all([storage.readSettings(), loadCatalog()]);
      const savedSettings = settings ?? {};
      const { cancel, ...savedKeyMap } = savedSettings.keyMap ?? {};
      state.settings = {
        ...defaultSettings, ...savedSettings,
        fontSize: Math.max(32, Math.min(80, savedSettings.fontSize ?? defaultSettings.fontSize)),
        keyMap: { ...defaultSettings.keyMap, ...savedKeyMap },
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

    const target = new URLSearchParams(window.location.search).get('bankId');
    if (target && /^target-[a-f0-9-]{36}$/.test(target)) {
      if (state.banks.some(bank => bank.bankId === target)) await selectBank(target);
      else if (!await installBank('/api/practice/banks/' + target + '.json')) return;
      if (state.bank?.bankId === target) start();
    }
    if (!navigator.onLine) return;
    try {
      const { origin, pathname } = window.location;
      const savedSync = readLanSyncConfig();
      const detectedSync = savedSync ? null : await detectSameOriginSync(origin, pathname);
      const activeSync = readLanSyncConfig() ?? detectedSync;
      if (!activeSync) return;
      saveLanSyncConfig(activeSync);
      await runLanSync(() => refreshTodayBanks(activeSync, true), true);
    } catch {
      // The local catalog is already usable.
    }
  }

  async function selectBank(bankId: string) {
    if (state.loading || state.importing || state.submitting) return;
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

  function enterQuestion(position: number) {
    if (!state.bank?.questions[position] || state.submitting || localMediaPending()) return;
    resetQuestionExtras();
    player.stop();
    state.position = position;
    state.optionCursor = 0;
    state.screen = 'practice';
    state.drafts = {};
    state.sessionResult = null;
    state.error = '';
    state.audio = { status: 'idle', kind: null, message: '' };
    const question = currentQuestion()!;
    if (!reviewPositions.length) {
      state.savedQuestionId = question.id;
      saveProgress();
    }
    debugLog('进入题目', {
      bankId: state.bank.bankId,
      version: state.bank.version,
      questionId: question.id,
      type: question.type,
      selectedOptionIds: [],
      submitted: false,
    });
    recordLog('进入题目', {
      bankId: state.bank.bankId,
      questionId: question.id,
      type: question.type,
    });
    notify();
    if (state.settings.autoQuestion && (question.autoPlayCount ?? 1) > 0) {
      playAudio('question', true, question.autoPlayCount ?? 1);
    }
  }

  function start() {
    if (!state.bank?.questions.length || state.loading || state.importing) return;
    const savedPosition = state.bank.positionById.get(state.savedQuestionId!);
    state.notice = state.savedQuestionId && savedPosition === undefined
      ? '上次浏览的题目已移除，已从第一题开始。' : '';
    if (tieredQueue) {
      if (!tieredQueue.positions.length) {
        state.notice = '当前没有已解锁的练习题目。';
        notify();
        return;
      }
      enterQuestion(savedPosition !== undefined && tieredQueue.positions.includes(savedPosition)
        ? savedPosition : tieredQueue.positions[0]);
    } else enterQuestion(savedPosition ?? 0);
  }

  async function resetFromStart() {
    if (!state.bank?.questions.length || state.loading || state.importing || state.submitting || localMediaPending()) return;
    player.stop();
    state.loading = true;
    notify();
    try {
      await progressWrites.catch(() => {});
      if (tieredQueue) tieredQueue = buildTieredQueue(state.bank, readBankQueueHints(state.bank.bankId));
      const first = tieredQueue?.positions[0] ?? 0;
      await storage.resetBank(state.bank.bankId, state.bank.questions[first].id);
      state.results = new Map();
      state.drafts = {};
      state.sessionResult = null;
      state.stats = calculateStats(state.bank, state.results, tieredQueue);
      state.savedQuestionId = state.bank.questions[first].id;
      state.notice = '';
      if (tieredQueue && !tieredQueue.positions.length) state.notice = '当前没有已解锁的练习题目。';
      else enterQuestion(first);
    } catch (error) {
      state.error = `从头开始失败：${(error as Error).message}`;
    } finally {
      state.loading = false;
      notify();
    }
  }

  function jumpToNumber(displayNumber: string) {
    if (!state.bank || state.loading || state.importing || state.submitting) return;
    const position = findQuestionPosition(state.bank, displayNumber.trim());
    if (position < 0) {
      state.error = `找不到题号「${displayNumber}」`;
      notify();
      return;
    }
    if (!canJumpToPosition(tieredQueue, position)) {
      state.error = '';
      state.notice = '该题尚未解锁或属于备用题池，暂不可跳转。';
      notify();
      return;
    }
    state.notice = '';
    enterQuestion(position);
  }

  function move(offset: number) {
    if (state.submitting) return;
    const { index, total, reviewing } = navigation();
    const next = index + offset;
    if (next < 0 || next >= total) {
      state.notice = offset > 0 ? '已经是最后一题。' : '已经是第一题。';
      notify();
      return;
    }
    state.notice = '';
    enterQuestion(reviewing ? reviewPositions[next] : tieredQueue?.positions[next] ?? next);
  }

  function backToBanks() {
    if (state.submitting) return;
    resetQuestionExtras();
    player.stop();
    const reviewing = reviewPositions.length > 0;
    state.screen = reviewing ? 'wrongBook' : 'home';
    state.drafts = {};
    state.sessionResult = null;
    state.error = '';
    state.notice = '';
    if (!reviewing) saveProgress();
    reviewPositions = [];
    notify();
    if (!reviewing) refreshSelectedBank();
  }

  function openWrongBook() {
    if (state.screen !== 'home' || !state.bank || state.loading || state.importing) return;
    state.screen = 'wrongBook';
    state.error = '';
    notify();
  }

  function closeWrongBook() {
    state.screen = 'home';
    state.error = '';
    notify();
    refreshSelectedBank();
  }

  function startWrongReview() {
    if (state.loading || state.importing || state.screen !== 'wrongBook' || localMediaPending()) return;
    reviewPositions = wrongQuestions().map(question => state.bank!.positionById.get(question.id)!);
    if (reviewPositions.length) enterQuestion(reviewPositions[0]);
  }

  function openSettings() {
    if (state.screen !== 'home') return;
    state.screen = 'settings';
    state.error = state.notice = '';
    notify();
  }

  function closeSettings() {
    if (state.screen !== 'settings') return;
    state.screen = 'home';
    state.error = state.notice = '';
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

  function selectOption(optionId: string, forceAudio = false) {
    const question = currentQuestion();
    if (currentResult() || !question?.options.some((option) => option.id === optionId) || state.submitting) return;
    const selected = currentDraft()?.selectedOptionIds ?? [];
    const selectedOptionIds = question.type === 'single'
      ? [optionId]
      : selected.includes(optionId) ? selected.filter((id) => id !== optionId) : [...selected, optionId];
    setDraftSelection(question, selectedOptionIds, optionId);
    state.voiceHint = '';
    playOptionAudio(optionId, forceAudio);
    notify();
  }

  function setDraftSelection(question: Question, selectedOptionIds: string[], focusId = selectedOptionIds[0]) {
    state.drafts = { ...state.drafts, [question.id]: { revision: question.revision, selectedOptionIds } };
    state.optionCursor = Math.max(0, question.options.findIndex((option) => option.id === focusId));
    state.error = '';
  }

  async function listenForOption() {
    const question = currentQuestion();
    if (!voiceSelectionSupported || state.screen !== 'practice' || !question || currentResult()
        || state.submitting || voiceCapture) return;
    player.stop();
    const controller = new AbortController();
    voiceCapture = controller;
    state.voiceListening = true;
    state.voiceHint = '';
    notify();
    let transcript: string;
    try {
      transcript = await captureSpokenOption(controller.signal, resolveBankLocale(state.bank?.meta, question));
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
    } else if (selection.kind === 'submit') {
      if (currentDraft()?.selectedOptionIds.length) return submit();
      state.voiceHint = '请先选答案，再说“提交”。';
    } else if (selection.kind === 'clear') {
      setDraftSelection(question, []);
      state.voiceHint = '已清空，请重新选择。';
    } else {
      state.voiceHint = '没听清你选了哪个，请试着说“选第二个”，或直接点击选项。';
    }
    notify();
  }

  async function explainAnswer() {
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
      state.aiMessage = '请家长在“家长与设备设置”中配置 AI 错题讲解。';
      notify();
      return;
    }
    const controller = new AbortController();
    aiRequest = controller;
    state.aiLoading = true;
    state.aiMessage = '';
    notify();
    try {
      const { explanation } = await requestAiExplanation({
        question, selectedOptionIds: result.selectedOptionIds, correctOptionIds: question.correctOptionIds,
        ...resolvePracticeAiContext(state.bank?.meta),
      }, config, controller.signal);
      if (!controller.signal.aborted) state.aiExplanation = explanation;
    } catch {
      if (!controller.signal.aborted) state.aiMessage = '暂时无法获取 AI 讲解，请检查设置或稍后重试。';
    } finally {
      if (!controller.signal.aborted) {
        aiRequest = null;
        state.aiLoading = false;
        notify();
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
      const meta = state.bank?.meta;
      const locale = meta?.subjectId === 'english' ? 'zh-CN' : resolveBankLocale(meta, currentQuestion() ?? undefined);
      speech.speak(state.aiExplanation, state.settings.rate, locale);
    }
    notify();
  }

  async function submit() {
    const question = currentQuestion();
    const draft = currentDraft();
    if (!question || !draft?.selectedOptionIds.length || state.submitting) return;
    stopVoiceCapture();
    state.voiceHint = '';
    player.stop();
    const graded = gradeQuestion(question, draft.selectedOptionIds);
    const conceptIds = question.conceptIds?.length ? question.conceptIds : question.canonicalUnitKeys;
    const skillDimension = question.skillDimension ?? question.skillTags?.[0];
    const attempt: Attempt = {
      bankId: state.bank!.bankId,
      questionId: question.id, revision: question.revision,
      selectedOptionIds: graded.selectedOptionIds,
      isCorrect: graded.isCorrect, submittedAt: new Date().toISOString(),
      ...(conceptIds?.length && { conceptIds }),
      ...(question.atomId && { atomId: question.atomId }),
      ...(question.trapIds?.length && { trapIds: question.trapIds }),
      ...(skillDimension && { skillDimension }),
      ...(question.interactionFormId && { interactionFormId: question.interactionFormId }),
      ...(question.independence && { independence: question.independence }),
      ...(question.verificationAspect && { verificationAspect: question.verificationAspect }),
      ...(question.assessmentWeight && { assessmentWeight: question.assessmentWeight }),
      ...(question.sourceAnchor && { sourceAnchor: question.sourceAnchor }),
    };
    const progress = progressSnapshot();
    state.submitting = true;
    state.error = '';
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
      const savedAttempt = await storage.saveAttempt(attempt, progress);
      state.drafts = {};
      state.sessionResult = attempt;
      if (!attempt.isCorrect && !reviewPositions.length && tieredQueue && injectReserveOnWrong(tieredQueue, question) !== null) {
        const activeQuestionIds = tieredQueue.positions.map(i => state.bank!.questions[i].id);
        const reserveQuestionIdsByConcept = Object.fromEntries(
          [...tieredQueue.reserveByConcept.entries()].map(([concept, indices]) => [
            concept,
            indices.filter(i => !tieredQueue!.positions.includes(i)).map(i => state.bank!.questions[i].id),
          ]).filter(([, ids]) => ids.length > 0),
        );
        saveBankQueueHints(state.bank!.bankId, {
          version: state.bank!.version,
          activeQuestionIds,
          reserveQuestionIdsByConcept,
        });
        state.notice = '已补充 1 道同类巩固题，继续作答即可练习。';
      }
      state.results.set(question.id, {
        bankId: attempt.bankId, questionId: question.id, revision: question.revision,
        isCorrect: attempt.isCorrect, submittedAt: attempt.submittedAt,
      });
      if (!attempt.isCorrect) state.wrong.set(question.id, {
        bankId: attempt.bankId, questionId: question.id, revision: question.revision,
        active: true, updatedAt: attempt.submittedAt,
      });
      state.stats = calculateStats(state.bank!, state.results, tieredQueue);
      saved = true;
      const config = readLanSyncConfig();
      if (config && navigator.onLine) {
        void syncAttemptsToServer(config, [savedAttempt]).then(() => {
          state.syncConnected = true;
          state.syncMessage = '作答已自动同步';
          notify();
        }).catch(() => {});
      }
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
      if (saved && state.settings.autoExplanation) playAudio('explanation', true);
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

  function setKeyBinding(action: KeyAction, code: string) {
    if (!(action in defaultSettings.keyMap) && !['back', 'redo'].includes(action)) return;
    const keyMap = { ...state.settings.keyMap };
    for (const name of Object.keys(keyMap) as KeyAction[]) {
      if (keyMap[name] === code) keyMap[name] = null;
    }
    keyMap[action] = code;
    updateSettings({ keyMap });
  }

  function performAction(action: string) {
    if (state.screen !== 'practice') return;
    if (action.startsWith('option') && action.length === 7) {
      const index = action.charCodeAt(6) - 65;
      const option = currentQuestion()?.options[index];
      if (option) selectOption(option.id);
      return;
    }
    switch (action) {
      case 'optionPrevious':
      case 'optionNext': {
        const question = currentQuestion();
        const length = question?.options.length ?? 0;
        if (!currentResult() && question && length) {
          state.optionCursor = (state.optionCursor + (action === 'optionNext' ? 1 : length - 1)) % length;
          playOptionAudio(question.options[state.optionCursor].id);
          notify();
        }
        break;
      }
      case 'optionToggle': {
        const option = currentQuestion()?.options[state.optionCursor];
        if (option) selectOption(option.id);
        break;
      }
      case 'submit': submit(); break;
      case 'previous': move(-1); break;
      case 'next': move(1); break;
      case 'replay': playAudio(currentResult() ? 'explanation' : 'question'); break;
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
    if (!inBankMenu() || state.loading || state.importing) return;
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
      if (entry) await loadSelectedBank(entry);
      state.notice = '学习备份已导入。';
    } catch (error) {
      state.error = `导入学习备份失败：${(error as Error).message}`;
    } finally {
      state.loading = false;
      notify();
    }
  }

  async function installBank(fileOrUrl: Blob | string, fromSync = false): Promise<boolean> {
    if (state.loading || state.importing || (!fromSync && !inBankMenu())) return false;
    state.importing = true;
    state.importOnline = typeof fileOrUrl === 'string';
    state.importCount = 0;
    if (!fromSync) state.error = '';
    notify();
    try {
      let source: Blob | Response;
      if (typeof fileOrUrl === 'string') {
        const response = await fetch(fileOrUrl, { cache: 'no-store' });
        if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`);
        source = response.headers.get('content-type')?.includes('application/json') || /\.json(?:$|\?)/i.test(fileOrUrl)
          ? new File([await response.blob()], 'questions.json', { type: 'application/json' })
          : response;
      } else source = fileOrUrl;
      const entry = source instanceof File && /\.json$/i.test(source.name)
        ? await importBankJson(source, storage)
        : await importBankZip(source, storage, (count) => {
          state.importCount = count;
          notify();
        });
      const previous = state.banks.find(item => item.bankId === entry.bankId);
      const activeBeforeImport = state.bank;
      state.banks = await loadCatalog();
      if (!fromSync) {
        await loadSelectedBank(entry);
        updateSettings({ lastBankId: entry.bankId });
        const persisted = await navigator.storage?.persist?.().catch(() => false);
        const estimate = await navigator.storage?.estimate?.().catch(() => null);
        state.storageStatus = `${estimate ? `本机已使用约 ${Math.round((estimate.usage ?? 0) / 1048576)} MiB；` : ''}${persisted
          ? '浏览器已允许持久存储。' : '浏览器未承诺永久保留，学习记录可能丢失。'}`;
        state.notice = `${entry.name} 已导入，本机可离线练习。${previous ? '旧版学习记录仍保留。' : ''}`;
      }
      recordLog('题库导入完成', {
        bankId: entry.bankId, version: entry.version, count: entry.questionCount,
      });
      if (previous?.local && previous.cacheName !== entry.cacheName &&
          (!activeBeforeImport?.local || previous.cacheName !== activeBeforeImport.cacheName)) {
        await caches.delete(previous.cacheName).catch(() => {});
      }
      return true;
    } catch (error) {
      const { message } = error as Error;
      if (!fromSync) state.error = `导入题库失败：${message}`;
      recordLog('题库导入失败', { error: message });
      return false;
    } finally {
      state.importing = false;
      notify();
    }
  }

  async function runLanSync(operation: () => Promise<string>, silent = false) {
    if (state.syncing || (!silent && (state.loading || state.importing || !inBankMenu()))) return;
    state.syncing = true;
    if (!silent) state.syncMessage = state.syncError = '';
    notify();
    try {
      const message = await operation();
      if (!silent) state.syncMessage = message;
    } catch (error) {
      if (!silent) state.syncError = error instanceof TypeError
        ? '无法连接家庭同步服务，请检查网络和服务端地址。'
        : (error as Error).message;
    } finally {
      state.syncing = false;
      notify();
    }
  }

  async function refreshSelectedBank() {
    const current = state.bank;
    const entry = state.banks.find(bank => bank.bankId === current?.bankId);
    if (entry && entry.dataPath !== current?.dataPath) await selectBank(entry.bankId);
  }

  async function preferredTodayBank(curriculumId: string) {
    const entries = state.banks.filter(bank => state.todayBankIds.includes(bank.bankId));
    const weekly = entries.find(bank => bank.bankId.includes('weekly'));
    if (weekly) return weekly;
    for (const entry of entries) {
      const bank = await loadBank(entry).catch(() => null);
      if (bank?.meta?.curriculumId === curriculumId || bank?.meta?.subjectId === 'english') return entry;
    }
    return entries[0];
  }

  async function refreshTodayBanks(config: LanSyncConfig, silent: boolean) {
    const today = await fetchTodayPractice(config);
    state.syncConnected = true;
    if (!config.learnerId?.trim()) saveLanSyncConfig({ ...config, learnerId: today.learnerId });
    state.todayBankIds = today.banks.map(bank => bank.bankId);
    let ready = 0;
    for (const bank of today.banks) {
      saveBankQueueHints(bank.bankId, bank.activeQuestionIds ? {
        version: bank.version, activeQuestionIds: bank.activeQuestionIds,
        reserveQuestionIdsByConcept: bank.reserveQuestionIdsByConcept,
      } : null);
      const local = state.banks.find(item => item.bankId === bank.bankId);
      if (silent && local?.version === bank.version && local.questionCount === bank.questionCount) ready += 1;
      else {
        const url = new URL(bank.zipPath ?? bank.dataPath, `${config.serverUrl}/`);
        if (await installBank(url.href, true)) ready += 1;
      }
    }
    if (inBankMenu() && (!state.bank || !state.settings.lastBankId || state.settings.lastBankId === 'sample-50')) {
      const preferred = await preferredTodayBank(config.curriculumId);
      if (preferred && inBankMenu()) await selectBank(preferred.bankId);
    } else if (inBankMenu()) {
      await refreshSelectedBank();
    }
    if (inBankMenu() && state.bank && state.todayBankIds.includes(state.bank.bankId)) {
      tieredQueue = buildTieredQueue(state.bank, readBankQueueHints(state.bank.bankId));
      state.stats = calculateStats(state.bank, state.results, tieredQueue);
      notify();
    }
    if (!silent && ready < today.banks.length) state.syncError = `有 ${today.banks.length - ready} 套题包未能导入。`;
    return `已拉取今日题包：共 ${ready} 套（含待复习 ${today.dueReviewUnitKeys.length} 项）。`;
  }

  function pullTodayBanks(config: LanSyncConfig) {
    return runLanSync(() => refreshTodayBanks(config, false));
  }

  function syncAttemptsNow(config: LanSyncConfig) {
    return runLanSync(async () => {
      await progressWrites;
      const { attempts } = await storage.exportSnapshot();
      const { acceptedAttemptIds, duplicateAttemptIds, learnerId } = await syncAttemptsToServer(config, attempts);
      state.syncConnected = true;
      if (!config.learnerId?.trim()) saveLanSyncConfig({ ...config, learnerId });
      return `已回传 ${acceptedAttemptIds.length} 条新记录，跳过 ${duplicateAttemptIds.length} 条已同步记录。`;
    });
  }

  async function deleteLocalBank() {
    if (!state.bank?.local || !inBankMenu() || state.loading || state.importing || state.syncing) return;
    const { bankId, cacheName } = state.bank;
    state.loading = true;
    state.error = '';
    notify();
    try {
      await storage.removeCatalog(bankId);
      await caches.delete(cacheName);
      state.banks = await loadCatalog();
      state.bank = null;
      const entry = state.banks.find(bank => bank.bankId === bankId) ?? state.banks[0];
      if (entry) await loadSelectedBank(entry);
      state.notice = '本机题库资源已删除，学习记录仍保留。';
    } catch (error) {
      state.error = `删除题库失败：${(error as Error).message}`;
    } finally {
      state.loading = false;
      notify();
    }
  }

  return {
    state, subscribe: (listener: (state: PracticeState) => void) => listeners.add(listener), currentQuestion, currentResult, currentDraft,
    initialize, selectBank, start, resetFromStart, jumpToNumber, move, backToBanks,
    openWrongBook, closeWrongBook, removeWrong, wrongQuestions, startWrongReview, navigation, localMediaPending,
    openSettings, closeSettings,
    selectOption, submit, redo, changeFontSize,
    listenForOption, explainAnswer, toggleAiSpeech,
    setKeyBinding, performAction,
    playQuestion: () => playAudio('question'), playExplanation: () => playAudio('explanation'), playOptionAudio,
    setAutoPlay, changeRate, installBank, deleteLocalBank, exportBackup, importBackup,
    pullTodayBanks, syncAttemptsNow,
    activateUpdate: () => {
      if (state.screen === 'home' && !state.submitting) offline.activateUpdate();
    },
  };
}
