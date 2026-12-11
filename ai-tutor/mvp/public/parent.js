import {
  formatContent, formatMastery, formatPracticeTitle, formatQuestionMode, formatSkill,
  formatTier, formatUnit, formatUnitType, formatWeekHeading,
} from './workspace-labels.js';
import { updateWorkspaceNav } from './workspace-nav.js';
import {
  anchorLink, byId as $, button, el, get, learnerDays, openObservation, overviewRequest,
  paperCard, phrases, pill, post, runAction, setOptions, taskCard,
} from './workspace-ui.js';
import { renderRecent, setupLogs } from './parent-log.js';

const tabs = ['progress', 'plan', 'log'];
const scopes = [
  ['focus', '核心必会'], ['needs_review', '需要巩固'], ['expansion', '动画与读本拓展'], ['all', '全部'],
];
const dimensions = ['listening_comprehension', 'oral_production', 'decoding', 'written_accuracy', 'reading_fluency', 'general'];
const statuses = ['mastered', 'learning', 'unstable', 'review_due', 'untested'];
const filters = $('ledgerFilters');
const ledgerStatus = $('ledgerStatus');
const pageSize = 40;
let overview;
let activeTab;
let scope = 'focus';
let offset = 0;
let ledgerRequest;
let ledgerLoaded = false;
let searchTimer;
let logsReady = false;
let bankShown;

function selectedTab() {
  const value = new URLSearchParams(window.location.search).get('tab');
  return tabs.includes(value) ? value : 'progress';
}

