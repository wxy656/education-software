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
import { PreSessionCoordinator } from '../../src/pre-session/index.ts';
import { DeterministicSessionPlanner } from '../../src/session-planner/index.ts';
import { DeterministicTutorRuntime } from '../../src/tutor-runtime/index.ts';
import { validateContract } from '../../src/contracts/index.ts';
import { createPreSessionService } from '../../mvp/pre-session-service.js';
import { createInSessionService } from '../../mvp/in-session-service.js';
import {
  createPostSessionService,
} from '../../mvp/post-session-service.js';

// Phase 5 generality: the SAME universal services, deterministic modules, AI
// harness, provider set, evidence engine and local-data layer are driven end to
// end for a second course that differs from the primary-math course on subject,
// learner band and language. Only the course data, the Tutor Profile and the
// course language (which picks the fallback-summary locale) are new. No
// application code is duplicated for the second course.

const NOW = '2026-09-01T09:00:00Z';
const REVIEW_DUE_AT = '2026-09-08T09:00:00.000Z'; // NOW + 7-day default review interval
const SESSION_ID = 'session_5f5f5f5f-5f5f-4f5f-8f5f-5f5f5f5f5f50';
const COURSE_ID = 'course_5f5f5f5f-5f5f-4f5f-8f5f-5f5f5f5f5f01';
const MAIN_CONCEPT_ID = 'concept_5f5f5f5f-5f5f-4f5f-8f5f-5f5f5f5f5f03';
const PREREQUISITE_CONCEPT_ID = 'concept_5f5f5f5f-5f5f-4f5f-8f5f-5f5f5f5f5f04';
const LEARNER_ID = 'learner_5f5f5f5f-5f5f-4f5f-8f5f-5f5f5f5f5f06';
const MAIN_CONCEPT_TITLE = 'Polite clarification request';
const MAIN_ASSESSMENT_ID = `assessment-${MAIN_CONCEPT_ID}`;
const CJK = /[一-鿿]/;

async function fixtures() {
  const coursePackage = JSON.parse(await readFile(
    path.resolve('tests/fixtures/generality/workplace-english.course-package.v1.json'),
    'utf8',
  ));
  const tutorProfile = JSON.parse(await readFile(
    path.resolve('profiles/tutors/adult-workplace-english.v1.json'),
    'utf8',
  ));
  return { coursePackage, tutorProfile };
}

function learnerBefore() {
  return {
    schemaVersion: '1.0.0',
    learnerId: LEARNER_ID,
    revision: 0,
    updatedAt: NOW,
    profile: {
      // A Chinese adult learning English: the learner's language is zh, the
      // course's language is en. The fallback summary follows the course.
      primaryLanguage: 'zh-CN',
      ageBand: 'adult',
      accessibilityNeeds: [],
    },
    conceptStates: [
      { conceptId: MAIN_CONCEPT_ID, status: 'unknown', confidence: 0, evidenceIds: [] },
      { conceptId: PREREQUISITE_CONCEPT_ID, status: 'unknown', confidence: 0, evidenceIds: [] },
    ],
    observedMisconceptions: [],
    effectiveTeachingApproaches: [],
    interactionPreferences: [],
  };
}

function catalog(coursePackage) {
  return {
    listCourses: () => [{
      courseId: coursePackage.course.courseId,
      lessonId: coursePackage.lessons[0].lessonId,
    }],
    loadCourse: () => coursePackage,
  };
}

function demoHarness() {
  return new AIHarness({
    maxAttemptsPerProvider: 1,
    providers: [new DemoModelProvider({ now: () => new Date(NOW) })],
  });
}

function sessionPlanFromContext(request) {
  return request.context.find((section) => section.name === 'session_plan').value;
}

// Synthetic stand-in for a real provider that would propose acceptable mastery
// evidence. It reads the session plan (sessionId / learnerId / conceptId) from
// the request context because the plan is generated at runtime, and links the
// evidence to the real presented/response events referenced by the harness.
function goodEvidenceHarness() {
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
              content: 'Synthetic learner-facing summary for the second course.',
              actionProposals: [],
              candidateEvidence: [],
            },
          };
        }
        const plan = sessionPlanFromContext(request);
        const eventIds = request.inputRefs
          .filter((ref) => ref.startsWith('learning-event://'))
          .map((ref) => ref.slice('learning-event://'.length));
        counter += 1;
        return {
          ok: true,
          output: {
            actionProposals: [],
            candidateEvidence: [{
              schemaVersion: '1.0.0',
              evidenceId: `evidence_5f5f5f5f-5f5f-4f5f-8f5f-${counter.toString(16).padStart(12, '0')}`,
              sessionId: plan.sessionId,
              learnerId: plan.learnerId,
              conceptId: plan.learningObjectives[0].conceptId,
              createdAt: NOW,
              eventIds,
              evidenceType: 'assessment_result',
              judgment: 'supports_mastery',
              independence: 'independent',
              confidence: 0.95,
              rationale: 'Synthetic mastery evidence for the second course',
              proposedBy: 'ai_harness',
              status: 'candidate',
            }],
          },
        };
      },
    }],
  });
}

