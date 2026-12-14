import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { json } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { buildCrossLessonMemoryBrief } from '../../mvp/companion-history.js';

test('memory includes five approaches and three recent lessons for the same learner and subject', () => {
  const row = { learnerId: 'a', subjectId: 'english', summaryForParent: '英语', discussedTopics: ['cat'] };
  const brief = buildCrossLessonMemoryBrief({
    learnerId: 'a', subjectId: 'english', effectiveApproaches: ['1', '2', '3', '4', '5', '6'],
    records: [
      { ...row, subjectId: 'math', summaryForParent: '数学' },
      { ...row, learnerId: 'b', discussedTopics: ['other'] },
      { ...row, subjectId: undefined, summaryForParent: '旧记录' },
      row, row, row, { ...row, summaryForParent: '第四课' },
    ],
  });
  assert.equal(brief.match(/英语.*cat/g)?.length, 3);
  assert.match(brief, /5/);
  assert.doesNotMatch(brief, /数学|other|旧记录|第四课|6/);
});

async function turn(t: TestContext, dsh: string, model = '') {
  const dir = await mkdtemp(join(tmpdir(), 'deep-turns-'));
  const child = spawn(process.execPath, ['dist/mvp/server.js'], { env: {
    ...process.env, PORT: '0', HOST: '127.0.0.1', HTTPS_CERT_FILE: '', HTTPS_KEY_FILE: '',
    DSH_TUTOR_URL: dsh, OPENAI_BASE_URL: model, OPENAI_API_KEY: model ? 'test' : '',
    LEARNER_DB_PATH: join(dir, 'learner.sqlite'), KNOWLEDGE_GRAPH_DB_PATH: '', COURSE_LIBRARY_ROOT: dir,
    COURSE_INDEX_FILE: join(dir, 'index.json'), COURSE_LIBRARY_DB: join(dir, 'library.sqlite'),
    COURSE_LIBRARY_OUTPUT: join(dir, 'output'), PRACTICE_BANKS_DIR: join(dir, 'banks'),
  } });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
    await rm(dir, { recursive: true, force: true });
  });
  let logs = '';
  child.stderr.on('data', chunk => { logs += chunk; });
  for await (const line of createInterface({ input: child.stdout })) {
    const origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (!origin) continue;
    const post = (path: string, body: object) => fetch(origin + '/api/companion/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const aligned = await post('align', { mode: 'adhoc', inputKind: 'camera' });
    const result = await aligned.json();
    assert.equal(aligned.status, 200, JSON.stringify(result));
    return post('turns', { sessionId: result.alignment.sessionId, turnId: 'one', mode: 'camera', text: '请讲解' });
  }
  assert.fail(logs);
}

for (const url of ['', 'http://127.0.0.1:1']) {
  test('live JSON when DSH is ' + (url ? 'unreachable' : 'unconfigured'), async t => {
    const response = await turn(t, url);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.mode, 'demo');
    assert.ok(body.reply);
    if (url) assert.equal(body.fallback, true);
  });
}

test('after a stage action the timeout fallback exposes only read-only tools', async t => {
  const actions = ['show_practice_item', 'play_audio_clip', 'write_blackboard', 'record_observation'];
  let tools: string[] = [];
  const server = createServer(async (req, res) => {
    const body = await json(req) as any;
    if (req.url === '/v1/companion/turns') {
      assert.equal(body.text, '请讲解');
      assert.ok(body.mcpToken);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"type":"tool","name":"show_practice_item","sideEffect":true}\n\n');
      return res.end('data: {"type":"error","message":"timeout","sideEffects":["show_practice_item"]}\n\n');
    }
    assert.equal(req.url, '/chat/completions');
    tools = body.tools.map((tool: any) => tool.function.name);
    res.end(JSON.stringify({ choices: [{ message: { content: '继续看题' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server[Symbol.asyncDispose]());
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const response = await turn(t, url, url);
  assert.equal(response.status, 200);
  const events = (await response.text()).trim().split('\n\n').map(line => JSON.parse(line.slice(6)));
  assert.deepEqual(events.map(event => event.type), ['meta', 'tool', 'complete']);
  assert.equal(events[2].fallback, true);
  assert.equal(events[2].reply, '继续看题');
  assert.deepEqual(events[2].sideEffects, ['show_practice_item']);
  assert.ok(tools.includes('get_session_brief'));
  assert.deepEqual(tools.filter(name => actions.includes(name)), []);
});

test('cancelling a deep run also stops an in-flight live fallback', { timeout: 20000 }, async t => {
  let runId: string;
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/companion/turns') {
      runId = (await json(req) as { runId: string }).runId;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end('data: {"type":"error","message":"timeout","sideEffects":[]}\n\n');
    }
    if (req.url === '/chat/completions') {
      await json(req);
      res.once('close', () => server.emit('fallbackStopped'));
      return server.emit('fallbackStarted', runId);
    }
    assert.equal(req.url, '/v1/runs/' + runId + '/cancel');
    res.end('{"cancelled":false}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server[Symbol.asyncDispose]());
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const started = once(server, 'fallbackStarted');
  const stopped = once(server, 'fallbackStopped');
  const response = await turn(t, url, url);
  const [id] = await started;
  await fetch(new URL('/api/dsh/runs/' + id + '/cancel', response.url), { method: 'POST' });
  await stopped;
  const events = await response.text();
  assert.match(events, /"message":"cancelled"/);
  assert.doesNotMatch(events, /"type":"complete"/);
});
