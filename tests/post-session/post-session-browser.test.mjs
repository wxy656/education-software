import assert from 'node:assert/strict';
import test from 'node:test';

import { createPostSessionController } from '../../mvp/public/post-session.js';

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
    phase: new FakeElement(),
    items: new FakeElement(),
    failure: new FakeElement(),
    practice: new FakeElement(),
    practicePrompt: new FakeElement(),
    practiceCriteria: new FakeElement(),
    practiceAnswer: new FakeElement(),
    practiceSubmit: new FakeElement(),
    practiceSkip: new FakeElement(),
    practiceNext: new FakeElement(),
    hint: new FakeElement(),
    judgment: new FakeElement(),
    summary: new FakeElement(),
    summaryText: new FakeElement(),
    suggestions: new FakeElement(),
    finish: new FakeElement(),
  };
}

function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; },
  };
}

function inProgress(courseId, sessionId, sequence = 1) {
  return {
    restored: true,
    completed: false,
    sessionId,
    courseId,
    phase: 'practice',
    sequence,
    verification: {
      items: [{
        assessmentId: 'assessment-a',
        conceptId: 'concept-a',
        prompt: '24 里的 2 表示什么？',
        status: 'pending',
      }],
      current: {
        assessmentId: 'assessment-a',
        prompt: '24 里的 2 表示什么？',
        successCriteria: '说明 2 所在的数位和含义',
        maximumHints: 2,
        hintCount: 1,
        answered: false,
      },
    },
  };
}

function stubbedDocument(context) {
  const previous = globalThis.document;
  globalThis.document = { createElement: () => new FakeElement() };
  context.after(() => { globalThis.document = previous; });
}

test('browser renders a completed post-session summary with suggestions and disables finish', async (context) => {
  stubbedDocument(context);
  const ui = elements();
  const requests = [];
  const fetchImpl = async url => {
    requests.push(url);
    return response({
      restored: true,
      completed: true,
      sessionId: 'session-synthetic',
      courseId: 'course-synthetic',
      phase: 'completed',
      summary: {
        mode: 'ai_augmented',
        summaryText: '本课学习总结：完成了数位验证。',
        suggestions: [{
          title: '两位数的数位',
          status: 'mastered',
          reason: 'mastery_review_scheduled',
          reviewDueAt: '2026-01-08T08:00:00.000Z',
        }],
      },
    });
  };
  const controller = createPostSessionController({ elements: ui, fetchImpl });

  const restored = await controller.restore('course-synthetic');
  assert.equal(restored.completed, true);
  assert.deepEqual(requests, ['/api/post-session/restore?courseId=course-synthetic']);
  assert.equal(ui.root.classList.contains('hidden'), false);
  assert.equal(ui.status.textContent, '课后复盘已完成');
  assert.equal(ui.phase.textContent, '课后状态：completed');
  assert.equal(ui.practice.classList.contains('hidden'), true);
  assert.equal(ui.summary.classList.contains('hidden'), false);
  assert.equal(ui.summaryText.textContent, '本课学习总结：完成了数位验证。');
  assert.equal(ui.suggestions.children.length, 1);
  assert.equal(ui.suggestions.children[0].textContent, '「两位数的数位」按计划在后续课时复习');
  assert.equal(ui.finish.disabled, true);
});

test('browser records an answer through the practice panel and shows the deterministic judgment', async (context) => {
  stubbedDocument(context);
  const ui = elements();
  const requests = [];
  let respondCalled = false;
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith('/respond')) {
      respondCalled = true;
      return response({
        ...inProgress('course-synthetic', 'session-synthetic', 2),
        verification: {
          items: [{
            assessmentId: 'assessment-a',
            conceptId: 'concept-a',
            prompt: '24 里的 2 表示什么？',
            status: 'answered',
            judgment: 'supports_mastery',
            decision: 'accepted',
            ruleId: 'accept-traceable-evidence-v1',
            evidenceId: 'evidence-synthetic',
          }],
          current: {
            assessmentId: 'assessment-a',
            prompt: '24 里的 2 表示什么？',
            successCriteria: '说明 2 所在的数位和含义',
            maximumHints: 2,
            hintCount: 1,
            answered: true,
          },
        },
      });
    }
    return response(inProgress('course-synthetic', 'session-synthetic'));
  };
  const controller = createPostSessionController({ elements: ui, fetchImpl });

  await controller.restore('course-synthetic');
  assert.equal(ui.root.classList.contains('hidden'), false);
  assert.equal(ui.status.textContent, '课后复盘进行中');
  assert.equal(ui.items.children.length, 1);
  const item = ui.items.children[0];
  assert.equal(item.className, 'post-item post-item--pending');
  assert.equal(item.children[0].textContent, '24 里的 2 表示什么？');
  assert.equal(item.children[1].textContent, '待验证');
  assert.equal(ui.practice.classList.contains('hidden'), false);
  assert.equal(ui.practicePrompt.textContent, '24 里的 2 表示什么？');
  assert.equal(ui.practiceCriteria.textContent, '说明 2 所在的数位和含义');
  assert.equal(ui.hint.textContent, '提示（1/2）');
  assert.equal(ui.hint.disabled, false);
  assert.equal(ui.practiceSubmit.disabled, false);

  ui.practiceAnswer.value = '2 表示两个十';
  await ui.practiceSubmit.onclick();
  assert.equal(respondCalled, true);
  const send = requests.at(-1);
  assert.equal(send.url, '/api/post-session/respond');
  assert.equal(JSON.parse(send.options.body).response, '2 表示两个十');
  assert.equal(ui.practiceAnswer.value, '');
  assert.equal(ui.practiceAnswer.disabled, true);
  assert.equal(ui.practiceSubmit.disabled, true);
  assert.equal(ui.practiceSubmit.textContent, '已记录');
  assert.equal(ui.practiceSkip.disabled, true);
  const answeredItem = ui.items.children[0];
  assert.equal(answeredItem.className, 'post-item post-item--answered');
  assert.equal(answeredItem.children[1].textContent, '已验证·采纳');
  assert.equal(answeredItem.children[2].textContent, '判定：支持掌握');
  assert.equal(ui.judgment.classList.contains('hidden'), false);
  assert.equal(ui.judgment.textContent, '判定：支持掌握，证据已被确定性规则采纳。');
  assert.equal(ui.finish.disabled, false);
});

test('late respond from a previous course cannot replace the current course state', async (context) => {
  stubbedDocument(context);
  const ui = elements();
  let resolveRespond;
  const pendingRespond = new Promise(resolve => { resolveRespond = resolve; });
  const fetchImpl = url => {
    if (url.endsWith('/respond')) return pendingRespond;
    const courseId = url.includes('course-b') ? 'course-b' : 'course-a';
    return Promise.resolve(response(inProgress(courseId, `session-${courseId}`)));
  };
  const controller = createPostSessionController({ elements: ui, fetchImpl });

  await controller.restore('course-a');
  const stale = controller.submit('第一次回答');
  controller.cancel();
  await controller.restore('course-b');
  resolveRespond(response(inProgress('course-a', 'session-course-a', 2)));
  await stale;
  assert.equal(controller.state.courseId, 'course-b');
  assert.equal(controller.state.sessionId, 'session-course-b');
});
