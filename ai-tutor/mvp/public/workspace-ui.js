import {
  formatActivity, formatAnchorHuman, formatCardTitle, formatContent, formatInteractionType,
  formatPhrase, formatPolarity, formatScheduleReason, formatSkill, formatTopic, formatTrack,
} from './workspace-labels.js';

export const byId = id => document.getElementById(id);

export function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

const iconPaths = {
  check: '<path d="m5 12 4 4L19 6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  screen: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M12 17v4m-4 0h8"/>',
  camera: '<rect x="3" y="6" width="12" height="12" rx="2"/><path d="m15 10 6-3v10l-6-3"/>',
  play: '<path d="m9 5 11 7-11 7Z"/>',
  book: '<path d="M12 6a8 8 0 0 0-9-2v14a8 8 0 0 1 9 2 8 8 0 0 1 9-2V4a8 8 0 0 0-9 2Zm0 0v14"/>',
  sound: '<path d="M3 9v6h4l5 4V5L7 9Zm13 0a4 4 0 0 1 0 6m2-9a8 8 0 0 1 0 12"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
};

export function icon(name) {
  const template = el('template');
  template.innerHTML = `<svg class="ws-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${iconPaths[name]}</svg>`;
  return template.content.firstElementChild;
}

export function button(text, click, className = '', symbol) {
  const control = el('button', `ws-btn ${className}`, ...(symbol ? [icon(symbol)] : []), text);
  control.type = 'button';
  if (click) control.addEventListener('click', click);
  return control;
}

export function link(text, href, className = '', symbol) {
  const control = el('a', className, ...(symbol ? [icon(symbol)] : []), text);
  control.href = href;
  return control;
}

export const pill = (text, className = '') => el('span', `ws-pill ${className}`, text);
export function trackPill(trackId) {
  const node = pill(formatTrack(trackId), 'ws-track');
  node.dataset.track = trackId;
  return node;
}
export const completePill = () => el('span', 'ws-pill ws-pine', icon('check'), '已完成');
export const minutesLabel = minutes => el('span', 'ws-row ws-meta', icon('clock'), `约 ${Math.max(1, Math.round(minutes))} 分钟`);
export const topics = card => el('div', 'ws-pills', ...card.topics.map(formatTopic).filter(Boolean).map(text => pill(text)));
export const phrases = (units, limit) => el('div', 'ws-pills', ...units.map(formatPhrase).filter(Boolean).slice(0, limit).map(text => pill(text)));
export function setOptions(select, entries, empty) {
  const previous = select.value;
  select.replaceChildren(...(empty ? [new Option(empty, '')] : []), ...entries.map(([value, title]) => new Option(title, value)));
  if ([...select.options].some(option => option.value === previous)) select.value = previous;
}

export function selectField(title, name, entries, empty) {
  const select = el('select', 'ws-input');
  select.name = name;
  setOptions(select, entries, empty);
  return field(title, select);
}

export const field = (title, input) => el('label', 'ws-field', title, input);
export function inputField(title, name, options = {}) {
  return field(title, Object.assign(el('input', 'ws-input'), { name, ...options }));
}
export function noteField(placeholder = '写下刚才的表现') {
  return field('备注（选填）', Object.assign(el('textarea', 'ws-input'), { name: 'note', rows: 2, placeholder, maxLength: 500 }));
}

export async function get(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || '请求未完成');
  }
  return response.json();
}

