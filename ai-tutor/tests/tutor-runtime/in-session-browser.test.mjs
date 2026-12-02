import assert from 'node:assert/strict';
import test from 'node:test';

import { createInSessionController } from '../../mvp/public/in-session.js';

class FakeClassList {
  values = new Set(['hidden']);
  add(name) { this.values.add(name); }
  remove(name) { this.values.delete(name); }
  toggle(name, force) {
    if (force) this.values.add(name);
    else this.values.delete(name);
  }
  contains(name) { return this.values.has(name); }
}

function element() {
  return {
    classList: new FakeClassList(),
    textContent: '',
    value: '',
    disabled: false,
    onclick: undefined,
  };
}

function elements() {
  return {
    phase: element(), interaction: element(), text: element(), failure: element(),
    practice: element(), practicePrompt: element(), practiceAnswer: element(),
    practiceSubmit: element(), hint: element(), review: element(), resume: element(),
  };
}

function fakePlayer() {
  const listeners = new Map();
  let time = 0;
  return {
    playCalls: 0,
    pauseCalls: 0,
    controlsCalls: [],
    on(name, listener) { listeners.set(name, listener); },
    emit(name) { listeners.get(name)?.(); },
    currentTime(next) {
      if (next !== undefined) time = next;
      return time;
    },
    controls(value) { this.controlsCalls.push(value); },
    paused() { return this.pauseCalls > this.playCalls; },
    pause() { this.pauseCalls += 1; this.emit('pause'); },
    async play() { this.playCalls += 1; this.emit('play'); },
  };
}

function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; },
  };
}

const baseState = {
  restored: true,
  sessionId: 'session-synthetic',
  courseId: 'course-synthetic',
  lessonId: 'lesson-synthetic',
  phase: 'playing',
  sequence: 2,
  playbackPositionMs: 10_000,
  activeInteraction: null,
  interventions: [{
    interventionId: 'intervention-a',
    mediaSegmentId: 'segment-a',
    atMs: 10_000,
    startMs: 10_000,
    endMs: 20_000,
    condition: 'planned condition',
    action: 'planned prompt',
    triggered: false,
  }],
  effects: [],
};

test('browser restores state and does not duplicate a planned intervention on repeated time updates', async () => {
  const player = fakePlayer();
  const ui = elements();
  const requests = [];
  const active = {
    ...baseState,
    phase: 'tutor_intervention',
    sequence: 3,
    activeInteraction: {
      interactionId: 'interaction-a',
      kind: 'planned_intervention',
      phase: 'tutor_intervention',
      text: 'planned prompt',
      assessment: null,
      failureCode: null,
    },
    interventions: [{ ...baseState.interventions[0], triggered: true }],
    effects: [{ kind: 'player.pause' }],
  };
  const fetchImpl = async (url, options = {}) => {
    requests.push({ url, options });
    if (url.startsWith('/api/in-session/restore')) return response(baseState);
    if (url.endsWith('/intervene')) return response(active);
    if (url.endsWith('/progress')) return response(baseState);
    throw new Error(`Unexpected request ${url}`);
  };
  const texts = [];
  const controller = createInSessionController({
    player,
    elements: ui,
    fetchImpl,
    onTutorText: text => texts.push(text),
  });

  const restored = await controller.restore('course-synthetic');
  assert.equal(restored.restored, true);
  assert.equal(player.currentTime(), 10);
  assert.deepEqual(player.controlsCalls, [true]);
  player.currentTime(11);
  player.emit('timeupdate');
  player.emit('timeupdate');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.filter(item => item.url.endsWith('/intervene')).length, 1);
  assert.equal(controller.state.phase, 'tutor_intervention');
  assert.equal(player.pauseCalls, 1);
  assert.deepEqual(texts, ['planned prompt']);
  assert.equal(ui.interaction.classList.contains('hidden'), false);
});

test('late restore after cancellation cannot replace a newer course state', async () => {
  const player = fakePlayer();
  const ui = elements();
  let resolveFirst;
  const first = new Promise(resolve => { resolveFirst = resolve; });
  const fetchImpl = url => url.includes('course-a')
    ? first
    : Promise.resolve(response({ ...baseState, courseId: 'course-b' }));
  const controller = createInSessionController({ player, elements: ui, fetchImpl });
  const stale = controller.restore('course-a');
  controller.cancel();
  await controller.restore('course-b');
  resolveFirst(response({ ...baseState, courseId: 'course-a' }));
  await stale;
  assert.equal(controller.state.courseId, 'course-b');
});

test('late practice response from a switched course cannot replace the newer Session', async () => {
  const player = fakePlayer();
  const ui = elements();
  let resolvePractice;
  const pendingPractice = new Promise(resolve => { resolvePractice = resolve; });
  const fetchImpl = url => {
    if (url.endsWith('/practice')) return pendingPractice;
    const courseId = url.includes('course-b') ? 'course-b' : 'course-a';
    return Promise.resolve(response({
      ...baseState,
      sessionId: `session-${courseId}`,
      courseId,
    }));
  };
  const controller = createInSessionController({ player, elements: ui, fetchImpl });
  await controller.restore('course-a');
  const stalePractice = controller.practice();
  controller.cancel();
  await controller.restore('course-b');
  resolvePractice(response({
    ...baseState,
    sessionId: 'session-course-a',
    courseId: 'course-a',
    phase: 'practice',
  }));
  await stalePractice;
  assert.equal(controller.state.courseId, 'course-b');
  assert.equal(controller.state.sessionId, 'session-course-b');
});