function activate(tab) {
  activeTab = tab;
  for (const name of tabs) $(name).hidden = name !== tab;
  for (const link of $('parentTabs').querySelectorAll('a')) {
    if (link.dataset.tab === tab) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (tab === 'progress' && !ledgerLoaded) void loadLedger();
  if (tab === 'log') showLogs();
  if (tab === 'plan') {
    if (overview) renderPlan();
    if (window.location.hash === '#bank-review') requestAnimationFrame(() => $('bank-review').scrollIntoView());
  }
}

function showLogs() {
  if (!overview || logsReady) return;
  setupLogs(overview, async () => {
    await loadOverview();
    if (ledgerLoaded) void loadLedger();
  });
  logsReady = true;
}

async function loadOverview() {
  overview = await overviewRequest();
  updateWorkspaceNav(overview);
  $('weekHeading').textContent = formatWeekHeading(overview.plan);
  renderKpis();
  renderRecent(overview.recentObservations);
  if (activeTab === 'log') showLogs();
  if (activeTab === 'plan') {
    renderPlan();
  }
  $('parentStatus').textContent = '';
}

function renderKpis(ledgerSummary) {
  const summary = overview?.summary;
  if (!summary && !ledgerSummary) return;
  $('progressKpis').replaceChildren(...[
    ['核心必会词句', summary?.tier1Total ?? '—'],
    ['已掌握', summary?.masteredCount ?? ledgerSummary?.masteredCount ?? 0],
    ['需要重点巩固', summary?.needsReviewCount ?? ledgerSummary?.needsReviewCount ?? 0],
    ['累计学习观察', summary?.observationCount ?? ledgerSummary?.observationCount ?? 0],
  ].map(([title, value]) => el('div', 'ws-card', el('span', 'ws-meta', title), el('strong', 'ws-number', String(value)))));
}

function renderScopes() {
  $('scopes').replaceChildren(...scopes.map(([value, label]) => {
    const item = button(label, () => {
      scope = value;
      renderScopes();
      $('scopes').children[scopes.findIndex(([id]) => id === value)].focus();
      void loadLedger();
    });
    item.setAttribute('aria-pressed', String(scope === value));
    return item;
  }));
}

async function loadLedger(append = false) {
  clearTimeout(searchTimer);
  ledgerRequest?.abort();
  const controller = new AbortController();
  ledgerRequest = controller;
  const nextOffset = append ? offset : 0;
  const params = new URLSearchParams({ scope, limit: String(pageSize), offset: String(nextOffset) });
  for (const [key, value] of new FormData(filters)) if (value.trim()) params.set(key, value.trim());
  if (!append) $('ledgerCards').replaceChildren();
  $('loadMore').hidden = true;
  ledgerStatus.textContent = '正在查找词句…';
  try {
    const data = await get('/api/workspace/ledger?' + params, { signal: controller.signal });
    if (controller.signal.aborted) return;
    ledgerLoaded = true;
    setOptions(filters.elements.unitId, data.availableUnits.map(id => [id, formatUnit(id)]), '全部单元');
    renderKpis(data.summary);
    $('ledgerCards').append(...data.items.map(knowledgeCard));
    offset = nextOffset + data.items.length;
    ledgerStatus.textContent = data.total ? `已显示 ${offset} / ${data.total} 项` : '这个范围里还没有符合条件的词句。';
    $('loadMore').hidden = offset >= data.total;
  } catch {
    if (controller.signal.aborted) return;
    ledgerStatus.textContent = '暂时无法加载词句，请再试一次。';
    $('loadMore').hidden = !append;
  }
}

function knowledgeCard(unit) {
  const meta = el('div', 'ws-pills', pill(formatTier(unit.tier), 'ws-pine'), pill(formatUnitType(unit.unitType)));
  if (unit.unitId) meta.append(pill(formatUnit(unit.unitId)));
  const skills = new Map(unit.expectedSkills.map(skill => [formatSkill(skill), { skillDimension: skill }]));
  for (const state of unit.mastery) skills.set(formatSkill(state.skillDimension), state);
  const mastery = el('div', 'ws-pills', ...[...skills.values()].map(({ skillDimension, status, repetition }) => {
    const overdue = repetition?.nextReviewAt && Date.parse(repetition.nextReviewAt) <= Date.now();
    const marker = overdue || status === 'review_due' || status === 'unstable' ? 'ws-warn' : status === 'mastered' ? 'ws-pine' : '';
    return pill(`${formatSkill(skillDimension)} · ${formatMastery(status)}${overdue ? ' · 已到复习时间' : ''}`, marker);
  }));
  if (unit.dueReview && !mastery.textContent.includes('复习')) mastery.append(pill('该复习了', 'ws-warn'));
  const meaning = formatContent(unit.meaningBrief);
  const card = el('article', 'ws-card ws-stack', meta, el('div', 'ws-stack ws-stack-sm',
    el('h3', 'ws-task-title', formatContent(unit.displayText, '词句回顾')),
    ...(meaning ? [el('p', 'ws-muted ws-small', meaning)] : [])),
  mastery);
  const traps = unit.knownTraps.map(trap => formatContent(trap.description)).filter(Boolean);
  const gaps = unit.misconceptions.filter(item => !item.resolvedAt)
    .map(item => formatContent(item.patternSummary, '这处需要再练一练。'));
  const reminders = [...new Set([...traps, ...gaps])];
  if (reminders.length) card.append(el('div', 'ws-callout ws-stack ws-stack-sm ws-small',
    el('strong', '', '容易卡壳的地方'), ...reminders.map(text => el('p', '', text))));
  const anchors = [...(unit.sourceAnchors ?? []), ...unit.misconceptions.filter(item => !item.resolvedAt).flatMap(item => item.sourceAnchors)];
  if (anchors.length) card.append(el('div', 'ws-pills', ...anchors.map(anchorLink)));
  card.append(el('div', 'ws-actions', button('记一次观察', () => openObservation([unit], {
    channel: 'companion_voice',
    onSaved: async () => { await loadLedger(); await loadOverview(); },
  }))));
  return card;
}

function renderPlan() {
  const opts = { curriculumId: overview.curriculumId, refresh: loadOverview, compact: true };
  $('schedule').replaceChildren(...(overview.plan ? learnerDays(overview).map(({ dayIndex, items }) =>
    el('section', 'ws-card ws-stack', el('h3', '', `Day ${dayIndex}`), items.length
      ? el('div', 'ws-grid', ...items.map(item => taskCard(item, opts)))
      : el('p', 'ws-muted ws-small', '自由复习'))) : [el('p', 'ws-card ws-muted', '这周还没有安排课表。')]));
  const bank = overview.practice;
  if (bank && (bank.bankId !== bankShown?.bankId || bank.questionCount !== bankShown?.questionCount || bank.version !== bankShown?.version)) {
    bankShown = bank;
    renderBank(bank);
  }
  if (!bank) {
    bankShown = undefined;
    $('bank').replaceChildren(el('p', 'ws-card ws-muted', '这周还没有可审校的练习题。'));
  }
  const unitIds = [...new Set(overview.paperTasks.map(task => task.unitId).filter(Boolean))].sort();
  setOptions($('paperUnitFilter'), unitIds.map(id => [id, formatUnit(id)]), '全部单元');
  renderPaperTasks();
}

function renderPaperTasks() {
  const unit = $('paperUnitFilter').value;
  const done = $('paperDoneFilter').value;
  const tasks = overview.paperTasks.filter(task => (!unit || task.unitId === unit)
    && (!done || task.completed === (done === 'done')));
  const groups = new Map();
  for (const task of tasks) {
    const group = groups.get(task.unitId) ?? [];
    group.push(task);
    groups.set(task.unitId, group);
  }
  $('parentPaperCards').replaceChildren(...(tasks.length ? [...groups].map(([id, items]) => el('section', 'ws-stack',
    el('h3', '', formatUnit(id)),
    el('div', 'ws-grid', ...items.map(task => paperCard(task, { refresh: loadOverview })))))
    : [el('p', 'ws-card ws-muted', '这个范围里还没有纸笔或口语任务。')]));
}

const reviewMedia = (bank, path) => bank.reviewMediaPrefix + path.split('/').map(encodeURIComponent).join('/');
function questionMedia(bank, image, audio, label) {
  const media = [];
  if (image) media.push(Object.assign(el('img', 'ws-question-image'), {
    src: reviewMedia(bank, image), alt: label, loading: 'lazy',
  }));
  if (audio) {
    const player = Object.assign(el('audio', 'ws-audio'), { src: reviewMedia(bank, audio), controls: true, preload: 'none' });
    player.setAttribute('aria-label', label);
    media.push(player);
  }
  return media;
}

function questionCard(question, index, bank, keep) {
  const meta = el('div', 'ws-row ws-between', pill(formatQuestionMode(question.presentationMode)),
    el('span', 'ws-meta', `第 ${index + 1} 题`));
  const options = el('ol', 'ws-list ws-stack ws-stack-sm', ...question.options.map((option, i) => {
    const correct = question.correctOptionIds.includes(option.id);
    const text = formatContent(option.text);
    return el('li', correct ? 'ws-option ws-pine ws-stack ws-stack-sm' : 'ws-option ws-stack ws-stack-sm',
      el('div', 'ws-row ws-between', el('span', '', `${String.fromCharCode(65 + i)}. ${text}`),
        ...(correct ? [pill('正确答案', 'ws-pine')] : [])),
      ...questionMedia(bank, option.image, option.audio, `选项 ${String.fromCharCode(65 + i)}`));
  }));
  const card = el('article', 'ws-card ws-stack ws-stack-sm', meta,
    el('h3', 'ws-question-text', formatContent(question.stem, '查看本题素材')),
    ...questionMedia(bank, question.stemImage, undefined, '题目配图'),
    ...(question.audio?.question ? [el('span', 'ws-meta', '题目音频'), ...questionMedia(bank, undefined, question.audio.question, '题目音频')] : []),
    options);
  const explanation = formatContent(question.explanation);
  if (explanation) card.append(el('p', 'ws-small', explanation));
  if (question.audio?.explanation) card.append(el('span', 'ws-meta', '讲解音频'),
    ...questionMedia(bank, undefined, question.audio.explanation, '讲解音频'));
  if (question.unitLabels?.length) card.append(phrases(question.unitLabels));
  if (question.sourceAnchor) card.append(el('div', 'ws-pills', anchorLink(question.sourceAnchor)));
  const checkbox = Object.assign(el('input'), { type: 'checkbox', checked: true });
  checkbox.addEventListener('change', () => keep(question.id, checkbox.checked));
  card.append(el('label', 'ws-check ws-small', checkbox, '保留本题'));
  return card;
}

function renderBank(bank, confirmation = '') {
  const kept = new Set(bank.questions.map(question => question.id));
  const status = el('p', 'ws-status ws-small', confirmation);
  status.setAttribute('role', 'status');
  const count = el('strong', 'ws-number');
  const save = button('保存并发布到互动练习', () => {
    const selected = bank.questions.filter(question => kept.has(question.id));
    const questions = $('bank').querySelector('fieldset');
    questions.disabled = true;
    void runAction(save, status, async () => {
      const result = await post('/api/workspace/review/publish-bank', {
        bankId: bank.bankId, keepQuestionIds: selected.map(question => question.id),
      });
      const updated = { ...bank, questions: selected, questionCount: result.questionCount, version: result.version };
      overview.practice = bankShown = updated;
      renderBank(updated, `已更新题包，共 ${result.questionCount} 题，互动练习将自动同步最新版本。`);
      $('bank').querySelector('[role="status"]').focus();
    }).finally(() => { questions.disabled = false; });
  }, 'ws-primary');
  status.tabIndex = -1;
  function updateCount() {
    count.textContent = `已保留 ${kept.size} / ${bank.questionCount} 题`;
    save.disabled = !kept.size;
  }
  const list = el('fieldset', 'ws-questions ws-question-list', ...bank.questions.map((question, index) => questionCard(question, index, bank, (id, checked) => {
    if (checked) kept.add(id);
    else kept.delete(id);
    updateCount();
  })));
  updateCount();
  $('bank').replaceChildren(el('div', 'ws-stack',
    el('div', 'ws-card ws-stack ws-stack-sm ws-bank-actions', el('h3', '', formatPracticeTitle(bank)),
      el('div', 'ws-row ws-between', count, save), status),
    list));
}

$('parentTabs').addEventListener('click', event => {
  const link = event.target.closest('a[data-tab]');
  if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  if (activeTab !== link.dataset.tab || window.location.hash) window.history.pushState(null, '', link.href);
  activate(link.dataset.tab);
});
window.addEventListener('popstate', () => activate(selectedTab()));
$('paperUnitFilter').addEventListener('change', renderPaperTasks);
$('paperDoneFilter').addEventListener('change', renderPaperTasks);
$('loadMore').addEventListener('click', () => loadLedger(true));
filters.addEventListener('submit', event => { event.preventDefault(); void loadLedger(); });
filters.addEventListener('change', event => { if (event.target.name !== 'q') void loadLedger(); });
filters.elements.q.addEventListener('input', () => {
  clearTimeout(searchTimer);
  ledgerRequest?.abort();
  searchTimer = setTimeout(loadLedger, 220);
});
setOptions(filters.elements.skillDimension, dimensions.map(id => [id, formatSkill(id)]), '全部维度');
setOptions(filters.elements.status, statuses.map(id => [id, formatMastery(id)]), '全部状态');
renderScopes();
activate(selectedTab());
loadOverview().then(() => {
  if (activeTab === 'plan' && window.location.hash === '#bank-review') $('bank-review').scrollIntoView();
}).catch(() => { $('parentStatus').textContent = '暂时无法加载学习资料，请刷新页面重试。'; });
