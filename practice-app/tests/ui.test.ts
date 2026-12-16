import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { PracticeState } from '../src/practice/index';
import { browser, key, makePractice, question, wheel } from './ui-fixture';

async function mount(t: TestContext, screen: PracticeState['screen'], device?: 'desktop' | 'ipad') {
  const env = browser(t, device);
  const fixture = makePractice(screen);
  const ui = await import('../src/ui/index');
  ui.mountUi(env.root as unknown as HTMLElement, fixture.practice);
  return { ...env, ...fixture, keyName: ui.keyName };
}

test('home renders progress, stats, branded settings and an interactive session selector', async (t) => {
  const { root, state, refresh } = await mount(t, 'home');
  assert.ok(root.querySelector('.brand-emblem')?.querySelector('svg'));
  const progress = root.querySelector('.progress-track')!;
  assert.equal(progress.getAttribute('aria-valuenow'), '50');
  assert.equal(progress.querySelector('.progress-fill')?.style.width, '50%');
  assert.equal(root.querySelector('.completion-pill')?.querySelector('strong')?.textContent, '50%');
  assert.deepEqual(root.querySelectorAll('dt').map((node) => node.textContent), ['已完成', '正确率', '待攻克错题']);
  assert.match(root.querySelector('.hero-actions')!.textContent, /开始练习.*错题专项.*管理错题/);
  assert.equal(root.querySelector('.jump-details')?.querySelector('summary')?.textContent, '跳到指定题号');

  const segment = root.querySelectorAll('.segment').find((node) => node.textContent === '15 题 / 组')!;
  segment.click();
  assert.equal(state.settings.sessionSize, 15);
  assert.deepEqual(root.querySelectorAll('.segment').filter((node) => node.getAttribute('aria-pressed') === 'true')
    .map((node) => node.textContent), ['15 题 / 组']);

  state.stats!.completed = 3;
  state.savedQuestionId = question.id;
  refresh();
  assert.equal(root.querySelector('.progress-track')?.style['--progress-from'], '50%');
  assert.match(root.querySelector('.hero-actions')!.textContent, /继续练习/);
});

test('settings sync theme, browser chrome and pressed swatches and preserve toggle and key capture behavior', async (t) => {
  const { root, html, themeMeta, window, state, keyName } = await mount(t, 'settings');
  assert.equal(html.dataset.theme, 'warm');
  assert.equal(themeMeta.content, '#f5f0e4');
  for (const [index, theme, canvas] of [[1, 'dark', '#121614'], [2, 'light', '#f4f7f9'], [0, 'warm', '#f5f0e4']] as const) {
    root.querySelectorAll('.theme-option')[index].click();
    assert.equal(state.settings.theme, theme);
    assert.equal(html.dataset.theme, theme);
    assert.equal(themeMeta.content, canvas);
    assert.equal(root.querySelectorAll('.theme-option')[index].getAttribute('aria-pressed'), 'true');
    assert.equal(root.querySelectorAll('.theme-option').filter((item) => item.getAttribute('aria-pressed') === 'true').length, 1);
  }

  const sound = root.querySelector('.switch')!;
  assert.equal(sound.getAttribute('role'), 'switch');
  assert.equal(sound.checked, true);
  sound.checked = false;
  sound.dispatchEvent(new Event('change'));
  assert.equal(state.settings.soundEnabled, false);
  assert.equal(root.querySelector('.switch')?.checked, false);

  const capture = root.querySelectorAll('button').find((node) => node.dataset.focusKey === 'capture-optionPrevious')!;
  capture.click();
  assert.ok(root.querySelector('.key-row.is-capturing'));
  assert.equal(key(window, 'Numpad7', '7').defaultPrevented, true);
  assert.equal(state.settings.keyMap.optionPrevious, 'Numpad7');
  assert.equal(root.querySelector('.key-row.is-capturing'), null);
  assert.equal(root.querySelector('kbd.key-badge')?.textContent, '小键盘 7');
  assert.deepEqual(['ArrowDown', 'Space', 'KeyR', 'Digit2', 'Escape', 'F9', null].map(keyName),
    ['↓', '空格', 'R', '2', 'Esc', 'F9', '未设置']);
});

