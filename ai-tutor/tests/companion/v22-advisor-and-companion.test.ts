import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { SqliteKnowledgeGraphClient } from '@education-software/knowledge-graph';
import { createCompanionControlPlane, listDebugTraces } from '../../mvp/companion-control-plane.js';
import { openCompanionHistory } from '../../mvp/companion-history.js';
import { companionRealtimeReadiness } from '../../mvp/companion-realtime-proxy.js';
import { createCompanionService } from '../../mvp/companion-service.js';
import { applyAdvisorPlaylistProposal, createPlannerDraftStore, runPlannerTool } from '../../mvp/planner-mcp.js';
import { CourseCatalog } from '../../src/course-catalog/catalog.js';
import { LocalDataStore } from '../../src/local-data/index.js';

const seriesId = 'series:raz_f', peppa = 'series:peppa_s1', pu = 'series:pu1', subjectId = 'english';
const quiz = { questionId: 'q', conceptIds: ['boots'], skillDimension: 'decoding_reading', isCorrect: true };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'v22-'));
  const db = join(dir, 'learner.sqlite');
  const graph = SqliteKnowledgeGraphClient.open('../runtime-data/english-v6/knowledge-graph.sqlite');
  const store = LocalDataStore.open(db);
  const learner = store.getOrCreateLocalLearner();
  const evidence = store.learnerState;
  const history = openCompanionHistory(db);
  t.after(async () => { history.close(); store.close(); graph.close(); await rm(dir, { recursive: true }); });
  const controlPlane = createCompanionControlPlane({ getGraph: () => graph, getStore: () => store });
  const service = createCompanionService({
    controlPlane, courseCatalog: new CourseCatalog(), graphClient: graph, history, learnerState: evidence,
    tutorProfile: JSON.parse(await readFile('profiles/tutors/default.v1.json', 'utf8')),
    readLearner: () => learner, readStoredCourses: () => [], realtime: companionRealtimeReadiness({}),
    speech: { remoteTTS: false, remoteStreamingASR: false, remoteBufferedASR: false, browserFallback: false },
  });
  const ids = (await graph.getProgression({ seriesId })).map(w => w.workId);
  return { graph, evidence, learnerId: learner.learnerId, controlPlane, service, ids };
}

test('managed drafts survive cache replacement, preview across series and commit all or none', async t => {
  const { graph, evidence, learnerId } = await fixture(t);
  const key = { learnerId, subjectId, sessionId: crypto.randomUUID() };
  const ctx = { getGraph: () => graph, getEvidence: () => evidence, drafts: createPlannerDraftStore() };
  const episodes = (await graph.getProgression({ seriesId: peppa })).slice(0, 4).map(w => w.workId);
  evidence.mutateMaterialPlaylist(learnerId, subjectId, peppa, { addWorkIds: episodes });
  const ops = [
    { seriesId, op: 'add', count: 5 }, { seriesId: peppa, op: 'remove', count: 2 },
    { seriesId: pu, op: 'priority', nextPriority: { note: 'first' } },
  ];
  await runPlannerTool(ctx, key, 'draft_playlist_changes', { ops: ops.slice(0, 1) });
  const first = ctx.drafts.getBySession(learnerId, subjectId, key.sessionId)!;
  ctx.drafts = createPlannerDraftStore();
  await runPlannerTool(ctx, key, 'draft_playlist_changes', { ops: ops.slice(1) });
  const preview = await runPlannerTool(ctx, key, 'preview_playlist_changes', {}, 'Advisor apiKey=SECRET');
  assert.ok(preview && 'changes' in preview && preview.valid);
  assert.equal(preview.draftId, first.draftId);
  const [raz, video, textbook] = preview.changes;
  assert.equal(raz.added.length, 5);
  assert.ok(raz.added.every(w => w.title));
  assert.deepEqual(video.removed.map(w => w.workId), episodes.slice(2));
  assert.equal(textbook.after.nextPriority?.note, 'first');
  const trace = listDebugTraces(key.sessionId).at(-1)!;
  assert.equal(trace.toolCalls[0].ok, true);
  assert.equal(trace.systemPrompt, 'Advisor apiKey=[redacted]');
  const apply = () => applyAdvisorPlaylistProposal({ ...key, evidence, graph, expectedBaseVersions: preview.basePlaylistVersions });
  evidence.mutateMaterialPlaylist(learnerId, subjectId, pu, { status: 'paused' });
  await assert.rejects(apply, { statusCode: 409 });
  assert.equal(evidence.getMaterialPlaylist(learnerId, seriesId), null);
  assert.equal(evidence.getMaterialPlaylist(learnerId, peppa)?.items.length, 4);
  assert.equal(ctx.drafts.getBySession(learnerId, subjectId, key.sessionId)?.playlistOps.length, 3);
  assert.deepEqual(evidence.getAdvisorSession(learnerId, subjectId, key.sessionId)?.playlistOps, ctx.drafts.get(first.draftId, learnerId)?.playlistOps);
  key.sessionId = crypto.randomUUID();
  await runPlannerTool(ctx, key, 'draft_playlist_changes', { ops });
  const saved = await applyAdvisorPlaylistProposal({ ...key, evidence, graph });
  assert.deepEqual(saved.map(p => p.items.length), [5, 2, 0]);
  assert.equal(saved[2].nextPriority?.note, 'first');
  assert.deepEqual(evidence.getAdvisorSession(learnerId, subjectId, key.sessionId)?.playlistOps, []);
  assert.deepEqual(ctx.drafts.getBySession(learnerId, subjectId, key.sessionId)?.playlistOps, []);
});

