import {
  formatCoverage, formatStageFocus, formatContent, formatMastery, formatPracticeTitle, formatQuestionMode, formatSkill,
  formatTier, formatTopic, formatTrack, formatUnit, formatUnitType, formatWeekHeading,
} from './workspace-labels.js';
import { updateWorkspaceNav } from './workspace-nav.js';
import {
  anchorLink, byId as $, button, el, get, openObservation, overviewRequest,
  paperCard, phrases, pill, post, runAction, setOptions, taskCard,
} from './workspace-ui.js';
import { renderRecent, setupLogs } from './parent-log.js';
import { readEvents } from './event-stream.js';

const tabs = ['progress', 'plan', 'log', 'import'];
const scopes = [
  ['focus', '核心必会'], ['needs_review', '需要巩固'], ['expansion', '动画与读本拓展'], ['all', '全部'],
];
const dimensions = ['listening_comprehension', 'oral_expression', 'decoding_reading', 'written_spelling', 'reading_fluency', 'general'];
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
let importTab;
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
  if (tab === 'import' && !importTab) {
    importTab = import('./parent-import.js').then(({ setupImports }) => setupImports(async () => {
      if (ledgerLoaded) void loadLedger();
      await loadOverview();
    })).catch(error => {
      importTab = undefined;
      $('pipelineConfigStatus').textContent = error.message;
    });
  }
  if (tab === 'plan') {
    if (overview) renderPlan();
    if (!plannerPolicies && !plannerBusy) void runPlanner('', loadPlannerPolicies);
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
  const pack = overview.stagePack;
  const schedule = $('schedule');
  schedule.replaceChildren();
  if (pack) {
    const { counts, groups, primary, conditional, reserve, stageProgressLabel, stageFocus, unitCoverageSummary } = pack;
    const summary = el('section', 'ws-card ws-stack ws-stack-sm',
      el('h3', '', [stageProgressLabel, formatStageFocus(stageFocus)].filter(Boolean).join(' · ')),
      el('p', '', `主任务 ${counts.primaryCompleted}/${counts.primaryTotal} · 条件任务 ${conditional.length} · 备用资源 ${reserve.length}`));
    if (unitCoverageSummary) summary.append(el('p', 'ws-meta', formatCoverage(unitCoverageSummary)));
    schedule.append(summary);
    const grid = items => el('div', 'ws-grid', ...items.map(item => taskCard(item, opts)));
    for (const group of groups) {
      schedule.append(el('section', 'ws-card ws-stack',
        el('div', 'ws-heading', el('h3', '', group.title), el('span', 'ws-meta', `已完成 ${group.completed} / ${group.total}`)),
        grid(primary.filter(item => item.trackId === group.seriesId))));
    }
    for (const [title, items] of [['条件任务', conditional], ['备用教研资源', reserve]]) {
      if (items.length) schedule.append(el('details', 'ws-card', el('summary', '', `${title}（${items.length} 项）`), grid(items)));
    }
  } else schedule.append(el('p', 'ws-card ws-muted', '还没有发布阶段学习包。'));
  const bank = overview.practice;
  const assessment = $('plannerAssessment');
  assessment.hidden = !overview.delivery;
  assessment.textContent = overview.delivery ? `已发布周计划包含 ${pack?.counts.assessmentCount ?? overview.delivery?.assessmentSet?.itemCount ?? 0} 道测评题。` : '';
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

const plannerRequest = $('plannerRequest');
const plannerWeek = $('plannerWeek');
const plannerScope = $('plannerScope');
const plannerStatus = $('plannerStatus');
const plannerDiff = $('plannerDiff');
const plannerDraft = $('plannerDraft');
let plannerPolicies;
let plannerBusy = false;
let proposal;
let draft;

const advisorLog = $('advisorLog');
const clarification = $('advisorClarification');
const advisorStatus = $('advisorStatus');
const advisorInput = $('advisorInput');
let conversationId = crypto.randomUUID();
let advisorDraftId;

function askAdvisor({ requestId, questions }) {
  clarification.replaceChildren();
  const fields = questions.map(({ id, question, detail, options = [], multiSelect }, index) => {
    const group = el('fieldset', 'ws-stack ws-stack-sm', el('legend', '', question));
    if (detail) group.append(el('p', 'ws-small', detail));
    const choices = options.map(({ label, description }) => {
      const choice = el('input');
      choice.type = multiSelect ? 'checkbox' : 'radio';
      choice.name = 'question-' + index;
      choice.value = label;
      group.append(el('label', 'ws-row', choice, description ? label + ' · ' + description : label));
      return choice;
    });
    const extra = el('input', 'ws-input');
    extra.placeholder = '补充回答';
    group.append(extra);
    clarification.append(group);
    return () => ({ id, question, selected: choices.filter(c => c.checked).map(c => c.value), extra: extra.value.trim() });
  });
  clarification.append(button('提交回复继续', () => {
    const answers = fields.map(read => read());
    if (answers.some(a => !a.selected.length && !a.extra)) {
      advisorStatus.textContent = '请回答每个问题。';
      return;
    }
    void chatAdvisor({ clarificationResponse: { requestId, answers } },
      answers.map(a => a.question + ' ' + [...a.selected, a.extra].join(' ')).join('；'));
  }, 'ws-primary'));
  clarification.hidden = false;
}

async function chatAdvisor(payload, message) {
  const bubble = el('div', 'ws-callout');
  advisorLog.append(el('p', 'ws-small', '我：' + message), bubble);
  const controls = [$('advisorSend'), $('advisorReset'), $('advisorLoadDraft'), ...clarification.querySelectorAll('button')];
  controls.forEach(control => control.disabled = true);
  advisorStatus.textContent = '顾问正在思考…';
  try {
    const response = await fetch('/api/advisor/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ conversationId, ...payload }),
    });
    await readEvents(response, event => {
      if (event.type === 'delta') bubble.textContent += event.text;
      if (event.type === 'clarification') askAdvisor(event);
      if (event.type === 'proposal') {
        advisorDraftId = event.draftId;
        $('advisorDraftSummary').textContent = event.tool === 'preview_stage_plan' ? '阶段计划已预览，请核对后发布。' : '顾问已更新草案。';
        $('advisorDraftBar').hidden = false;
      }
      if (event.type === 'complete') {
        bubble.textContent = event.text;
        bubble.hidden = !event.text;
        clarification.hidden = event.status !== 'waiting_clarification';
        advisorStatus.textContent = clarification.hidden ? '' : '请补充信息后继续。';
        if (advisorInput.value.trim() === payload.text) advisorInput.value = '';
      }
    });
  } catch (error) {
    advisorStatus.textContent = error.message;
    if (!bubble.textContent) bubble.remove();
  } finally {
    controls.forEach(control => control.disabled = false);
    $('advisorSend').disabled = !clarification.hidden;
  }
}

