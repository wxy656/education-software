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
import { mcpListTools } from '../plugins/edu-mcp-bridge.js';
import { createTutorServer } from '../src/server.js';

test('deep turns stream images and actions, isolate lesson context and support cancellation', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-deep-'));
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
    delete process.env.DEEP_TEST_KEY;
  });
  const auth = createMcpAuthorizer();
  const plane = createCompanionControlPlane({ getGraph: () => undefined, getStore: () => assert.fail() });
  const stages: string[] = [];
  const target = { learnerId: 'child', autonomyTier: 'guided_child' as const };
  for (const sessionId of ['book', 'second']) plane.registerSession({
    sessionId, learnerId: target.learnerId, mode: 'planned', title: 'Reading', briefSummary: '',
    allowedAudioClips: new Map(), allowedPracticeItems: new Map([['q', { itemId: 'q', prompt: 'Read', sourceAnchor: { quote: 'read' } }]]),
    interactionPolicy: { midVideoCheckpoints: [], micModeDuringPlayback: 'open', postWatchWrapUp: true,
      readingPatienceMs: 1800, allowStaySilent: true, prewarmPolicy: 'on_entry' },
  });
  plane.subscribeStage('book', event => stages.push(event.type));
  const token = (sessionId: string) => auth.issueToken({
    actor: { memberId: 'child', role: 'learner' }, target: { ...target, sessionId }, agentId: 'companion-deep',
  }).token;
  const mcp = await listen(createServer((req, res) =>
    handleCompanionMcpRequest(req, res, new URL(req.url!, 'http://localhost'), plane, auth,
      async request => await json(request) as Record<string, unknown>,
      (response, status, body) => response.writeHead(status).end(JSON.stringify(body)))));
  const requests: any[] = [];
  const waiting = Promise.withResolvers<void>();
  const model = await listen(createServer(async (req, res) => {
    const step = requests.push(await json(req));
    if (step === 7) return waiting.resolve();
    const name = step === 5 ? 'stay_silent' : ['show_practice_item', 'record_observation'][step - 1];
    const args = step === 5 ? { reason: '等孩子读完' } : step === 1 ? { itemId: 'q' }
      : { conceptId: 'custom:word', polarity: 'positive_signal', note: '读对了' };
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
  process.env.DEEP_TEST_KEY = 'mock';
  const runtime = createRuntimeAdapter(await createEduHarness(loadDshTutorConfig({
    DSH_DATA_DIR: dir, COMPANION_MCP_URL: mcp, OPENAI_BASE_URL: model + '/v1', LLM_API_KEY_ENV: 'DEEP_TEST_KEY',
  })));
  t.after(runtime.dispose);
  const url = await listen(createTutorServer(runtime));
  const post = (runId: string, sessionId = 'book', extra = {}) => fetch(url + '/v1/companion/turns', {
    method: 'POST', body: JSON.stringify({ runId, turnId: runId, sessionId, target, mcpToken: token(sessionId), text: runId, ...extra }),
  });
  const events = async (response: Response) => (await response.text()).trim().split('\n\n').map(line => JSON.parse(line.slice(6)));
  assert.equal((await post('bad', 'book', { target: { mcpURL: model } })).status, 400);
  assert.equal((await post('bad', 'book', { url: model })).status, 400);
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const first = await events(await post('unique-first', 'book', {
    imageDataUrls: [image], memoryBrief: '记忆摘要', systemExtra: '本节提示',
  }));
  assert.deepEqual(first.at(-1), { type: 'complete', runId: 'unique-first', turnId: 'unique-first', text: '完成',
    silent: false, sideEffects: ['show_practice_item', 'record_observation'] });
  assert.ok(first.some(event => event.type === 'delta' && event.text === '完成'));
  assert.deepEqual(stages, ['practice_item', 'observation_recorded']);
  assert.equal(plane.peekObservations('book').length, 1);
  const tools = await mcpListTools(mcp, token('book'));
  assert.ok(!tools.some(tool => tool.name === 'save_prewarm_brief'));
  const user = requests[0].messages.find((message: any) => message.role === 'user');
  assert.match(user.content.find((block: any) => block.type === 'image_url').image_url.url, /^data:image\/\w+;base64,.+/);
  assert.match(JSON.stringify(requests[0].messages), /本节提示.*记忆摘要/);
  await events(await post('followup'));
  assert.match(JSON.stringify(requests[3].messages), /unique-first/);
  const separate = await events(await post('separate', 'second'));
  assert.deepEqual(separate.find(event => event.type === 'silent'), { type: 'silent', reason: '等孩子读完' });
  assert.equal(separate.at(-1).silent, true);
  assert.doesNotMatch(JSON.stringify(requests[4].messages), /unique-first|followup/);
  const pending = await post('waiting');
  await waiting.promise;
  const started = Date.now();
  const cancel = await fetch(url + '/v1/runs/waiting/cancel', { method: 'POST' });
  assert.deepEqual(await cancel.json(), { cancelled: true });
  assert.equal((await events(pending)).at(-1).message, 'cancelled');
  assert.ok(Date.now() - started < 5000);
  for (const { tools } of requests) {
    assert.ok(!tools.some((tool: any) => tool.function.name === 'ask_user_question'));
  }
});
