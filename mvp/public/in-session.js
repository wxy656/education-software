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
  onError = () => {},
}) {
  let state;
  let generation = 0;
  let requestController;
  let applyingEffects = false;
  let suppressNextPause = false;
  let lastProgressAt = 0;
  let lastRenderedInteraction;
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
      elements.hint.disabled = interaction.assessment.hintCount >= interaction.assessment.maximumHints;
      elements.practiceAnswer.disabled = interaction.assessment.answered;
      elements.practiceSubmit.disabled = interaction.assessment.answered;
      elements.practiceSubmit.textContent = interaction.assessment.answered ? '已记录' : '记录回答';
    }
    if (interaction.text && lastRenderedInteraction !== `${interaction.interactionId}:${interaction.text}`) {
      lastRenderedInteraction = `${interaction.interactionId}:${interaction.text}`;
      onTutorText(interaction.text);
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
    if (!state?.sessionId || state.phase !== 'playing') return;
    const current = positionMs();
    const intervention = state.interventions.find(item =>
      !item.triggered && current >= item.startMs && current <= item.endMs,
    );
    if (!intervention || interventionRequests.has(intervention.interventionId)) return;
    interventionRequests.add(intervention.interventionId);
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
      interventionRequests.delete(intervention.interventionId);
      if (token === generation) onError(error);
    }
  }

  player.on('play', () => { void sendProgress('playing'); });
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
      const next = await post('respond', {
        sessionId: state.sessionId,
        requestId: requestId(),
        response: answer,
        positionMs: positionMs(),
      });
      if (token === generation) await accept(next);
    } catch (error) { if (token === generation) onError(error); }
  };

  return {
    restore,
    activate,
    async ask(text, speechInput) {
      if (!state?.sessionId) throw new Error('视频尚未进入课中 Session');
      suppressNextPause = true;
      player.pause();
      const token = generation;
      const controller = new AbortController();
      requestController = controller;
      const next = await post('question', {
        sessionId: state.sessionId,
        requestId: requestId(),
        text,
        positionMs: positionMs(),
        ...(speechInput ? { speechInput } : {}),
      }, { signal: controller.signal });
      if (token !== generation) return state;
      return accept(next);
    },
    async practice() {
      if (!state?.sessionId) throw new Error('视频尚未进入课中 Session');
      const token = generation;
      suppressNextPause = true;
      player.pause();
      const next = await post('practice', {
        sessionId: state.sessionId,
        requestId: requestId(),
        positionMs: positionMs(),
      });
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
    hide() {
      elements.interaction.classList.add('hidden');
      elements.practice.classList.add('hidden');
      elements.failure.classList.add('hidden');
      elements.text.textContent = '';
    },
    cancel() {
      generation += 1;
      requestController?.abort();
      requestController = undefined;
      state = undefined;
      interventionRequests.clear();
      lastRenderedInteraction = undefined;
    },
    get state() { return state; },
  };
}
