import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

const workspace = new URL('../../', import.meta.url);

const {
  shouldMuteMicDuringPlayback, shouldEnterPostWatchWrapUp, findDueCheckpoint,
  buildPracticeEvidencePayload, createCompanionStageController, showPostWatchBanner,
} = await import(new URL('mvp/public/companion-stage.js', workspace).href);

test('playback gates and checkpoint windows follow only the session policy', () => {
  const first = { checkpointId: 'first', atMs: 10, endMs: 20 };
  const next = { checkpointId: 'next', atMs: 15 };
  const policy = { micModeDuringPlayback: 'muted', postWatchWrapUp: true, midVideoCheckpoints: [first, next] };
  assert.equal(shouldMuteMicDuringPlayback(policy, { playing: true }), true);
  assert.equal(shouldMuteMicDuringPlayback(policy, { playing: false }), false);
  assert.equal(shouldMuteMicDuringPlayback({ micModeDuringPlayback: 'open' }, { playing: true }), false);
  assert.equal(shouldEnterPostWatchWrapUp(policy), true);
  assert.equal(shouldEnterPostWatchWrapUp(undefined), false);
  assert.equal(findDueCheckpoint(policy, new Set(), 9), undefined);
  assert.equal(findDueCheckpoint(policy, new Set(), 10), first);
  assert.equal(findDueCheckpoint(policy, new Set(['first']), 15), next);
  assert.equal(findDueCheckpoint(policy, new Set(), 20), next);
  assert.equal(findDueCheckpoint(undefined, new Set(), 20), undefined);
});

const item = {
  itemId: 'q', atomId: 'atom', conceptIds: ['c'], skillDimension: 'listening',
  interactionFormId: 'choice', verificationAspect: 'meaning', prompt: 'Which animal?', passage: 'Listen.',
  imageUrl: '/scene', audioUrl: '/story', quote: 'A cat.',
  sourceAnchor: { assetId: 'book', unitOrBookId: 'raz_f01' },
  assessmentWeight: 'daily_practice',
  trapIds: ['trap:1'],
  options: [{ optionId: 'cat', text: 'Cat', imageUrl: '/cat', audioUrl: '/sound' }, { optionId: 'dog', text: 'Dog' }],
  correctOptionIds: ['cat'],
};

test('practice evidence compares sets and preserves verification and independence', () => {
  const submittedAt = '2026-12-10T00:00:00.000Z';
  const input = { sessionId: 's', item, submittedAt, selectedOptionIds: ['dog'], usedHint: true };
  const wrong = buildPracticeEvidencePayload(input);
  assert.equal(wrong.isCorrect, false);
  assert.ok(wrong.report.attemptId);
  assert.deepEqual(wrong.report, {
    attemptId: wrong.report.attemptId, kind: 'practice_attempt', bankId: 'companion:s', questionId: 'q',
    atomId: 'atom', conceptIds: ['c'], skillDimension: 'listening', interactionFormId: 'choice',
    verificationAspect: 'meaning', sourceAnchor: item.sourceAnchor, assessmentWeight: 'daily_practice',
    trapIds: ['trap:1'], independence: 'hinted', submittedAt, isCorrect: false,
  });
  const right = buildPracticeEvidencePayload({ ...input, usedHint: false, selectedOptionIds: ['dog', 'cat', 'dog'],
    item: { ...item, verificationAspect: undefined, correctOptionIds: ['cat', 'dog'] } });
  assert.equal(right.isCorrect, true);
  assert.equal(right.report.independence, 'independent');
  assert.equal('verificationAspect' in right.report, false);
  const reorderWrong = buildPracticeEvidencePayload({
    sessionId: 's', submittedAt, usedHint: false, selectedOptionIds: ['1', '2', '3'],
    item: { ...item, interactionFormId: 'word_card_reorder', correctOptionIds: ['2', '1', '3'] },
  });
  assert.equal(reorderWrong.isCorrect, false);
  const reorderRight = buildPracticeEvidencePayload({
    sessionId: 's', submittedAt, usedHint: false, selectedOptionIds: ['2', '1', '3'],
    item: { ...item, interactionFormId: 'word_card_reorder', correctOptionIds: ['2', '1', '3'] },
  });
  assert.equal(reorderRight.isCorrect, true);
});

class ElementStub extends EventTarget {
  children: ElementStub[] = [];
  textContent = '';
  hidden = true;
  disabled = false;
  src = '';
  controls = false;
  currentTime = 4;
  played = false;
  constructor(readonly tag: string) { super(); }
  append(...nodes: (ElementStub | string)[]) {
    for (const node of nodes) {
      if (typeof node === 'string') this.textContent += node;
      else this.children.push(node);
    }
  }
  replaceChildren(...nodes: ElementStub[]) { this.children = nodes; }
  setAttribute(name: string, value: string) { Object.assign(this, { [name]: value }); }
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
  play() { this.played = true; }
  all(tag: string): ElementStub[] {
    return this.children.flatMap(child => child.tag === tag ? [child] : child.all(tag));
  }
}

