import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import test from 'node:test';
import { plannerServer } from '../../../ai-tutor/tests/fixtures/planner-server.js';
import { createRuntimeAdapter } from '../dsh-adapter/runtime-adapter.js';
import { loadDshTutorConfig } from '../dsh-profile/config.js';
import { createEduHarness } from '../dsh-profile/harness.js';
import { createTutorServer } from '../src/server.js';

test('212 works: advisor suspends, resumes and previews without publishing', { timeout: 90000 }, async t => {
  const { get, post, state, origin } = await plannerServer(t);
  const series = await get('graph/series');
  const works = await Promise.all(series.map(({ seriesId }: { seriesId: string }) => get('graph/series/' + seriesId + '/progression')));
  assert.equal(works.flat().length, 212);
  const workId = 'pu1_u7';
  const atomId = (await get('graph/works/' + workId)).atoms[0].atomId;
  const before = await state();
  assert.equal(before.active, null);
  assert.deepEqual(before.snapshot.atomProgress, []);
  const dir = await mkdtemp(join(tmpdir(), 'dsh-advisor-'));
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
    delete process.env.ADVISOR_TEST_KEY;
  });
  const requests: string[] = [];
  const toolNames: string[][] = [];
  const model = await listen(createServer(async (req, res) => {
    const { messages, tools } = await json(req) as { messages: unknown[], tools: { function: { name: string } }[] };
    toolNames.push(tools.map(tool => tool.function.name));
    const history = JSON.stringify(messages);
    const step = requests.push(history);
    const calls = [
      ['get_unit_coverage_ledger', { workId }],
      ['ask_user_question', { questions: [{ id: 'focus', question: '这周重点是什么？', options: [{ label: '复习' }, { label: '预习' }] }] }],
      ['draft_policy_proposal', { kind: 'weekly_override', patch: { notes: '复习' } }],
      ['draft_external_progress_proposal', { workId, atomIds: [atomId] }],
      ['preview_stage_plan', {}],
    ];
    const [name, args] = calls[step - 1] ?? [];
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
  process.env.ADVISOR_TEST_KEY = 'mock';
  const runtime = createRuntimeAdapter(await createEduHarness(loadDshTutorConfig({
    DSH_DATA_DIR: dir, PLANNER_MCP_URL: origin + '/api/planner/mcp', OPENAI_BASE_URL: model + '/v1', LLM_API_KEY_ENV: 'ADVISOR_TEST_KEY',
  })));
  t.after(runtime.dispose);
  const url = await listen(createTutorServer(runtime));
  const { token, caller } = await (await post('planner/mcp/token', { role: 'guardian' })).json();
  const chat = (runId: string, extra: object) => fetch(url + '/v1/advisor/chat', {
    method: 'POST', body: JSON.stringify({ runId, conversationId: 'one', target: caller.target, actor: caller.actor, mcpToken: token, ...extra }),
  });
  const events = async (response: Response) => {
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type')!, /text\/event-stream/);
    return (await response.text()).trim().split('\n\n').map(line => JSON.parse(line.slice(6)));
  };
  assert.equal((await chat('bad', { text: 'x', mcpURL: model })).status, 400);
  assert.equal((await chat('bad', { text: 'x', target: { ...caller.target, url: model } })).status, 400);
  assert.equal((await chat('bad', {})).status, 400);
  const first = await events(await chat('a', { text: '第七单元如何安排？' }));
  assert.equal(first[0].type, 'meta');
  assert.equal(first.at(-1).status, 'waiting_clarification', JSON.stringify(first));
  assert.ok(first.some(e => e.name === 'get_unit_coverage_ledger'));
  assert.match(requests[1], /pu1_u7/);
  const question = first.find(e => e.type === 'clarification');
  assert.equal(question.questions[0].id, 'focus');
  assert.equal(first.at(-1).requestId, question.requestId);
  const second = await events(await chat('b', { clarificationResponse: {
    requestId: question.requestId, answers: [{ id: 'focus', selected: ['复习'] }],
  } }));
  assert.equal(second.at(-1).status, 'completed', JSON.stringify(second));
  assert.match(requests[2], /第七单元如何安排/);
  assert.match(requests[2], /复习/);
  const proposals = second.filter(e => e.type === 'proposal');
  assert.deepEqual(proposals.map(e => e.tool), ['draft_policy_proposal', 'draft_external_progress_proposal', 'preview_stage_plan']);
  const { draftId } = second.at(-1);
  assert.ok(draftId && proposals.every(e => e.draftId === draftId));
  const record = await get('planner/drafts/' + draftId);
  assert.equal(record.externalCompletions[0].atomId, atomId);
  assert.equal(record.preview.validation.valid, true);
  for (const name of ['ask_user_question', 'list_material_playlists', 'draft_playlist_changes', 'preview_playlist_changes']) {
    assert.ok(toolNames.every(names => names.includes(name)), name);
  }
  assert.doesNotMatch(requests[0], /draftId/);
  assert.deepEqual(await state(), before);
});
