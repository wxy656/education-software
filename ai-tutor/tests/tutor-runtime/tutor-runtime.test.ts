import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import type { LearningEvent, SessionPlan } from "@education-software/contracts";
import type { TutorRuntimeState } from "../../src/modules/index.js";
import { DeterministicTutorRuntime } from "../../src/tutor-runtime/index.js";

const IDS = {
  learner: "learner_11111111-1111-4111-8111-111111111101",
  lesson: "lesson_11111111-1111-4111-8111-111111111102",
  concept: "concept_11111111-1111-4111-8111-111111111103",
};

async function plan(): Promise<SessionPlan> {
  const fixture = JSON.parse(
    await readFile(path.resolve("contracts/examples/primary-math.session.json"), "utf8"),
  );
  return fixture.sessionPlan as SessionPlan;
}

function learningEvent(
  sessionPlan: SessionPlan,
  sequence: number,
  kind: LearningEvent["kind"],
  suffix: number,
): LearningEvent {
  return {
    schemaVersion: "1.0.0",
    eventId: `event_99999999-9999-4999-8999-${String(suffix).padStart(12, "0")}`,
    sessionId: sessionPlan.sessionId,
    learnerId: IDS.learner,
    lessonId: IDS.lesson,
    occurredAt: "2026-01-01T08:00:00Z",
    sequence,
    kind,
    actor: kind.startsWith("learner.") ? "learner" : "tutor_runtime",
    conceptIds: [IDS.concept],
    parentEventIds: [],
    payload: { synthetic: true },
  };
}

test("deterministic runtime replays question, intervention, practice, review, and resume", async () => {
  const sessionPlan = await plan();
  const runtime = new DeterministicTutorRuntime();
  let state: TutorRuntimeState = {
    sessionId: sessionPlan.sessionId,
    phase: "playing",
    sequence: 0,
  };
  const advance = (command: Parameters<typeof runtime.advance>[0]["command"]) => {
    const result = runtime.advance({ state, sessionPlan, command });
    assert.equal(result.ok, true);
    state = result.value.state;
    return result.value.effects;
  };

  let effects = advance({
    kind: "learner_started_speaking",
    interactionId: "interaction-question",
    positionMs: 12_000,
  });
  assert.equal(state.phase, "listening");
  assert.deepEqual(effects.map(({ kind }) => kind), ["player.pause", "speech.listen.start"]);
  advance({ kind: "learner_cancelled_speaking", interactionId: "interaction-question" });
  assert.equal(state.phase, "playing");

  effects = advance({
    kind: "learner_asked_question",
    interactionId: "interaction-question-2",
    positionMs: 13_000,
    event: learningEvent(sessionPlan, 0, "learner.question", 1),
    taskRef: "in-session-question://interaction-question-2",
  });
  assert.equal(state.phase, "learner_question");
  assert.equal(state.sequence, 1);
  assert.deepEqual(effects.map(({ kind }) => kind), ["player.pause", "event.append", "ai.request"]);

  const duplicate = runtime.advance({
    state,
    sessionPlan,
    command: {
      kind: "learner_asked_question",
      interactionId: "interaction-other",
      positionMs: 13_000,
      event: learningEvent(sessionPlan, 1, "learner.question", 2),
      taskRef: "in-session-question://interaction-other",
    },
  });
  assert.equal(duplicate.ok, false);

  advance({
    kind: "ai_result_received",
    interactionId: "interaction-question-2",
    resultRef: "ai-output://synthetic",
    event: learningEvent(sessionPlan, 1, "tutor.explanation", 3),
  });
  assert.equal(state.phase, "tutor_intervention");
  advance({
    kind: "learner_asked_question",
    interactionId: "interaction-question-2",
    positionMs: 13_500,
    event: learningEvent(sessionPlan, 2, "learner.question", 30),
    taskRef: "in-session-question://interaction-question-2/follow-up",
  });
  assert.equal(state.phase, "learner_question");
  advance({
    kind: "ai_result_received",
    interactionId: "interaction-question-2",
    resultRef: "ai-output://synthetic-follow-up",
    event: learningEvent(sessionPlan, 3, "tutor.explanation", 31),
  });
  assert.equal(state.phase, "tutor_intervention");
  advance({
    kind: "practice_started",
    interactionId: "interaction-question-2",
    assessmentId: sessionPlan.assessmentPlan[0]!.assessmentId,
    event: learningEvent(sessionPlan, 4, "assessment.presented", 4),
  });
  assert.equal(state.phase, "practice");
  advance({
    kind: "hint_recorded",
    interactionId: "interaction-question-2",
    event: learningEvent(sessionPlan, 5, "hint.given", 5),
  });
  advance({
    kind: "practice_response_recorded",
    interactionId: "interaction-question-2",
    event: learningEvent(sessionPlan, 6, "learner.response", 6),
  });
  effects = advance({
    kind: "review_requested",
    interactionId: "interaction-question-2",
    mediaSegmentId: sessionPlan.focusMediaSegmentIds[0]!,
    positionMs: 10_000,
    event: learningEvent(sessionPlan, 7, "playback.seeked", 7),
  });
  assert.equal(state.phase, "reviewing");
  assert.deepEqual(effects.map(({ kind }) => kind), ["event.append", "player.seek", "player.play"]);
  effects = advance({
    kind: "resume_playback",
    interactionId: "interaction-question-2",
    positionMs: 13_000,
    event: learningEvent(sessionPlan, 8, "playback.started", 8),
  });
  assert.equal(state.phase, "playing");
  assert.equal(state.activeInteractionId, undefined);
  assert.equal(state.sequence, 9);
  assert.deepEqual(effects.map(({ kind }) => kind), ["event.append", "player.seek", "player.play"]);
});

