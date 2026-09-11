import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AIHarness } from '../../src/ai-harness/index.ts';
import { DeterministicEvidenceEngine } from '../../src/evidence-engine/index.ts';
import { LocalDataStore } from '../../src/local-data/index.ts';
import { DemoModelProvider } from '../../src/model-providers/index.ts';
import { PostSessionCoordinator } from '../../src/post-session/index.ts';
import { DeterministicTutorRuntime } from '../../src/tutor-runtime/index.ts';
import {
  createPostSessionService,
  PostSessionServiceError,
} from '../../mvp/post-session-service.mjs';

const NOW = '2026-01-01T08:00:00Z';

async function fixture() {
  return JSON.parse(await readFile(
    path.resolve('contracts/examples/primary-math.session.json'),
    'utf8',
  ));
}

function catalog(bundle) {
  return {
    listCourses: () => [{
      courseId: bundle.coursePackage.course.courseId,
      lessonId: bundle.coursePackage.lessons[0].lessonId,
    }],
    loadCourse: () => bundle.coursePackage,
  };
}

function postService(store, bundle, { aiHarness } = {}) {
  return createPostSessionService({
    store,
    runtime: new DeterministicTutorRuntime(),
    aiHarness: aiHarness ?? new AIHarness({
      providers: [new DemoModelProvider({ now: () => new Date(NOW) })],
    }),
    evidenceEngine: new DeterministicEvidenceEngine({ now: () => NOW }),
    coordinator: new PostSessionCoordinator(),
    courseCatalog: catalog(bundle),
    tutorProfile: bundle.tutorProfile,
    now: () => NOW,
  });
}