test('checked option keeps its selection marker as the keypad cursor moves independently', async (t) => {
  const { root, window } = await mount(t, 'practice');
  const initial = root.querySelector('button.question-option.cursor')!;
  assert.equal(initial.getAttribute('aria-pressed'), 'false');
  assert.ok(initial.querySelector('.option-cursor-marker'));
  initial.click();

  const combined = root.querySelector('button.question-option.selected.cursor')!;
  assert.equal(combined.getAttribute('aria-pressed'), 'true');
  assert.ok(combined.querySelector('svg.option-check'));
  assert.ok(combined.querySelector('svg.option-cursor-marker'));
  assert.equal(key(window, 'ArrowDown').defaultPrevented, true);
  assert.equal(root.querySelector('.question-option.selected.cursor'), null);
  assert.ok(root.querySelector('.question-option.selected')?.querySelector('.option-check'));
  assert.match(root.querySelector('.question-option.cursor')!.textContent, /B/);
  assert.equal(root.querySelector('.question-option.cursor')!.scrollIntoViewCalls, 1);
  assert.ok(root.querySelector('.shortcut-legend')?.querySelector('kbd'));
});

test('iPad uses the native document scroller, preserves position on rerender and resets for results', async (t) => {
  const { root, html, window, state, refresh } = await mount(t, 'practice', 'ipad');
  assert.ok(root.querySelector('main.practice-page.practice-document'));
  assert.ok(root.querySelector('header.practice-header'));
  assert.ok(root.querySelector('footer.practice-footer'));
  assert.equal(wheel(root, 48).defaultPrevented, false);

  html.scrollTop = 160;
  refresh();
  assert.equal(html.scrollTop, 160);
  assert.equal(root.querySelector('.practice-content')?.scrollTop, 0);
  assert.equal(key(window, 'PageDown').defaultPrevented, true);
  assert.equal(html.scrollTop, 460);
  assert.equal(key(window, 'ArrowDown').defaultPrevented, true);
  const cursor = root.querySelector('.question-option.cursor')!;
  assert.equal(cursor.scrollIntoViewCalls, 1);
  assert.equal(cursor.style.scrollMarginTop, '56px');
  assert.equal(cursor.style.scrollMarginBottom, '106px');

  state.sessionResult = {
    bankId: 'poetry', questionId: question.id, revision: 1, isCorrect: false, selectedOptionIds: ['a'], submittedAt: '',
  };
  refresh();
  assert.equal(html.scrollTop, 0);
  assert.ok(root.querySelector('.result-view.incorrect')?.querySelector('svg'));
  assert.equal(root.querySelectorAll('.answer-box').length, 2);
  html.scrollTop = 120;
  refresh();
  assert.equal(html.scrollTop, 120);
  state.screen = 'home';
  refresh();
  assert.equal(html.scrollTop, 0);
});

test('desktop routes wheel and reading keys to the question card', async (t) => {
  const { root, html, window, refresh } = await mount(t, 'practice');
  assert.equal(root.querySelector('.practice-document'), null);
  assert.equal(wheel(root, 3, 1).defaultPrevented, true);
  assert.equal(root.querySelector('.practice-content')?.scrollTop, 48);
  assert.equal(wheel(root, 1, 2).defaultPrevented, true);
  assert.equal(root.querySelector('.practice-content')?.scrollTop, 448);
  assert.equal(key(window, 'PageDown').defaultPrevented, true);
  refresh();
  assert.equal(root.querySelector('.practice-content')?.scrollTop, 748);
  assert.equal(html.scrollTop, 0);
});

test('summary renders session accuracy using answered questions, with an eye-rest reminder', async (t) => {
  const { root, state, refresh } = await mount(t, 'summary');
  assert.deepEqual(root.querySelectorAll('dd').map((node) => node.textContent), ['0 题', '0 题', '—']);
  assert.equal(root.querySelector('.summary-progress'), null);

  state.sessionAnswers = { q1: true, q2: false, q3: true };
  refresh();
  assert.deepEqual(root.querySelectorAll('dd').map((node) => node.textContent), ['3 题', '2 题', '67%']);
  assert.equal(root.querySelector('.summary-progress')?.getAttribute('aria-valuenow'), '67');
  assert.ok(root.querySelector('.achievement-emblem')?.querySelector('svg'));
  assert.ok(root.querySelector('.rest-tip')?.querySelector('svg'));
  assert.match(root.querySelector('.rest-tip')!.textContent, /放松眼睛/);
  assert.match(root.querySelector('.hero-actions')!.textContent, /再练本组错题.*继续下一组.*返回首页/);
});