test("planned interventions and recoverable failures remain bounded by the Session", async () => {
  const sessionPlan = await plan();
  const runtime = new DeterministicTutorRuntime();
  let state: TutorRuntimeState = { sessionId: sessionPlan.sessionId, phase: "playing", sequence: 0 };
  const intervention = sessionPlan.plannedInterventions[0]!;
  const started = runtime.advance({
    state,
    sessionPlan,
    command: {
      kind: "planned_intervention_started",
      interactionId: "interaction-plan",
      interventionId: intervention.interventionId,
      positionMs: 12_000,
      event: learningEvent(sessionPlan, 0, "tutor.prompt", 20),
    },
  });
  assert.equal(started.ok, true);
  state = started.value.state;
  assert.equal(state.activeInteractionKind, "planned_intervention");
  const repeated = runtime.advance({
    state,
    sessionPlan,
    command: {
      kind: "planned_intervention_started",
      interactionId: "interaction-repeat",
      interventionId: intervention.interventionId,
      positionMs: 12_500,
      event: learningEvent(sessionPlan, 1, "tutor.prompt", 21),
    },
  });
  assert.equal(repeated.ok, false);

  const failed = runtime.advance({
    state,
    sessionPlan,
    command: { kind: "recoverable_failure", failureCode: "provider_timeout" },
  });
  assert.equal(failed.ok, true);
  assert.equal(failed.value.state.phase, "recoverable_failure");
  const resumed = runtime.advance({
    state: failed.value.state,
    sessionPlan,
    command: { kind: "resume_after_failure" },
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.value.state.phase, "tutor_intervention");
});

test("practice from post-session returns to the review queue without extra events", async () => {
  const sessionPlan = await plan();
  const runtime = new DeterministicTutorRuntime();
  let state: TutorRuntimeState = {
    sessionId: sessionPlan.sessionId,
    phase: "post_session",
    sequence: 0,
  };

  const premature = runtime.advance({
    state,
    sessionPlan,
    command: { kind: "return_to_post_session", interactionId: "interaction-post" },
  });
  assert.equal(premature.ok, false);

  const started = runtime.advance({
    state,
    sessionPlan,
    command: {
      kind: "practice_started",
      interactionId: "interaction-post",
      assessmentId: sessionPlan.assessmentPlan[0]!.assessmentId,
      event: learningEvent(sessionPlan, 0, "assessment.presented", 50),
    },
  });
  assert.equal(started.ok, true);
  state = started.value.state;
  assert.equal(state.phase, "practice");
  assert.equal(state.activeInteractionId, "interaction-post");
  assert.equal(state.activeInteractionKind, "practice");
  assert.equal(state.sequence, 1);
  assert.deepEqual(started.value.effects.map(({ kind }) => kind), ["event.append"]);

  const stale = runtime.advance({
    state,
    sessionPlan,
    command: { kind: "return_to_post_session", interactionId: "interaction-other" },
  });
  assert.equal(stale.ok, false);

  const returned = runtime.advance({
    state,
    sessionPlan,
    command: { kind: "return_to_post_session", interactionId: "interaction-post" },
  });
  assert.equal(returned.ok, true);
  state = returned.value.state;
  assert.equal(state.phase, "post_session");
  assert.equal(state.activeInteractionId, undefined);
  assert.equal(state.activeInteractionKind, undefined);
  assert.equal(state.sequence, 1);
  assert.deepEqual(returned.value.effects, []);
});
