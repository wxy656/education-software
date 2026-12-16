import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { validateContract, type LearnerLedgerResponse } from '@education-software/contracts';
import { writeUnitGraph } from '../fixtures/graph-fixture.js';

const publicModule = (name: string) => pathToFileURL(path.resolve('mvp/public', name)).href;
const { createLiveASRController } = await import(publicModule('live-asr.js'));
const { createRealtimeCompanionEngine } = await import(publicModule('companion-realtime.js'));
const { buildQuickLogPayload, suggestUnitKey } = await import(publicModule('quick-log.js'));
const { buildCompanionAnchorUrl, formatAnchorLabel } = await import(publicModule('knowledge-ui.js'));

test('W3 pages, navigation and capture payloads work through the MVP HTTP routes', { timeout: 30000 }, async context => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tutor-w3-ui-'));
  const graphPath = path.join(directory, 'knowledge-graph.sqlite');
  writeUnitGraph(graphPath, [
    { unitKey: 'en.book.raz_f.book_12', subjectId: 'english', unitType: 'book_progress', displayText: 'Book 12',
      tier: 'tier3_exposure', expectedSkills: ['reading_fluency'], knownTraps: [] },
    { unitKey: 'en.phonics.sh', subjectId: 'english', unitType: 'phonics', displayText: 'sh',
      tier: 'tier1_productive', expectedSkills: ['decoding'], knownTraps: [] },
  ]);
  const server = spawn(process.execPath, ['dist/mvp/server.js'], {
    env: {
      ...process.env, PORT: '0', OPENAI_API_KEY: '', COURSE_LIBRARY_MODE: 'mock',
      KNOWLEDGE_GRAPH_DB_PATH: graphPath,
      LEARNER_DB_PATH: path.join(directory, 'learner.sqlite'), COURSE_LIBRARY_ROOT: directory,
      COURSE_LIBRARY_OUTPUT: path.join(directory, 'output'), COURSE_LIBRARY_DB: path.join(directory, 'library.sqlite'),
      COURSE_INDEX_FILE: path.join(directory, 'index.json'),
    },
  });
  const closed = once(server, 'close');
  context.after(async () => {
    server.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  });
  let stdout = '';
  let stderr = '';
  let origin: string | undefined;
  server.stderr.on('data', chunk => { stderr += chunk; });
  for await (const [chunk] of on(server.stdout, 'data', { close: ['end'], signal: context.signal })) {
    stdout += chunk;
    origin = stdout.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (origin) break;
  }
  assert.ok(origin, `MVP failed to start: ${stderr}`);
  const request = (route: string, init?: RequestInit) =>
    fetch(origin + route, { signal: AbortSignal.timeout(4000), ...init });

  const redirects = [
    ['home', 'v02'], ['companion', 'v07'], ['live', 'v07?mode=live'], ['classroom', 'v04'],
    ['parent', 'v08'], ['quick-log', 'v02'], ['ledger', 'v09'], ['library', 'v08'],
  ].flatMap(([page, view]) => [['/' + page, view], ['/' + page + '.html', view]]);
  redirects.push(['/index.html', 'v04'], ['/parent?tab=log', 'v02?tab=log'],
    ['/parent.html?tab=progress', 'v09?tab=progress'], ['/live?mode=free_ask', 'v07?mode=free_ask'],
    ['/live.html?workId=a', 'v07?workId=a&mode=live'], ['/companion?workId=a%2Fb&atomId=b', 'v07?workId=a%2Fb&atomId=b']);
  for (const [route, view] of redirects) {
    const redirect = await request(route, { redirect: 'manual' });
    assert.equal(redirect.status, 302, route);
    assert.equal(redirect.headers.get('location'), '/#' + view, route);
    const page = await request(route);
    assert.equal(page.status, 200, route);
    assert.match(page.headers.get('content-type') ?? '', /^text\/html/);
    assert.match(await page.text(), /id="app"/);
  }
  const shell = [/id="app"/, /\/v2\/app.js/, /\/v2\/styles.css/, /V3\.1/];
  const routes = [
    ['/', 'text/html', shell], ['/v2', 'text/html', shell], ['/v2/', 'text/html', shell],
    ['/legacy/companion.html', 'text/html', [/id="tutorProfileSelect"/, /id="languagePolicySelect"/, /id="lessonFocus"/], ['/', '/companion.html', '/practice/', '/parent', '/classroom', '/library.html']],
    ['/v2/thumbs/series-pu1.webp', 'image/webp'],
    ['/workspace-ui.css', 'text/css'],
    ['/workspace-labels.js', 'text/javascript'],
    ['/quick-log.js', 'text/javascript'],
  ] as const;
  await Promise.all(routes.map(async ([route, type, hooks = [], links = []]) => {
    const response = await request(route);
    assert.equal(response.status, 200, route);
    assert.ok(response.headers.get('content-type')?.startsWith(type), route);
    const body = await response.text();
    for (const hook of hooks) assert.match(body, hook, route);
    if (route === '/v2/thumbs/series-pu1.webp') assert.equal(response.headers.get('cache-control'), 'public, max-age=86400');
    if (route === '/') assert.doesNotMatch(body, /本周 7 天一览/);
    if (type === 'text/html') assert.doesNotMatch(body, /name="(?:unitKey|curriculumId|trapId)"/, route);
    for (const href of links) assert.ok(body.includes(`href="${href}"`), `${route}: ${href}`);
  }));

  assert.equal(suggestUnitKey('chunk', ' Put on! '), 'custom:put_on');
  assert.equal(suggestUnitKey('book', 'Book 12', 'RAZ-F'), 'en.book.raz_f.book_12');
  const anchor = { assetId: 'video&1', localRelPath: 'clips/put on.mp4', startMs: 0, endMs: 61000 };
  const payloads = [
    buildQuickLogPayload('book', new Map([
      ['unitKey', 'en.book.raz_f.book_12'], ['displayText', 'Book 12'], ['polarity', 'positive_signal'],
      ['curriculumId', 'power_up_l1'], ['note', 'Read fluently'],
    ])),
    { ...buildQuickLogPayload('chunk', new Map([
      ['unitKey', 'custom:put_on'], ['displayText', 'Put on'], ['skillDimension', 'oral_production'],
      ['polarity', 'hesitation_or_hint'], ['meaningBrief', '  '], ['sourceNote', 'Episode 2'], ['note', 'Needed a cue'],
    ])), anchor },
    buildQuickLogPayload('paper', new Map([
      ['unitKey', 'en.phonics.sh'], ['skillDimension', 'decoding'], ['polarity', 'confirmed_gap'],
      ['displayText', ''], ['unitId', ' '], ['curriculumId', ''], ['trapId', ' '], ['note', 'Page 4, question 2'],
    ])),
  ];
  assert.ok(!Object.hasOwn(payloads[1], 'meaningBrief'));
  for (const key of ['displayText', 'unitId', 'curriculumId', 'trapId']) assert.ok(!Object.hasOwn(payloads[2], key));

  for (const payload of payloads) {
    const response = await request('/api/observations/quick-log', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    const data = await response.json();
    assert.equal(response.status, 201, JSON.stringify(data));
    assert.ok(validateContract('quickLogObservationResponse', data).ok);
  }
  const response = await request('/api/learner/ledger?subjectId=english');
  assert.equal(response.status, 200);
  const ledger = await response.json() as LearnerLedgerResponse;
  assert.ok(validateContract('learnerLedgerResponse', ledger).ok);
  assert.deepEqual(new Set(ledger.observations.map(item => item.channel)),
    new Set(['external_app_log', 'companion_voice', 'paper_homework']));
  assert.equal(ledger.knowledgeUnits.find(unit => unit.unitKey === payloads[0].unitKey)?.tier, 'tier3_exposure');
  assert.equal(ledger.misconceptions[0]?.unitKey, 'en.phonics.sh');

  const saved = ledger.observations.find(item => item.channel === 'companion_voice');
  assert.match(saved?.note ?? '', /Episode 2/);
  assert.deepEqual(saved?.anchor, anchor);
  assert.equal(formatAnchorLabel(saved?.anchor), '视频课片段 · 00:00–01:01');
  assert.equal(formatAnchorLabel({ assetId: 'guide', printedPage: '12' }), '学习资料 · 第 12 页');
  const jump = new URL(buildCompanionAnchorUrl(saved?.anchor), origin);
  assert.equal(jump.pathname, '/companion.html');
  assert.deepEqual(Object.fromEntries(jump.searchParams), {
    startMs: '0', endMs: '61000', assetId: 'video&1', sourcePath: 'clips/put on.mp4',
  });
  assert.equal((await request(jump.pathname + jump.search)).status, 200);
});

