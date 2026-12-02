const jsonResponse = async response => {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `请求失败 (${response.status})`);
  return body;
};

const requestId = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;

const JUDGMENT_LABELS = {
  supports_mastery: '支持掌握',
  shows_partial_understanding: '部分理解',
  shows_misconception: '出现误解',
  inconclusive: '证据不足',
};

const REVIEW_REASON_LABELS = {
  mastery_review_scheduled: '按计划在后续课时复习',
  review_overdue: '复习时间已到期',
  misconception_observed: '观察到误解，需要优先讲解',
  partial_understanding: '理解还不完整，建议巩固',
  not_assessed: '尚未评估，先做一次小检测',
};

export function createPostSessionController({
  elements,
  fetchImpl = fetch,
  onError = () => {},
  onPrompt = () => {},
}) {
  let state;
  let generation = 0;
  let requestController;
  let lastPrompt;

  const post = async (operation, body, { signal } = {}) => jsonResponse(await fetchImpl(
    `/api/post-session/${operation}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    },
  ));

  function renderIdle() {
    state = undefined;
    elements.root.classList.add('hidden');
    elements.items.innerHTML = '';
    elements.practice.classList.add('hidden');
    elements.summary.classList.add('hidden');
    elements.summaryText.textContent = '';
    elements.suggestions.innerHTML = '';
    elements.failure.classList.add('hidden');
    lastPrompt = undefined;
  }

  function render(next) {
    state = next;
    const active = Boolean(next.verification) && !next.completed;
    elements.root.classList.toggle('hidden', !(active || next.completed));
    elements.status.textContent = next.completed
      ? '课后复盘已完成'
      : active
        ? '课后复盘进行中'
        : '等待课后复盘';
    elements.phase.textContent = `课后状态：${next.phase}`;

    elements.items.innerHTML = '';
    for (const item of next.verification?.items ?? []) {
      const li = document.createElement('li');
      li.className = `post-item post-item--${item.status}`;
      const prompt = document.createElement('span');
      prompt.className = 'post-item-prompt';
      prompt.textContent = item.prompt;
      const badge = document.createElement('span');
      badge.className = 'post-item-badge';
      badge.textContent = item.status === 'answered'
        ? (item.decision === 'accepted' ? '已验证·采纳' : '已验证·未采纳')
        : item.status === 'skipped'
          ? '已跳过'
          : '待验证';
      li.append(prompt, badge);
      if (item.judgment) {
        const detail = document.createElement('span');
        detail.className = 'post-item-detail';
        detail.textContent = `判定：${JUDGMENT_LABELS[item.judgment] ?? item.judgment}`;
        li.appendChild(detail);
      }
      elements.items.appendChild(li);
    }

    const current = next.verification?.current;
    elements.practice.classList.toggle('hidden', !current);
    if (current) {
      const promptKey = `${current.assessmentId}:${current.prompt}`;
      if (promptKey !== lastPrompt) {
        lastPrompt = promptKey;
        onPrompt(current.prompt);
      }
      elements.practicePrompt.textContent = current.prompt;
      elements.practiceCriteria.textContent = current.successCriteria;
      elements.practiceAnswer.disabled = current.answered;
      elements.practiceSubmit.disabled = current.answered;
      elements.practiceSubmit.textContent = current.answered ? '已记录' : '记录回答';
      elements.practiceSkip.disabled = current.answered;
      elements.hint.disabled = current.hintCount >= current.maximumHints;
      elements.hint.textContent = `提示（${current.hintCount}/${current.maximumHints}）`;
      const graded = (next.verification.items ?? []).find(
        item => item.assessmentId === current.assessmentId,
      );
      elements.judgment.classList.toggle('hidden', !graded?.judgment);
      if (graded?.judgment) {
        elements.judgment.textContent = graded.decision === 'accepted'
          ? `判定：${JUDGMENT_LABELS[graded.judgment] ?? graded.judgment}，证据已被确定性规则采纳。`
          : `判定：${JUDGMENT_LABELS[graded.judgment] ?? graded.judgment}，证据未通过确定性规则（${graded.ruleId ?? '未知规则'}）。`;
      }
    }
    elements.failure.classList.toggle('hidden', next.phase !== 'recoverable_failure' || next.completed);

    elements.summary.classList.toggle('hidden', !next.summary);
    if (next.summary) {
      elements.summaryText.textContent = next.summary.summaryText;
      elements.suggestions.innerHTML = '';
      for (const suggestion of next.summary.suggestions ?? []) {
        const li = document.createElement('li');
        li.textContent = `「${suggestion.title}」${REVIEW_REASON_LABELS[suggestion.reason] ?? suggestion.reason}`;
        elements.suggestions.appendChild(li);
      }
    }
    elements.finish.disabled = next.completed || !active;
  }

  async function accept(next) {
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
    return next;
  }

  const guarded = action => async () => {
    try { await action(); } catch (error) { onError(error); }
  };
  elements.finish.onclick = guarded(() => finish());
  elements.hint.onclick = guarded(() => hint());
  elements.practiceSubmit.onclick = guarded(() => submit());
  elements.practiceSkip.onclick = guarded(() => next('skip'));
  elements.practiceNext.onclick = guarded(() => next('continue'));

  async function restore(courseId) {
    const token = ++generation;
    requestController?.abort();
    requestController = new AbortController();
    const next = await jsonResponse(await fetchImpl(
      `/api/post-session/restore?courseId=${encodeURIComponent(courseId)}`,
      { signal: requestController.signal },
    ));
    if (token !== generation) return { restored: false };
    if (!next.restored || (!next.completed && !next.verification)) {
      renderIdle();
      return next;
    }
    render(next);
    return next;
  }

  async function begin(sessionId) {
    const sid = sessionId || state?.sessionId;
    if (!sid) throw new Error('视频尚未进入课中 Session');
    const token = generation;
    const next = await post('start', { sessionId: sid });
    if (token !== generation) return state;
    return accept(next);
  }

  async function hint() {
    if (!state?.sessionId) throw new Error('课后复盘尚未开始');
    const token = generation;
    const next = await post('hint', { sessionId: state.sessionId, requestId: requestId() });
    if (token !== generation) return state;
    return accept(next);
  }

  async function submit(responseText, speechInput) {
    const text = (responseText ?? elements.practiceAnswer.value).trim();
    if (!text || !state?.sessionId) throw new Error('请先写下你的回答');
    const token = generation;
    const next = await post('respond', {
      sessionId: state.sessionId,
      requestId: requestId(),
      response: text,
      ...(speechInput ? { speechInput } : {}),
    });
    if (token !== generation) return state;
    elements.practiceAnswer.value = '';
    return accept(next);
  }

  async function next(action) {
    if (!state?.sessionId) throw new Error('课后复盘尚未开始');
    const token = generation;
    const next = await post('next', {
      sessionId: state.sessionId,
      requestId: requestId(),
      action,
    });
    if (token !== generation) return state;
    return accept(next);
  }

  async function finish() {
    if (!state?.sessionId) throw new Error('课后复盘尚未开始');
    const token = generation;
    requestController = new AbortController();
    const next = await post('finish', {
      sessionId: state.sessionId,
      requestId: requestId(),
    }, { signal: requestController.signal });
    if (token !== generation) return state;
    return accept(next);
  }

  function cancel() {
    generation += 1;
    requestController?.abort();
    requestController = undefined;
    renderIdle();
  }

  return {
    restore,
    begin,
    hint,
    submit,
    next,
    finish,
    cancel,
    get state() { return state; },
  };
}
