import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { AIHarness } from "../../src/ai-harness/index.js";
import {
  type CoursePackage,
  type LearnerModel,
  type SessionPlan,
  type TutorProfile,
  validateContract,
} from "../../src/contracts/index.js";
import { DemoModelProvider } from "../../src/model-providers/index.js";
import type { AIHarnessPort } from "../../src/modules/index.js";
import { PreSessionCoordinator } from "../../src/pre-session/index.js";
import { DeterministicSessionPlanner } from "../../src/session-planner/index.js";

interface FixtureBundle {
  coursePackage: CoursePackage;
  learnerBefore: LearnerModel;
  tutorProfile: TutorProfile;
  sessionPlan: SessionPlan;
}

const SESSION_ID = "session_11111111-1111-4111-8111-111111111130";
const FIXED_TIME = "2026-01-01T08:00:00Z";
const EVENT_IDS = [
  "event_11111111-1111-4111-8111-111111111131",
  "event_11111111-1111-4111-8111-111111111132",
  "event_11111111-1111-4111-8111-111111111133",
  "event_11111111-1111-4111-8111-111111111134",
  "event_11111111-1111-4111-8111-111111111135",
] as const;
const PREREQUISITE_IDS = [
  "concept_11111111-1111-4111-8111-111111111140",
  "concept_11111111-1111-4111-8111-111111111141",
  "concept_11111111-1111-4111-8111-111111111142",
] as const;

async function loadFixture(): Promise<FixtureBundle> {
  return JSON.parse(
    await readFile(
      path.resolve("contracts/examples/primary-math.session.json"),
      "utf8",
    ),
  ) as FixtureBundle;
}

function requestFor(fixture: FixtureBundle) {
  return {
    coursePackage: fixture.coursePackage,
    lessonId: fixture.coursePackage.lessons[0]!.lessonId,
    learnerModel: fixture.learnerBefore,
    tutorProfile: fixture.tutorProfile,
    plannerPolicyVersion: "deterministic-v1",
  };
}

function coordinator(
  aiHarness: AIHarnessPort = new AIHarness({
    providers: [new DemoModelProvider({ now: () => new Date(FIXED_TIME) })],
  }),
): PreSessionCoordinator {
  let eventIndex = 0;
  return new PreSessionCoordinator({
    planner: new DeterministicSessionPlanner({
      createSessionId: () => SESSION_ID,
      now: () => FIXED_TIME,
    }),
    aiHarness,
    createEventId: () => EVENT_IDS[eventIndex++]!,
    now: () => FIXED_TIME,
  });
}

function valueOf<T>(result: { ok: true; value: T } | { ok: false }): T {
  assert.equal(result.ok, true);
  return (result as { ok: true; value: T }).value;
}

function withPrerequisites(fixture: FixtureBundle): FixtureBundle {
  const next = structuredClone(fixture);
  next.coursePackage.concepts[0]!.prerequisiteConceptIds = [
    ...PREREQUISITE_IDS,
  ];
  for (const [index, conceptId] of PREREQUISITE_IDS.entries()) {
    next.coursePackage.concepts.push({
      conceptId,
      title: `Synthetic prerequisite ${index + 1}`,
      learningObjectives: [`Demonstrate prerequisite ${index + 1}`],
      prerequisiteConceptIds: [],
      sourceRefs: [`manual-annotation://pre-session/prerequisite-${index + 1}`],
    });
    next.learnerBefore.conceptStates.push({
      conceptId,
      status: "unknown",
      confidence: 0,
      evidenceIds: [],
    });
  }
  return next;
}

test("background preparation exposes all required pre-video plan boundaries", async () => {
  const fixture = await loadFixture();
  const prepared = valueOf(
    await coordinator().prepare(requestFor(fixture)),
  );

  assert.equal(prepared.plan.status, "planned");
  assert.equal(prepared.runtimeState.phase, "pre_session");
  assert.equal(prepared.preparationMode, "ai_augmented");
  assert.match(prepared.preparationGuidance ?? "", /Demo preparation/);
  assert.deepEqual(
    prepared.overview.focusObjectives,
    prepared.plan.learningObjectives,
  );
  assert.deepEqual(
    prepared.overview.interventionConditions,
    prepared.plan.plannedInterventions,
  );
  assert.equal(
    prepared.overview.postSessionGoals.length,
    prepared.plan.assessmentPlan.length,
  );
  assert.equal(prepared.warmup.visible, false);
  assert.deepEqual(prepared.warmup.items, []);
  assert.deepEqual(
    prepared.initialEvents.map(({ kind, sequence }) => ({ kind, sequence })),
    [
      { kind: "session.started", sequence: 0 },
      { kind: "ai.call_completed", sequence: 1 },
    ],
  );
  for (const event of prepared.initialEvents) {
    assert.equal(validateContract("learningEvent", event).ok, true);
  }
});

