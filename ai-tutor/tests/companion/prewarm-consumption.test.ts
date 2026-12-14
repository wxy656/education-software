import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { json } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { createCompanionControlPlane } from '../../mvp/companion-control-plane.js';
import { createCompanionRealtimeProxy } from '../../mvp/companion-realtime-proxy.js';
import { explainLiveScene } from '../../mvp/live-companion.js';

const sessionId = 'reading';
function fixture() {
  const plane = createCompanionControlPlane({ getGraph: () => undefined, getStore: () => assert.fail() });
  const session = plane.registerSession({
    sessionId, learnerId: 'child', mode: 'planned', title: 'Reading', briefSummary: '',
    allowedAudioClips: new Map(), allowedPracticeItems: new Map(),
    interactionPolicy: { midVideoCheckpoints: [], micModeDuringPlayback: 'open', postWatchWrapUp: true,
      readingPatienceMs: 1800, allowStaySilent: true, prewarmPolicy: 'on_entry' },
  });
  return { plane, session };
}

test('stale progress and briefs cannot replace the lesson used for a quick answer', async () => {
  const { plane, session } = fixture();
  assert.equal(session.sessionVersion, 1);
  session.sessionVersion++;
  const events: string[] = [];
  plane.subscribeStage(sessionId, event => events.push(event.type));
  await plane.callTool(sessionId, 'save_prewarm_brief', { openingLine: '看看封面' });
  assert.equal(session.prewarmedBrief?.sessionVersion, 2);
  assert.deepEqual(await plane.callTool(sessionId, 'save_prewarm_brief', { sessionVersion: 1, openingLine: '旧' }),
    { ignored: true, stale: true, currentVersion: 2 });
  plane.emitPrewarmProgress(sessionId, { runId: 'old', stage: 'failed', sessionVersion: 1, percent: 0, label: '' });
  assert.deepEqual(events, ['prewarm_progress', 'prewarm_ready']);
  assert.equal(session.prewarmState?.percent, 100);
  let system = '';
  await explainLiveScene({ sessionId, mode: 'camera', question: '怎么读？' }, {
    controlPlane: plane, apiKey: 'mock', model: 'mock', baseUrl: 'http://localhost',
    fetchImpl: async (_, init) => {
      system = JSON.parse(String(init!.body)).messages[0].content;
      return Response.json({ choices: [{ message: { content: '好' } }] });
    },
  });
  assert.match(system, /预热教案[\s\S]*开场：看看封面/);
});

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

test('Realtime sends initial and refreshed lesson instructions once', { timeout: 8000 }, async t => {
  const { plane, session } = fixture();
  await plane.callTool(sessionId, 'save_prewarm_brief', { summary: '第一版' });
  const mock = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(mock, 'listening');
  const proxy = createCompanionRealtimeProxy({
    OPENAI_API_KEY: 'mock', OPENAI_REALTIME_MODEL: 'mock',
    OPENAI_REALTIME_WS_URL: 'ws://127.0.0.1:' + (mock.address() as AddressInfo).port,
  }, { controlPlane: plane });
  const server = createServer();
  server.on('upgrade', (req, socket, head) => proxy.handleUpgrade(req, socket, head, ws => proxy.emit('connection', ws, req)));
  const client = new WebSocket((await listen(t, server)).replace('http:', 'ws:') + '/api/companion/realtime');
  t.after(() => {
    client.terminate();
    mock.clients.forEach(ws => ws.terminate());
    mock.close();
    proxy.close();
  });
  await once(client, 'open');
  const connection = once(mock, 'connection');
  client.send(JSON.stringify({ type: 'start', alignment: { sessionId, learnerBrief: {} }, instructions: '开始' }));
  const [upstream] = await connection;
  const messages = on(upstream, 'message');
  async function update() {
    const message = JSON.parse(String((await messages.next()).value[0]));
    assert.equal(message.type, 'session.update');
    return message.session.instructions;
  }
  assert.match(await update(), /第一版/);
  await plane.callTool(sessionId, 'save_prewarm_brief', { summary: '第二版' });
  const refreshed = await update();
  assert.match(refreshed, /第二版/);
  assert.doesNotMatch(refreshed, /第一版/);
  assert.equal(refreshed.split('预热教案').length, 2);
  client.close();
  await once(client, 'close');
  assert.equal(session.stageSubscribers.size, 0);
});