test('buffered ASR adds language headers only when configured', async () => {
  class Recorder {
    state = 'inactive';
    mimeType = 'audio/webm';
    ondataavailable?: (event: { data: Blob }) => void;
    onstop?: () => void;
    start() { this.state = 'recording'; }
    stop() {
      this.ondataavailable?.({ data: new Blob(['fixture audio']) });
      this.state = 'inactive';
      this.onstop?.();
    }
  }

  for (const options of [{}, { asrLanguage: 'en-GB', languagePolicyId: 'fixture-policy' }]) {
    const elements = Object.fromEntries([
      'voice', 'cancelRecording', 'review', 'status', 'candidate', 'reasons', 'actions',
      'confirm', 'retry', 'discard', 'question',
    ].map(name => [name, { classList: { toggle() {} }, focus() {} }]));
    let request: { route: string; headers: Headers } | undefined;
    const controller = createLiveASRController({
      player: { volume: () => 1 }, elements, remoteAvailable: true, MediaRecorderType: Recorder,
      randomUUID: () => 'fixture',
      navigatorRef: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
      async fetchImpl(route: string, { headers }: { headers: HeadersInit }) {
        request = { route, headers: new Headers(headers) };
        return Response.json({ text: 'New boots' });
      },
      ...options,
    });
    await controller.start();
    controller.stop();
    assert.ok(request);
    const { route, headers } = request;
    assert.equal(route, '/api/transcribe');
    assert.equal(headers.get('content-type'), 'audio/webm');
    assert.equal(headers.get('x-live-asr-session-id'), 'live-fixture');
    assert.equal(headers.get('x-asr-language'), options.asrLanguage ?? null);
    assert.equal(headers.get('x-language-policy-id'), options.languagePolicyId ?? null);
    controller.cancel();
  }
});

