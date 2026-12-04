import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createLiveASRController,
  normalizeLiveASRCandidate,
} from '../../mvp/public/live-asr.js';

class FakeClassList {
  values = new Set(['hidden']);
  toggle(name, force) {
    if (force) this.values.add(name);
    else this.values.delete(name);
  }
  contains(name) {
    return this.values.has(name);
  }
}

function element(value = '') {
  return {
    value,
    textContent: '',
    disabled: false,
    classList: new FakeClassList(),
    focus() {},
    onclick: undefined,
  };
}

function elements() {
  return {
    voice: element(),
    cancelRecording: element(),
    review: element(),
    status: element(),
    candidate: element(),
    reasons: element(),
    actions: element(),
    confirm: element(),
    retry: element(),
    discard: element(),
    question: element(),
  };
}

function player(initialVolume = 0.8) {
  let volume = initialVolume;
  return {
    volume(next) {
      if (next !== undefined) volume = next;
      return volume;
    },
  };
}

class FakeSpeechRecognition {
  static latest;
  constructor() {
    FakeSpeechRecognition.latest = this;
  }
  start() {}
  stop() {
    this.onend?.();
  }
  abort() {
    this.onend?.();
  }
  emit(text, { final = false, confidence = 0.9, alternative } = {}) {
    const hypotheses = [{ transcript: text, confidence }];
    if (alternative) hypotheses.push({ transcript: alternative, confidence: confidence - 0.1 });
    hypotheses.isFinal = final;
    this.onresult?.({ resultIndex: 0, results: [hypotheses] });
  }
}

test('browser candidate policy always keeps results unconfirmed and flags numeric alternatives', () => {
  const candidate = normalizeLiveASRCandidate({
    text: '答案是35',
    confidence: 0.91,
    alternatives: ['答案是53'],
  });
  assert.equal(candidate.confirmationRequired, true);
  assert.equal(candidate.eligibleForHighWeightEvidence, false);
  assert.deepEqual(candidate.confirmationReasons, ['critical_number_uncertain']);
});

test('browser interim text stays out of chat input until learner confirmation or correction', async () => {
  const ui = elements();
  const video = player();
  let metadata;
  const controller = createLiveASRController({
    player: video,
    elements: ui,
    remoteAvailable: false,
    SpeechRecognitionType: FakeSpeechRecognition,
    navigatorRef: {},
    onConfirmed: value => { metadata = value; },
  });

  await controller.start();
  assert.equal(video.volume(), 0.15);
  assert.equal(controller.getState().phase, 'listening');
  FakeSpeechRecognition.latest.emit('答案是五十', { final: false });
  assert.equal(ui.candidate.value, '答案是五十');
  assert.equal(ui.question.value, '');

  FakeSpeechRecognition.latest.emit('答案是53', { final: true, alternative: '答案是35' });
  controller.stop();
  assert.equal(video.volume(), 0.8);
  assert.equal(controller.getState().phase, 'review');
  assert.equal(ui.question.value, '');
  assert.match(ui.reasons.textContent, /关键数字/);

  ui.candidate.value = '答案是35';
  controller.confirm();
  assert.equal(ui.question.value, '答案是35');
  assert.equal(metadata.confirmationStatus, 'learner_confirmed');
  assert.equal(metadata.corrected, true);
  assert.equal(metadata.originalText, '答案是53');
  assert.equal(metadata.finalText, '答案是35');
  assert.equal(metadata.eligibleForHighWeightEvidence, false);
  assert.deepEqual(metadata.evidenceEligibilityBlockers, ['asr_quality_gate_incomplete']);
});

test('cancelling browser recognition discards interim text and restores video volume', async () => {
  const ui = elements();
  const video = player(0.65);
  const controller = createLiveASRController({
    player: video,
    elements: ui,
    remoteAvailable: false,
    SpeechRecognitionType: FakeSpeechRecognition,
    navigatorRef: {},
  });

  await controller.start();
  FakeSpeechRecognition.latest.emit('未完成候选');
  controller.cancel();
  assert.equal(video.volume(), 0.65);
  assert.equal(ui.candidate.value, '');
  assert.equal(ui.question.value, '');
  assert.equal(controller.getState().phase, 'cancelled');
});

test('companion voice sends a clear result directly and only opens review for uncertain text', async () => {
  const ui = elements();
  const video = player();
  const sent = [];
  const controller = createLiveASRController({
    player: video,
    elements: ui,
    SpeechRecognitionType: FakeSpeechRecognition,
    navigatorRef: {},
    duckVolume: 0,
    onClearTranscript: text => sent.push(text),
    onConfirmed: ({ finalText }) => sent.push(finalText),
  });

  await controller.start();
  assert.equal(video.volume(), 0);
  FakeSpeechRecognition.latest.emit('刚才为什么要停下来？', { final: true });
  controller.stop();
  assert.deepEqual(sent, ['刚才为什么要停下来？']);
  assert.equal(ui.review.classList.contains('hidden'), true);
  assert.equal(video.volume(), 0.8);

  await controller.start();
  FakeSpeechRecognition.latest.emit('需要我做哪一步？', { final: true, confidence: 0.4 });
  controller.stop();
  assert.equal(controller.getState().phase, 'review');
  assert.equal(sent.length, 1);
  ui.candidate.value = '请再讲一下第一步。';
  controller.confirm();
  assert.equal(sent.at(-1), '请再讲一下第一步。');
});

test('buffered remote recording restores volume and also enters review before use', async () => {
  const ui = elements();
  const video = player(0.7);
  const track = { stopped: false, stop() { this.stopped = true; } };
  class FakeMediaRecorder {
    state = 'inactive';
    mimeType = 'audio/webm';
    constructor() {
      FakeMediaRecorder.latest = this;
    }
    start() {
      this.state = 'recording';
    }
    stop() {
      this.ondataavailable?.({ data: new Blob(['synthetic'], { type: 'audio/webm' }) });
      this.state = 'inactive';
      this.onstop?.();
    }
  }
  const controller = createLiveASRController({
    player: video,
    elements: ui,
    remoteAvailable: true,
    MediaRecorderType: FakeMediaRecorder,
    SpeechRecognitionType: undefined,
    navigatorRef: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } },
    randomUUID: () => 'synthetic-session',
    fetchImpl: async () => new Response(JSON.stringify({
      text: '远端候选',
      confidence: null,
      alternatives: [],
      confirmationReasons: ['confidence_unavailable'],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  });

  await controller.start();
  assert.equal(video.volume(), 0.15);
  controller.stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(track.stopped, true);
  assert.equal(video.volume(), 0.7);
  assert.equal(controller.getState().phase, 'review');
  assert.equal(ui.question.value, '');
  assert.equal(ui.candidate.value, '远端候选');
});
