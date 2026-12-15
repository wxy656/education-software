import assert from 'node:assert/strict';
import test from 'node:test';
import { plannerServer } from '../fixtures/planner-server.js';

test('planner permissions, read-only previews, version gate and atomic publication', async t => {
  const { get, post, state } = await plannerServer(t);
  const token = async (body: object) => (await (await post('planner/mcp/token', body)).json()).token;
  const rpc = (token?: string, name?: string, args = {}) => post('planner/mcp', {
    jsonrpc: '2.0', id: 1, method: name ? 'tools/call' : 'tools/list', params: { name, arguments: args },
  }, token);
  assert.equal((await post('advisor/chat', {})).status, 503);
  for (const bearer of [undefined, 'bad']) {
    const response = await rpc(bearer);
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate')!, /invalid_token/);
  }
  const { alignment } = await (await post('companion/align', { mode: 'adhoc', inputKind: 'camera' })).json();
  const deep = await (await post('companion/mcp/token', { sessionId: alignment.sessionId, agentId: 'companion-deep' })).json();
  for (const bearer of [deep.token, await token({ role: 'learner', autonomyTier: 'guided_child' })]) {
    const response = await rpc(bearer, 'get_stage_overview');
    assert.equal(response.status, 403);
    assert.match(response.headers.get('www-authenticate')!, /insufficient_scope.*planner:read/);
  }
  const guardian = await token({ role: 'guardian' });
  for (const bearer of [guardian, await token({ role: 'learner', autonomyTier: 'self_directed_adult' })]) {
    const { result } = await (await rpc(bearer)).json();
    assert.deepEqual(result.tools.map((tool: { name: string }) => tool.name).sort(), [
      'draft_external_progress_proposal', 'draft_playlist_changes', 'draft_policy_proposal', 'get_stage_overview', 'get_unit_coverage_ledger',
      'list_diagnosis_cards', 'list_material_playlists', 'lookup_curriculum_graph', 'preview_playlist_changes', 'preview_stage_plan', 'query_learner_mastery',
    ]);
  }
  assert.equal((await (await rpc(guardian, 'publish')).json()).error.code, -32602);
  const call = async (name: string, args = {}, reject = false) => {
    const { result } = await (await rpc(guardian, name, args)).json();
    assert.equal(!!result.isError, reject, JSON.stringify(result).slice(0, 250));
    return JSON.parse(result.content[0].text);
  };
  await call('get_stage_overview', { learnerId: 'other' }, true);
  const { catalogSeries } = await call('list_material_playlists');
  assert.ok(catalogSeries.length);
  const playlist = await call('draft_playlist_changes', { ops: [
    { seriesId: 'series:raz_f', op: 'add', count: 5 },
    { seriesId: 'series:pu1', op: 'priority', nextPriority: { note: '先学' } },
  ] });
  const diffPreview = await call('preview_playlist_changes');
  assert.equal(diffPreview.draftId, playlist.draftId);
  assert.equal(diffPreview.changes[0].added.length, 5);
  assert.equal(diffPreview.changes[1].after.nextPriority.note, '先学');
  assert.deepEqual((await call('list_material_playlists')).playlists, []);
  const workId = 'pu1_u7';
  const atomId = (await get('graph/works/' + workId)).atoms[0].atomId;
  assert.equal((await call('get_unit_coverage_ledger', { workId })).workId, workId);
  const first = await call('preview_stage_plan', { weekLabel: '2026-W51' });
  assert.ok(first.valid, JSON.stringify(first.issues));
  const initial = await get('planner/drafts/' + first.draftId);
  assert.equal((await post('planner/publish', initial.preview)).status, 200);
  const before = await state();
  const { draftId, diff, summary, basePlanVersion } = await call('draft_policy_proposal', {
    kind: 'weekly_override', patch: { notes: '复习第七单元' },
  });
  assert.ok(diff.length && summary);
  assert.equal(basePlanVersion, before.active.plan.publishedAt);
  const external = 'draft_external_progress_proposal';
  await call(external, { draftId, workId: 'bogus' }, true);
  await call(external, { draftId, workId, atomIds: ['bogus'] }, true);
  await call(external, { workId, atomIds: [atomId], note: '校外完成' });
  const preview = await call('preview_stage_plan', { draftId });
  assert.ok(preview.valid, JSON.stringify(preview.issues));
  const record = await get('planner/drafts/' + draftId);
  assert.deepEqual(record.approvedProposal.diff, diff);
  const body = { ...record.preview, approvedProposal: record.approvedProposal, basePlanVersion, externalCompletions: record.externalCompletions };
  assert.equal((await post('planner/publish', { ...body, basePlanVersion: 'old' })).status, 409);
  assert.equal((await post('planner/publish', { ...body, approvedProposal: {} })).status, 422);
  assert.equal((await post('planner/publish', { ...body, externalCompletions: [{ workId, atomId: 'bad' }] })).status, 400);
  assert.deepEqual(await state(), before);
  const published = await post('planner/publish', body);
  assert.equal(published.status, 200, await published.text());
  const after = await state();
  assert.equal(after.active.plan.planId, body.delivery.plan.planId);
  assert.equal(after.snapshot.atomProgress[0].atomId, atomId);
  assert.equal(after.snapshot.atomProgress[0].status, 'external_completed');
  assert.equal(after.snapshot.exposedWorks[0].workId, workId);
  assert.equal((await post('planner/publish', body)).status, 409);
});
