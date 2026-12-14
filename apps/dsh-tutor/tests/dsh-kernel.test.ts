import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { json } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { SessionId } from '@deepseek-ai/dsh-session';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { createCompanionControlPlane } from '../../../ai-tutor/dist/mvp/companion-control-plane.js';
import { handleCompanionMcpRequest } from '../../../ai-tutor/dist/mvp/companion-mcp.js';
import { createMcpAuthorizer } from '../../../ai-tutor/dist/mvp/mcp-authorizer.js';
import { loadDshTutorConfig } from '../dsh-profile/config.js';
import { createEduHarness } from '../dsh-profile/harness.js';
import { createRuntimeAdapter } from '../dsh-adapter/runtime-adapter.js';
import { loadSkills } from '../plugins/edu-skills.js';
import { mcpInitialize, mcpListTools, mcpCallTool, McpHttpError } from '../plugins/edu-mcp-bridge.js';
import { createTutorServer } from '../src/server.js';

async function temporaryConfig(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-tutor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return loadDshTutorConfig({ DSH_DATA_DIR: dir });
}

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server[Symbol.asyncDispose]());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return 'http://127.0.0.1:' + address.port;
}

test('concurrent JSONL histories survive restart and are searchable in SQLite', async t => {
  const config = await temporaryConfig(t);
  const ids = [SessionId('companion:a'), SessionId('prewarm:b')];
  const first = await createEduHarness(config);
  const histories = await Promise.all(ids.map(async sessionId => {
    const handle = await first.ctx.agents.create({ sessionId, meta: { cwd: config.dataDir } });
    const { session } = handle.agent;
    for (const n of [1, 2]) {
      session.append('user/message', createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: sessionId + n }],
      }), { surfaceOp: 'append' });
      await first.ctx.sessions.flush(session);
    }
    const events = session.snapshotEvents();
    await handle.dispose();
    return events;
  }));
  await first.dispose();
  const db = new DatabaseSync(config.sqlitePath, { readOnly: true });
  assert.equal(db.prepare('PRAGMA journal_mode').get()!.journal_mode, 'wal');
  db.close();
  const second = await createEduHarness(config);
  t.after(second.dispose);
  for (const [i, id] of ids.entries()) {
    const reader = await second.ctx.sessionPersistence.open(id, 'read');
    const { events } = await reader.read();
    await reader.close();
    assert.equal(events.length, 2);
    assert.deepEqual(events, histories[i]);
    const hits = await second.ctx.sessionQuery.searchEvents({ sessionId: id, query: id.split(':')[0] });
    assert.equal(hits.items.length, 2);
  }
});

test('education skills filter by four dimensions and support local overrides', async t => {
  const config = await temporaryConfig(t);
  const catalog = loadSkills(config);
  assert.equal(catalog.filterSkills().length, 5);
  const filter = { subject: 'english', audience: 'guided_child', genre: 'graded_reader', preset: 'companion-deep' };
  assert.deepEqual(catalog.filterSkills(filter).map(s => s.name), ['raz-paper-recall']);
  assert.deepEqual(catalog.filterSkills({ ...filter, subject: 'math' }), []);
  assert.deepEqual(catalog.filterSkills({ ...filter, audience: 'guardian' }), []);
  assert.deepEqual(catalog.filterSkills({ ...filter, preset: 'learning-advisor', audience: 'guardian' }).map(s => s.name),
    ['guardian-curriculum-advisor']);
  const file = 'raz-paper-recall.md';
  const source = await readFile(join(config.skillsDir, file), 'utf8');
  await writeFile(join(config.dataDir, file), source + '\n本地教学提示');
  const custom = loadSkills(loadDshTutorConfig({ EDU_SKILLS_DIR: config.dataDir }));
  assert.equal(custom.filterSkills().length, 5);
  assert.ok(custom.readSkill('raz-paper-recall')!.endsWith('本地教学提示'));
});

test('platform MCP enforces bearer scopes and sends images', async t => {
  const auth = createMcpAuthorizer();
  const plane = createCompanionControlPlane({ getGraph: () => undefined, getStore: () => { throw new Error('Unexpected store access'); } });
  const sessionId = 'camera';
  const learnerId = 'child';
  plane.registerSession({
    sessionId, learnerId, mode: 'adhoc', title: 'Reading', briefSummary: '',
    allowedAudioClips: new Map(), allowedPracticeItems: new Map(),
    interactionPolicy: { midVideoCheckpoints: [], micModeDuringPlayback: 'muted', postWatchWrapUp: false,
      readingPatienceMs: 1000, allowStaySilent: false, prewarmPolicy: 'none' },
  });
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  plane.updateFrame(sessionId, { imageDataUrl: 'data:image/png;base64,' + data });
  const url = await listen(t, createServer((req, res) => handleCompanionMcpRequest(req, res,
    new URL(req.url!, 'http://127.0.0.1'), plane, auth, async req => await json(req) as Record<string, unknown>,
    (res, status, body) => res.writeHead(status).end(JSON.stringify(body)))));
  const issue = (agentId: 'companion-prewarm' | 'companion-deep') => auth.issueToken({
    actor: { memberId: 'member', role: 'learner' }, target: { sessionId, learnerId, autonomyTier: 'guided_child' }, agentId,
  }).token;
  await assert.rejects(mcpListTools(url, ''), { statusCode: 401 });
  const warm = issue('companion-prewarm');
  assert.equal((await mcpInitialize(url, warm)).protocolVersion, '2025-03-26');
  assert.deepEqual((await mcpListTools(url, warm)).map(tool => tool.name).sort(),
    ['get_session_brief', 'lookup_graph_or_fts', 'save_prewarm_brief']);
  await assert.rejects(mcpCallTool(url, warm, 'show_practice_item', {}), error =>
    error instanceof McpHttpError && error.statusCode === 403 && error.code === 'insufficient_scope' &&
    error.missingScopes.includes('companion:stage'));
  const result = await mcpCallTool(url, issue('companion-deep'), 'get_current_frame', {});
  assert.deepEqual(result.content.find(block => block.type === 'image'), { type: 'image', mimeType: 'image/png', data });
});

test('loopback HTTP health, filtered skills and cancellation', async t => {
  const runtime = createRuntimeAdapter(await createEduHarness(await temporaryConfig(t)));
  t.after(runtime.dispose);
  const url = await listen(t, createTutorServer(runtime));
  const get = async (path: string, method = 'GET') => {
    const response = await fetch(url + path, { method });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(await get('/health'), { ok: true, service: 'dsh-tutor', dshVersion: '0.3.0-rc.1', persistence: 'jsonl+sqlite', sqlite: 'wal',
    presets: ['companion-prewarm', 'companion-deep', 'learning-advisor'], skillCount: 5 });
  const { skills } = await get('/v1/skills?genre=graded_reader&preset=companion-deep');
  assert.deepEqual(skills.map((s: { name: string }) => s.name), ['raz-paper-recall']);
  assert.deepEqual(await get('/v1/runs/test-run/cancel', 'POST'), { cancelled: false });
});