test('independent success moves the cursor silently, skipped quiz adds no evidence, exhaustion suggests extension', async t => {
  const { learnerId, service, evidence, ids } = await fixture(t);
  evidence.mutateMaterialPlaylist(learnerId, subjectId, seriesId, { addWorkIds: ids.slice(0, 2),
    nextPriority: { setAt: new Date().toISOString(), expiresAfterSingleSession: true } });
  const pass = await service.evaluateSingleItemCompletion({ seriesId, workId: ids[0], quizResults: [quiz] });
  assert.equal(pass.outcome, 'passed_silently');
  assert.equal(pass.aiInterventionNeeded, false);
  assert.equal(pass.nextItem?.workId, ids[1]);
  const list = evidence.getMaterialPlaylist(learnerId, seriesId)!;
  assert.equal(list.nextPriority, null);
  assert.equal(list.cursorWorkId, ids[1]);
  assert.equal(list.items[0].status, 'completed');
  const before = evidence.listDimensionalMastery(learnerId);
  assert.deepEqual(before[0].evidenceSources, ['validated_quiz']);
  const skipped = await service.evaluateSingleItemCompletion({ seriesId, workId: ids[1], skippedQuiz: true });
  assert.equal(skipped.outcome, 'completed_unverified');
  assert.equal(skipped.quizStatus, 'unverified');
  assert.equal(skipped.aiInterventionNeeded, false);
  assert.equal(skipped.extensionSuggestion?.suggestedWorkIds[0], ids[2]);
  assert.deepEqual(evidence.listDimensionalMastery(learnerId), before);
  const snapshot = await evidence.queryLearnerSnapshot({ learnerId });
  assert.equal(snapshot.atomProgress.length, 2);
  assert.equal(snapshot.exposedWorks.length, 2);
});

test('stuck marks, errors and assisted answers trigger scoped coaching without independent credit', async t => {
  const { service, learnerId, evidence, ids } = await fixture(t);
  const item = { seriesId, workId: ids[0] };
  const stuck = await service.evaluateSingleItemCompletion({ ...item, explicitStuckConceptIds: ['word', 'word'] });
  assert.equal(stuck.outcome, 'needs_ai_coaching');
  assert.equal(evidence.listObservations(learnerId, { conceptId: 'word' }).length, 1);
  const assisted = await service.evaluateSingleItemCompletion({ ...item, quizResults: [{ ...quiz, assisted: true }] });
  assert.equal(assisted.aiInterventionNeeded, true);
  const state = evidence.getDimensionalMastery(learnerId, 'boots', quiz.skillDimension)!;
  assert.deepEqual(state.evidenceSources, ['assisted_correct']);
  assert.deepEqual(state.distinctSuccessQuestionIds, []);
  const wrong = await service.evaluateSingleItemCompletion({ ...item, quizResults: [{ ...quiz, isCorrect: false }] });
  assert.equal(wrong.outcome, 'needs_ai_coaching');
  assert.deepEqual(wrong.coachingContext.wrongQuestionIds, ['q']);
  assert.deepEqual(wrong.coachingContext.allowedExposedWorkIds, [item.workId]);
  assert.equal(evidence.getDimensionalMastery(learnerId, 'boots', quiz.skillDimension)?.status, 'unstable');
});

