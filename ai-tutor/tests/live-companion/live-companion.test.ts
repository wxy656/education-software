import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCameraMediaSource as rootCameraExport } from '@education-software/ai-core';
import { createCameraMediaSource, createScreenCaptureMediaSource, createWakeLockController } from '@education-software/ai-core/media';
import { explainLiveScene } from '../../mvp/live-companion.js';

function browserGlobal(context: TestContext, name: string, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  context.after(() => {
    if (original) Object.defineProperty(globalThis, name, original);
    else Reflect.deleteProperty(globalThis, name);
  });
}

class Track extends EventTarget {
  readyState = 'live';

  constructor(readonly kind: 'video' | 'audio') {
    super();
  }

  stop() { this.readyState = 'ended'; }
}

class Stream {
  constructor(readonly tracks: Track[]) {}
  getTracks() { return this.tracks; }
  getVideoTracks() { return this.tracks.filter(track => track.kind === 'video'); }
  getAudioTracks() { return this.tracks.filter(track => track.kind === 'audio'); }
}

test('camera requests rear camera and echo cancellation, falls back, and captures a scaled JPEG', async context => {
  const requests: MediaStreamConstraints[] = [];
  const track = new Track('video');
  const mic = new Track('audio');
  const stream = new Stream([track, mic]);
  const video = { muted: false, playsInline: false, readyState: 2, videoWidth: 1920, videoHeight: 1080, srcObject: null, play: async () => {} };
  const expectedFrame = new Blob(['mock-jpeg'], { type: 'image/jpeg' });
  const drawImage = context.mock.fn();
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage }),
    toBlob(callback: BlobCallback, type: string, quality: number) {
      assert.equal(type, 'image/jpeg');
      assert.equal(quality, 0.82);
      callback(expectedFrame);
    },
  };
  browserGlobal(context, 'MediaStream', Stream);
  browserGlobal(context, 'document', { createElement: (tag: string) => tag === 'video' ? video : canvas });
  browserGlobal(context, 'navigator', {
    mediaDevices: {
      async getUserMedia(constraints: MediaStreamConstraints) {
        requests.push(constraints);
        if (requests.length === 1) throw new DOMException('rear camera unavailable', 'OverconstrainedError');
        return stream;
      },
    },
  });
  assert.equal(rootCameraExport, createCameraMediaSource);
  const camera = createCameraMediaSource({ includeAudio: true });
  assert.equal(await camera.captureFrame(), null);
  await camera.start();
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  assert.deepEqual(requests, [
    { video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio },
    { video: true, audio },
  ]);
  assert.equal(camera.getStream(), stream);
  assert.deepEqual(camera.getAudioStream()?.getTracks(), [mic]);
  assert.equal(video.srcObject, stream);
  assert.equal(video.muted && video.playsInline, true);
  assert.equal(await camera.captureFrame(), expectedFrame);
  assert.deepEqual([canvas.width, canvas.height], [1280, 720]);
  assert.deepEqual(drawImage.mock.calls[0]?.arguments, [video, 0, 0, 1280, 720]);
  camera.stop();
  assert.equal(video.srcObject, null);
  assert.equal(camera.getStream(), null);
  assert.equal(camera.getAudioStream(), null);
  assert.equal(track.readyState, 'ended');
  assert.equal(mic.readyState, 'ended');
});

test('screen capture retries without rejected audio and handles browser Stop sharing', async context => {
  const requests: DisplayMediaStreamOptions[] = [];
  const screenTrack = new Track('video');
  const stream = new Stream([screenTrack]);
  const video = { srcObject: null, play: async () => {} } as unknown as HTMLVideoElement;
  browserGlobal(context, 'navigator', {
    mediaDevices: {
      async getDisplayMedia(constraints: DisplayMediaStreamOptions) {
        requests.push(constraints);
        if (constraints.audio) throw new DOMException('no system audio', 'NotReadableError');
        return stream;
      },
    },
  });
  const onEnded = context.mock.fn();
  const screen = createScreenCaptureMediaSource({ includeAudio: true, videoElement: video, onEnded });
  await screen.start();
  const videoConstraints = { frameRate: { ideal: 5, max: 15 } };
  assert.deepEqual(requests, [{ video: videoConstraints, audio: true }, { video: videoConstraints, audio: false }]);
  assert.equal(screen.getStream(), stream);
  assert.equal(screen.getAudioStream(), null);
  screenTrack.dispatchEvent(new Event('ended'));
  screenTrack.dispatchEvent(new Event('ended'));
  assert.equal(onEnded.mock.callCount(), 1);
  assert.equal(screen.getStream(), null);
  assert.equal(video.srcObject, null);
});

