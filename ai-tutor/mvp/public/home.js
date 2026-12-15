import {
  formatCoverage, formatStageFocus, formatTrack, formatContent, formatPhrase, formatPracticeTitle, formatWeekHeading,
} from './workspace-labels.js';
import { updateWorkspaceNav } from './workspace-nav.js';
import { byId as $, button, el, pill, link, overviewRequest, paperCard, taskCard, trackPill } from './workspace-ui.js';

let overview;
let selected = 'all';

function showEmpty(message) {
  $('homeStatus').textContent = message;
  $('homeFallback').hidden = false;
  $('homeEmpty').hidden = false;
}

async function load() {
  overview = await overviewRequest();
  updateWorkspaceNav(overview);
  if (!overview.stagePack) {
    showEmpty('还没有发布阶段学习包。可以先和 AI 老师看一段视频，或者从课程库挑一课。');
    return;
  }
  $('homeEmpty').hidden = true;
  $('homeContent').hidden = $('weekProgress').hidden = $('packTabs').hidden = false;
  $('weekHeading').textContent = `欢迎回来 · ${formatWeekHeading(overview.plan)}`;
  const { masteredCount, tier1Total } = overview.summary;
  const { stageProgressLabel, stageFocus, counts, groups, unitCoverageSummary, reserve } = overview.stagePack;
  const { primaryTotal, primaryCompleted, conditionalTotal, offlineTaskCount, offlineTaskCompleted } = counts;
  const badges = [stageProgressLabel, stageFocus && formatStageFocus(stageFocus)].filter(Boolean);
  $('stageBadges').hidden = !badges.length;
  $('stageBadges').replaceChildren(...badges.map(text => pill(text, 'ws-pine')));
  const progress = Object.assign(el('progress', 'ws-progress'), { max: primaryTotal || 1, value: primaryCompleted });
  progress.setAttribute('aria-label', '本阶段主任务完成进度');
  $('weekProgress').replaceChildren(
    el('div', 'ws-row ws-between ws-small ws-number', el('strong', '', `本阶段主任务已完成 ${primaryCompleted} / ${primaryTotal} 项`),
      el('span', 'ws-muted', `核心词句掌握 ${masteredCount} / ${tier1Total}`)),
    progress,
  );
  const filters = [['all', `全部主任务 (${primaryTotal})`],
    ...groups.map(g => [g.seriesId, `${formatTrack(g.seriesId)} (${g.completed}/${g.total})`])];
  if (conditionalTotal) filters.push(['conditional', `条件解锁 (${conditionalTotal})`]);
  if (!filters.some(([id]) => id === selected)) selected = 'all';
  $('packTabs').replaceChildren(...filters.map(([id, text]) => {
    const tab = button(text, () => selectPack(id));
    tab.dataset.filter = id;
    return tab;
  }));
  $('packOverview').replaceChildren(...groups.map(({ seriesId, itemTitles, completed, total }) => {
    const control = button('', () => {
      selectPack(seriesId);
      $('packTabs').querySelector('[aria-pressed="true"]').focus();
    }, 'ws-plain');
    control.append(el('span', 'ws-day-info', el('strong', '', formatTrack(seriesId)), el('span', 'ws-meta', itemTitles.join('、'))),
      el('span', 'ws-row ws-meta ws-day-count', el('span', completed === total ? 'ws-dot ws-done' : 'ws-dot'), `${completed} / ${total} 项`));
    return el('li', '', control);
  }));
  $('coverage').hidden = !unitCoverageSummary;
  if (unitCoverageSummary) $('coverage').textContent = formatCoverage(unitCoverageSummary);
  $('paperSummary').textContent = `纸笔与口语陪练（已完成 ${offlineTaskCompleted} / ${offlineTaskCount} 项）`;
  $('reserveTasks').hidden = !reserve.length;
  $('reserveCards').replaceChildren(...reserve.map(homeCard));
  selectPack(selected);

  const { practice } = overview;
  $('practiceCard').hidden = !practice;
  if (practice) $('practiceCard').replaceChildren(
    el('div', 'ws-row', trackPill('practice')),
    el('h2', '', formatPracticeTitle(practice)),
    el('p', 'ws-muted ws-small', `共 ${practice.questionCount} 题 · 含本阶段 Quiz 与巩固练习`),
    el('div', 'ws-actions', link('开始互动练习', '/practice/', 'ws-btn ws-primary', 'play'),
      link('审核或调整题目', '/parent?tab=plan#bank-review', 'ws-btn')),
  );

  const active = new Set(overview.plan.activeKnowledgeWindow.tier1FocusKeys);
  const units = overview.focusUnits.filter(unit => formatPhrase(unit));
  const featured = [...units.filter(unit => active.has(unit.unitKey)), ...units.filter(unit => !active.has(unit.unitKey))].slice(0, 8);
  $('focusCount').textContent = featured.length ? `精选 ${featured.length} 项` : '';
  $('weekFocus').replaceChildren(...(featured.length ? featured.map(focusRow) : [el('li', 'ws-muted ws-small', '本周还没有添加核心词句。')]));
}

