import assert from 'node:assert/strict';
import test from 'node:test';

import { createSpokenStream } from '../../mvp/public/spoken-stream.js';
import { createTTSController } from '../../mvp/public/tts.js';

function controls(connected = true) {
  return {
    button: { textContent: '', title: '', disabled: false },
    status: { textContent: '' },
    textElement: { isConnected: connected },
  };
}

function fakeURL() {
  return {
    created: [],
    revoked: [],
    createObjectURL(blob) {
      const value = `blob:synthetic-${this.created.length + 1}`;
      this.created.push({ value, blob });
      return value;
    },
    revokeObjectURL(value) {
      this.revoked.push(value);
    },
  };
}

class FakeAudio {
  static instances = [];
  paused = false;
  constructor(url) {
    this.url = url;
    FakeAudio.instances.push(this);
  }
  async play() {}
  pause() {
    this.paused = true;
  }
  end() {
    this.onended?.();
  }
}

class FakeUtterance {
  constructor(text) {
    this.text = text;
  }
}

test('TTS never starts before its synchronized text is visible', async () => {
  let fetchCalls = 0;
  const controller = createTTSController({
    remoteAvailable: true,
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response();
    },
  });
  const ui = controls(false);
  const result = await controller.speak('尚未显示', ui);
  assert.equal(result.outcome, 'text_only');
  assert.equal(fetchCalls, 0);
  assert.match(ui.status.textContent, /文字尚未显示/);
});

test('remote audio plays after text is visible and always revokes its Blob URL', async () => {
  FakeAudio.instances = [];
  const url = fakeURL();
  const controller = createTTSController({
    remoteAvailable: true,
    fetchImpl: async () => new Response(Buffer.from('synthetic-audio'), {
      status: 200,
      headers: { 'Content-Type': 'audio/mpeg' },
    }),
    AudioType: FakeAudio,
    URLRef: url,
    speechSynthesisRef: undefined,
    SpeechSynthesisUtteranceType: undefined,
  });
  const ui = controls();
  const speaking = controller.speak('可见回答', ui);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(FakeAudio.instances.length, 1);
  assert.equal(ui.button.textContent, '⏹');
  assert.match(ui.status.textContent, /远端语音/);
  FakeAudio.instances[0].end();
  const result = await speaking;

  assert.deepEqual(result, { outcome: 'played', provider: 'remote_tts' });
  assert.equal(ui.button.textContent, '🔊');
  assert.equal(ui.status.textContent, '远端朗读完成');
  assert.deepEqual(url.revoked, ['blob:synthetic-1']);
});

test('the same button cancels active audio and leaves the text usable', async () => {
  FakeAudio.instances = [];
  const url = fakeURL();
  const controller = createTTSController({
    remoteAvailable: true,
    fetchImpl: async () => new Response(Buffer.from('synthetic-audio'), {
      status: 200,
      headers: { 'Content-Type': 'audio/mpeg' },
    }),
    AudioType: FakeAudio,
    URLRef: url,
  });
  const ui = controls();
  controller.attach({ ...ui, text: '始终可见的回答' });
  ui.button.onclick();
  await new Promise(resolve => setImmediate(resolve));
  ui.button.onclick();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(FakeAudio.instances[0].paused, true);
  assert.equal(ui.button.textContent, '🔊');
  assert.equal(ui.status.textContent, '已停止朗读');
  assert.equal(ui.textElement.isConnected, true);
  assert.deepEqual(url.revoked, ['blob:synthetic-1']);
  assert.equal(controller.getState().phase, 'cancelled');
});

test('starting another answer cancels the old audio before the new audio plays', async () => {
  FakeAudio.instances = [];
  const url = fakeURL();
  const controller = createTTSController({
    remoteAvailable: true,
    fetchImpl: async () => new Response(Buffer.from('synthetic-audio'), {
      status: 200,
      headers: { 'Content-Type': 'audio/mpeg' },
    }),
    AudioType: FakeAudio,
    URLRef: url,
  });
  const first = controls();
  const second = controls();
  controller.attach({ ...first, text: '第一段回答' });
  controller.attach({ ...second, text: '第二段回答' });

  first.button.onclick();
  await new Promise(resolve => setImmediate(resolve));
  second.button.onclick();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(FakeAudio.instances.length, 2);
  assert.equal(FakeAudio.instances[0].paused, true);
  assert.equal(first.status.textContent, '已被新的朗读替换');
  assert.equal(first.button.textContent, '🔊');
  assert.equal(second.button.textContent, '⏹');
  controller.cancel();
  assert.equal(FakeAudio.instances[1].paused, true);
  assert.deepEqual(url.revoked, ['blob:synthetic-1', 'blob:synthetic-2']);
});

test('remote failure falls back to browser speech and reports the active provider', async () => {
  const spoken = [];
  const browserSpeech = {
    cancelCalls: 0,
    cancel() { this.cancelCalls += 1; },
    speak(utterance) {
      spoken.push(utterance.text);
      queueMicrotask(() => utterance.onend?.());
    },
  };
  const controller = createTTSController({
    remoteAvailable: true,
    fetchImpl: async () => new Response(JSON.stringify({ error: 'synthetic failure' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    }),
    AudioType: FakeAudio,
    URLRef: fakeURL(),
    speechSynthesisRef: browserSpeech,
    SpeechSynthesisUtteranceType: FakeUtterance,
  });
  const ui = controls();
  const result = await controller.speak('浏览器回退回答', ui);

  assert.deepEqual(result, { outcome: 'played', provider: 'browser_tts' });
  assert.deepEqual(spoken, ['浏览器回退回答']);
  assert.equal(ui.status.textContent, '浏览器朗读完成');
  assert.equal(ui.button.textContent, '🔊');
});

test('when every speech path fails, the terminal result is text-only and controls recover', async () => {
  const controller = createTTSController({
    remoteAvailable: true,
    fetchImpl: async () => { throw new Error('offline'); },
    AudioType: FakeAudio,
    URLRef: fakeURL(),
    speechSynthesisRef: undefined,
    SpeechSynthesisUtteranceType: undefined,
  });
  const ui = controls();
  const result = await controller.speak('仍然保留的文字回答', ui);

  assert.deepEqual(result, { outcome: 'text_only', provider: null });
  assert.equal(ui.button.textContent, '🔊');
  assert.equal(ui.button.disabled, false);
  assert.match(ui.status.textContent, /文字仍可正常使用/);
  assert.equal(ui.textElement.isConnected, true);
});

test('remote, fallback and streamed speech select English or Chinese per utterance', async () => {
  const requests = [];
  const spoken = [];
  const synthesis = {
    cancel() {},
    speak(utterance) {
      spoken.push(utterance.lang);
      utterance.onend();
    },
  };
  const controller = createTTSController({
    remoteAvailable: true, AudioType: FakeAudio, speechSynthesisRef: synthesis, SpeechSynthesisUtteranceType: FakeUtterance,
    fetchImpl: async (_, { body }) => {
      requests.push(JSON.parse(body).language);
      return new Response(null, { status: 503 });
    },
  });
  await controller.speak('Hello!');
  await controller.speak('你好。');
  assert.deepEqual(requests, ['en-GB', 'zh-CN']);
  assert.deepEqual(spoken, requests);
  spoken.length = 0;
  const stream = createSpokenStream({ synthesis, Utterance: FakeUtterance, onText() {} });
  stream.push('你好。Hello!');
  stream.finish();
  assert.deepEqual(spoken, ['zh-CN', 'en-GB']);
});