async function openWorld(context, bundle, preparePlan) {
  const directory = await mkdtemp(path.join(tmpdir(), 'interactive-learning-post-session-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const store = LocalDataStore.open(path.join(directory, 'learner.sqlite'));
  context.after(() => store.close());
  store.initializeLearner(bundle.learnerBefore);
  store.saveCoursePackage(bundle.coursePackage);
  store.saveTutorProfile(bundle.tutorProfile);
  const plan = structuredClone(bundle.sessionPlan);
  plan.status = 'active';
  if (preparePlan) preparePlan(plan);
  store.saveSession({
    plan,
    runtimeState: { sessionId: plan.sessionId, phase: 'playing', sequence: 0 },
    playbackPositionMs: 24_000,
  });
  return { store, plan };
}

function goodEvidenceHarness(bundle) {
  const plan = bundle.sessionPlan;
  let counter = 0;
  return new AIHarness({
    maxAttemptsPerProvider: 1,
    providers: [{
      capability: new DemoModelProvider().capability,
      modelRef: 'synthetic-evidence-v1',
      async invoke(request) {
        if (request.taskType === 'session_summary') {
          return {
            ok: true,
            output: {
              content: 'Synthetic learner-facing summary.',
              actionProposals: [],
              candidateEvidence: [],
            },
          };
        }
        const eventIds = request.inputRefs
          .filter(ref => ref.startsWith('learning-event://'))
          .map(ref => ref.slice('learning-event://'.length));
        counter += 1;
        return {
          ok: true,
          output: {
            actionProposals: [],
            candidateEvidence: [{
              schemaVersion: '1.0.0',
              evidenceId: `evidence_22222222-2222-4222-8222-${counter.toString(16).padStart(12, '0')}`,
              sessionId: plan.sessionId,
              learnerId: plan.learnerId,
              conceptId: plan.learningObjectives[0].conceptId,
              createdAt: '2026-01-01T08:10:00Z',
              eventIds,
              evidenceType: 'assessment_result',
              judgment: 'supports_mastery',
              independence: 'independent',
              confidence: 0.95,
              rationale: 'Synthetic mastery evidence',
              proposedBy: 'ai_harness',
              status: 'candidate',
            }],
          },
        };
      },
    }],
  });
}

function failingHarness() {
  return new AIHarness({
    maxAttemptsPerProvider: 1,
    providers: [{
      capability: new DemoModelProvider().capability,
      modelRef: 'synthetic-failure',
      async invoke() {
        return { ok: false, code: 'provider_unavailable', message: 'synthetic', recoverable: true };
      },
    }],
  });
}

test('post-session verifies planned assessments, updates the learner model, and stores a traceable summary', async (context) => {
  const bundle = await fixture();
  const { store, plan } = await openWorld(context, bundle);
  const service = postService(store, bundle, { aiHarness: goodEvidenceHarness(bundle) });

  const idle = service.restore(plan.courseId);
  assert.deepEqual(idle, {
    restored: true,
    completed: false,
    sessionId: plan.sessionId,
    courseId: plan.courseId,
    phase: 'playing',
    readyToStart: true,
  });

  const started = service.start({ sessionId: plan.sessionId });
  assert.equal(started.advanced, true);
  assert.equal(started.phase, 'practice');
  assert.equal(started.verification.current.assessmentId, 'assessment-place-value');
  assert.equal(started.verification.items.length, 1);
  assert.equal(started.verification.items[0].status, 'pending');

  const again = service.start({ sessionId: plan.sessionId });
  assert.equal(again.started, false);

  const answered = await service.respond({
    sessionId: plan.sessionId,
    requestId: 'answer-1',
    response: '2 表示两个十，4 表示四个一',
  });
  assert.equal(answered.recorded, true);
  assert.equal(answered.phase, 'practice');
  const item = answered.verification.items[0];
  assert.equal(item.status, 'answered');
  assert.equal(item.judgment, 'supports_mastery');
  assert.equal(item.decision, 'accepted');
  assert.equal(item.ruleId, 'accept-traceable-evidence-v1');
  assert.ok(item.evidenceId);
  assert.equal(answered.verification.current.answered, true);

  await assert.rejects(
    () => service.respond({
      sessionId: plan.sessionId,
      requestId: 'answer-duplicate',
      response: 'Another answer',
    }),
    error => error instanceof PostSessionServiceError && error.statusCode === 409,
  );

  assert.deepEqual(store.listLearningEvents(plan.sessionId).map(event => event.kind), [
    'assessment.presented',
    'learner.response',
    'ai.call_completed',
    'assessment.graded',
  ]);
  assert.deepEqual(
    store.listLearningEvidence(plan.sessionId).map(row => row.status),
    ['accepted'],
  );

  const continued = service.next({
    sessionId: plan.sessionId,
    requestId: 'next-1',
    action: 'continue',
  });
  assert.equal(continued.advanced, false);
  assert.equal(continued.phase, 'post_session');
  assert.equal(continued.verification.current, null);

  const finished = await service.finish({ sessionId: plan.sessionId, requestId: 'finish-1' });
  assert.equal(finished.finished, true);
  assert.equal(finished.completed, true);
  assert.equal(finished.phase, 'completed');
  assert.equal(finished.summary.mode, 'ai_augmented');
  assert.ok(finished.summary.aiTraceId);
  assert.match(finished.summary.summaryText, /Synthetic learner-facing summary/);
  assert.match(finished.summary.summaryText, /本课学习总结/);
  assert.match(finished.summary.summaryText, /支持掌握/);
  assert.match(finished.summary.summaryText, /复习建议/);
  assert.deepEqual(finished.summary.suggestions, [{
    title: '两位数的数位',
    status: 'mastered',
    reason: 'mastery_review_scheduled',
    reviewDueAt: '2026-01-08T08:00:00.000Z',
  }]);

  const learner = store.readLearner();
  assert.equal(learner.revision, 1);
  const state = learner.conceptStates[0];
  assert.equal(state.status, 'mastered');
  assert.equal(state.confidence, 0.95);
  assert.equal(state.lastTransition.from, 'unknown');
  assert.equal(state.lastTransition.to, 'mastered');
  const accepted = store
    .listLearningEvidence(plan.sessionId)
    .find(row => row.status === 'accepted');
  assert.ok(state.lastTransition.evidenceIds.includes(accepted.evidenceId));
  assert.equal(accepted.resolution.decidedBy, 'deterministic_rule');

  const eventIds = new Set(
    store.listLearningEvents(plan.sessionId).map(event => event.eventId),
  );
  assert.ok(accepted.eventIds.every(id => eventIds.has(id)));
  const chainEvents = store
    .listLearningEvents(plan.sessionId)
    .filter(event => accepted.eventIds.includes(event.eventId));
  const presentedEvent = chainEvents.find(event => event.kind === 'assessment.presented');
  const responseEvent = chainEvents.find(event => event.kind === 'learner.response');
  assert.ok(presentedEvent);
  assert.ok(responseEvent);
  assert.equal(responseEvent.payload.assessmentId, presentedEvent.payload.assessmentId);
  assert.ok(responseEvent.sequence > presentedEvent.sequence);

  assert.equal(
    store.listLearningEvents(plan.sessionId)
      .filter(event => event.kind === 'session.completed').length,
    1,
  );
  assert.equal(store.readSession(plan.sessionId).plan.status, 'completed');

  const restoredDone = service.restore(plan.courseId);
  assert.equal(restoredDone.restored, true);
  assert.equal(restoredDone.completed, true);
  assert.equal(restoredDone.summary.summaryText, finished.summary.summaryText);
  assert.equal(restoredDone.summary.aiTraceId, finished.summary.aiTraceId);

  const finishedAgain = await service.finish({
    sessionId: plan.sessionId,
    requestId: 'finish-1',
  });
  assert.equal(finishedAgain.finished, true);
  assert.equal(finishedAgain.summary.summaryText, finished.summary.summaryText);
  const finishedFresh = await service.finish({
    sessionId: plan.sessionId,
    requestId: 'finish-2',
  });
  assert.equal(finishedFresh.finished, true);
  assert.equal(finishedFresh.summary.summaryText, finished.summary.summaryText);
  assert.equal(
    store.listLearningEvents(plan.sessionId)
      .filter(event => event.kind === 'session.completed').length,
    1,
  );
});

test('post-session enforces the hint ladder and keeps the learner model honest when help was used', async (context) => {
  const bundle = await fixture();
  const { store, plan } = await openWorld(context, bundle, (next) => {
    next.assessmentPlan[0].maximumHints = 2;
  });
  const service = postService(store, bundle, { aiHarness: goodEvidenceHarness(bundle) });

  const started = service.start({ sessionId: plan.sessionId });
  assert.equal(started.advanced, true);
  assert.equal(started.verification.current.hintCount, 0);

  const hintOne = service.hint({ sessionId: plan.sessionId, requestId: 'hint-1' });
  assert.equal(hintOne.recorded, true);
  assert.equal(hintOne.verification.current.hintCount, 1);
  const hintDuplicate = service.hint({ sessionId: plan.sessionId, requestId: 'hint-1' });
  assert.equal(hintDuplicate.recorded, false);
  const hintTwo = service.hint({ sessionId: plan.sessionId, requestId: 'hint-2' });
  assert.equal(hintTwo.verification.current.hintCount, 2);
  assert.throws(
    () => service.hint({ sessionId: plan.sessionId, requestId: 'hint-3' }),
    error => error instanceof PostSessionServiceError && error.statusCode === 409,
  );

  const answered = await service.respond({
    sessionId: plan.sessionId,
    requestId: 'answer-1',
    response: '2 表示两个十，4 表示四个一',
  });
  const item = answered.verification.items[0];
  assert.equal(item.status, 'answered');
  assert.equal(item.judgment, 'supports_mastery');
  assert.equal(item.decision, 'rejected');
  assert.equal(item.ruleId, 'independence-inconsistent-v1');
  assert.equal(answered.verification.current.answered, true);

  assert.deepEqual(
    store.listLearningEvidence(plan.sessionId).map(row => row.status),
    ['rejected'],
  );

  const continued = service.next({
    sessionId: plan.sessionId,
    requestId: 'next-1',
    action: 'continue',
  });
  assert.equal(continued.advanced, false);
  assert.equal(continued.phase, 'post_session');

  const finished = await service.finish({ sessionId: plan.sessionId, requestId: 'finish-1' });
  assert.equal(finished.finished, true);
  assert.equal(finished.completed, true);
  assert.equal(finished.summary.mode, 'ai_augmented');
  assert.deepEqual(finished.summary.suggestions, [{
    title: '两位数的数位',
    status: 'unknown',
    reason: 'not_assessed',
  }]);
  assert.deepEqual(store.readLearner(), bundle.learnerBefore);

  assert.deepEqual(store.listLearningEvents(plan.sessionId).map(event => event.kind), [
    'assessment.presented',
    'hint.given',
    'hint.given',
    'learner.response',
    'ai.call_completed',
    'assessment.graded',
    'ai.call_completed',
    'session.completed',
  ]);
});

test('post-session survives AI failure, skips, and restarts while keeping the learner model honest', async (context) => {
  const bundle = await fixture();
  const { store, plan } = await openWorld(context, bundle, (next) => {
    next.assessmentPlan[0].maximumHints = 1;
    next.assessmentPlan.push({
      assessmentId: 'assessment-second',
      conceptId: next.assessmentPlan[0].conceptId,
      purpose: '再次确认学习目标',
      successCriteria: '第二次独立说明',
      maximumHints: 1,
    });
  });
  const service = postService(store, bundle, { aiHarness: failingHarness() });

  const started = service.start({ sessionId: plan.sessionId });
  assert.equal(started.advanced, true);
  assert.equal(started.verification.current.assessmentId, 'assessment-place-value');

  const failed = await service.respond({
    sessionId: plan.sessionId,
    requestId: 'answer-1',
    response: '第一次回答',
  });
  assert.equal(failed.recorded, true);
  assert.equal(failed.phase, 'recoverable_failure');
  assert.equal(failed.verification.items[0].status, 'answered');
  assert.equal(failed.verification.items[0].judgment, undefined);
  assert.equal(store.listLearningEvidence(plan.sessionId).length, 0);

  const restarted = postService(store, bundle, { aiHarness: failingHarness() });
  const resumed = restarted.restore(plan.courseId);
  assert.equal(resumed.restored, true);
  assert.equal(resumed.completed, false);
  assert.equal(resumed.phase, 'recoverable_failure');
  assert.equal(resumed.verification.items[0].status, 'answered');
  assert.equal(resumed.verification.current, null);

  const continued = restarted.next({
    sessionId: plan.sessionId,
    requestId: 'next-continue',
    action: 'continue',
  });
  assert.equal(continued.advanced, true);
  assert.equal(continued.phase, 'practice');
  assert.equal(continued.verification.current.assessmentId, 'assessment-second');

  const skipped = restarted.next({
    sessionId: plan.sessionId,
    requestId: 'next-skip',
    action: 'skip',
  });
  assert.equal(skipped.advanced, false);
  assert.equal(skipped.phase, 'post_session');
  assert.equal(skipped.verification.items[0].status, 'answered');
  assert.equal(skipped.verification.items[1].status, 'skipped');

  const finished = await restarted.finish({
    sessionId: plan.sessionId,
    requestId: 'finish-1',
  });
  assert.equal(finished.finished, true);
  assert.equal(finished.summary.mode, 'deterministic_fallback');
  assert.equal(finished.summary.aiTraceId, undefined);
  assert.match(finished.summary.summaryText, /本课学习总结/);
  assert.match(finished.summary.summaryText, /选择了跳过/);
  assert.match(finished.summary.summaryText, /未能完成证据判定/);
  assert.deepEqual(finished.summary.suggestions, [{
    title: '两位数的数位',
    status: 'unknown',
    reason: 'not_assessed',
  }]);
  assert.deepEqual(store.readLearner(), bundle.learnerBefore);
  assert.equal(store.listLearningEvidence(plan.sessionId).length, 0);

  assert.deepEqual(store.listLearningEvents(plan.sessionId).map(event => event.kind), [
    'assessment.presented',
    'learner.response',
    'ai.call_completed',
    'assessment.presented',
    'learner.response',
    'ai.call_completed',
    'session.completed',
  ]);

  const restoredDone = restarted.restore(plan.courseId);
  assert.equal(restoredDone.restored, true);
  assert.equal(restoredDone.completed, true);
  assert.equal(restoredDone.summary.summaryText, finished.summary.summaryText);
});

test('post-session restore reports absence and rejects unknown sessions', async (context) => {
  const bundle = await fixture();
  const directory = await mkdtemp(path.join(tmpdir(), 'interactive-learning-post-empty-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const store = LocalDataStore.open(path.join(directory, 'learner.sqlite'));
  context.after(() => store.close());
  store.initializeLearner(bundle.learnerBefore);
  const service = postService(store, bundle);
  const plan = bundle.sessionPlan;

  assert.deepEqual(service.restore(plan.courseId), { restored: false });
  assert.throws(
    () => service.restore('course-unknown'),
    error => error instanceof PostSessionServiceError && error.statusCode === 404,
  );
  assert.throws(
    () => service.start({ sessionId: 'session-unknown' }),
    error => error instanceof PostSessionServiceError && error.statusCode === 404,
  );
  await assert.rejects(
    () => service.finish({ sessionId: plan.sessionId, requestId: 'finish-none' }),
    error => error instanceof PostSessionServiceError && error.statusCode === 404,
  );
});
