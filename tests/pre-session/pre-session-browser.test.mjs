import assert from 'node:assert/strict';
import test from 'node:test';

import { createPreSessionController } from '../../mvp/public/pre-session.js';

class FakeClassList {
  #values = new Set();
  add(value) { this.#values.add(value); }
  remove(value) { this.#values.delete(value); }
  toggle(value, force) {
    if (force === true) this.#values.add(value);
    else if (force === false) this.#values.delete(value);
    else if (this.#values.has(value)) this.#values.delete(value);
    else this.#values.add(value);
  }
  contains(value) { return this.#values.has(value); }
}

class FakeElement {
  constructor() {
    this.children = [];
    this.classList = new FakeClassList();
    this.dataset = {};
    this.disabled = false;
    this.textContent = '';
    this.value = '';
  }
  append(...items) { this.children.push(...items); }
  appendChild(item) { this.children.push(item); return item; }
  focus() { this.focused = true; }
  set innerHTML(value) {
    this._innerHTML = value;
    if (value === '') this.children = [];
  }
  get innerHTML() { return this._innerHTML || ''; }
}

function elements() {
  return {
    root: new FakeElement(),
    status: new FakeElement(),
    content: new FakeElement(),
    focus: new FakeElement(),
    interventions: new FakeElement(),
    postGoals: new FakeElement(),
    warmup: new FakeElement(),
    warmupList: new FakeElement(),
    start: new FakeElement(),
    retry: new FakeElement(),
  };
}

function prepared(courseId, sessionId) {
  return {
    sessionId,
    courseId,
    lessonId: 'lesson-synthetic',
    status: 'ready',
    preparationMode: 'deterministic_fallback',
    overview: {
      focusObjectives: [{ conceptId: 'concept-a', objective: 'Focus A', priority: 'high' }],
      interventionConditions: [],
      postSessionGoals: [{ assessmentId: 'post-a', conceptId: 'concept-a', purpose: 'Verify A' }],
    },
    warmup: {
      visible: true,
      allowSkip: true,
      maximumQuestions: 2,
      items: [0, 1, 2].map((index) => ({
        assessmentId: `warmup-${index}`,
        conceptId: `concept-${index}`,
        prompt: `Warmup ${index}`,
        answered: false,
      })),
    },
  };
}

function jsonResponse(body, ok = true) {
  return { ok, status: ok ? 200 : 500, async json() { return body; } };
}

test('browser preparation caps warmup at two and always enables direct video start', async (context) => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: () => new FakeElement() };
  context.after(() => { globalThis.document = previousDocument; });
  const ui = elements();
  const controls = [];
  let pauseCalls = 0;
  let playCalls = 0;
  const requests = [];
  const player = {
    pause() { pauseCalls += 1; },
    controls(value) { controls.push(value); },
    async play() { playCalls += 1; },
  };
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    return url.endsWith('/prepare')
      ? jsonResponse(prepared('course-a', 'session-a'))
      : jsonResponse({ status: 'playing', started: true });
  };
  const controller = createPreSessionController({ player, elements: ui, fetchImpl });

  await controller.prepare('course-a');
  assert.equal(pauseCalls, 1);
  assert.deepEqual(controls, [false]);
  assert.equal(ui.start.disabled, false);
  assert.equal(ui.warmupList.children.length, 2);
  assert.equal(ui.focus.children[0].textContent, 'Focus A');
  assert.equal(ui.interventions.children[0].textContent, '按需答疑，不安排主动暂停');

  await ui.start.onclick();
  assert.equal(requests.at(-1).url, '/api/pre-session/start');
  assert.equal(playCalls, 1);
  assert.deepEqual(controls, [false, true]);
  assert.equal(ui.root.classList.contains('hidden'), true);
});

test('late preparation from a previous course cannot replace the current course', async (context) => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: () => new FakeElement() };
  context.after(() => { globalThis.document = previousDocument; });
  const ui = elements();
  const player = { pause() {}, controls() {}, async play() {} };
  let resolveFirst;
  const first = new Promise((resolve) => { resolveFirst = resolve; });
  const fetchImpl = (url, options) => {
    const body = JSON.parse(options.body);
    if (body.courseId === 'course-a') return first;
    return Promise.resolve(jsonResponse(prepared('course-b', 'session-b')));
  };
  const controller = createPreSessionController({ player, elements: ui, fetchImpl });

  const stale = controller.prepare('course-a');
  await controller.prepare('course-b');
  assert.equal(controller.state.courseId, 'course-b');
  resolveFirst(jsonResponse(prepared('course-a', 'session-a')));
  await stale;
  assert.equal(controller.state.courseId, 'course-b');
  assert.equal(controller.state.sessionId, 'session-b');
});