test('SSE routes stage events, grades once, replays the clip and launches review tools', t => {
  Object.assign(globalThis, { document: { createElement: (tag: string) => new ElementStub(tag) } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'document'); });
  let stream: Stream;
  class Stream {
    closed = false;
    onmessage!: (message: { data: string }) => void;
    constructor(readonly url: string) { stream = this; }
    close() { this.closed = true; }
  }
  const practiceCard = new ElementStub('section');
  const clipCard = new ElementStub('section');
  const calls: unknown[] = [];
  const record = (value: unknown) => calls.push(value);
  const controller = createCompanionStageController({
    elements: { practiceCard, clipCard }, EventSourceImpl: Stream, onBlackboard: record, onSuggestResume: record,
    onStaySilent: record, onPrewarmReady: record, onObservationRecorded: record, onPracticeAnswered: record,
    submitEvidence: record,
  });
  controller.connect('s/1');
  assert.equal(stream!.url, '/api/companion/sessions/s%2F1/events');
  const emit = (event: object) => stream.onmessage({ data: JSON.stringify(event) });
  emit({ type: 'blackboard', card: { body: 'note' } });
  emit({ type: 'stay_silent', reason: 'read' });
  emit({ type: 'suggest_resume', reason: 'done' });
  emit({ type: 'prewarm_ready', brief: { summary: 'ready' } });
  emit({ type: 'observation_recorded', observation: { note: 'read aloud' } });
  assert.deepEqual(calls.splice(0), [{ body: 'note' }, 'read', 'done', { summary: 'ready' }, { note: 'read aloud' }]);
  emit({ type: 'practice_item', item });
  controller.markHintUsed();
  assert.equal(practiceCard.hidden, false);
  assert.equal(practiceCard.all('h2')[0].textContent, item.prompt);
  assert.equal(practiceCard.all('p')[0].textContent, item.passage);
  assert.deepEqual(practiceCard.all('audio').map(node => node.src), ['/story', '/sound']);
  assert.deepEqual(practiceCard.all('img').map(node => node.src), ['/scene', '/cat']);
  const options = practiceCard.all('button');
  assert.equal(options[0].textContent, 'A. Cat');
  options[0].click();
  options[1].click();
  assert.ok(options.every(option => option.disabled));
  assert.match(practiceCard.all('p').at(-1)!.textContent, /答对.*A cat/);
  assert.equal(calls.length, 2);
  const report = calls[1] as { submittedAt: string };
  assert.deepEqual(report, buildPracticeEvidencePayload({ sessionId: 's/1', item,
    submittedAt: report.submittedAt, selectedOptionIds: ['cat'], usedHint: true }).report);
  assert.deepEqual(calls[0], { item, selectedOptionIds: ['cat'], isCorrect: true, report });
  emit({ type: 'audio_clip', clip: { title: 'Listen', audioUrl: '/clip', keyframeUrl: '/still',
    sceneSummary: 'Scene', listeningFocusNote: 'Focus', quote: 'Quote' } });
  assert.equal(clipCard.hidden, false);
  assert.equal(clipCard.all('img')[0].src, '/still');
  assert.deepEqual(clipCard.all('p').map(p => p.textContent), ['Scene', 'Focus', 'Quote']);
  const audio = clipCard.all('audio')[0];
  assert.equal(audio.controls, true);
  assert.equal(audio.src, '/clip');
  clipCard.all('button')[0].click();
  assert.equal(audio.currentTime, 0);
  assert.ok(audio.played);
  const banner = new ElementStub('section');
  showPostWatchBanner(banner, { postVideoCheckItemIds: ['q'], postWatchClipIds: ['clip'], allowedClipIds: ['clip', 'other'] },
    (...args: unknown[]) => calls.push(args));
  banner.all('button').forEach(control => control.click());
  assert.deepEqual(calls.slice(2), [['show_practice_item', { itemId: 'q' }], ['play_audio_clip', { atomId: 'clip' }]]);
  controller.disconnect();
  assert.ok(stream!.closed);
  controller.clear();
  assert.ok(practiceCard.hidden && clipCard.hidden);
  assert.equal(practiceCard.children.length + clipCard.children.length, 0);
});

test('MVP serves companion HTML and syntax-valid ES modules', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'stage-ui-'));
  const server = spawn(process.execPath, ['dist/mvp/server.js'], { cwd: workspace, env: {
    ...process.env, HOST: '127.0.0.1', PORT: '0', HTTPS_CERT_FILE: '', HTTPS_KEY_FILE: '',
    LEARNER_DB_PATH: path.join(dir, 'learner.sqlite'), PRACTICE_BANKS_DIR: path.join(dir, 'banks'),
    COURSE_LIBRARY_ROOT: dir, COURSE_LIBRARY_DB: path.join(dir, 'library.sqlite'),
    COURSE_LIBRARY_OUTPUT: path.join(dir, 'output'), COURSE_INDEX_FILE: path.join(dir, 'index.json'),
  } });
  const closed = once(server, 'close');
  t.after(async () => {
    server.kill();
    await closed;
    await rm(dir, { recursive: true, force: true });
  });
  let origin: string | undefined;
  for await (const line of createInterface({ input: server.stdout })) {
    origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (origin) break;
  }
  assert.ok(origin);
  for (const file of ['legacy/companion.html', 'companion.js', 'companion-stage.js']) {
    const response: Response = await fetch(origin + '/' + file);
    assert.equal(response.status, 200);
    const input = await response.text();
    if (file.endsWith('.js')) execFileSync(process.execPath, ['--input-type=module', '--check'], { input });
    else for (const id of ['stageSlot', 'pauseToAsk', 'captureFrameBtn', 'postWatchBanner', 'stagePractice', 'stageAudioClip']) {
      assert.ok(input.includes(`id="${id}"`));
    }
  }
});