test('stage routes progress and launches prioritized questions and clips', async t => {
  const { createCompanionStageController, showPostWatchBanner } = await import(new URL('../../mvp/public/companion-stage.js', import.meta.url).href);
  const progress = { stage: 'analyzing', percent: 45 };
  let received;
  createCompanionStageController({ elements: {}, onPrewarmProgress: (value: unknown) => { received = value; } })
    .handleEvent({ type: 'prewarm_progress', progress });
  assert.equal(received, progress);
  class Element extends EventTarget {
    children: any[] = [];
    append(...nodes: unknown[]) { this.children.push(...nodes); }
    replaceChildren(...nodes: unknown[]) { this.children = nodes; }
  }
  Object.assign(globalThis, { document: { createElement: () => new Element() } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'document'); });
  const banner = new Element();
  const calls: object[] = [];
  showPostWatchBanner(banner, {
    postVideoCheckItemIds: ['a', 'b'], postWatchClipIds: ['x', 'y'],
    prewarmedBrief: { openingLine: '听一听', prioritizedCheckItemIds: ['b', 'a'], prioritizedClipAtomIds: ['y', 'x'] },
  }, (_: string, args: object) => calls.push(args));
  assert.equal(banner.children[0].children[0], '听一听');
  for (const button of banner.children.slice(1)) button.dispatchEvent(new Event('click'));
  assert.deepEqual(calls, [{ itemId: 'b' }, { itemId: 'a' }, { atomId: 'y' }, { atomId: 'x' }]);
});

async function route(t: TestContext, url = '') {
  const dir = await mkdtemp(join(tmpdir(), 'prewarm-'));
  const child = spawn(process.execPath, ['dist/mvp/server.js'], { env: {
    ...process.env, DSH_TUTOR_URL: url, HOST: '127.0.0.1', PORT: '0', HTTPS_CERT_FILE: '', HTTPS_KEY_FILE: '',
    COURSE_LIBRARY_ROOT: dir, COURSE_LIBRARY_OUTPUT: join(dir, 'output'), COURSE_INDEX_FILE: join(dir, 'index.json'),
    COURSE_LIBRARY_DB: join(dir, 'library.sqlite'), LEARNER_DB_PATH: join(dir, 'learner.sqlite'),
  } });
  const stopped = once(child, 'close');
  t.after(async () => {
    child.kill();
    await stopped;
    await rm(dir, { recursive: true, force: true });
  });
  for await (const line of createInterface({ input: child.stdout })) {
    const origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (!origin) continue;
    const api = origin + '/api/companion';
    const response = await fetch(api + '/align', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'adhoc', inputKind: 'camera' }) });
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    return api + '/sessions/' + data.alignment.sessionId + '/prewarm';
  }
  assert.fail('server failed to start');
}

test('prewarm is unavailable without DSH', async t => {
  const url = await route(t);
  assert.equal((await (await fetch(url)).json()).status, 'idle');
  assert.deepEqual(await (await fetch(url, { method: 'POST' })).json(), { status: 'unavailable' });
});

test('concurrent requests share one DSH stream and forward progress', { timeout: 15000 }, async t => {
  let runs = 0;
  let advance: () => void;
  const mock = await listen(t, createServer(async (req, res) => {
    assert.equal(req.url, '/v1/prewarm');
    runs++;
    const { runId, sessionVersion, mcpToken } = await json(req) as Record<string, string>;
    assert.ok(mcpToken);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.flushHeaders();
    advance = () => res.write('event: progress\ndata: ' + JSON.stringify({
      runId, sessionVersion, stage: 'analyzing', percent: 45, label: '分析',
    }) + '\n\n');
  }));
  const url = await route(t, mock);
  const abort = new AbortController();
  t.after(() => abort.abort());
  const stream = await fetch(url.replace(/prewarm$/, 'events'), { signal: abort.signal });
  const results = await Promise.all([1, 2].map(async () => {
    const response = await fetch(url, { method: 'POST' });
    assert.equal(response.status, 202);
    return response.json();
  }));
  assert.deepEqual(results.map(r => r.status).sort(), ['running', 'started']);
  assert.equal(results[0].runId, results[1].runId);
  assert.equal(runs, 1);
  advance!();
  const reader = stream.body!.getReader();
  let output = '';
  while (!output.includes('analyzing')) output += new TextDecoder().decode((await reader.read()).value);
  assert.equal((await (await fetch(url)).json()).progress.percent, 45);
});
