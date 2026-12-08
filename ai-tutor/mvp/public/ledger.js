import {
  anchorLinks, channels, element, link, observationItem, requestJson, skills, timestamp,
} from './knowledge-ui.js';

const tiers = { tier1_productive: 'Tier-1', tier2_receptive: 'Tier-2', tier3_exposure: 'Tier-3' };
const masteryLabels = {
  mastered: '已掌握', learning: '学习中', unstable: '不稳定', review_due: '待复习', unknown: '未测',
};
const needsReview = ({ status }) => status === 'unstable' || status === 'review_due';

function countBy(records, field) {
  const counts = new Map();
  for (const record of records) {
    const key = record[field];
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function breakdown(labels, counts) {
  return Object.entries(labels).map(([key, label]) => `${label} ${counts.get(key) ?? 0}`).join(' · ');
}

function summaryCards({ knowledgeUnits, dimensionalMastery, misconceptions, observations }) {
  const states = countBy(dimensionalMastery, 'status');
  const mastered = states.get('mastered') ?? 0;
  const learning = states.get('learning') ?? 0;
  const needsPractice = dimensionalMastery.filter(needsReview).length;
  return [
    ['知识单元数', knowledgeUnits.length, breakdown(tiers, countBy(knowledgeUnits, 'tier'))],
    ['掌握状态', mastered + learning + needsPractice, `已掌握 ${mastered} · 需巩固 ${needsPractice} · 学习中 ${learning}`],
    ['活跃错因', misconceptions.filter(item => !item.resolvedAt).length],
    ['教学观察', observations.length, breakdown(channels, countBy(observations, 'channel'))],
  ].map(([title, count, detail]) => {
    const card = element('article', undefined, 'setup-panel');
    card.append(element('h2', title), element('strong', count));
    if (detail) card.append(element('p', detail, 'muted'));
    return card;
  });
}

function unitRows({ knowledgeUnits, dimensionalMastery, misconceptions, observations }) {
  const rows = new Map(knowledgeUnits.map(unit => [
    unit.unitKey, { unit, mastery: [], misconceptions: [], observations: [] },
  ]));
  for (const state of dimensionalMastery) rows.get(state.unitKey)?.mastery.push(state);
  for (const item of misconceptions) rows.get(item.unitKey)?.misconceptions.push(item);
  for (const item of observations) rows.get(item.unitKey)?.observations.push(item);
  const priority = row => row.mastery.some(needsReview) || row.misconceptions.some(item => !item.resolvedAt);
  return [...rows.values()].sort((a, b) => Number(priority(b)) - Number(priority(a))
    || a.unit.unitKey.localeCompare(b.unit.unitKey));
}

function masteryPills(states, now) {
  const row = element('div', undefined, 'knowledge-row');
  for (const state of states) {
    const { skillDimension, confidence, status, repetition } = state;
    const label = [skills[skillDimension] ?? skillDimension, masteryLabels[status],
      `置信度 ${Math.round(confidence * 100)}%`, `稳定期 ${repetition.stabilityDays} 天`].join(' · ');
    const pill = element('span', label, needsReview(state) ? 'badge attention' : 'badge');
    const overdue = Date.parse(repetition.nextReviewAt) < now;
    if (overdue) pill.append(' ', element('span', '已逾期', 'badge attention'));
    row.append(pill);
  }
  if (!states.length) row.append(element('span', '暂无技能测评', 'muted'));
  return row;
}

function misconceptionItem(item) {
  const entry = element('li');
  entry.append(element('p', item.patternSummary));
  const meta = element('div', undefined, 'knowledge-row');
  meta.append(
    element('span', item.resolvedAt ? '已解决' : '未解决', item.resolvedAt ? 'badge' : 'badge attention'),
    element('span', `出现 ${item.occurrenceCount} 次`, 'muted'),
  );
  if (item.trapId) meta.append(element('span', `错因编号 ${item.trapId}`, 'muted'));
  meta.append('最近出现', timestamp(item.lastOccurredAt));
  entry.append(meta);
  if (item.sourceAnchors.length) entry.append(anchorLinks(item.sourceAnchors));
  return entry;
}

function historySection(title, items, renderItem) {
  const section = element('section');
  section.append(element('h4', title));
  if (!items.length) {
    section.append(element('p', '暂无记录', 'muted'));
    return section;
  }
  const list = element('ul', undefined, 'knowledge-list');
  list.append(...items.map(item => renderItem(item)));
  section.append(list);
  return section;
}

function unitCard({ unit, mastery, misconceptions, observations }, now) {
  const { displayText, unitKey, tier, unitType, meaningBrief, sourceAnchors } = unit;
  const query = new URLSearchParams({ tab: 'paper', unitKey, displayText });
  const card = element('article', undefined, 'setup-panel knowledge-panel knowledge-unit');
  const header = element('header', undefined, 'knowledge-heading');
  header.append(element('h3', displayText), link('补录观察', `/quick-log.html?${query}`));
  const meta = element('div', undefined, 'knowledge-row muted');
  meta.append(element('span', tiers[tier], 'badge'), element('span', unitType), element('code', unitKey));
  card.append(header, meta);
  if (meaningBrief) card.append(element('p', meaningBrief));
  card.append(masteryPills(mastery, now));
  if (sourceAnchors?.length) card.append(element('h4', '资料来源'), anchorLinks(sourceAnchors));
  const details = element('details');
  details.append(
    element('summary', `查看历史 · 错因 ${misconceptions.length} · 观察 ${observations.length}`),
    historySection('错因', misconceptions, misconceptionItem),
    historySection('教学观察', observations, observationItem),
  );
  card.append(details);
  return card;
}

function matchesKeyword({ unit, misconceptions, observations }, keyword) {
  return [unit.displayText, unit.unitKey, unit.unitType, unit.meaningBrief,
    ...misconceptions.flatMap(item => [item.patternSummary, item.trapId]),
    ...observations.map(item => item.note),
  ].some(text => text?.toLowerCase().includes(keyword));
}

function initLedger() {
  const $ = id => document.getElementById(id);
  const form = $('ledgerFilters');
  const keyword = form.elements.namedItem('q');
  const status = $('ledgerStatus');
  const summary = $('ledgerSummary');
  const unitList = $('ledgerUnits');
  const filters = ['subjectId', 'curriculumId', 'unitId', 'skillDimension'];
  let rows;
  let pending;

  $('ledgerSkill').append(...Object.entries(skills).map(([id, label]) => new Option(label, id)));
  const initial = new URLSearchParams(window.location.search);
  for (const name of [...filters, 'q']) {
    if (initial.has(name)) form.elements.namedItem(name).value = initial.get(name);
  }

  function renderUnits() {
    if (!rows) return;
    const query = keyword.value.trim().toLowerCase();
    const matches = query ? rows.filter(row => matchesKeyword(row, query)) : rows;
    const now = Date.now();
    unitList.replaceChildren(...matches.map(row => unitCard(row, now)));
    $('ledgerEmpty').hidden = matches.length > 0;
  }

  async function refresh() {
    pending?.abort();
    const request = pending = new AbortController();
    const params = new URLSearchParams();
    for (const name of filters) {
      const value = form.elements.namedItem(name).value.trim();
      if (value) params.set(name, value);
    }
    delete status.dataset.error;
    status.textContent = '正在加载学情账本…';
    try {
      const data = await requestJson(`/api/learner/ledger?${params}`, { signal: request.signal });
      if (request.signal.aborted) return;
      rows = unitRows(data);
      summary.replaceChildren(...summaryCards(data));
      summary.hidden = false;
      renderUnits();
      status.textContent = '';
    } catch (error) {
      if (!request.signal.aborted) {
        status.dataset.error = '';
        status.textContent = `无法加载学情账本：${error.message}`;
      }
    }
  }

  keyword.addEventListener('input', renderUnits);
  form.addEventListener('submit', event => {
    event.preventDefault();
    void refresh();
  });
  void refresh();
}

if (typeof document !== 'undefined') initLedger();
