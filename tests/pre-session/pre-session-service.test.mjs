import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import test from 'node:test';

import { AIHarness } from '../../src/ai-harness/index.ts';
import { LocalDataStore } from '../../src/local-data/index.ts';
import { DemoModelProvider } from '../../src/model-providers/index.ts';
import { PreSessionCoordinator } from '../../src/pre-session/index.ts';
import { DeterministicSessionPlanner } from '../../src/session-planner/index.ts';
import { createPreSessionService } from '../../mvp/pre-session-service.mjs';

const SESSION_ID = 'session_11111111-1111-4111-8111-111111111150';
const FIXED_TIME = '2026-01-01T08:00:00Z';
const EVENT_IDS = [
  'event_11111111-1111-4111-8111-111111111151',
  'event_11111111-1111-4111-8111-111111111152',
  'event_11111111-1111-4111-8111-111111111153',
  'event_11111111-1111-4111-8111-111111111154',
  'event_11111111-1111-4111-8111-111111111155',
];
const PREREQUISITE_IDS = [
  'concept_11111111-1111-4111-8111-111111111160',
  'concept_11111111-1111-4111-8111-111111111161',
];

async function fixtureWithPrerequisites() {
  const fixture = JSON.parse(await readFile(
    path.resolve('contracts/examples/primary-math.session.json'),
    'utf8',
  ));
  fixture.coursePackage.concepts[0].prerequisiteConceptIds = [...PREREQUISITE_IDS];
  for (const [index, conceptId] of PREREQUISITE_IDS.entries()) {
    fixture.coursePackage.concepts.push({
      conceptId,
      title: `Synthetic prerequisite ${index + 1}`,
      learningObjectives: [`Demonstrate prerequisite ${index + 1}`],
      prerequisiteConceptIds: [],
      sourceRefs: [`manual-annotation://pre-session-service/prerequisite-${index + 1}`],
    });
    fixture.learnerBefore.conceptStates.push({
      conceptId,
      status: 'unknown',
      confidence: 0,
      evidenceIds: [],
    });
  }
  return fixture;
}

test('MVP service persists preparation, partial warmup, skip, and direct start without changing learner state', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'interactive-learning-pre-session-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const fixture = await fixtureWithPrerequisites();
  const learnerBefore = structuredClone(fixture.learnerBefore);
  const store = LocalDataStore.open(path.join(directory, 'learner.sqlite'));
  context.after(() => store.close());
  store.initializeLearner(fixture.learnerBefore);
  let eventIndex = 0;
  const coordinator = new PreSessionCoordinator({
    planner: new DeterministicSessionPlanner({
      createSessionId: () => SESSION_ID,
      now: () => FIXED_TIME,
    }),
    aiHarness: new AIHarness({
      providers: [new DemoModelProvider({ now: () => new Date(FIXED_TIME) })],
    }),
    createEventId: () => EVENT_IDS[eventIndex++],
    now: () => FIXED_TIME,
  });
  const courseCatalog = {
    listCourses: () => [{
      courseId: fixture.coursePackage.course.courseId,
      lessonId: fixture.coursePackage.lessons[0].lessonId,
    }],
    loadCourse: () => fixture.coursePackage,
  };
  const service = createPreSessionService({
    store,
    coordinator,
    courseCatalog,
    tutorProfile: fixture.tutorProfile,
  });

  const prepared = await service.prepare(fixture.coursePackage.course.courseId);
  assert.equal(prepared.status, 'ready');
  assert.equal(prepared.warmup.items.length, 2);
  assert.equal(prepared.warmup.items.some((item) => 'successCriteria' in item), false);
  assert.equal(store.readSession(SESSION_ID).runtimeState.phase, 'pre_session');
  assert.equal(store.listLearningEvents(SESSION_ID).length, 2);

  const answeredId = prepared.warmup.items[0].assessmentId;
  const answered = service.respond({
    sessionId: SESSION_ID,
    assessmentId: answeredId,
    response: 'Synthetic learner response',
  });
  assert.equal(answered.recorded, true);
  assert.equal(store.listLearningEvents(SESSION_ID).length, 3);
  const duplicate = service.respond({
    sessionId: SESSION_ID,
    assessmentId: answeredId,
    response: 'A duplicate response that must not be appended',
  });
  assert.equal(duplicate.recorded, false);
  assert.equal(store.listLearningEvents(SESSION_ID).length, 3);

  const started = service.start({ sessionId: SESSION_ID });
  assert.equal(started.started, true);
  assert.equal(started.status, 'playing');
  const events = store.listLearningEvents(SESSION_ID);
  assert.deepEqual(events.map(({ kind, sequence }) => ({ kind, sequence })), [
    { kind: 'session.started', sequence: 0 },
    { kind: 'ai.call_completed', sequence: 1 },
    { kind: 'learner.response', sequence: 2 },
    { kind: 'learner.response', sequence: 3 },
    { kind: 'playback.started', sequence: 4 },
  ]);
  assert.equal(events[2].payload.eligibleForLearnerModelUpdate, false);
  assert.equal(events[3].payload.responseStatus, 'skipped');
  assert.equal(store.listLearningEvidence(SESSION_ID).length, 0);
  assert.deepEqual(store.readLearner(), learnerBefore);
  const storedSession = store.readSession(SESSION_ID);
  assert.equal(storedSession.plan.status, 'active');
  assert.equal(storedSession.runtimeState.phase, 'playing');

  const replayedStart = service.start({ sessionId: SESSION_ID });
  assert.equal(replayedStart.started, false);
  assert.equal(store.listLearningEvents(SESSION_ID).length, 5);
  assert.throws(
    () => service.respond({
      sessionId: SESSION_ID,
      assessmentId: prepared.warmup.items[1].assessmentId,
      response: 'Too late',
    }),
    (error) => error.statusCode === 409,
  );
});