test('realtime start sends optional prompt fragments and ASR language', async () => {
  for (const extras of [undefined, { staticPrefix: 'Stable rules', dynamicSuffix: 'Lesson context', asrLanguage: 'auto' }]) {
    const messages: unknown[] = [];
    class Socket extends EventTarget {
      static OPEN = 1;
      static CLOSING = 2;
      readyState = Socket.OPEN;
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }
      send(message: string) {
        const data = JSON.parse(message);
        messages.push(data);
        if (data.type === 'start') {
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'ready' }) }));
        }
      }
      close() { this.readyState = Socket.CLOSING; }
    }
    class AudioContext {
      audioWorklet = { async addModule() {} };
      async resume() {}
      async close() {}
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    }
    class Worklet {
      port = {};
      disconnect() {}
    }
    const engine = createRealtimeCompanionEngine({
      wsUrl: 'ws://fixture.test', source: {}, WebSocketType: Socket, AudioContextType: AudioContext,
      AudioWorkletNodeType: Worklet, getMicrophoneStream: async () => ({ getAudioTracks: () => [], getTracks: () => [] }),
    });
    const alignment = { proactiveSpeaking: 'gentle' };
    try {
      if (extras) await engine.start(alignment, 'Instructions', extras);
      else await engine.start(alignment, 'Instructions');
      assert.deepEqual(messages[0], {
        type: 'start', alignment, instructions: 'Instructions', proactiveSpeaking: 'gentle', ...extras,
      });
    } finally {
      engine.disconnect();
    }
  }
});