function focusRow(unit) {
  const text = formatContent(unit.displayText);
  const play = button('', () => {
    $('focusFeedback').textContent = '';
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) {
      $('focusFeedback').textContent = '当前浏览器暂时无法播放发音。';
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'en-GB';
    utterance.rate = 0.9;
    utterance.onerror = ({ error }) => {
      if (!['canceled', 'interrupted'].includes(error)) $('focusFeedback').textContent = '暂时没有可用的英音朗读。';
    };
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
  }, 'ws-plain ws-icon-btn', 'sound');
  play.setAttribute('aria-label', `听发音：${text}`);
  const meaning = formatContent(unit.meaningBrief);
  return el('li', 'ws-row ws-between',
    el('div', 'ws-day-info', el('strong', '', text), ...(meaning ? [el('span', 'ws-meta', meaning)] : [])), play);
}

function homeCard(item) {
  return taskCard(item, { curriculumId: overview.curriculumId, refresh: load, status: $('homeFeedback') });
}

function selectPack(id) {
  selected = id;
  for (const tab of $('packTabs').children) tab.setAttribute('aria-pressed', String(tab.dataset.filter === id));
  const { primary, conditional } = overview.stagePack;
  const all = id === 'all';
  const gated = id === 'conditional';
  const items = all ? primary : gated ? conditional : primary.filter(item => item.trackId === id);
  $('packSectionTitle').textContent = all ? '全部主任务' : gated ? '条件解锁' : formatTrack(id);
  $('packSectionCount').textContent = `共 ${items.length} 项`;
  const hint = el('p', 'ws-meta', '已解锁的任务可以立即开始。其余任务将在完成前置学习或达到复测间隔后解锁。');
  $('taskCards').replaceChildren(...(items.length ? items.map(homeCard) : [el('p', 'ws-card ws-muted', '当前分类暂无待学任务。')]));
  if (gated) $('taskCards').prepend(hint);
  $('conditionalSection').hidden = !all || !conditional.length;
  $('conditionalCards').replaceChildren(...(all && conditional.length ? [hint, ...conditional.map(homeCard)] : []));
  const visible = new Set((all ? [...primary, ...conditional] : items).map(item => item.cardId));
  const matched = overview.paperTasks.filter(task => visible.has(task.cardId));
  const pool = matched.length ? matched : overview.paperTasks;
  const tasks = [...pool.filter(task => !task.completed), ...pool.filter(task => task.completed)].slice(0, 8);
  $('paperTasks').hidden = !overview.paperTasks.length;
  $('paperCards').replaceChildren(...tasks.map(task => paperCard(task, { refresh: load, compact: true })));
}

load().catch(() => showEmpty('暂时无法加载阶段学习包，请刷新页面重试。'));
