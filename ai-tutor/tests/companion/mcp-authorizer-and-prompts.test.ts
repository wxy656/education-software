import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { json } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { createCompanionControlPlane } from '../../mvp/companion-control-plane.js';
import { openCompanionHistory } from '../../mvp/companion-history.js';
import { handleCompanionMcpRequest } from '../../mvp/companion-mcp.js';
import { companionRealtimeReadiness } from '../../mvp/companion-realtime-proxy.js';
import { createCompanionService } from '../../mvp/companion-service.js';
import { createDshGateway } from '../../mvp/dsh-gateway.js';
import { explainLiveScene } from '../../mvp/live-companion.js';
import { createMcpAuthorizer, PLANNER_TOOL_POLICIES } from '../../mvp/mcp-authorizer.js';
import { loadProfileRegistry } from '../../mvp/profile-registry.js';
import { formatPrewarmBriefInjection, loadPromptTemplate } from '../../mvp/prompt-templates.js';
import { CourseCatalog } from '../../src/course-catalog/catalog.js';
import { LocalDataStore } from '../../src/local-data/index.js';

const actor = { memberId: 'member', role: 'learner' } as const;
const target = { learnerId: 'child', autonomyTier: 'guided_child' } as const;

test('planner scopes require both role authority and agent permission', () => {
  const auth = createMcpAuthorizer();
  const params = { actor, target, agentId: 'learning-advisor' } as const;
  assert.deepEqual(auth.issueToken(params).caller.scopes, []);
  assert.deepEqual(auth.issueToken({ ...params, target: { ...target, autonomyTier: 'teen' } }).caller.scopes, []);
  assert.deepEqual(auth.issueToken({ ...params, target: { ...target, autonomyTier: 'self_directed_adult' } }).caller.scopes,
    ['planner:read', 'planner:draft']);
  const guardian = auth.issueToken({ ...params, actor: { ...actor, role: 'guardian' }, requestedScopes: ['planner:draft', 'companion:read'] });
  assert.deepEqual(guardian.caller.scopes, ['planner:draft']);
  const admin = auth.issueToken({ ...params, actor: { ...actor, role: 'admin' } });
  assert.equal(admin.caller.scopes.length, 2);
  // New read-only reference-track advisor tools require planner:read
  for (const toolName of ['query_curriculum_alignment', 'recommend_stage_materials']) {
    const policy = PLANNER_TOOL_POLICIES[toolName];
    assert.ok(policy, `Missing policy for ${toolName}`);
    assert.deepEqual(policy.requiredScopes, ['planner:read']);
    assert.equal(auth.isToolAllowed(admin.caller, policy), true);
    assert.equal(auth.isToolAllowed(guardian.caller, policy), false); // draft-only token lacks planner:read
  }
  const reader = auth.issueToken({ ...params, actor: { ...actor, role: 'guardian' }, requestedScopes: ['planner:read'] });
  assert.equal(auth.isToolAllowed(reader.caller, PLANNER_TOOL_POLICIES.query_curriculum_alignment), true);
  assert.equal(auth.isToolAllowed(reader.caller, PLANNER_TOOL_POLICIES.recommend_stage_materials), true);
  auth.revokeToken(admin.caller.tokenId);
  assert.equal(auth.resolveBearer('Bearer ' + admin.token), null);
  assert.deepEqual(auth.resolveBearer('Bearer ' + guardian.token), guardian.caller);
  auth.revokeByMember(actor.memberId);
  assert.equal(auth.resolveBearer('Bearer ' + guardian.token), null);
});

async function fixture(t: TestContext) {
  const store = LocalDataStore.open(':memory:');
  const history = openCompanionHistory(':memory:');
  t.after(() => { history.close(); store.close(); });
  const learner = store.getOrCreateLocalLearner();
  const controlPlane = createCompanionControlPlane({ getGraph: () => undefined, getStore: () => store });
  const auth = createMcpAuthorizer();
  const profileRegistry = await loadProfileRegistry({ profilesDir: path.resolve('profiles'),
    defaultTutorProfileFile: path.resolve('profiles/tutors/primary-math-lower-grades.v1.json') });
  const service = createCompanionService({
    controlPlane, history, profileRegistry, tutorProfile: profileRegistry.defaultTutorProfile, courseCatalog: new CourseCatalog(),
    learnerState: store.learnerState, readLearner: () => learner, readStoredCourses: () => [],
    speech: { remoteTTS: false, remoteStreamingASR: false, remoteBufferedASR: false, browserFallback: false },
    realtime: companionRealtimeReadiness({}), onSessionClosed: auth.revokeBySession,
  });
  return { service, auth, controlPlane };
}