test('free questions and photos need no binding, traces omit secrets and frames, followups stay separate', async t => {
  const { service, controlPlane, learnerId, evidence, ids } = await fixture(t);
  await service.evaluateSingleItemCompletion({ seriesId, workId: ids[0], skippedQuiz: true });
  const free = await service.align({ sessionKind: 'free_ask', questionText: 'Explain boots' });
  assert.match(free.instructions, /Explain boots/);
  assert.equal(free.workId, undefined);
  const photoDataUrl = 'data:image/png;base64,YWJj';
  const photo = await service.align({ sessionKind: 'homework_photo', photoDataUrl,
    questionText: 'Bearer SECRET sk-test123 apiKey="private"' });
  const { sessionId } = photo.alignment;
  assert.equal(controlPlane.getSession(sessionId)?.sessionKind, 'homework_photo');
  assert.equal(controlPlane.getSession(sessionId)?.latestFrame?.imageDataUrl, photoDataUrl);
  await controlPlane.callTool(sessionId, 'get_current_frame', {});
  await assert.rejects(controlPlane.callTool(sessionId, 'write_blackboard', {}));
  await service.recordTutorFollowupAttempt({ ...quiz, sessionId });
  assert.deepEqual(evidence.getDimensionalMastery(learnerId, 'boots', quiz.skillDimension)?.evidenceSources, ['tutor_followup']);
  const [trace] = service.getDebugTraces(sessionId);
  assert.equal(trace.redacted, true);
  assert.deepEqual(trace.allowedExposureScope?.exposedWorkIds, [ids[0]]);
  assert.deepEqual(trace.toolCalls.map(c => c.ok), [true, false]);
  assert.doesNotMatch(JSON.stringify(trace), /SECRET|test123|private|YWJj/);
});

test('playlist edits retain order, cursor and preferences, reject unknown works and isolate sessions', async t => {
  const { graph, evidence, learnerId, ids } = await fixture(t);
  const key = { learnerId, subjectId, sessionId: crypto.randomUUID() };
  const ctx = { getGraph: () => graph, getEvidence: () => evidence, drafts: createPlannerDraftStore() };
  const workIds = ids.slice(0, 3);
  const ops = [
    { seriesId, op: 'add', workIds }, { seriesId, op: 'remove', workIds: [ids[1]] },
    { seriesId, op: 'reorder', workIds: [ids[2], ids[0]] }, { seriesId, op: 'jump', workId: ids[0] },
    { seriesId, op: 'preference', preferences: { autoPlayAudio: true } }, { seriesId, op: 'status', status: 'paused' },
    { seriesId, op: 'priority', nextPriority: null },
  ];
  await runPlannerTool(ctx, key, 'draft_playlist_changes', { ops });
  const other = { ...key, sessionId: crypto.randomUUID() };
  await runPlannerTool(ctx, other, 'draft_playlist_changes', { ops: [{ seriesId, op: 'add', workIds: ['missing'] }] });
  const invalid = await runPlannerTool(ctx, other, 'preview_playlist_changes', {});
  assert.ok(invalid && 'issues' in invalid && !invalid.valid && invalid.issues.length);
  await assert.rejects(applyAdvisorPlaylistProposal({ ...other, evidence, graph }), { statusCode: 422 });
  await assert.rejects(applyAdvisorPlaylistProposal({ ...key, evidence, graph, expectedBaseVersions: { [seriesId]: 1 } }),
    { statusCode: 409 });
  const [list] = await applyAdvisorPlaylistProposal({ ...key, evidence, graph, expectedBaseVersions: { [seriesId]: 0 } });
  assert.deepEqual(list.items.map(i => i.workId), [ids[2], ids[0]]);
  assert.equal(list.cursorWorkId, ids[0]);
  assert.equal(list.status, 'paused');
  assert.equal(list.preferences.autoPlayAudio, true);
  assert.equal(list.nextPriority, null);
});
