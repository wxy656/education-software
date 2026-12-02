import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import test from 'node:test';

import { AIHarness } from '../../src/ai-harness/index.ts';
import { LocalDataStore } from '../../src/local-data/index.ts';
import { DemoModelProvider } from '../../src/model-providers/index.ts';
import { DeterministicTutorRuntime } from '../../src/tutor-runtime/index.ts';
import { createInSessionService } from '../../mvp/in-session-service.js';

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

function service(store, bundle, aiHarness) {
  return createInSessionService({
    store,
    runtime: new DeterministicTutorRuntime(),
    aiHarness: aiHarness || new AIHarness({
      providers: [new DemoModelProvider({ now: () => new Date('2026-01-01T08:00:00Z') })],
    }),
    courseCatalog: catalog(bundle),
    tutorProfile: bundle.tutorProfile,
    now: () => '2026-01-01T08:00:00Z',
  });
}

test('in-session service persists questions, ASR correction, planned intervention, practice, review, and restart recovery', async context => {
  const directory = await mkdtemp(path.join(tmpdir(), 'interactive-learning-in-session-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const bundle = await fixture();
  const learnerBefore = structuredClone(bundle.learnerBefore);
  const activePlan = structuredClone(bundle.sessionPlan);
  activePlan.status = 'active';
  const [assessment] = activePlan.assessmentPlan;
  assessment.maximumHints = 2;
  const [segment] = bundle.coursePackage.mediaSegments;
  const basis = { revision: 'fixture-v1', criteria: 'Explain the concept', sourceRefs: [bundle.coursePackage.materials[0].mediaRef] };
  segment.questionCue = { atMs: 12_500, question: 'What is shown in this segment?', assessmentBasis: basis };
  assessment.preparedQuestion = { text: 'Explain the concept in your own words.', basis };
  const store = LocalDataStore.open(path.join(directory, 'learner.sqlite'));
  context.after(() => store.close());
  store.initializeLearner(bundle.learnerBefore);
  store.saveCoursePackage(bundle.coursePackage);
  store.saveTutorProfile(bundle.tutorProfile);
  store.saveSession({
    plan: activePlan,
    runtimeState: { sessionId: activePlan.sessionId, phase: 'playing', sequence: 0 },
    playbackPositionMs: 11_000,
  });

  let runtimeService = service(store, bundle);
  assert.equal(runtimeService.restore(activePlan.courseId).restored, true);
  const asked = await runtimeService.ask({
    sessionId: activePlan.sessionId,
    requestId: 'question-1',
    text: 'Please explain this segment',
    positionMs: 12_000,
  });
  assert.equal(asked.phase, 'tutor_intervention');
  assert.match(asked.activeInteraction.text, /Demo tutor received/);
  assert.deepEqual(
    store.listLearningEvents(activePlan.sessionId).map(event => event.kind),
    ['learner.question', 'dialogue.action_accepted', 'ai.call_completed', 'tutor.explanation', 'dialogue.action_accepted'],
  );
  const followUp = await runtimeService.ask({
    sessionId: activePlan.sessionId,
    requestId: 'question-follow-up',
    text: 'A follow-up during the same interaction',
    positionMs: 12_100,
  });
  assert.equal(followUp.phase, 'tutor_intervention');
  assert.equal(
    followUp.activeInteraction.interactionId,
    asked.activeInteraction.interactionId,
  );
  const eventsBeforeDuplicate = store.listLearningEvents(activePlan.sessionId);
  const duplicate = await runtimeService.ask({
    sessionId: activePlan.sessionId,
    requestId: 'question-1',
    text: 'Must not be duplicated',
    positionMs: 12_000,
  });
  assert.equal(duplicate.recorded, false);
  assert.deepEqual(store.listLearningEvents(activePlan.sessionId), eventsBeforeDuplicate);

  runtimeService.resume({
    sessionId: activePlan.sessionId,
    requestId: 'resume-1',
    positionMs: 12_000,
  });
  const intervention = activePlan.plannedInterventions[0];
  const prompted = runtimeService.intervene({
    sessionId: activePlan.sessionId,
    interventionId: intervention.interventionId,
    requestId: 'intervention-1',
    positionMs: 12_500,
  });
  assert.equal(prompted.triggered, true);
  const promptedAgain = runtimeService.intervene({
    sessionId: activePlan.sessionId,
    interventionId: intervention.interventionId,
    requestId: 'intervention-2',
    positionMs: 12_600,
  });
  assert.equal(promptedAgain.triggered, false);

  const practice = await runtimeService.practice({
    sessionId: activePlan.sessionId,
    requestId: 'practice-1',
    positionMs: 12_500,
  });
  assert.equal(practice.phase, 'practice');
  assert.equal(practice.activeInteraction.assessment.maximumHints, 2);
  runtimeService.hint({
    sessionId: activePlan.sessionId,
    requestId: 'hint-1',
    positionMs: 12_500,
  });
  await runtimeService.respond({
    sessionId: activePlan.sessionId,
    requestId: 'answer-1',
    response: 'Synthetic answer',
    positionMs: 12_500,
  });
  const reviewed = runtimeService.review({
    sessionId: activePlan.sessionId,
    requestId: 'review-1',
    mediaSegmentId: activePlan.focusMediaSegmentIds[0],
    positionMs: 12_500,
  });
  assert.equal(reviewed.phase, 'reviewing');
  assert.ok(reviewed.effects.some(effect => effect.kind === 'player.seek'));

  runtimeService = service(store, bundle);
  const restored = runtimeService.restore(activePlan.courseId);
  assert.equal(restored.restored, true);
  assert.equal(restored.phase, 'reviewing');
  assert.equal(restored.activeInteraction.interactionId, reviewed.activeInteraction.interactionId);
  assert.equal(restored.interventions[0].triggered, true);
  runtimeService.resume({
    sessionId: activePlan.sessionId,
    requestId: 'resume-2',
    positionMs: 12_500,
  });

  const listening = runtimeService.listen({
    sessionId: activePlan.sessionId,
    positionMs: 14_000,
    action: 'start',
  });
  assert.equal(listening.phase, 'tutor_intervention');
  assert.equal(listening.dialogue.status, 'active');
  await assert.rejects(
    runtimeService.ask({
      sessionId: activePlan.sessionId,
      requestId: 'unconfirmed-voice',
      text: 'unconfirmed',
      positionMs: 14_000,
      speechInput: { source: 'live_asr', confirmationStatus: 'unconfirmed' },
    }),
    error => error.statusCode === 400,
  );

  const voiced = await runtimeService.ask({
    sessionId: activePlan.sessionId,
    requestId: 'question-voice',
    text: 'final corrected text',
    positionMs: 14_000,
    speechInput: {
      source: 'live_asr',
      providerMode: 'browser_streaming',
      confirmationStatus: 'learner_confirmed',
      originalText: 'original recognition',
      finalText: 'final corrected text',
      corrected: true,
      eligibleForHighWeightEvidence: false,
      evidenceEligibilityBlockers: ['asr_quality_gate_incomplete'],
    },
  });
  assert.equal(voiced.phase, 'tutor_intervention');
  const events = store.listLearningEvents(activePlan.sessionId);
  assert.ok(events.some(event => event.kind === 'asr.transcript_created'));
  assert.ok(events.some(event => event.kind === 'asr.transcript_corrected'));
  assert.ok(events.some(event => event.kind === 'hint.given'));
  assert.ok(events.some(event => event.kind === 'tutor.explanation' && event.payload.answerReview));
  assert.equal(store.listLearningEvidence(activePlan.sessionId).length, 0);
  assert.deepEqual(store.readLearner(), learnerBefore);
});

test('Provider failure leaves a recoverable interaction that can explicitly return to playback', async context => {
  const directory = await mkdtemp(path.join(tmpdir(), 'interactive-learning-in-session-failure-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const bundle = await fixture();
  const activePlan = structuredClone(bundle.sessionPlan);
  activePlan.status = 'active';
  const store = LocalDataStore.open(path.join(directory, 'learner.sqlite'));
  context.after(() => store.close());
  store.initializeLearner(bundle.learnerBefore);
  store.saveCoursePackage(bundle.coursePackage);
  store.saveTutorProfile(bundle.tutorProfile);
  store.saveSession({
    plan: activePlan,
    runtimeState: { sessionId: activePlan.sessionId, phase: 'playing', sequence: 0 },
    playbackPositionMs: 12_000,
  });
  const capability = new DemoModelProvider().capability;
  const failingHarness = new AIHarness({
    maxAttemptsPerProvider: 1,
    providers: [{
      capability,
      modelRef: 'synthetic-failure',
      async invoke() {
        return { ok: false, code: 'provider_unavailable', message: 'synthetic', recoverable: true };
      },
    }],
  });
  const runtimeService = service(store, bundle, failingHarness);
  const failed = await runtimeService.ask({
    sessionId: activePlan.sessionId,
    requestId: 'failure-question',
    text: 'This will fail safely',
    positionMs: 12_000,
  });
  assert.equal(failed.phase, 'recoverable_failure');
  assert.equal(failed.activeInteraction.failureCode, 'unavailable');
  const resumed = runtimeService.resume({
    sessionId: activePlan.sessionId,
    requestId: 'failure-resume',
    positionMs: 12_000,
  });
  assert.equal(resumed.phase, 'playing');
  assert.equal(resumed.activeInteraction, null);
  assert.equal(store.listLearningEvidence(activePlan.sessionId).length, 0);
});