async function openWorld(context, coursePackage, tutorProfile) {
  const directory = await mkdtemp(path.join(tmpdir(), 'interactive-learning-generality-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const store = LocalDataStore.open(path.join(directory, 'learner.sqlite'));
  context.after(() => store.close());
  const learner = learnerBefore();
  store.initializeLearner(learner);
  store.saveCoursePackage(coursePackage);
  store.saveTutorProfile(tutorProfile);
  return { store, learner };
}

async function runPreSession(store, coursePackage, tutorProfile) {
  const coordinator = new PreSessionCoordinator({
    planner: new DeterministicSessionPlanner({
      createSessionId: () => SESSION_ID,
      now: () => NOW,
    }),
    aiHarness: demoHarness(),
    now: () => NOW,
  });
  const service = createPreSessionService({
    store,
    coordinator,
    courseCatalog: catalog(coursePackage),
    tutorProfile,
  });

  const prepared = await service.prepare(COURSE_ID);
  const warmup = service.respond({
    sessionId: SESSION_ID,
    assessmentId: prepared.warmup.items[0].assessmentId,
    response: 'I notice a date can be vague when only a weekday is given.',
  });
  const started = service.start({ sessionId: SESSION_ID });
  return { prepared, warmup, started };
}

async function runInSession(store, coursePackage, tutorProfile) {
  const service = createInSessionService({
    store,
    runtime: new DeterministicTutorRuntime(),
    aiHarness: demoHarness(),
    courseCatalog: catalog(coursePackage),
    tutorProfile,
    now: () => NOW,
  });

  const stored = store.readSession(SESSION_ID);
  stored.plan.assessmentPlan[0].preparedQuestion = {
    text: 'How would you politely ask to clarify a deadline?',
    basis: {
      revision: 'fixture-v1',
      criteria: 'Ask a direct question using polite language.',
      sourceRefs: [coursePackage.materials[0].mediaRef],
    },
  };
  store.saveSession(stored);
  const restored = service.restore(COURSE_ID);
  const asked = await service.ask({
    sessionId: SESSION_ID,
    requestId: 'e2e-question',
    text: 'How do I ask a colleague to clarify a deadline politely?',
    positionMs: 12_000,
  });
  service.resume({
    sessionId: SESSION_ID,
    requestId: 'e2e-question-resume',
    positionMs: 12_000,
  });
  const practiced = await service.practice({
    sessionId: SESSION_ID,
    requestId: 'e2e-practice',
    positionMs: 12_500,
  });
  await service.respond({
    sessionId: SESSION_ID,
    requestId: 'e2e-practice-answer',
    response: 'Could you please clarify the deadline you mentioned?',
    positionMs: 12_500,
  });
  const resumed = service.resume({
    sessionId: SESSION_ID,
    requestId: 'e2e-practice-resume',
    positionMs: 18_000,
  });
  return { restored, asked, practiced, resumed };
}

async function runPostSession(store, coursePackage, tutorProfile, aiHarness) {
  const service = createPostSessionService({
    store,
    runtime: new DeterministicTutorRuntime(),
    aiHarness,
    evidenceEngine: new DeterministicEvidenceEngine({ now: () => NOW }),
    coordinator: new PostSessionCoordinator({ now: () => NOW }),
    courseCatalog: catalog(coursePackage),
    tutorProfile,
    now: () => NOW,
  });

  const restored = service.restore(COURSE_ID);
  const started = service.start({ sessionId: SESSION_ID });
  const answered = await service.respond({
    sessionId: SESSION_ID,
    requestId: 'e2e-verify',
    response: 'I would say: "Could you please clarify the deadline you mentioned?"',
  });
  const continued = service.next({
    sessionId: SESSION_ID,
    requestId: 'e2e-next',
    action: 'continue',
  });
  const finished = await service.finish({
    sessionId: SESSION_ID,
    requestId: 'e2e-finish',
  });
  return { restored, started, answered, continued, finished };
}

test('second course (workplace English) course package, tutor profile, and learner model are contract-valid', async () => {
  const { coursePackage, tutorProfile } = await fixtures();
  const learner = learnerBefore();
  assert.equal(validateContract('coursePackage', coursePackage).ok, true,
    'course package must satisfy course-package.schema.json');
  assert.equal(validateContract('tutorProfile', tutorProfile).ok, true,
    'tutor profile must satisfy tutor-profile.schema.json');
  assert.equal(validateContract('learnerModel', learner).ok, true,
    'learner model must satisfy learner-model.schema.json');
  // The course's declared language is what drives the fallback-summary locale.
  assert.equal(coursePackage.course.profile.primaryLanguage, 'en-US');
});

test('generality: the English course completes pre/in/post and, with accepted evidence, updates the learner model', async (context) => {
  const { coursePackage, tutorProfile } = await fixtures();
  const { store, learner } = await openWorld(context, coursePackage, tutorProfile);

  const { prepared, warmup, started } = await runPreSession(store, coursePackage, tutorProfile);
  assert.equal(prepared.status, 'ready');
  assert.equal(prepared.warmup.visible, true);
  assert.equal(prepared.warmup.items.length, 1);
  assert.equal(prepared.warmup.items[0].conceptId, PREREQUISITE_CONCEPT_ID);
  assert.equal(warmup.recorded, true);
  assert.equal(started.started, true);
  assert.equal(started.status, 'playing');
  const preSession = store.readSession(SESSION_ID);
  assert.equal(preSession.plan.status, 'active');
  assert.equal(preSession.runtimeState.phase, 'playing');

  const inSession = await runInSession(store, coursePackage, tutorProfile);
  assert.equal(inSession.restored.restored, true);
  assert.equal(inSession.restored.phase, 'playing');
  assert.equal(inSession.asked.phase, 'tutor_intervention');
  assert.match(inSession.asked.activeInteraction.text, /Demo tutor received/);
  assert.equal(inSession.practiced.phase, 'practice');
  assert.equal(inSession.practiced.activeInteraction.assessment.assessmentId, MAIN_ASSESSMENT_ID);
  assert.equal(inSession.practiced.activeInteraction.assessment.maximumHints, 2);
  assert.equal(inSession.resumed.phase, 'playing');
  assert.equal(inSession.resumed.activeInteraction, null);
  // Phase 4.3 records facts only: no evidence, learner model untouched.
  assert.equal(store.listLearningEvidence(SESSION_ID).length, 0);
  assert.deepEqual(store.readLearner(), learner);

  const post = await runPostSession(store, coursePackage, tutorProfile, goodEvidenceHarness());
  assert.equal(post.restored.restored, true);
  assert.equal(post.restored.readyToStart, true);
  assert.equal(post.restored.phase, 'playing');
  assert.equal(post.started.advanced, true);
  assert.equal(post.started.phase, 'practice');
  assert.equal(post.started.verification.current.assessmentId, MAIN_ASSESSMENT_ID);
  assert.equal(post.started.verification.items.length, 1);
  assert.equal(post.started.verification.items[0].status, 'pending');

  const verified = post.answered.verification.items[0];
  assert.equal(verified.status, 'answered');
  assert.equal(verified.judgment, 'supports_mastery');
  assert.equal(verified.decision, 'accepted');
  assert.equal(verified.ruleId, 'accept-traceable-evidence-v1');
  assert.ok(verified.evidenceId);
  assert.equal(post.continued.advanced, false);
  assert.equal(post.continued.phase, 'post_session');
  assert.equal(post.continued.verification.current, null);

  const finished = post.finished;
  assert.equal(finished.finished, true);
  assert.equal(finished.completed, true);
  assert.equal(finished.phase, 'completed');
  assert.equal(finished.summary.mode, 'ai_augmented');
  assert.ok(finished.summary.aiTraceId);
  // English fallback summary (course language en-US) with no Chinese text.
  assert.match(finished.summary.summaryText, /Synthetic learner-facing summary for the second course/);
  assert.match(finished.summary.summaryText, /Learning summary for this lesson/);
  assert.match(finished.summary.summaryText, /changed from "not assessed" to "mastered"/);
  assert.match(finished.summary.summaryText, /scheduled for review in a later lesson/);
  assert.ok(!CJK.test(finished.summary.summaryText));
  assert.deepEqual(finished.summary.suggestions, [{
    title: MAIN_CONCEPT_TITLE,
    status: 'mastered',
    reason: 'mastery_review_scheduled',
    reviewDueAt: REVIEW_DUE_AT,
  }]);

  const updated = store.readLearner();
  assert.equal(updated.revision, 1);
  const mainState = updated.conceptStates.find((s) => s.conceptId === MAIN_CONCEPT_ID);
  assert.equal(mainState.status, 'mastered');
  assert.equal(mainState.confidence, 0.95);
  assert.equal(mainState.lastTransition.from, 'unknown');
  assert.equal(mainState.lastTransition.to, 'mastered');
  assert.equal(mainState.reviewDueAt, REVIEW_DUE_AT);
  const prerequisiteState = updated.conceptStates.find((s) => s.conceptId === PREREQUISITE_CONCEPT_ID);
  assert.equal(prerequisiteState.status, 'unknown');
  assert.deepEqual(prerequisiteState.evidenceIds, []);

  // The accepted evidence is deterministically decided and traceable to events.
  const accepted = store
    .listLearningEvidence(SESSION_ID)
    .find((evidence) => evidence.status === 'accepted');
  assert.ok(accepted, 'expected one accepted piece of evidence');
  assert.equal(accepted.conceptId, MAIN_CONCEPT_ID);
  assert.equal(accepted.resolution.decidedBy, 'deterministic_rule');
  assert.equal(accepted.resolution.ruleId, 'accept-traceable-evidence-v1');
  assert.ok(mainState.lastTransition.evidenceIds.includes(accepted.evidenceId));
  const eventIds = new Set(
    store.listLearningEvents(SESSION_ID).map((event) => event.eventId),
  );
  assert.ok(accepted.eventIds.every((id) => eventIds.has(id)));
  const chain = store
    .listLearningEvents(SESSION_ID)
    .filter((event) => accepted.eventIds.includes(event.eventId));
  const presentedEvent = chain.find((event) => event.kind === 'assessment.presented');
  const responseEvent = chain.find((event) => event.kind === 'learner.response');
  assert.ok(presentedEvent);
  assert.ok(responseEvent);
  assert.equal(responseEvent.payload.assessmentId, presentedEvent.payload.assessmentId);
  assert.equal(responseEvent.payload.assessmentId, MAIN_ASSESSMENT_ID);
  assert.ok(responseEvent.sequence > presentedEvent.sequence);

  assert.equal(store.readSession(SESSION_ID).plan.status, 'completed');
  assert.equal(
    store.listLearningEvents(SESSION_ID)
      .filter((event) => event.kind === 'session.completed').length,
    1,
  );
});

test('generality: the English course completes on the pure demo provider and keeps the learner model honest', async (context) => {
  const { coursePackage, tutorProfile } = await fixtures();
  const { store, learner } = await openWorld(context, coursePackage, tutorProfile);

  await runPreSession(store, coursePackage, tutorProfile);
  await runInSession(store, coursePackage, tutorProfile);

  // The whole post-session phase runs on the domain-neutral DemoModelProvider,
  // exactly as it would without an API key.
  const post = await runPostSession(store, coursePackage, tutorProfile, demoHarness());
  assert.equal(post.restored.readyToStart, true);
  assert.equal(post.started.phase, 'practice');

  const verified = post.answered.verification.items[0];
  assert.equal(verified.status, 'answered');
  assert.equal(verified.judgment, 'inconclusive');
  assert.equal(verified.decision, 'rejected');
  assert.equal(verified.ruleId, 'judgment-inconclusive-v1');

  const finished = post.finished;
  assert.equal(finished.finished, true);
  assert.equal(finished.completed, true);
  assert.equal(finished.phase, 'completed');
  assert.equal(finished.summary.mode, 'ai_augmented');
  assert.match(finished.summary.summaryText, /Demo summary completed for Synthetic Workplace English/);
  assert.match(finished.summary.summaryText, /Learning summary for this lesson/);
  assert.match(finished.summary.summaryText, /No knowledge-state changes after this lesson/);
  assert.match(finished.summary.summaryText, /not assessed yet/);
  assert.ok(!CJK.test(finished.summary.summaryText));
  assert.deepEqual(finished.summary.suggestions, [{
    title: MAIN_CONCEPT_TITLE,
    status: 'unknown',
    reason: 'not_assessed',
  }]);

  // The demo's inconclusive evidence is rejected by the deterministic rule, so
  // the learner model is honestly unchanged.
  assert.deepEqual(store.readLearner(), learner);
  assert.equal(
    store.listLearningEvidence(SESSION_ID)
      .filter((evidence) => evidence.status === 'accepted').length,
    0,
  );
  const rejected = store
    .listLearningEvidence(SESSION_ID)
    .find((evidence) => evidence.status === 'rejected');
  assert.ok(rejected, 'expected the demo candidate to be rejected');
  assert.equal(rejected.resolution.ruleId, 'judgment-inconclusive-v1');
  assert.equal(store.readSession(SESSION_ID).plan.status, 'completed');
});
