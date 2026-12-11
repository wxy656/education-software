import {
  formatCardTitle, formatContent, formatPhrase, formatPracticeTitle, formatWeekHeading,
} from './workspace-labels.js';
import { updateWorkspaceNav } from './workspace-nav.js';
import { byId as $, button, el, learnerDays, link, overviewRequest, paperCard, taskCard, trackPill } from './workspace-ui.js';

let overview;
let selectedDay;

function showEmpty(message) {
  $('homeStatus').textContent = message;
  $('homeFallback').hidden = false;
  $('homeEmpty').hidden = false;
}

async function load() {
  overview = await overviewRequest();
  updateWorkspaceNav(overview);
  if (!overview.plan) {
    showEmpty('这周还没有学习安排。可以先和 AI 老师看一段视频，或者从课程库挑一课。');
    return;
  }
  $('homeEmpty').hidden = true;
  $('homeContent').hidden = $('weekProgress').hidden = $('dayTabs').hidden = false;
  $('weekHeading').textContent = `欢迎回来 · ${formatWeekHeading(overview.plan)}`;
  const { completedScheduled, totalScheduled, masteredCount, tier1Total } = overview.summary;
  const progress = Object.assign(el('progress', 'ws-progress'), { max: totalScheduled || 1, value: completedScheduled });
  progress.setAttribute('aria-label', '本周学习任务完成进度');
  $('weekProgress').replaceChildren(
    el('div', 'ws-row ws-between ws-small ws-number', el('strong', '', `本周已完成 ${completedScheduled} / ${totalScheduled} 项`),
      el('span', 'ws-muted', `核心词句掌握 ${masteredCount} / ${tier1Total}`)),
    progress,
  );
  selectedDay ??= overview.days.find(day => day.items.some(item => !item.completed))?.dayIndex ?? 1;
  renderDay();

  const { practice } = overview;
  $('practiceCard').hidden = !practice;
  if (practice) $('practiceCard').replaceChildren(
    el('div', 'ws-row', trackPill('practice')),
    el('h2', '', formatPracticeTitle(practice)),
    el('p', 'ws-muted ws-small', `共 ${practice.questionCount} 题 · ${overview.summary.dueReviewCount} 项待复习`),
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

function dayButton(day, label, className, ...details) {
  const control = button(label, event => {
    const index = [...event.currentTarget.parentElement.children].indexOf(event.currentTarget);
    const parent = event.currentTarget.closest('#itinerary') ? $('itinerary') : $('dayTabs');
    selectedDay = day;
    renderDay();
    if (parent === $('dayTabs')) parent.children[index].focus();
    else parent.children[day - 1].firstElementChild.focus();
  }, className);
  if (details.length) control.replaceChildren(...details);
  control.setAttribute('aria-pressed', String(selectedDay === day));
  return control;
}

function renderDay() {
  const days = learnerDays(overview);
  const items = selectedDay === 0 ? days.flatMap(day => day.items) : days[selectedDay - 1].items;
  $('dayTabs').replaceChildren(...days.map(({ dayIndex }) => dayButton(dayIndex, `Day ${dayIndex}`)), dayButton(0, '全部'));
  $('itinerary').replaceChildren(...days.map(({ dayIndex, items }) => {
    const done = items.filter(item => item.completed).length;
    const titles = items.map(formatCardTitle).join('、');
    return el('li', '', dayButton(dayIndex, '', 'ws-plain',
      el('span', 'ws-day-info', el('strong', '', `Day ${dayIndex}`), el('span', 'ws-meta', titles || '自由复习')),
      el('span', 'ws-row ws-meta ws-day-count', el('span', done && done === items.length ? 'ws-dot ws-done' : 'ws-dot'),
        items.length ? `${done} / ${items.length} 项` : '无安排')));
  }));
  $('dayTitle').textContent = selectedDay ? `Day ${selectedDay} · 学习任务` : '全周学习任务';
  $('dayCount').textContent = items.length ? `共 ${items.length} 项` : '';
  const options = { curriculumId: overview.curriculumId, refresh: load, status: $('homeFeedback') };
  $('dayCards').replaceChildren(...(items.length ? items.map(item => taskCard(item, options))
    : [el('p', 'ws-card ws-muted', '这一天可以自由复习，或者从本周其他安排里挑一项。')]));
  const matched = overview.paperTasks.filter(task => items.some(item => item.cardId === task.cardId));
  const tasks = matched.length ? matched : overview.paperTasks.filter(task => !task.completed).slice(0, 4);
  $('paperTasks').hidden = !tasks.length;
  $('paperCards').replaceChildren(...tasks.map(task => paperCard(task, { refresh: load, compact: true })));
}

load().catch(() => showEmpty('暂时无法加载本周安排，请刷新页面重试。'));