export const post = (url, body) => get(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

export const overviewRequest = (curriculumId, options) => get('/api/workspace/overview'
  + (curriculumId ? '?' + new URLSearchParams({ curriculumId }) : ''), options);
export const completeCard = (card, curriculumId, fields = {}) => post('/api/workspace/tasks/complete', {
  kind: 'card', cardId: card.cardId, workId: card.workId, atomId: card.atomId, curriculumId: curriculumId ?? undefined, ...fields,
});
export const completePaper = task => post('/api/workspace/tasks/complete', {
  kind: 'paper_task', taskId: task.id, displayText: formatInteractionType(task.interactionType), note: '完成了纸笔或口语陪练',
});
export const uncompletePaper = task => post('/api/workspace/tasks/complete', {
  kind: 'paper_task', taskId: task.id, status: 'not_started',
});
export const companionUrl = (cardId, curriculumId, slotId) => '/companion.html?' + new URLSearchParams({
  cardId, ...(curriculumId && { curriculumId }), ...(slotId && { slotId }),
});

export function anchorLink(anchor) {
  const title = formatAnchorHuman(anchor);
  const path = anchor.localRelPath ?? '';
  const url = anchor.mediaUrl;
  if (url && (anchor.mediaKind === 'pdf' || /\.pdf$/i.test(path))) {
    const pdf = link(title, url + (anchor.pdfPage ? `#page=${anchor.pdfPage}` : ''), 'ws-pill');
    pdf.target = '_blank';
    pdf.rel = 'noopener';
    return pdf;
  }
  if (url && (anchor.mediaKind === 'video' || anchor.startMs !== undefined || /\.(mp4|mov|webm|m4v)$/i.test(path))) {
    const params = new URLSearchParams({ assetId: anchor.assetId });
    if (anchor.startMs !== undefined) params.set('startMs', anchor.startMs);
    return link(title, '/companion.html?' + params, 'ws-pill');
  }
  return pill(title);
}

function dialog(title, className = '') {
  const modal = el('dialog', `ws-dialog ${className}`);
  modal.setAttribute('aria-label', title);
  const close = button('', () => modal.close(), 'ws-plain ws-icon-btn', 'close');
  close.setAttribute('aria-label', '关闭');
  const status = el('p', 'ws-status ws-callout ws-small');
  status.setAttribute('role', 'status');
  const content = el('div', 'ws-stack', el('header', 'ws-heading', el('h2', '', title), close));
  modal.append(content);
  modal.addEventListener('close', () => modal.remove());
  document.body.append(modal);
  return { modal, content, status };
}

export async function runAction(control, status, action) {
  control.disabled = true;
  status.textContent = '正在保存…';
  try {
    await action();
    if (status.textContent === '正在保存…') status.textContent = '已保存';
  } catch {
    status.textContent = '保存未完成，请再试一次。';
  } finally {
    control.disabled = false;
  }
}

export function openReader(card, { onCheckIn } = {}) {
  const title = formatCardTitle(card);
  const { modal, content, status } = dialog(title, 'ws-reader');
  const { mediaUrl, audioUrl, available } = card.asset;
  const media = el('div', 'ws-stack ws-stack-sm');
  if (available !== false) {
    const iframe = Object.assign(el('iframe'), { src: mediaUrl, title: `${title} · 绘本` });
    const standalone = link('在新标签页打开绘本', mediaUrl, 'ws-small');
    standalone.target = '_blank';
    standalone.rel = 'noopener';
    media.append(iframe, standalone);
  } else media.append(el('p', 'ws-callout ws-small', '这本绘本暂时无法打开。'));
  if (audioUrl) {
    const audio = Object.assign(el('audio', 'ws-audio'), { src: audioUrl, controls: true, preload: 'none' });
    const speed = selectField('播放速度', 'speed', [['0.75', '0.75×'], ['1', '1×'], ['1.25', '1.25×']]);
    const select = speed.querySelector('select');
    select.value = '1';
    select.addEventListener('change', () => { audio.playbackRate = Number(select.value); });
    audio.addEventListener('error', () => { status.textContent = '音频暂时无法播放，可以继续读绘本。'; });
    media.append(el('div', 'ws-row ws-between', audio, speed));
  } else media.append(el('p', 'ws-meta', '这本绘本暂无配套音频。'));

  const details = el('div', 'ws-stack', topics(card));
  for (const [heading, units] of [['留意这些词句', card.focusUnits], ['故事里的新表达', card.freshPhrases]]) {
    if (units.length) details.append(el('section', 'ws-stack ws-stack-sm', el('h3', '', heading), phrases(units, 12)));
  }
  if (onCheckIn) {
    const note = noteField('可以记下一处卡壳的词句');
    details.append(note);
    const checkIn = async (control, polarity) => {
      const other = checkIns.find(item => item !== control);
      other.disabled = true;
      await runAction(control, status, async () => {
        await onCheckIn(polarity, note.querySelector('textarea').value.trim());
        modal.close();
      });
      other.disabled = false;
    };
    const checkIns = [
      button('读得很顺 · 标记已完成', event => checkIn(event.currentTarget, 'positive_signal'), 'ws-primary'),
      button('有卡壳 · 顺手记一下', event => checkIn(event.currentTarget, 'hesitation_or_hint')),
    ];
    details.append(...checkIns);
  }
  details.append(status);
  content.append(el('div', 'ws-split', media, details));
  modal.showModal();
}

export const observationSkills = ['written_spelling', 'decoding_reading', 'listening_comprehension', 'oral_expression'];
export const skillOptions = list => list.map(skill => [skill, formatSkill(skill)]);
const polarities = ['positive_signal', 'hesitation_or_hint', 'confirmed_gap'];

export function openObservation(units, { channel = 'paper_homework', anchor, onSaved, gap = false } = {}) {
  const { modal, content, status } = dialog(gap ? '记一道错题' : '记一次观察');
  const form = el('form', 'ws-stack');
  const labels = units.map(unit => [unit.unitKey, formatPhrase(unit)]).filter(([, text]) => text);
  if (!labels.length) {
    content.append(el('p', 'ws-muted', '这项任务还没有关联词句。'));
    modal.showModal();
    return;
  }
  const unit = selectField('观察到的词句', 'unit', labels);
  const unitSelect = unit.querySelector('select');
  const skill = selectField('能力维度', 'skill', []);
  const skillSelect = skill.querySelector('select');
  const updateSkills = () => {
    const selected = units.find(item => item.unitKey === unitSelect.value);
    const skills = selected.expectedSkills?.length ? selected.expectedSkills : observationSkills;
    setOptions(skillSelect, skillOptions(skills));
  };
  unitSelect.addEventListener('change', updateSkills);
  updateSkills();
  if (labels.length === 1) unit.replaceChildren('观察到的词句', el('strong', '', labels[0][1]));
  const polarity = selectField('这次的表现', 'polarity', polarities.map(value => [value, formatPolarity(value)]));
  const polaritySelect = polarity.querySelector('select');
  polaritySelect.value = gap ? 'confirmed_gap' : 'positive_signal';
  const note = noteField();
  const save = button('保存观察', null, 'ws-primary');
  save.type = 'submit';
  form.append(unit, skill, polarity, note, el('div', 'ws-actions', save), status);
  form.addEventListener('submit', event => {
    event.preventDefault();
    void runAction(save, status, async () => {
      const value = polaritySelect.value;
      await post('/api/observations/quick-log', {
        unitKey: unitSelect.value, channel, skillDimension: skillSelect.value, polarity: value,
        note: note.querySelector('textarea').value.trim() || formatPolarity(value), anchor,
      });
      modal.close();
      await onSaved?.();
    });
  });
  content.append(form);
  modal.showModal();
}

export function taskCard(item, { curriculumId, status, refresh, compact = false } = {}) {
  const meta = el('div', 'ws-row', trackPill(item.trackId));
  if (item.estimatedMinutes) meta.append(minutesLabel(item.estimatedMinutes));
  meta.append(item.completed ? completePill()
    : item.unlocked === false ? pill(item.unlockHint || '待解锁', 'ws-warn')
    : item.taskTier === 'conditional' ? pill('条件已解锁', 'ws-pine')
    : item.taskTier === 'reserve' ? pill('按需备用') : pill('待完成'));
  const title = el(compact ? 'h4' : 'h3', compact ? '' : 'ws-task-title', formatCardTitle(item));
  const card = el('article', compact ? 'ws-stack ws-stack-sm' : 'ws-card ws-card-lg ws-stack ws-stack-sm', meta, title);
  if (item.topics.length) card.append(topics(item));
  card.append(el('p', 'ws-muted ws-small', formatScheduleReason(item)));
  if (!compact && item.focusUnits.length) card.append(phrases(item.focusUnits, 5));
  if (!compact && item.companion) {
    const { postVideoCheckCount, quizCount, offlineCount } = item.companion;
    const badges = el('div', 'ws-pills');
    if (postVideoCheckCount > 0) badges.append(pill(`播完 ${postVideoCheckCount} 题考点收口`));
    if (quizCount > 0) badges.append(pill(`配套 ${quizCount} 道 Quiz${item.completed ? '' : '（读完解锁）'}`));
    if (offlineCount > 0) badges.append(pill(`配套 ${offlineCount} 项纸笔/口语`));
    if (badges.childElementCount) card.append(badges);
  }
  const feedback = el('p', 'ws-status ws-small ws-muted');
  feedback.setAttribute('role', 'status');
  const report = status ?? feedback;
  const save = async (polarity, note, status = 'completed') => {
    await completeCard(item, curriculumId, { polarity, status, ...(note && { note }) });
    report.textContent = status === 'not_started' ? '已撤销完成状态。' : '已记录本项学习。';
    await refresh?.();
  };
  const { mediaKind } = item.asset ?? {};
  const actions = el('div', 'ws-actions');
  const checkIn = (note, status) => event => {
    const controls = actions.querySelectorAll('button');
    controls.forEach(control => { control.disabled = true; });
    void runAction(event.currentTarget, report, () => save('positive_signal', note, status))
      .finally(() => controls.forEach(control => { control.disabled = false; }));
  };
  const isPractice = ['quiz', 'practice', 'assessment'].includes(item.activityKind) || item.activityType === 'planned_practice';
  if (item.unlocked === false) return card;
  if (mediaKind === 'video') {
    actions.append(link('开始看课（AI 伴学）', companionUrl(item.cardId, curriculumId, item.slotId), 'ws-btn ws-primary', 'play'));
  } else if (mediaKind === 'audio') {
    actions.append(link('去 AI 伴学听辨', companionUrl(item.cardId, curriculumId, item.slotId), 'ws-btn ws-primary', 'sound'));
  } else if (isPractice) {
    actions.append(link('开始互动练习', '/practice/', 'ws-btn ws-primary', 'play'));
  } else if (mediaKind === 'pdf' && item.activityKind !== 'offline_task') {
    actions.append(button('打开绘本与音频', () => openReader(item, { onCheckIn: save }), 'ws-primary', 'book'));
  }
  if (item.asset) actions.append(item.completed
    ? button('撤销完成', checkIn('', 'not_started'))
    : button('标记已完成', checkIn()));
  if (!item.completed && mediaKind === 'video') actions.append(button('线下已学（保留练测）',
    checkIn('线下机构或外部已学完', 'external_completed')));
  if (!compact && mediaKind === 'pdf' && !isPractice) actions.append(link('10 秒纸书卡点打卡', '/parent?tab=log', 'ws-btn'));
  if (actions.childElementCount) card.append(actions, feedback);
  else if (!item.asset) card.append(el('p', 'ws-meta', `${formatActivity(item.activityType)}素材暂未就绪。`));
  return card;
}

export function paperCard(task, { refresh, compact = false } = {}) {
  const meta = el('div', 'ws-row', pill(formatInteractionType(task.interactionType)));
  if (task.completed) meta.append(completePill());
  if (task.sourceAnchor) meta.append(anchorLink(task.sourceAnchor));
  const feedback = el('p', 'ws-status ws-small ws-muted');
  feedback.setAttribute('role', 'status');
  const actions = el('div', 'ws-actions');
  actions.append(button(task.completed ? '撤销完成' : '标记已完成',
    event => void runAction(event.currentTarget, feedback, async () => {
      if (task.completed) await uncompletePaper(task);
      else await completePaper(task);
      await refresh?.();
    })));
  if (task.unitLabels.length) actions.append(button('记一道错题',
    () => openObservation(task.unitLabels, { anchor: task.sourceAnchor, onSaved: refresh, gap: true })));
  return el('article', 'ws-card ws-stack ws-stack-sm', meta,
    el('p', 'ws-small', formatContent(task.promptText, '一起完成这份练习。')),
    phrases(task.unitLabels, 6), actions, feedback);
}