$('advisorForm').addEventListener('submit', event => {
  event.preventDefault();
  const text = advisorInput.value.trim();
  if (text) void chatAdvisor({ text }, text);
});
$('advisorReset').addEventListener('click', () => {
  conversationId = crypto.randomUUID();
  advisorDraftId = undefined;
  advisorLog.replaceChildren();
  clarification.replaceChildren();
  clarification.hidden = $('advisorDraftBar').hidden = true;
  advisorInput.value = advisorStatus.textContent = '';
  $('advisorSend').disabled = false;
});
$('advisorLoadDraft').addEventListener('click', () => {
  void runPlanner('正在载入顾问草案…', async () => {
    if (!plannerPolicies) await loadPlannerPolicies();
    const { preview, ...record } = await get('/api/planner/drafts/' + encodeURIComponent(advisorDraftId));
    resetPlannerPreview();
    proposal = { ...record, curriculumProfile: plannerPolicies.defaultCurriculumProfile };
    plannerWeek.value = record.weekLabel;
    plannerRequest.value = '';
    plannerScope.value = record.approvedProposal?.proposedPolicy.kind ?? '';
    if (record.approvedProposal) renderPolicyDiff();
    else plannerDiff.replaceChildren();
    if (record.externalCompletions.length) {
      plannerDiff.append(el('h3', '', '发布时一并确认以下已完成内容'),
        el('ul', 'ws-list', ...record.externalCompletions.map(row => el('li', '', [row.title, row.note].filter(Boolean).join(' · ')))));
      plannerDiff.hidden = false;
    }
    draft = preview;
    if (draft) renderPlannerDraft(draft.delivery, draft.validation, draft.quickReview);
    plannerStatus.textContent = draft ? '请核对草案与补录内容。' : '请生成草案后审校。';
    $('plannerStudio').scrollIntoView();
  });
});