test('stopping a pending camera request cleans up streams returned after cancellation', async context => {
  let resolve!: (stream: Stream) => void;
  const promise = new Promise<Stream>(done => { resolve = done; });
  browserGlobal(context, 'navigator', { mediaDevices: { getUserMedia: () => promise } });
  const camera = createCameraMediaSource();
  const starting = camera.start();
  camera.stop();
  const track = new Track('video');
  resolve(new Stream([track]));
  await starting;
  assert.equal(track.readyState, 'ended');
  assert.equal(camera.getStream(), null);
});

test('wake lock reacquires on visibility and releases when capture finishes', async context => {
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  class Lock extends EventTarget {
    released = false;

    async release() {
      this.released = true;
      this.dispatchEvent(new Event('release'));
    }
  }
  const locks: Lock[] = [];
  const request = context.mock.fn(async (kind: string) => {
    assert.equal(kind, 'screen');
    const lock = new Lock();
    locks.push(lock);
    return lock;
  });
  browserGlobal(context, 'document', page);
  browserGlobal(context, 'navigator', { wakeLock: { request } });
  const statuses: string[] = [];
  const wake = createWakeLockController({ onStatusChange: status => statuses.push(status) });
  assert.equal(wake.getStatus(), 'inactive');
  await wake.acquire();
  assert.equal(wake.getStatus(), 'active');
  page.visibilityState = 'hidden';
  await locks[0]?.release();
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(wake.getStatus(), 'inactive');
  assert.equal(request.mock.callCount(), 1);
  page.visibilityState = 'visible';
  page.dispatchEvent(new Event('visibilitychange'));
  await wake.acquire();
  assert.equal(wake.getStatus(), 'active');
  await wake.release();
  assert.equal(locks[1]?.released, true);
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(request.mock.callCount(), 2);
  assert.deepEqual(statuses, ['active', 'inactive', 'active', 'inactive']);
});

test('wake lock reports unsupported without throwing', async context => {
  browserGlobal(context, 'navigator', {});
  const wake = createWakeLockController();
  await wake.acquire();
  await wake.release();
  assert.equal(wake.getStatus(), 'unsupported');
});

const imageDataUrl = 'data:image/jpeg;base64,dGVzdA==';
const demoConfig = { baseUrl: 'http://unused.local', model: 'vision-test', apiKey: '' };

test('live scene uses an OpenAI-compatible multimodal request and the last ten history entries', async context => {
  const requests: Array<{ url?: string; authorization?: string; body: Record<string, any> }> = [];
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '  试着先看看题目里的数字。  ' } }] }));
  }).listen(0, '127.0.0.1');
  await once(provider, 'listening');
  context.after(() => new Promise<void>(resolve => provider.close(() => resolve())));
  const { port } = provider.address() as { port: number };
  const config = { apiKey: 'mock-key', baseUrl: `http://127.0.0.1:${port}/v1/`, model: 'vision-test', fetchImpl: context.mock.fn(fetch) };
  const history = Array.from({ length: 12 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant', text: `history ${index}`,
  }));

  for (const mode of ['camera', 'screen']) {
    const result = await explainLiveScene({ mode, imageDataUrl, history, question: '这是什么意思？', sceneHint: '练习题' }, config);
    assert.deepEqual(result, { mode: 'live', reply: '试着先看看题目里的数字。', frameCaptured: true, frameBytes: 4 });
  }
  for (const [index, { url, authorization, body }] of requests.entries()) {
    assert.equal(url, '/v1/chat/completions');
    assert.equal(authorization, 'Bearer mock-key');
    assert.equal(body.model, 'vision-test');
    assert.equal(body.messages[0].role, 'system');
    assert.match(body.messages[0].content, index === 0 ? /摄像头.*电视.*桌面/ : /共享屏幕.*浏览器.*游戏/);
    assert.deepEqual(body.messages.slice(1, -1), history.slice(-10).map(({ role, text }) => ({ role, content: text })));
    assert.deepEqual(body.messages.at(-1), {
      role: 'user',
      content: [
        { type: 'text', text: '学习者补充的场景：练习题\n这是什么意思？' },
        { type: 'image_url', image_url: { url: imageDataUrl } },
      ],
    });
  }
  assert.equal(config.fetchImpl.mock.callCount(), 2);
});

