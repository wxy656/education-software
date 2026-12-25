import assert from 'node:assert/strict';
import test from 'node:test';
import { SqliteKnowledgeGraphClient } from '@education-software/knowledge-graph';
import { createPlannerDraftStore, runPlannerTool } from '../../mvp/planner-mcp.js';
import { LocalDataStore } from '../../src/local-data/index.js';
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
      'list_diagnosis_cards', 'list_material_playlists', 'lookup_curriculum_graph', 'preview_playlist_changes', 'preview_stage_plan',
      'query_curriculum_alignment', 'query_learner_mastery', 'recommend_stage_materials',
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

test('advisor reference-track tools: query_curriculum_alignment, recommend_stage_materials, calibration, hard guard & playlist fixes', async t => {
  const graph = SqliteKnowledgeGraphClient.open('../runtime-data/english-v6/knowledge-graph.sqlite');
  const store = LocalDataStore.open(':memory:');
  t.after(() => {
    graph.close();
    store.close();
  });
  const { learnerId } = store.getOrCreateLocalLearner();
  const evidence = store.learnerState;
  const key = { learnerId, subjectId: 'english', sessionId: crypto.randomUUID() };
  const ctx = { getGraph: () => graph, getEvidence: () => evidence, drafts: createPlannerDraftStore() };

  // 1. query_curriculum_alignment on external work '西游记'
  const jttw = await runPlannerTool(ctx, key, 'query_curriculum_alignment', { keyword: '西游记' }) as Record<string, any>;
  assert.equal(jttw.supported, true);
  assert.equal(jttw.matched.nodeId, 'lf_journey_to_the_west');
  assert.equal(jttw.matched.parentNodeId, 'lf_5');
  assert.equal(jttw.matched.modality, 'audiovisual');
  assert.equal(jttw.matched.modalityShift, 100);
  assert.equal(jttw.matched.primaryStageGroup, 'stage_r3');
  assert.equal(jttw.localStatus.isLocal, false);
  assert.deepEqual(jttw.localStatus.localSeriesIds, []);
  assert.ok(jttw.sameTrackPeers.length > 0 && jttw.sameTrackPeers.length <= 8);
  assert.ok(jttw.crossTrackAligned.length > 0 && jttw.crossTrackAligned.length <= 8);
  assert.ok(jttw.sameTrackPeers.every((p: { isLocal: boolean; localSeriesIds: string[] }) => typeof p.isLocal === 'boolean' && Array.isArray(p.localSeriesIds)));

  // 2. query_curriculum_alignment on local series 'RAZ' + level 'F' (partial multi-level bucket)
  const razF = await runPlannerTool(ctx, key, 'query_curriculum_alignment', { keyword: 'RAZ', level: 'F' }) as Record<string, any>;
  assert.equal(razF.matched.nodeId, 'raz_grade1_early');
  assert.equal(razF.matched.targetLevel, 'F');
  assert.equal(razF.localStatus.isLocal, true);
  assert.deepEqual(razF.localStatus.localSeriesIds, ['series:raz_f']);
  assert.equal(razF.localStatus.localSeries[0].seriesId, 'series:raz_f');
  assert.deepEqual(razF.localStatus.localCoverage, { matched: 1, total: 4 });
  assert.deepEqual(
    razF.localStatus.subUnits.map((u: { key: string; status: string }) => [u.key, u.status]),
    [['D', 'missing'], ['E', 'missing'], ['F', 'local'], ['G', 'missing']],
  );

  // 3. query_curriculum_alignment marks estimated_media works cleanly
  const peppa = await runPlannerTool(ctx, key, 'query_curriculum_alignment', { keyword: 'Peppa Pig' }) as Record<string, any>;
  assert.equal(peppa.matched.nodeId, 'ip_peppa_pig');
  assert.equal(peppa.matched.metricSource, 'estimated_media');
  assert.equal(peppa.matched.isEstimated, true);
  assert.equal(peppa.localStatus.isLocal, true);

  // 4. recommend_stage_materials splits localReady vs externalReference & supports stageAnchorId alias
  const recA1 = await runPlannerTool(ctx, key, 'recommend_stage_materials', { stageAnchorId: 'CEFR_A1' }) as Record<string, any>;
  assert.equal(recA1.supported, true);
  assert.equal(recA1.stageGroupId, 'stage_r3');
  assert.ok(recA1.externalReference.main_course.length <= 6);
  assert.ok(recA1.externalReference.reading.length <= 6);
  assert.ok(recA1.externalReference.audiovisual.length <= 6);
  assert.equal(recA1.externalReference.audiovisual.some((i: { nodeId: string }) => i.nodeId === 'lf_5'), true);
  assert.equal(recA1.learnerSignals.modalityCalibration.calibrated, false);
  assert.equal(recA1.learnerSignals.modalityCalibration.viewDifferenceNote, null);

  // 5. recommend_stage_materials with seriesId resolves stage & transition + next stage seamlessly
  const recPu1 = await runPlannerTool(ctx, key, 'recommend_stage_materials', { seriesId: 'series:pu1' }) as Record<string, any>;
  assert.equal(recPu1.stageGroupId, 'stage_r2');
  assert.equal(recPu1.nextStageGroupId, 'stage_r3');
  assert.equal(recPu1.seriesTransition.seriesId, 'series:pu1');
  assert.equal(recPu1.seriesTransition.nextStageGroupId, 'stage_r3');
  assert.equal(recPu1.seriesTransition.nextInSeries[0].id, 'power_up_a1');
  assert.ok(recPu1.localReady.some((item: { seriesId: string }) => item.seriesId === 'series:pu1'));
  assert.ok(recPu1.localReady.some((item: { seriesId: string }) => item.seriesId === 'series:raz_f'));
  assert.ok(recPu1.externalReference.reading.some((item: { nodeId: string; subUnits?: unknown[] }) => item.nodeId === 'raz_grade1_early' && Array.isArray(item.subUnits)));

  // 6. Hard guard in draft_playlist_changes rejects external/unknown seriesId without polluting draft
  await runPlannerTool(ctx, key, 'draft_playlist_changes', {
    ops: [{ seriesId: 'series:raz_f', op: 'add', count: 2 }],
  });
  await assert.rejects(
    runPlannerTool(ctx, key, 'draft_playlist_changes', {
      ops: [{ seriesId: 'lf_journey_to_the_west', op: 'add', count: 1 }],
    }),
    (err: Error & { statusCode?: number }) => err.statusCode === 422 && /未入库或非本学科/.test(err.message),
  );
  await assert.rejects(
    runPlannerTool(ctx, key, 'draft_playlist_changes', {
      ops: [{ seriesId: 'series:raz_f', op: 'add', count: 1 }, { seriesId: 'ip_bluey', op: 'add', count: 1 }],
    }),
    { statusCode: 422 },
  );
  const cleanPreview = await runPlannerTool(ctx, key, 'preview_playlist_changes', {}) as Record<string, any>;
  assert.equal(cleanPreview.valid, true);
  assert.equal(cleanPreview.changes.length, 1);
  assert.equal(cleanPreview.changes[0].seriesId, 'series:raz_f');
  assert.equal(cleanPreview.changes[0].added.length, 2);

  // 7. Auto modality calibration triggers 0L shift + viewDifferenceNote when listening lags reading by >=20% on >=5 concepts
  const works = await graph.getProgression({ seriesId: 'series:raz_f' });
  const detail = await graph.getWorkDetail(works[0].workId);
  const conceptIds = [...new Set(detail!.appearances.map(a => a.conceptId))].slice(0, 6);
  assert.ok(conceptIds.length >= 5);
  const now = new Date().toISOString();
  for (const conceptId of conceptIds) {
    evidence.upsertDimensionalMastery({
      learnerId, unitKey: conceptId, skillDimension: 'decoding_reading', status: 'mastered',
      confidence: 0.9, repetition: { stabilityDays: 7, reviewCount: 2, lapseCount: 0 },
      evidenceSources: ['validated_quiz'], distinctSuccessWorkIds: [works[0].workId],
      distinctSuccessQuestionIds: ['q1', 'q2'], evidenceIds: ['e1'], updatedAt: now,
    });
    evidence.upsertDimensionalMastery({
      learnerId, unitKey: conceptId, skillDimension: 'listening_comprehension', status: 'unstable',
      confidence: 0.3, repetition: { stabilityDays: 1, reviewCount: 1, lapseCount: 1 },
      evidenceSources: ['validated_quiz'], distinctSuccessWorkIds: [],
      distinctSuccessQuestionIds: [], evidenceIds: ['e2'], updatedAt: now,
    });
  }
  const recCalibrated = await runPlannerTool(ctx, key, 'recommend_stage_materials', { stageGroupId: 'stage_r3' }) as Record<string, any>;
  assert.equal(recCalibrated.learnerSignals.modalityCalibration.calibrated, true);
  assert.deepEqual(recCalibrated.learnerSignals.modalityCalibration.appliedOverride, { audiovisual: 0, audio_only: 0 });
  assert.ok(recCalibrated.learnerSignals.modalityCalibration.calibrationReason);
  assert.ok(recCalibrated.learnerSignals.modalityCalibration.viewDifferenceNote);
  // Under 0L calibration, lf_5 (objective 550-700L) is no longer pulled down into stage_r3
  assert.equal(recCalibrated.externalReference.audiovisual.some((i: { nodeId: string }) => i.nodeId === 'lf_5'), false);

  // 8. advisor-playlists.ts: add by count skips completed & external_completed items and activates paused playlist
  const session2 = { ...key, sessionId: crypto.randomUUID() };
  const razWorks = await graph.getProgression({ seriesId: 'series:raz_f' });
  const d0 = await graph.getWorkDetail(razWorks[0].workId);
  const d1 = await graph.getWorkDetail(razWorks[1].workId);
  evidence.recordExternalCompletion(learnerId, { workId: razWorks[0].workId, seriesId: 'series:raz_f' }, [d0!.atoms[0].atomId], '线下读完');
  await evidence.updateProgress({
    learnerId, atomId: d1!.atoms[0].atomId, workId: razWorks[1].workId, seriesId: 'series:raz_f',
    status: 'completed', updatedAt: now,
  });
  evidence.mutateMaterialPlaylist(learnerId, 'english', 'series:raz_f', { status: 'paused' });
  await runPlannerTool(ctx, session2, 'draft_playlist_changes', {
    ops: [{ seriesId: 'series:raz_f', op: 'add', count: 2 }],
  });
  const razPreview = await runPlannerTool(ctx, session2, 'preview_playlist_changes', {}) as Record<string, any>;
  assert.equal(razPreview.valid, true);
  assert.equal(razPreview.changes[0].before.status, 'paused');
  assert.equal(razPreview.changes[0].after.status, 'active');
  assert.deepEqual(
    razPreview.changes[0].added.map((a: { workId: string }) => a.workId),
    [razWorks[2].workId, razWorks[3].workId],
  );

  // Lesson-level textbook playlist also skips completed & external_completed lessons on add by count
  const puLessons = await graph.listLessons({ seriesId: 'series:pu1' });
  evidence.recordExternalCompletion(learnerId, { workId: puLessons[0].workId, seriesId: 'series:pu1' }, [puLessons[0].primaryAtomId], '校外完成');
  await evidence.updateProgress({
    learnerId, atomId: puLessons[1].primaryAtomId, workId: puLessons[1].workId, seriesId: 'series:pu1',
    status: 'completed', updatedAt: now,
  });
  const sessionPu = { ...key, sessionId: crypto.randomUUID() };
  await runPlannerTool(ctx, sessionPu, 'draft_playlist_changes', {
    ops: [{ seriesId: 'series:pu1', op: 'add', count: 2 }],
  });
  const puPreview = await runPlannerTool(ctx, sessionPu, 'preview_playlist_changes', {}) as Record<string, any>;
  assert.equal(puPreview.valid, true);
  assert.deepEqual(
    puPreview.changes[0].added.map((a: { atomId: string }) => a.atomId),
    [puLessons[2].primaryAtomId, puLessons[3].primaryAtomId],
  );

  // Explicit status:'paused' in the same ops batch is respected
  const session3 = { ...key, sessionId: crypto.randomUUID() };
  await runPlannerTool(ctx, session3, 'draft_playlist_changes', {
    ops: [
      { seriesId: 'series:raz_f', op: 'add', count: 1 },
      { seriesId: 'series:raz_f', op: 'status', status: 'paused' },
    ],
  });
  const pausedPreview = await runPlannerTool(ctx, session3, 'preview_playlist_changes', {}) as Record<string, any>;
  assert.equal(pausedPreview.valid, true);
  assert.equal(pausedPreview.changes[0].after.status, 'paused');
});