function seriesName(id) {
  const name = formatTrack(id);
  return name === '学习素材'
    ? formatContent(plannerPolicies.series.find(row => row.seriesId === id)?.title, name) : name;
}

async function loadPlannerPolicies() {
  const data = await get('/api/planner/policies');
  const { curriculumId, mainSeriesId } = data.defaultCurriculumProfile;
  const saved = data.policies.find(policy => policy.kind === 'standing' && policy.curriculumId === curriculumId);
  const standingPolicy = saved ?? {
    kind: 'standing', policyId: 'family-standing', curriculumId,
    skillWeights: {}, seriesTargets: { [mainSeriesId]: 1 }, carryOverUnfinished: true,
  };
  plannerPolicies = { ...data, standingPolicy };
  const targets = Object.entries(standingPolicy.seriesTargets).filter(([, count]) => count > 0)
    .map(([id, count]) => `${seriesName(id)}每周 ${count} 项`);
  $('plannerPolicy').textContent = `${saved ? '当前长期作息' : '建议作息（尚未保存）'} · ${targets.join('、') || '暂无每周学习目标'}`;
}

function updatePlannerControls() {
  for (const field of [plannerRequest, plannerWeek, plannerScope]) field.disabled = plannerBusy;
  $('plannerPreview').disabled = plannerBusy || !plannerRequest.value.trim();
  $('plannerSolve').disabled = plannerBusy || !proposal;
  $('plannerPublish').disabled = plannerBusy || !draft?.validation.valid;
}

async function runPlanner(message, action) {
  plannerBusy = true;
  updatePlannerControls();
  plannerStatus.textContent = message;
  try {
    await action();
  } catch (error) {
    if (!plannerPolicies) $('plannerPolicy').textContent = '暂时无法读取家庭作息，预览时会重新加载。';
    plannerStatus.textContent = error.message;
  } finally {
    plannerBusy = false;
    updatePlannerControls();
  }
}

function clearPlannerDraft() {
  draft = undefined;
  plannerDraft.hidden = true;
}

function resetPlannerPreview() {
  proposal = undefined;
  plannerDiff.hidden = true;
  clearPlannerDraft();
  plannerStatus.textContent = '';
  updatePlannerControls();
}

function requestedWeek(request) {
  if (plannerWeek.value.trim()) return plannerWeek.value.trim();
  const now = new Date();
  const thursday = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  thursday.setUTCDate(thursday.getUTCDate() + 4 - (thursday.getUTCDay() || 7) + (/下周|\bnext week\b/i.test(request) ? 7 : 0));
  const year = thursday.getUTCFullYear();
  const week = Math.ceil((thursday - Date.UTC(year, 0, 1) + 86_400_000) / (7 * 86_400_000));
  return `${year}-W${String(week).padStart(2, '0')}`;
}

const policyFields = {
  stageFocus: '阶段重心',
  carryOverUnfinished: '补做未完成任务',
  focusConceptIds: '重点词句', focusThemeIds: '重点主题', excludedWorkIds: '本周跳过的内容', notes: '备注',
};

