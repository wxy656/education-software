import assert from 'node:assert/strict';
import { createCompanionControlPlane } from '../../mvp/companion-control-plane.js';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { DEFAULT_INPUT_CAPABILITIES, type CompanionAlignmentPack, type DirectorDirective } from '@education-software/contracts/companion';
import { companionRealtimeReadiness, createCompanionRealtimeProxy } from '../../mvp/companion-realtime-proxy.js';

const alignment: CompanionAlignmentPack = {
  schemaVersion: '1.0.0', sessionId: 'fixture-session', mode: 'planned',
  inputKind: 'web_player', inputCapabilities: DEFAULT_INPUT_CAPABILITIES.web_player,
  scenePreset: 'watch_lesson', proactiveSpeaking: 'off',
  learnerBrief: { learnerId: 'fixture-learner', profileSummary: '合成学习记录', weakConcepts: [], effectiveApproaches: [] },
  tutorPolicy: { profileId: 'fixture-tutor', tone: '耐心', pedagogyRules: [], forbiddenActions: [], hintLadder: [] },
  parentNote: '多留一点思考时间。',
};
const instructions = '合成对齐指令：用简短的问题引导观察。';
const prepared: DirectorDirective = {
  kind: 'present_prepared_question', questionId: 'fixture-question',
  card: { cardId: 'fixture-question', kind: 'prepared_question', body: 'What do you notice?', allowSkip: true },
  assessmentCriteria: 'Describe one detail.', hintLadder: ['看看画面的左侧。'],
};
const start = { type: 'start', alignment, instructions, proactiveSpeaking: 'off' };
const pcm = Buffer.alloc(640, 1).toString('base64');

function peer(socket: WebSocket) {
  const events = on(socket, 'message', { signal: AbortSignal.timeout(8000) });
  socket.once('close', () => void events.return?.());
  return {
    socket,
    send: (message: object) => socket.send(JSON.stringify(message)),
    async next(type: string) {
      for (;;) {
        const event = await events.next();
        assert.ok(!event.done, `socket closed before ${type}`);
        const message = JSON.parse(String(event.value[0]));
        if (message.type === type) return message;
      }
    },
  };
}

async function upstreamMock(context: TestContext) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  context.after(() => {
    server.clients.forEach(socket => socket.terminate());
    server.close();
  });
  const connection = new Promise<{ upstream: ReturnType<typeof peer>; url?: string; authorization?: string }>(resolve => {
    server.once('connection', (socket, req) => resolve({
      upstream: peer(socket), url: req.url, authorization: req.headers.authorization,
    }));
  });
  await once(server, 'listening');
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, connection };
}

async function openPeer(context: TestContext, url: string) {
  const socket = new WebSocket(url);
  context.after(() => socket.terminate());
  const browser = peer(socket);
  await once(socket, 'open');
  return browser;
}

async function listenProxy(context: TestContext, env: NodeJS.ProcessEnv) {
  const controlPlane = createCompanionControlPlane({ getGraph: () => undefined, getStore: () => assert.fail('Unexpected store access') });
  const proxy = createCompanionRealtimeProxy(env, { controlPlane });
  const server = createServer();
  server.on('upgrade', (req, socket, head) => {
    proxy.handleUpgrade(req, socket, head, client => proxy.emit('connection', client, req));
  });
  server.listen(0, '127.0.0.1');
  context.after(() => {
    proxy.clients.forEach(socket => socket.terminate());
    proxy.close();
    server.close();
  });
  await once(server, 'listening');
  return openPeer(context, `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/companion/realtime`);
}

