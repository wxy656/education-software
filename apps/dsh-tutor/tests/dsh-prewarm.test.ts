import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import test from 'node:test';
import { createCompanionControlPlane } from '../../../ai-tutor/dist/mvp/companion-control-plane.js';
import { handleCompanionMcpRequest } from '../../../ai-tutor/dist/mvp/companion-mcp.js';
import { createMcpAuthorizer } from '../../../ai-tutor/dist/mvp/mcp-authorizer.js';
import { createRuntimeAdapter } from '../dsh-adapter/runtime-adapter.js';
import { loadDshTutorConfig } from '../dsh-profile/config.js';
import { createEduHarness } from '../dsh-profile/harness.js';
import { createTutorServer } from '../src/server.js';

test('prewarm streams estimates and saves only the current version over bearer MCP', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-prewarm-'));
  const servers: Server[] = [];
  async function listen(server: Server) {
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  }
  t.after(async () => {
    await Promise.all(servers.map(server => server[Symbol.asyncDispose]()));
    await rm(dir, { recursive: true, force: true });
    delete process.env.PREWARM_TEST_KEY;
  });
  const auth = createMcpAuthorizer();
  const plane = createCompanionControlPlane({ getGraph: () => undefined, getStore: () => assert.fail() });
  const sessionId = 'book';
  const target = { learnerId: 'child', autonomyTier: 'guided_child' as const };
  const session = plane.registerSession({
    sessionId, learnerId: target.learnerId, mode: 'planned', title: 'Reading', briefSummary: '',
    allowedAudioClips: new Map(), allowedPracticeItems: new Map(),
    interactionPolicy: { midVideoCheckpoints: [], micModeDuringPlayback: 'open', postWatchWrapUp: true,
      readingPatienceMs: 1800, allowStaySilent: true, prewarmPolicy: 'on_entry' },
  });
  const mcpToken = auth.issueToken({
    actor: { memberId: 'child', role: 'learner' }, target: { ...target, sessionId }, agentId: 'companion-prewarm',
  }).token;
  const calls: string[] = [];
  const mcp = await listen(createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + mcpToken);
    return handleCompanionMcpRequest(req, res, new URL(req.url!, 'http://localhost'), plane, auth, async request => {
      const body = await json(request) as any;
      if (body.method === 'tools/call') calls.push(body.params.name);
      return body;
    }, (response, status, body) => response.writeHead(status).end(JSON.stringify(body)));
  }));
  const toolNames: string[] = [];
  let step = 0;
  const model = await listen(createServer(async (req, res) => {
    const { tools } = await json(req) as { tools: { function: { name: string } }[] };
    toolNames.push(...tools.map(tool => tool.function.name));
    const index = step++ % 3;
    const name = ['get_session_brief', 'save_prewarm_brief'][index];
    const args = index === 1 ? { openingLine: step === 2 ? '读封面' : '旧教案', sessionVersion: step === 2 ? 1 : 2 } : {};
    const delta = name ? { tool_calls: [{ index: 0, id: 'call_' + step, type: 'function',
      function: { name, arguments: JSON.stringify(args) } }] } : { content: '完成' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const choice of [{ delta: { role: 'assistant', ...delta }, finish_reason: null },
      { delta: {}, finish_reason: name ? 'tool_calls' : 'stop' }]) {
      res.write('data: ' + JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', model: 'gpt-4o-mini',
        created: 1, choices: [{ index: 0, ...choice }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  }));
  process.env.PREWARM_TEST_KEY = 'mock';
  const runtime = createRuntimeAdapter(await createEduHarness(loadDshTutorConfig({
    DSH_DATA_DIR: dir, COMPANION_MCP_URL: mcp, OPENAI_BASE_URL: model + '/v1', LLM_API_KEY_ENV: 'PREWARM_TEST_KEY',
  })));
  t.after(runtime.dispose);
  const url = await listen(createTutorServer(runtime));
  const post = (runId: string, extra = {}) => fetch(url + '/v1/prewarm', {
    method: 'POST', body: JSON.stringify({ runId, sessionId, sessionVersion: 1, target, mcpToken, ...extra }),
  });
  assert.equal((await post('bad', { mcpUrl: model })).status, 400);
  const response = await post('first');
  assert.match(response.headers.get('content-type')!, /text\/event-stream/);
  const stream = await response.text();
  assert.match(stream, /event: done/);
  const events = stream.split('\n\n').filter(e => e.startsWith('event: progress')).map(e => JSON.parse(e.split('data: ')[1]));
  assert.deepEqual(events.map(e => [e.stage, e.percent, e.etaSec]),
    [['reading_context', 15, 12], ['analyzing', 45, 8], ['drafting', 75, 4], ['ready', 100, 0]]);
  assert.deepEqual(calls, ['get_session_brief', 'save_prewarm_brief']);
  const original = session.prewarmedBrief;
  assert.equal(original?.openingLine, '读封面');
  session.sessionVersion++;
  await (await post('stale')).text();
  assert.deepEqual(calls.slice(2), calls.slice(0, 2));
  assert.equal(session.prewarmedBrief, original);
  assert.ok(!toolNames.includes('ask_user_question'));
});