function renderPolicyDiff() {
  const { approvedProposal, weekLabel, standingPolicy } = proposal;
  const { proposedPolicy, diff, groundedEntities = [], ambiguities = [], mode } = approvedProposal;
  const entities = new Map(groundedEntities.map(({ kind, id, label }) => [id,
    kind === 'series' ? seriesName(id) : kind === 'theme' ? formatTopic(id) : formatContent(label)]));
  const changes = diff.flatMap(({ path, before, after }) => {
    const [field, ...parts] = path.split('.');
    const id = parts.join('.');
    const title = policyFields[field] ?? (id && (field === 'seriesTargets' ? seriesName(id)
      : field === 'skillWeights' ? `${formatSkill(id)}侧重` : ''));
    if (!title) return [];
    const valueText = value => {
      if (value === undefined) return '未设置';
      if (field === 'stageFocus') return formatStageFocus(value);
      if (field === 'seriesTargets') return value ? `每周 ${value} 项` : '暂停';
      if (typeof value === 'boolean') return value ? '补做' : '跳过';
      if (Array.isArray(value)) return value.map(key => entities.get(key) || '已选内容').join('、') || '无';
      return formatContent(String(value), '已设置');
    };
    return [el('li', '', `${title}：${valueText(before ?? (id ? standingPolicy[field]?.[id] : standingPolicy[field]))} → ${valueText(after)}`)];
  });
  const recognized = [...new Set([...entities.values()].filter(Boolean))];
  const notices = ambiguities.map(message => {
    if (message.startsWith('No policy changes could be extracted')) return '暂未识别到可调整的设置，请写明阶段重心或各系列的学习数量。';
    if (message.startsWith('Both long-term and weekly')) return '描述同时提到长期和本周，请确认调整范围。';
    if (/requires a weekly override$/.test(message)) return '重点词句、主题、跳过内容和备注仅适用于单周调整。';
    if (/^(?:Unknown |Invalid value|Unrecognized )/.test(message)) return '有一项设置或学习内容无法识别，请核对描述。';
    return formatContent(message, '有一处描述需要确认，请核对预览中的变更。');
  });
  plannerDiff.replaceChildren(el('div', 'ws-pills', pill(proposedPolicy.kind === 'standing' ? '长期作息' : '单周调整', 'ws-pine'),
    pill(formatContent(weekLabel, '所选周')), ...(mode === 'direct' ? [pill('规则预览')] : [])),
  changes.length ? el('ul', 'ws-list ws-lines ws-small', ...changes) : el('p', 'ws-small ws-muted', '作息设置没有变化。'),
  ...(recognized.length ? [el('p', 'ws-small', `已识别的学习内容：${recognized.join('、')}`)] : []),
  ...[...new Set(notices)].map(text => el('p', 'ws-callout ws-small', text)));
  plannerDiff.hidden = false;
}

function renderPlannerDraft(delivery, validation, quickReview) {
  const { slots } = delivery.plan;
  const count = tier => slots.filter(slot => (slot.taskTier ?? 'primary') === tier).length;
  const cards = quickReview ? [quickReview.stageChecklist, quickReview.unitCoverage,
    quickReview.remediationAndDiagnosis, quickReview.validationSummary] : [];
  const messages = validation.issues.map(({ code, message, conceptId }) => {
    const label = proposal.approvedProposal?.groundedEntities?.find(entity => entity.id === conceptId)?.label;
    if (code === 'LOW_OBJECTIVE_COVERAGE') return `${formatContent(label, '部分重点词句')}的测评题较少，可用纸笔或口语补测。`;
    const target = /^(.+): fitted (\d+) of (\d+) targeted/.exec(message);
    if (code === 'UNSCHEDULED_TARGET' && target) return `${seriesName(target[1])}安排了 ${target[2]} / ${target[3]} 项。`;
    return ({
      SPLIT_CONTENT_VIOLATION: '有课程或章节被拆分，请保留完整内容。',
      INAUTHENTIC_VERIFICATION_FORM: '测评方式无法验证目标能力，请调整题型。',
      SPOILER_HOOK_VIOLATION: '复习提示提前透露了未学内容。',
      RESERVE_TIER_MIXED: '备用资源混入了必做任务。',
      UNLOCK_CYCLE: '有任务互相等待解锁，请调整先后顺序。',
      UNLOCK_ORDER_VIOLATION: '有练习排在对应课程或阅读之前。',
      EXTERNAL_COMPLETED_RESCHEDULED: '有已学完的课程被重复安排，请重新生成草案。',
      INVALID_APPROVED_POLICY: '策略与发布周不符，请重新预览并生成草案。',
    })[code] ?? '有学习安排需要调整，请修改策略后重新生成草案。';
  });
  plannerDraft.replaceChildren(el('div', 'ws-row', el('h3', '', '阶段学习包'),
    pill(validation.valid ? '通过校验' : '需要调整', validation.valid ? 'ws-pine' : 'ws-warn')),
  el('p', 'ws-small', `主任务 ${count('primary')} 项 · 条件任务 ${count('conditional')} 项 · 备用资源 ${count('reserve')} 项 · 测评题 ${delivery.assessmentSet.items.length} 道 · 线下任务卡 ${delivery.offlineTaskCards.length} 张`),
  ...cards.map(({ title, lines }) => el('section', 'ws-card ws-stack', el('h4', '', title),
    lines.length ? el('ul', 'ws-list ws-lines ws-small', ...lines.map(line => el('li', '', line)))
      : el('p', 'ws-small ws-muted', '本阶段暂无相关内容。'))),
  ...[...new Set(messages)].map(text => el('p', 'ws-callout ws-small', text)));
  plannerDraft.hidden = false;
}