test('demo reports the submitted input without calling a model or describing the picture', async context => {
  const fetchImpl = context.mock.fn(fetch);
  const config = { ...demoConfig, fetchImpl };
  const result = await explainLiveScene({ mode: 'screen', question: '你看到了什么？', imageDataUrl }, config);
  assert.equal(result.mode, 'demo');
  assert.equal(result.frameCaptured, true);
  assert.equal(result.frameBytes, 4);
  assert.match(result.reply, /演示模式收到画面和问题。配置 OPENAI_API_KEY/);
  assert.doesNotMatch(result.reply, /画面中|我看到/);
  assert.equal(fetchImpl.mock.callCount(), 0);
  assert.equal((await explainLiveScene({ mode: 'screen', question: '你好' }, config)).frameCaptured, false);
});

const oversizedFrame = () => 'data:image/jpeg;base64,' + Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64');

test('live scene rejects bad requests and frames exceeding 4 MB', async () => {
  for (const input of [
    { mode: 'screen', question: '  ' },
    { mode: 'unknown', question: '你好' },
    { mode: 'camera', imageDataUrl: 'data:text/plain;base64,dGVzdA==' },
    { mode: 'camera', imageDataUrl: 'data:image/jpeg;base64,////===!' },
  ]) {
    await assert.rejects(explainLiveScene(input, demoConfig), { statusCode: 400 });
  }
  await assert.rejects(explainLiveScene({ mode: 'camera', imageDataUrl: oversizedFrame() }, demoConfig), { statusCode: 413 });
});

test('compiled tutor serves live assets, capabilities, and explain HTTP boundaries', { timeout: 45_000 }, async context => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tutor-live-test-'));
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address() as { port: number };
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const child = spawn(process.execPath, ['dist/mvp/server.js'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PORT: String(port), OPENAI_API_KEY: '', OPENAI_MODEL: 'vision-test',
      DOUBAO_ASR_API_KEY: '', DOUBAO_REALTIME_API_KEY: '',
      COURSE_INDEX_FILE: path.join(directory, 'empty-index.json'),
      COURSE_LIBRARY_ROOT: directory, COURSE_LIBRARY_OUTPUT: path.join(directory, 'output'),
      COURSE_LIBRARY_DB: path.join(directory, 'library.sqlite'), LEARNER_DB_PATH: path.join(directory, 'learner.sqlite'),
    },
  });
  const closed = once(child, 'close');
  context.after(async () => {
    child.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  const origin = `http://127.0.0.1:${port}`;
  const call = (route: string, init?: RequestInit) => fetch(origin + route, { signal: AbortSignal.timeout(4000), ...init });
  const startupDeadline = Date.now() + 30_000;
  while (!logs.includes(origin) && child.exitCode === null && Date.now() < startupDeadline) await delay(100);
  assert.ok(logs.includes(origin), logs);

  for (const [asset, mime] of [['live.html', 'text/html'], ['live.js', 'text/javascript'], ['live.css', 'text/css'], ['browser-media-sources.js', 'text/javascript']]) {
    const response = await call('/' + asset);
    assert.equal(response.status, 200, asset);
    assert.ok(response.headers.get('content-type')?.startsWith(mime!), asset);
    assert.ok((await response.text()).length > 0, asset);
  }
  assert.deepEqual(await (await call('/api/live/capabilities')).json(), {
    visionAvailable: false, model: 'vision-test', realtimeVoiceAvailable: false, ttsAvailable: false, asrAvailable: false,
  });
  const post = (body: unknown, route = '/api/live/explain') => call(route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const frame = Buffer.alloc(2 * 1024 * 1024).toString('base64');
  const response = await post({ mode: 'camera', imageDataUrl: 'data:image/jpeg;base64,' + frame });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    mode: 'demo', reply: '已在演示模式收到画面。配置 OPENAI_API_KEY 后，就能请 AI 结合画面和问题讲解。',
    frameCaptured: true, frameBytes: 2 * 1024 * 1024,
  });
  assert.equal((await post({ mode: 'camera' })).status, 400);
  assert.equal((await post({ mode: 'camera', imageDataUrl: oversizedFrame() })).status, 413);
  assert.equal((await post({ mode: 'camera', imageDataUrl: 'A'.repeat(6 * 1024 * 1024) })).status, 413);
  const chunkedBody = new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array(33 * 1024));
    controller.close();
  } });
  const chunked = await call('/api/speak', { method: 'POST', body: chunkedBody, duplex: 'half' } as RequestInit);
  assert.equal(chunked.status, 413);
});
