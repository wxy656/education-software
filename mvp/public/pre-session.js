const cleanPlanText = (value = '') => String(value)
  .replace(/^Check objective:\s*/i, '')
  .replace(/^Verify objective:\s*/i, '')
  .replace(/^Check prerequisite:\s*/i, '');

const responseJson = async (response) => {
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `请求失败 (${response.status})`);
  return body;
};

export function createPreSessionController({ player, elements, fetchImpl = fetch, onStarted = () => {} }) {
  let generation = 0;
  let preparation;
  let courseId;
  let controller;

  const listItems = (container, items, text) => {
    container.innerHTML = '';
    for (const item of items) {
      const li = document.createElement('li');
      li.textContent = text(item);
      container.appendChild(li);
    }
  };

  const setPreparing = () => {
    elements.root.classList.remove('hidden');
    elements.content.classList.add('hidden');
    elements.warmup.classList.add('hidden');
    elements.retry.classList.add('hidden');
    elements.start.disabled = true;
    elements.status.textContent = '正在准备本课';
    player.pause();
    player.controls(false);
  };

  const renderWarmup = (warmup) => {
    elements.warmupList.innerHTML = '';
    const items = warmup.visible ? warmup.items.slice(0, 2) : [];
    elements.warmup.classList.toggle('hidden', items.length === 0);
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'warmup-item';
      row.dataset.assessmentId = item.assessmentId;
      const label = document.createElement('label');
      label.textContent = cleanPlanText(item.prompt);
      const answer = document.createElement('textarea');
      answer.rows = 2;
      answer.maxLength = 2000;
      answer.placeholder = '说说你现在的想法';
      answer.disabled = Boolean(item.answered);
      const submit = document.createElement('button');
      submit.type = 'button';
      submit.className = 'text-button';
      submit.textContent = item.answered ? '已记录' : '记录回答';
      submit.disabled = Boolean(item.answered);
      const status = document.createElement('span');
      status.className = 'warmup-status';
      submit.onclick = async () => {
        const response = answer.value.trim();
        if (!response) {
          status.textContent = '请先写下你的想法';
          answer.focus();
          return;
        }
        submit.disabled = true;
        status.textContent = '正在记录';
        try {
          const next = await responseJson(await fetchImpl('/api/pre-session/respond', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sessionId: preparation.sessionId,
              assessmentId: item.assessmentId,
              response,
            }),
          }));
          preparation = next;
          answer.disabled = true;
          submit.textContent = '已记录';
          status.textContent = '';
        } catch (error) {
          submit.disabled = false;
          status.textContent = error.message;
        }
      };
      row.append(label, answer, submit, status);
      elements.warmupList.appendChild(row);
    }
  };

  const render = (next) => {
    preparation = next;
    elements.status.textContent = next.preparationMode === 'ai_augmented'
      ? '本课已准备好'
      : '本课计划已就绪';
    elements.content.classList.remove('hidden');
    elements.retry.classList.add('hidden');
    elements.start.disabled = false;
    listItems(
      elements.focus,
      next.overview.focusObjectives,
      (item) => cleanPlanText(item.objective),
    );
    listItems(
      elements.interventions,
      next.overview.interventionConditions.length > 0
        ? next.overview.interventionConditions
        : [{ action: '按需答疑，不安排主动暂停' }],
      (item) => cleanPlanText(item.action),
    );
    listItems(
      elements.postGoals,
      next.overview.postSessionGoals,
      (item) => cleanPlanText(item.purpose),
    );
    renderWarmup(next.warmup);
  };

  const prepare = async (nextCourseId) => {
    generation += 1;
    const token = generation;
    courseId = nextCourseId;
    preparation = undefined;
    controller?.abort();
    controller = new AbortController();
    setPreparing();
    try {
      const next = await responseJson(await fetchImpl('/api/pre-session/prepare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ courseId: nextCourseId }),
        signal: controller.signal,
      }));
      if (token !== generation) return;
      render(next);
    } catch (error) {
      if (token !== generation || error.name === 'AbortError') return;
      elements.status.textContent = `课前准备失败：${error.message}`;
      elements.retry.classList.remove('hidden');
    }
  };

  elements.retry.onclick = () => {
    if (courseId) void prepare(courseId);
  };
  elements.start.onclick = async () => {
    if (!preparation || elements.start.disabled) return;
    elements.start.disabled = true;
    elements.status.textContent = '正在进入课程';
    try {
      const started = await responseJson(await fetchImpl('/api/pre-session/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: preparation.sessionId }),
      }));
      elements.root.classList.add('hidden');
      player.controls(true);
      await onStarted(preparation.sessionId, started);
      await player.play();
    } catch (error) {
      elements.start.disabled = false;
      elements.status.textContent = `无法开始视频：${error.message}`;
    }
  };

  return {
    prepare,
    hide() {
      elements.root.classList.add('hidden');
      player.controls(true);
    },
    cancel() {
      generation += 1;
      controller?.abort();
      controller = undefined;
    },
    get state() {
      return preparation;
    },
  };
}