async function compiledServer(context: TestContext, baseUrl: string) {
  const dir = await mkdtemp(path.join(tmpdir(), 'companion-realtime-'));
  const processHandle = spawn(process.execPath, ['dist/mvp/server.js'], {
    env: {
      ...process.env, PORT: '0', COMPANION_REALTIME_PROVIDER: 'openai',
      OPENAI_API_KEY: 'fixture-key', OPENAI_REALTIME_MODEL: 'fixture-vision',
      OPENAI_BASE_URL: `${baseUrl}/v1/`, OPENAI_REALTIME_WS_URL: '',
      DOUBAO_REALTIME_API_KEY: '', DOUBAO_ASR_API_KEY: 'fixture-asr',
      COURSE_LIBRARY_ROOT: dir, COURSE_LIBRARY_OUTPUT: path.join(dir, 'output'),
      COURSE_LIBRARY_DB: path.join(dir, 'library.sqlite'), LEARNER_DB_PATH: path.join(dir, 'learner.sqlite'),
      COURSE_INDEX_FILE: path.join(dir, 'index.json'), TUTOR_PROFILE_FILE: 'profiles/tutors/default.v1.json',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stopped = once(processHandle, 'close');
  context.after(async () => {
    processHandle.kill();
    await stopped;
    await rm(dir, { recursive: true, force: true });
  });
  let output = '';
  for await (const [chunk] of on(processHandle.stdout, 'data', { signal: AbortSignal.timeout(30_000) })) {
    output += String(chunk);
    const [origin] = output.match(/http:\/\/127\.0\.0\.1:\d+/) ?? [];
    if (origin) return origin;
  }
  assert.fail(output);
}

test('compiled companion uses OpenAI realtime for continuous audio, frames and director actions', async context => {
  const mock = await upstreamMock(context);
  const origin = await compiledServer(context, mock.origin);
  const bootstrap = await (await fetch(`${origin}/api/companion/bootstrap`)).json();
  assert.deepEqual(bootstrap.speech, {
    remoteTTS: true, remoteStreamingASR: true, remoteBufferedASR: true, browserFallback: true,
  });
  assert.deepEqual(bootstrap.engines.realtime_multimodal, {
    readiness: 'ready', provider: 'openai', supportsVisionFrames: true, supportsProactive: true,
  });
  for (const asset of ['companion-realtime.js', 'companion-microphone.js']) {
    const response = await fetch(`${origin}/${asset}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type')!, /^text\/javascript/);
    await response.arrayBuffer();
  }

  const browser = await openPeer(context, `${origin.replace('http:', 'ws:')}/api/companion/realtime`);
  const aligned = await (await fetch(origin + '/api/companion/align', {
    method: 'POST', body: JSON.stringify({ mode: 'adhoc', inputKind: 'camera' }),
  })).json();
  browser.send({ ...start, alignment: aligned.alignment });
  const { upstream, url, authorization } = await mock.connection;
  assert.equal(url, '/v1/realtime?model=fixture-vision');
  assert.equal(authorization, 'Bearer fixture-key');
  const { session } = await upstream.next('session.update');
  assert.ok(session.instructions.includes(instructions));
  assert.deepEqual(session.audio.input.transcription, { model: 'gpt-4o-mini-transcribe' });
  assert.deepEqual(session.audio.input.turn_detection, { type: 'server_vad' });
  assert.deepEqual(session.audio.input.format, { type: 'audio/pcm', rate: 24000 });
  assert.deepEqual(session.tools.map((tool: { name: string }) => tool.name),
    ['report_attempt', 'report_hint_used', 'get_session_brief', 'lookup_graph_or_fts',
      'write_blackboard', 'show_practice_item', 'play_audio_clip', 'get_current_frame', 'record_observation', 'suggest_resume', 'stay_silent']);
  upstream.send({ type: 'session.updated' });
  assert.deepEqual(await browser.next('ready'), {
    type: 'ready', provider: 'openai', supportsVisionFrames: true, supportsProactive: true,
  });

  for (const imageDataUrl of ['data:image/jpeg;base64,Zmlyc3Q=', 'data:image/jpeg;base64,c2Vjb25k']) {
    browser.send({ type: 'audio', audio: pcm });
    assert.equal(Buffer.from((await upstream.next('input_audio_buffer.append')).audio, 'base64').length, 960);
    browser.send({ type: 'frame', imageDataUrl });
    assert.deepEqual((await upstream.next('conversation.item.create')).item.content, [{ type: 'input_image', image_url: imageDataUrl }]);
  }
  browser.send({ type: 'directive', directive: prepared });
  const { item } = await upstream.next('conversation.item.create');
  assert.equal(item.role, 'system');
  assert.ok(item.content[0].text.includes(JSON.stringify(prepared)));
  assert.match((await upstream.next('response.create')).response.instructions, /自然引出/);
  upstream.send({ type: 'response.output_audio.delta', delta: 'AQI=' });
  assert.deepEqual(await browser.next('audio'), { type: 'audio', audio: 'AQI=' });
  browser.send({ type: 'interrupt' });
  await upstream.next('response.cancel');
  await upstream.next('input_audio_buffer.clear');
  upstream.send({ type: 'response.done', response: { status: 'cancelled' } });

  browser.send({ type: 'text', text: 'What is on the left?' });
  assert.equal((await upstream.next('conversation.item.create')).item.content[0].text, 'What is on the left?');
  await upstream.next('response.create');
  upstream.send({ type: 'response.function_call_arguments.done', name: 'get_current_frame', call_id: 'frame', arguments: '{}' });
  const frame = JSON.parse((await upstream.next('conversation.item.create')).item.output);
  assert.equal(frame.available, true);
  assert.equal('imageDataUrl' in frame, false);
  assert.deepEqual((await upstream.next('conversation.item.create')).item.content, [
    { type: 'input_image', image_url: 'data:image/jpeg;base64,c2Vjb25k' },
  ]);
  const call = { name: 'report_attempt', call_id: 'tool-note', arguments: '{"questionId":"fixture-question","text":"Left"}' };
  upstream.send({ type: 'response.function_call_arguments.done', ...call });
  assert.deepEqual(await browser.next('tool_proposal'), {
    type: 'tool_proposal', name: call.name, payload: JSON.parse(call.arguments),
  });
  assert.deepEqual((await upstream.next('conversation.item.create')).item, {
    type: 'function_call_output', call_id: 'tool-note', output: '{"accepted":true}',
  });
  upstream.send({ type: 'response.done', response: { status: 'completed', output: [{ ...call, type: 'function_call' }] } });
  await upstream.next('response.create');
  upstream.send({ type: 'response.audio_transcript.done', transcript: 'Look at the left side.' });
  assert.deepEqual(await browser.next('transcript'), {
    type: 'transcript', role: 'tutor', text: 'Look at the left side.', final: true,
  });
  upstream.socket.close();
  assert.equal((await browser.next('error')).recoverable, true);
});

test('OpenAI realtime preserves the cache prefix and selects the transcription language', async context => {
  for (const [asrLanguage, language] of [['en-GB', 'en'], ['AUTO', undefined]] as const) {
    const mock = await upstreamMock(context);
    const browser = await listenProxy(context, {
      COMPANION_REALTIME_PROVIDER: 'openai', OPENAI_API_KEY: 'fixture-key',
      OPENAI_REALTIME_WS_URL: mock.origin.replace('http:', 'ws:'),
    });
    const staticPrefix = ' Start in English.\nUse a short scaffold.';
    const dynamicSuffix = 'Today’s focus is clothes.';
    browser.send({ ...start, staticPrefix, dynamicSuffix, asrLanguage });
    const { upstream } = await mock.connection;
    const { session } = await upstream.next('session.update');
    assert.ok(session.instructions.startsWith(`${staticPrefix}\n${dynamicSuffix}\n`));
    assert.deepEqual(session.audio.input.transcription, { model: 'gpt-4o-mini-transcribe', ...(language && { language }) });
    upstream.send({ type: 'session.updated' });
    await browser.next('ready');
    browser.send({ type: 'directive', directive: prepared });
    const { response } = await upstream.next('response.create');
    assert.ok(response.instructions.startsWith(`${session.instructions}\n`));
  }
});

test('Seeduplex keeps one persistent socket for multiple rounds, text and prepared questions', async context => {
  const mock = await upstreamMock(context);
  const browser = await listenProxy(context, {
    DOUBAO_REALTIME_API_KEY: 'fixture-doubao-key', DOUBAO_REALTIME_WS_URL: mock.origin.replace('http:', 'ws:'),
    OPENAI_API_KEY: 'fixture-non-realtime-key',
  });
  browser.send({ type: 'start', alignment });
  const { upstream } = await mock.connection;
  const { session } = await upstream.next('session.create');
  assert.match(session.instructions, /多留一点思考时间/);
  assert.equal(session.audio.input.format.rate, 16000);
  upstream.send({ type: 'session.created' });
  assert.deepEqual(await browser.next('ready'), {
    type: 'ready', provider: 'doubao', supportsVisionFrames: false, supportsProactive: false,
  });

  for (const round of ['第一轮', '第二轮']) {
    browser.send({ type: 'audio', audio: pcm });
    assert.equal((await upstream.next('input_audio_buffer.append')).audio, pcm);
    upstream.send({ type: 'conversation.item.input_audio_transcription.delta', delta: round });
    upstream.send({ type: 'conversation.item.input_audio_transcription.completed', text: round + '问题' });
    assert.deepEqual(await browser.next('transcript'), { type: 'transcript', role: 'learner', text: round, final: false });
    assert.deepEqual(await browser.next('transcript'), { type: 'transcript', role: 'learner', text: round + '问题', final: true });
    upstream.send({ type: 'response.output_audio.delta', delta: 'AQI=' });
    upstream.send({ type: 'response.output_text.delta', delta: round + '回答' });
    upstream.send({ type: 'response.output_text.done' });
    upstream.send({ type: 'response.done' });
    assert.deepEqual(await browser.next('audio'), { type: 'audio', audio: 'AQI=' });
    assert.equal((await browser.next('transcript')).final, false);
    assert.deepEqual(await browser.next('transcript'), { type: 'transcript', role: 'tutor', text: round + '回答', final: true });
  }

  browser.send({ type: 'directive', directive: prepared });
  assert.match((await upstream.next('conversation.item.create')).items[0].content[0].text, /fixture-question/);
  assert.match((await upstream.next('speech_text_buffer.commit')).text, /What do you notice/);
  browser.send({ type: 'interrupt' });
  await upstream.next('response.cancel');
  upstream.send({ type: 'response.canceled' });
  browser.send({ type: 'text', text: '加入一条文字。' });
  assert.equal((await upstream.next('conversation.item.create')).items[0].content[0].text, '加入一条文字。');
  browser.send({ type: 'end' });
  await upstream.next('session.close');
  upstream.send({ type: 'session.closed' });
});

test('no realtime configuration closes cleanly on start', async context => {
  assert.equal(companionRealtimeReadiness({ OPENAI_API_KEY: 'ordinary-key' }).readiness, 'coming_soon');
  const browser = await listenProxy(context, {});
  browser.send(start);
  const closed = once(browser.socket, 'close');
  assert.deepEqual(await browser.next('error'), {
    type: 'error', message: '未配置实时多模态模型，已保持常规伴学模式。', recoverable: true,
  });
  assert.equal((await closed)[0], 1000);
});