test('MCP binds tool visibility and calls to the bearer session until wrap-up', async t => {
  const { service, auth, controlPlane } = await fixture(t);
  const { alignment } = await service.align({ mode: 'adhoc', inputKind: 'camera' });
  const { sessionId, learnerBrief: { learnerId } } = alignment;
  const params = { actor, target: { ...target, sessionId, learnerId }, agentId: 'companion-prewarm' } as const;
  const warm = auth.issueToken(params).token;
  const deep = auth.issueToken({ ...params, agentId: 'companion-deep' }).token;
  const expired = auth.issueToken({ ...params, ttlMs: 0 }).token;
  const server = createServer((req, res) => handleCompanionMcpRequest(req, res, new URL('http://localhost'), controlPlane, auth,
    async req => await json(req) as Record<string, unknown>, (res, status, body) => res.writeHead(status).end(JSON.stringify(body))));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const rpc = (token?: string, name?: string, args = {}, headers = {}) => fetch('http://127.0.0.1:' + address.port, {
    method: 'POST', headers: { ...(token && { Authorization: 'Bearer ' + token }), ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: name ? 'tools/call' : 'tools/list', params: { name, arguments: args } }),
  });
  for (const token of [undefined, 'invalid', expired]) {
    const response = await rpc(token);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('www-authenticate'), 'Bearer error="invalid_token"');
    assert.deepEqual(await response.json(), { error: 'Unauthorized' });
  }
  const list = async (token: string) => (await (await rpc(token)).json()).result.tools.map((tool: { name: string }) => tool.name).sort();
  assert.deepEqual(await list(warm), ['get_session_brief', 'lookup_graph_or_fts', 'save_prewarm_brief']);
  for (const name of await list(warm)) assert.ok((await (await rpc(warm, name)).json()).result.content);
  assert.equal((await rpc(warm, 'get_current_frame')).status, 403);
  assert.ok(!(await list(deep)).includes('stay_silent'));
  assert.equal((await rpc(deep, 'stay_silent')).status, 403);
  const denied = await rpc(deep, 'save_prewarm_brief');
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('www-authenticate'), 'Bearer error="insufficient_scope", scope="companion:prewarm"');
  assert.deepEqual(await denied.json(), { error: 'insufficient_scope', missingScopes: ['companion:prewarm'] });
  const foreign = auth.issueToken({ ...params, target: { ...params.target, learnerId: 'other' } }).token;
  for (const response of [await rpc(warm, 'get_session_brief', { sessionId: 'other' }, { 'Mcp-Session-Id': sessionId }),
    await rpc(deep, 'get_session_brief', {}, { 'Mcp-Session-Id': 'other' }), await rpc(foreign, 'get_session_brief')]) {
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'session_scope_mismatch' });
  }
  await service.wrapUp({ alignment, sessionId, durationMs: 1000, turns: [], observations: [] });
  assert.equal((await rpc(warm)).status, 401);
  assert.equal((await rpc(deep)).status, 401);
});

test('prompt overrides reload per request and English alignment controls live speech', async t => {
  const { service } = await fixture(t);
  const dir = await mkdtemp(path.join(tmpdir(), 'tutor-prompts-'));
  const previous = process.env.TUTOR_PROMPTS_DIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.TUTOR_PROMPTS_DIR;
    else process.env.TUTOR_PROMPTS_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  process.env.TUTOR_PROMPTS_DIR = dir;
  assert.match(loadPromptTemplate('companion/turn-system.md'), /{{alignment}}/);
  const input = { mode: 'adhoc', inputKind: 'camera', tutorProfileId: 'english-early-native.v1' };
  const { instructions } = await service.align(input);
  assert.match(instructions, /English/);
  await explainLiveScene({ mode: 'camera', question: 'Hello?', alignmentInstructions: instructions }, {
    apiKey: 'test', model: 'test', baseUrl: 'https://example.test',
    fetchImpl: async (_, init) => {
      const system = JSON.parse(String(init!.body)).messages[0].content;
      assert.ok(system.includes(instructions));
      assert.doesNotMatch(system, /中文口语回答/);
      return Response.json({ choices: [{ message: { content: 'Hello!' } }] });
    },
  });
  await mkdir(path.join(dir, 'companion'));
  for (const version of ['first', 'second']) {
    await writeFile(path.join(dir, 'companion/alignment-en.md'), version + ' {{scenePreset}} {{languageRules}}');
    assert.ok((await service.align(input)).instructions.startsWith(version + ' watch_lesson '));
  }
  const text = formatPrewarmBriefInjection({ summary: 'boots', openingLine: 'Hi', blackboardNotes: [{ body: 'rain' }],
    prioritizedCheckItemIds: ['q1'], prioritizedClipAtomIds: ['clip1'], updatedAt: new Date().toISOString() });
  assert.match(text, /boots.*Hi.*rain.*q1.*clip1/s);
});

test('DSH health and cancellation handle missing and unreachable services', async () => {
  const authorizer = createMcpAuthorizer();
  const absent = createDshGateway({ authorizer, dshTutorUrl: '' });
  assert.equal(absent.isConfigured(), false);
  assert.deepEqual(await absent.checkHealth(), { configured: false, available: false });
  assert.deepEqual(await absent.cancelRun('a'), { ok: false });
  const gateway = createDshGateway({ authorizer, dshTutorUrl: 'http://localhost:1234/',
    fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  assert.deepEqual(await gateway.checkHealth(), { configured: true, available: false });
  assert.deepEqual(await gateway.cancelRun('a'), { ok: false });
});

test('DSH binds requests to its base URL and shares MCP tokens', async () => {
  const authorizer = createMcpAuthorizer();
  const signal = new AbortController().signal;
  const gateway = createDshGateway({ authorizer, dshTutorUrl: 'https://dsh.test/', fetchImpl: async (url, init) => {
    if (url === 'https://dsh.test/health') return Response.json({ version: '1' });
    if (url === 'https://dsh.test/v1/runs/a%2Fb/cancel') {
      assert.equal(init?.method, 'POST');
      return Response.json({ ok: true });
    }
    assert.equal(url, 'https://dsh.test/events');
    assert.equal(init?.signal, signal);
    assert.equal(new Headers(init?.headers).get('accept'), 'text/event-stream');
    return new Response('data: ready\n\n');
  } });
  const { token, caller } = gateway.issueAgentToken({ actor, target, agentId: 'companion-deep' });
  assert.deepEqual(authorizer.resolveBearer('Bearer ' + token), caller);
  assert.deepEqual(await gateway.checkHealth(), { configured: true, available: true, version: '1' });
  assert.deepEqual(await gateway.cancelRun('a/b'), { ok: true });
  assert.equal(await (await gateway.proxySse('/events', { signal })).text(), 'data: ready\n\n');
});
