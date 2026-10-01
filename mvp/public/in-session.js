import { readEvents } from './event-stream.js';

const jsonResponse = async response => {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `请求失败 (${response.status})`);
  return body;
};

const requestId = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;

export function createInSessionController({
  player,
  elements,
  fetchImpl = fetch,
  onTutorText = () => {},
  onInteraction = () => {},
  onAnswerStream,
  onError = () => {},
}) {
  let state;
  let generation = 0;
  let requestController;
  let applyingEffects = false;
  let suppressNextPause = false;
  let lastProgressAt = 0;
  let lastRenderedInteraction;
  let lastOpenedInteraction;
  let seeking = false;
  const visitedQuestionWindows = new Set();
  const interventionRequests = new Set();

  const positionMs = () => Math.max(0, Math.round(Number(player.currentTime() || 0) * 1000));
  const post = async (operation, body, { signal } = {}) => jsonResponse(await fetchImpl(
    `/api/in-session/${operation}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    },
  ));

  async function applyEffects(effects = []) {
    applyingEffects = true;
    try {
      for (const effect of effects) {
        if (effect.kind === 'player.pause') player.pause();
        else if (effect.kind === 'player.seek') player.currentTime(effect.positionMs / 1000);
        else if (effect.kind === 'player.play') await player.play().catch(() => {});
      }
    } finally {
      queueMicrotask(() => { applyingEffects = false; });
    }
  }

  function render(next) {
    state = next;
    elements.phase.textContent = `课中状态：${next.phase}`;
    const interaction = next.activeInteraction;
    if (elements.inputOptions) {
      elements.inputOptions.classList.toggle('hidden', !next.dialogue?.originalQuestion);
      if (!next.dialogue?.originalQuestion) elements.inputIntent.value = 'message';
      elements.returnToQuestion.disabled = next.phase === 'learner_question';
      elements.dialogueResolve.disabled = !next.dialogue;
      elements.dialogueDefer.disabled = !next.dialogue;
      const selected = elements.dialogueHistory.value;
      elements.dialogueHistory.replaceChildren(...(next.dialogues || []).filter(item => item.status !== 'resolved').map(item => {
        const option = document.createElement('option');
        option.value = item.dialogueId;
        option.textContent = item.goal || '尚未确定话题的讨论';
        return option;
      }));
      if ([...elements.dialogueHistory.options].some(option => option.value === selected)) elements.dialogueHistory.value = selected;
      elements.dialogueRestore.disabled = !elements.dialogueHistory.options.length;
    }
    if (interaction && lastOpenedInteraction !== interaction.interactionId) {
      lastOpenedInteraction = interaction.interactionId;
      onInteraction(interaction);
    }
    elements.interaction.classList.toggle('hidden', !interaction);
    elements.practice.classList.add('hidden');
    elements.failure.classList.toggle('hidden', !interaction?.failureCode);
    if (!interaction) {
      elements.text.textContent = '';
      return;
    }
    elements.text.textContent = interaction.text || (
      interaction.phase === 'learner_question' ? '老师正在思考…' : '当前互动待完成'
    );
    elements.resume.textContent = interaction.failureCode ? '跳过并继续视频' : '完成互动，继续视频';
    elements.review.disabled = interaction.phase === 'learner_question';
    if (interaction.assessment) {
      elements.practice.classList.remove('hidden');
      elements.practicePrompt.textContent = interaction.assessment.prompt;
      elements.hint.textContent = `提示（${interaction.assessment.hintCount}/${interaction.assessment.maximumHints}）`;
      elements.hint.disabled = interaction.phase !== 'practice' || interaction.assessment.hintCount >= interaction.assessment.maximumHints;
      elements.practiceAnswer.disabled = false;
      elements.practiceSubmit.disabled = false;
      elements.practiceSubmit.textContent = interaction.assessment.answered ? '再答一次' : '记录回答';
    }
    const tutorText = interaction.phase === 'practice'
      ? interaction.assessment?.prompt || interaction.text
      : interaction.text;
    if (tutorText && lastRenderedInteraction !== `${interaction.interactionId}:${tutorText}`) {
      lastRenderedInteraction = `${interaction.interactionId}:${tutorText}`;
      onTutorText(tutorText, interaction);
    }
  }

  async function accept(next, { executeEffects = true } = {}) {
    if (state?.sessionId && next.sessionId && next.sessionId !== state.sessionId) {
      return state;
    }
    if (
      state?.sessionId &&
      next.sessionId === state.sessionId &&
      Number.isInteger(state.sequence) &&
      Number.isInteger(next.sequence) &&
      next.sequence < state.sequence
    ) {
      return state;
    }
    render(next);
    if (executeEffects) await applyEffects(next.effects);
    return next;
  }

  async function restore(courseId) {
    const token = ++generation;
    requestController?.abort();
    requestController = new AbortController();
    const next = await jsonResponse(await fetchImpl(
      `/api/in-session/restore?courseId=${encodeURIComponent(courseId)}`,
      { signal: requestController.signal },
    ));
    if (token !== generation) return { restored: false };
    if (!next.restored) {
      state = undefined;
      render({ phase: 'pre_session', activeInteraction: null, effects: [] });
      return next;
    }
    player.currentTime(next.playbackPositionMs / 1000);
    visitedQuestionWindows.clear();
    for (const item of next.interventions || []) {
      if (item.triggered && next.playbackPositionMs >= item.startMs && next.playbackPositionMs < item.endMs) visitedQuestionWindows.add(item.interventionId);
    }
    player.controls(true);
    await accept(next, { executeEffects: false });
    return next;
  }

  async function activate(sessionId, selectedCourseId) {
    const courseId = selectedCourseId || state?.courseId;
    if (state?.sessionId === sessionId) return state;
    if (!courseId) throw new Error('缺少当前课程，无法进入课中 Session');
    return restore(courseId);
  }

  async function sendProgress(playback) {
    if (!state?.sessionId || applyingEffects || state.phase !== 'playing') return;
    const token = generation;
    try {
      const next = await post('progress', {
        sessionId: state.sessionId,
        positionMs: positionMs(),
        playback,
        requestId: requestId(),
      });
      if (token !== generation) return;
      await accept(next, { executeEffects: false });
    } catch (error) {
      if (token === generation) onError(error);
    }
  }

  async function checkInterventions() {
    const current = positionMs();
    for (const item of state?.interventions || []) {
      if (current < item.startMs || current >= item.endMs) visitedQuestionWindows.delete(item.interventionId);
    }
    if (!state?.sessionId || state.phase !== 'playing' || seeking || player.paused() || applyingEffects) return;
    const intervention = state.interventions.find(item =>
      Number.isFinite(item.atMs) && current >= item.startMs && current < item.endMs && !visitedQuestionWindows.has(item.interventionId),
    );
    if (!intervention || interventionRequests.has(intervention.interventionId)) return;
    interventionRequests.add(intervention.interventionId);
    visitedQuestionWindows.add(intervention.interventionId);
    const token = generation;
    try {
      const next = await post('intervene', {
        sessionId: state.sessionId,
        interventionId: intervention.interventionId,
        positionMs: current,
        requestId: requestId(),
      });
      if (token !== generation) return;
      await accept(next);
    } catch (error) {
      if (token === generation) onError(error);
    } finally {
      interventionRequests.delete(intervention.interventionId);
    }
  }

  player.on('seeking', () => { seeking = true; });
  player.on('seeked', () => { seeking = false; void checkInterventions(); });
  player.on('play', () => { void checkInterventions(); void sendProgress('playing'); });
  player.on('pause', () => {
    if (suppressNextPause) {
      suppressNextPause = false;
      return;
    }
    void sendProgress('paused');
  });
  player.on('timeupdate', () => {
    void checkInterventions();
    const now = Date.now();
    if (now - lastProgressAt >= 5_000) {
      lastProgressAt = now;
      void sendProgress('progress');
    }
  });

  elements.resume.onclick = async () => {
    if (!state?.sessionId) return;
    const token = generation;
    try {
      const next = await post('resume', {
        sessionId: state.sessionId,
        requestId: requestId(),
        positionMs: positionMs(),
      });
      if (token === generation) await accept(next);
    } catch (error) { if (token === generation) onError(error); }
  };
  elements.hint.onclick = async () => {
    if (!state?.sessionId) return;
    const token = generation;
    try {
      const next = await post('hint', {
        sessionId: state.sessionId,
        requestId: requestId(),
        positionMs: positionMs(),
      });
      if (token === generation) await accept(next);
    } catch (error) { if (token === generation) onError(error); }
  };
  elements.practiceSubmit.onclick = async () => {
    const answer = elements.practiceAnswer.value.trim();
    if (!answer || !state?.sessionId) return;
    const token = generation;
    try {
      const next = await post('input', {
        sessionId: state.sessionId,
        requestId: requestId(),
        text: answer,
        intent: 'answer',
        positionMs: positionMs(),
      });
      if (token === generation) await accept(next);
    } catch (error) { if (token === generation) onError(error); }
  };

  return {
    restore,
    activate,
    async ask(text, speechInput, intent = 'message') {
      if (!state?.sessionId) throw new Error('视频尚未进入课中 Session');
      suppressNextPause = true;
      player.pause();
      const token = generation;
      const controller = new AbortController();
      requestController = controller;
      const body = {
        sessionId: state.sessionId,
        requestId: requestId(),
        text,
        intent,
        positionMs: positionMs(),
        ...(speechInput ? { speechInput } : {}),
      };
      let next;
      if (onAnswerStream && intent !== 'answer') {
        onAnswerStream({ type: 'start' });
        const response = await fetchImpl('/api/in-session/input', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
          body: JSON.stringify(body), signal: controller.signal,
        });
        await readEvents(response, event => {
          if (token !== generation) return;
          if (event.type === 'complete') next = event.state;
          else onAnswerStream(event);
        });
        if (token !== generation) return state;
        if (next?.activeInteraction?.text) {
          lastRenderedInteraction = `${next.activeInteraction.interactionId}:${next.activeInteraction.text}`;
        }
        onAnswerStream({ type: 'complete', state: next });
      } else next = await post('input', body, { signal: controller.signal });
      if (token !== generation) return state;
      return accept(next);
    },
    async practice() {
      if (!state?.sessionId) throw new Error('视频尚未进入课中 Session');
      const token = generation;
      const controller = new AbortController();
      requestController = controller;
      suppressNextPause = true;
      player.pause();
      const next = await post('practice', {
        sessionId: state.sessionId,
        requestId: requestId(),
        positionMs: positionMs(),
      }, { signal: controller.signal });
      return token === generation ? accept(next) : state;
    },
    async review(mediaSegmentId) {
      if (!state?.sessionId || !mediaSegmentId) throw new Error('当前没有可回看的课程片段');
      const token = generation;
      const next = await post('review', {
        sessionId: state.sessionId,
        requestId: requestId(),
        mediaSegmentId,
        positionMs: positionMs(),
      });
      return token === generation ? accept(next) : state;
    },
    async listen(action) {
      if (!state?.sessionId) return;
      const token = generation;
      const next = await post('listen', {
        sessionId: state.sessionId,
        positionMs: positionMs(),
        action,
      });
      return token === generation ? accept(next) : state;
    },
    async respond(text, speechInput) {
      if (!state?.sessionId) return;
      const token = generation;
      const next = await post('input', { sessionId: state.sessionId, requestId: requestId(), text, intent: 'answer',
        positionMs: positionMs(), ...(speechInput ? { speechInput } : {}) });
      return token === generation ? accept(next) : state;
    },
    async dialogue(action, dialogueId) {
      if (!state?.sessionId) return;
      const token = ++generation;
      requestController?.abort();
      requestController = undefined;
      lastRenderedInteraction = undefined;
      const next = await post('dialogue', { sessionId: state.sessionId, requestId: requestId(),
        action, dialogueId, positionMs: positionMs() });
      return token === generation ? accept(next) : state;
    },
    async dismiss({ playback = true, skipped = false } = {}) {
      generation += 1;
      requestController?.abort();
      requestController = undefined;
      lastRenderedInteraction = undefined;
      lastOpenedInteraction = undefined;
      if (!state?.sessionId) return;
      const token = generation;
      const next = await post('resume', { sessionId: state.sessionId, requestId: requestId(), positionMs: positionMs(), playback, skipped });
      return token === generation ? accept(next) : state;
    },
    hide() {
      elements.interaction.classList.add('hidden');
      elements.practice.classList.add('hidden');
      elements.failure.classList.add('hidden');
      elements.text.textContent = '';
    },
    cancel() {
      visitedQuestionWindows.clear();
      seeking = false;
      generation += 1;
      requestController?.abort();
      requestController = undefined;
      state = undefined;
      interventionRequests.clear();
      lastRenderedInteraction = undefined;
      lastOpenedInteraction = undefined;
    },
    get state() { return state; },
  };
}