test("Provider failure keeps the deterministic Session Plan ready", async () => {
  const fixture = await loadFixture();
  const unavailableHarness: AIHarnessPort = {
    async executeTeachingTask() {
      return {
        ok: false,
        error: {
          code: "unavailable",
          message: "Synthetic Provider outage",
          recoverable: true,
        },
      };
    },
  };
  const prepared = valueOf(
    await coordinator(unavailableHarness).prepare(requestFor(fixture)),
  );
  assert.equal(prepared.preparationMode, "deterministic_fallback");
  assert.equal(prepared.preparationGuidance, undefined);
  assert.equal(prepared.initialEvents[1]!.payload.status, "failed");
  assert.equal(prepared.initialEvents[1]!.payload.failureCode, "unavailable");
  assert.ok(prepared.overview.focusObjectives.length > 0);
  assert.ok(prepared.overview.postSessionGoals.length > 0);
});

test("warmup is prerequisite-only, capped at two, skippable, and never durable evidence", async () => {
  const fixture = withPrerequisites(await loadFixture());
  const learnerBefore = structuredClone(fixture.learnerBefore);
  const preSession = coordinator();
  const prepared = valueOf(
    await preSession.prepare(requestFor(fixture)),
  );

  assert.equal(prepared.plan.prerequisiteChecks.length, 3);
  assert.equal(prepared.warmup.visible, true);
  assert.equal(prepared.warmup.allowSkip, true);
  assert.equal(prepared.warmup.maximumQuestions, 2);
  assert.equal(prepared.warmup.items.length, 2);

  const answered = valueOf(preSession.createWarmupResponseEvent({
    prepared,
    assessmentId: prepared.warmup.items[0]!.assessmentId,
    response: "Synthetic learner response",
    sequence: 2,
    parentEventId: prepared.initialEvents[1]!.eventId,
  }));
  assert.equal(answered.kind, "learner.response");
  assert.equal(answered.payload.resultStatus, "ungraded");
  assert.equal(answered.payload.eligibleForLearnerModelUpdate, false);

  const skipped = valueOf(preSession.createWarmupSkipEvent({
    prepared,
    assessmentIds: [prepared.warmup.items[1]!.assessmentId],
    sequence: 3,
    parentEventId: answered.eventId,
  }));
  assert.equal(skipped.payload.responseStatus, "skipped");
  assert.equal(skipped.payload.eligibleForLearnerModelUpdate, false);

  const started = valueOf(preSession.createStartVideoEvent({
    prepared,
    sequence: 4,
    answeredAssessmentIds: [prepared.warmup.items[0]!.assessmentId],
    skippedAssessmentIds: [prepared.warmup.items[1]!.assessmentId],
    parentEventId: skipped.eventId,
  }));
  assert.equal(started.kind, "playback.started");
  assert.equal(validateContract("learningEvent", started).ok, true);
  assert.deepEqual(fixture.learnerBefore, learnerBefore);
});

test("invalid warmup references and explicit cancellation fail without partial output", async () => {
  const fixture = withPrerequisites(await loadFixture());
  const preSession = coordinator();
  const prepared = valueOf(
    await preSession.prepare(requestFor(fixture)),
  );
  const invalid = preSession.createWarmupResponseEvent({
    prepared,
    assessmentId: "assessment-from-another-session",
    response: "Synthetic response",
    sequence: 2,
  });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.error.code, "not_found");

  const controller = new AbortController();
  controller.abort();
  const cancelled = await coordinator().prepare(requestFor(fixture), {
    signal: controller.signal,
  });
  assert.equal(cancelled.ok, false);
  if (!cancelled.ok) assert.equal(cancelled.error.code, "cancelled");
});