for (const field of [plannerRequest, plannerWeek, plannerScope]) field.addEventListener('input', resetPlannerPreview);
$('plannerPreview').addEventListener('click', () => {
  resetPlannerPreview();
  void runPlanner('正在预览策略…', async () => {
    if (!plannerPolicies) await loadPlannerPolicies();
    const { learnerId, standingPolicy, policies, defaultCurriculumProfile: curriculumProfile } = plannerPolicies;
    const request = plannerRequest.value.trim();
    const weekLabel = requestedWeek(request);
    const weeklyOverride = policies.find(policy => policy.kind === 'weekly_override'
      && policy.curriculumId === standingPolicy.curriculumId && policy.weekLabel === weekLabel);
    const approvedProposal = await post('/api/planner/translate', {
      learnerId, standingPolicy, weeklyOverride, weekLabel, request, kind: plannerScope.value || undefined,
    });
    proposal = { learnerId, curriculumProfile, standingPolicy, weeklyOverride, weekLabel, approvedProposal };
    renderPolicyDiff();
    plannerStatus.textContent = '请核对策略变更，再生成草案。';
  });
});
$('plannerSolve').addEventListener('click', () => {
  clearPlannerDraft();
  void runPlanner('正在生成阶段学习包…', async () => {
    const { approvedProposal, learnerId, standingPolicy, weeklyOverride, curriculumProfile, weekLabel, externalCompletions } = proposal;
    const proposedPolicy = approvedProposal?.proposedPolicy;
    draft = await post('/api/planner/solve', {
      learnerId, curriculumProfile, weekLabel, externalCompletions,
      standingPolicy: proposedPolicy?.kind === 'standing' ? proposedPolicy : standingPolicy,
      weeklyOverride: proposedPolicy?.kind === 'weekly_override' ? proposedPolicy : weeklyOverride,
    });
    renderPlannerDraft(draft.delivery, draft.validation, draft.quickReview);
    plannerStatus.textContent = draft.validation.valid ? '草案已生成，请审阅后确认发布。' : '草案未通过校验，请按提示调整后重新预览。';
  });
});
$('plannerPublish').addEventListener('click', () => {
  void runPlanner('正在锁版并发布…', async () => {
    const { learnerId, approvedProposal, basePlanVersion, externalCompletions } = proposal;
    const { delivery, effectivePolicy } = draft;
    const response = await fetch('/api/planner/publish', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ learnerId, delivery, effectivePolicy, approvedProposal, basePlanVersion, externalCompletions }),
    });
    if (response.status === 409) throw new Error((await response.json()).error);
    if (!response.ok && response.status !== 422) throw new Error('发布未完成');
    const result = await response.json();
    if (!result.ok) {
      draft.validation = result.validation;
      renderPlannerDraft(delivery, result.validation);
      plannerStatus.textContent = '发布前校验未通过，请调整草案。';
      return;
    }
    resetPlannerPreview();
    plannerRequest.value = '';
    try {
      await Promise.all([loadOverview(), loadPlannerPolicies()]);
      plannerStatus.textContent = '已锁版发布，课表、测评和纸笔口语任务已更新。';
    } catch {
      plannerStatus.textContent = '已锁版发布，请刷新页面查看最新安排。';
    }
  });
});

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
