import type {
  AdvanceTutorRuntimeRequest,
  AdvanceTutorRuntimeResult,
  ModuleFailure,
  ModuleResult,
  RuntimeEffect,
  TutorRuntimeCommand,
  TutorRuntimePort,
  TutorRuntimeState,
  TutorSessionPhase,
} from "../modules/index.js";
import { canTransitionSession } from "../modules/index.js";

function failure(
  code: ModuleFailure["code"],
  message: string,
  recoverable = false,
): ModuleResult<never> {
  return { ok: false, error: { code, message, recoverable } };
}

function nextState(
  state: TutorRuntimeState,
  phase: TutorSessionPhase,
  eventCount: number,
  patch: Partial<TutorRuntimeState> = {},
  clear: ReadonlyArray<keyof TutorRuntimeState> = [],
): TutorRuntimeState {
  const next: TutorRuntimeState = {
    ...state,
    ...patch,
    phase,
    sequence: state.sequence + eventCount,
  };
  for (const key of clear) delete next[key];
  return next;
}

function transition(
  state: TutorRuntimeState,
  phase: TutorSessionPhase,
  effects: RuntimeEffect[],
  patch?: Partial<TutorRuntimeState>,
  clear?: ReadonlyArray<keyof TutorRuntimeState>,
): ModuleResult<AdvanceTutorRuntimeResult> {
  if (state.phase !== phase && !canTransitionSession(state.phase, phase)) {
    return failure(
      "conflict",
      `Tutor Runtime cannot transition from ${state.phase} to ${phase}`,
      true,
    );
  }
  const eventCount = effects.filter(({ kind }) => kind === "event.append").length;
  return {
    ok: true,
    value: { state: nextState(state, phase, eventCount, patch, clear), effects },
  };
}

function validPosition(positionMs: number): boolean {
  return Number.isInteger(positionMs) && positionMs >= 0;
}

function requireInteraction(
  state: TutorRuntimeState,
  interactionId: string,
): ModuleResult<never> | undefined {
  if (state.activeInteractionId !== interactionId) {
    return failure("conflict", "Tutor Runtime interaction is stale or already complete", true);
  }
  return undefined;
}

function validateEvent(
  state: TutorRuntimeState,
  command: Extract<TutorRuntimeCommand, { event: unknown }>,
): ModuleResult<never> | undefined {
  if (
    command.event.sessionId !== state.sessionId ||
    command.event.sequence !== state.sequence
  ) {
    return failure("invalid_input", "Runtime event does not match Session sequence");
  }
  return undefined;
}

export class DeterministicTutorRuntime implements TutorRuntimePort {
  advance(
    request: AdvanceTutorRuntimeRequest,
  ): ModuleResult<AdvanceTutorRuntimeResult> {
    const { state, sessionPlan, command } = request;
    if (state.sessionId !== sessionPlan.sessionId) {
      return failure("invalid_input", "Runtime state belongs to another Session");
    }
    if (!Number.isInteger(state.sequence) || state.sequence < 0) {
      return failure("invalid_input", "Runtime sequence is invalid");
    }
    if ("positionMs" in command && !validPosition(command.positionMs)) {
      return failure("invalid_input", "Playback position must be a non-negative integer");
    }
    if ("event" in command && command.event) {
      const eventFailure = validateEvent(
        state,
        command as Extract<TutorRuntimeCommand, { event: unknown }>,
      );
      if (eventFailure) return eventFailure;
    }

    switch (command.kind) {
      case "dialogue_opened":
        if (!["playing", "listening"].includes(state.phase)) {
          return failure("conflict", "A dialogue is already open", true);
        }
        return transition(state, "tutor_intervention", [
          { kind: "player.pause" }, { kind: "event.append", event: command.event },
        ], { activeInteractionId: command.interactionId, activeInteractionKind: "learner_question",
          resumePhase: "playing", resumePositionMs: command.positionMs });
      case "return_to_question": {
        const interactionFailure = requireInteraction(state, command.interactionId);
        if (interactionFailure) return interactionFailure;
        if (!["tutor_intervention", "practice", "reviewing"].includes(state.phase)) {
          return failure("conflict", "Cannot return to the question during an unfinished request", true);
        }
        if (command.assessmentId && !sessionPlan.assessmentPlan.some(item => item.assessmentId === command.assessmentId)) {
          return failure("invalid_input", "Returned practice is outside the Session Plan");
        }
        return transition(state, command.assessmentId ? "practice" : "tutor_intervention", [
          { kind: "player.pause" }, { kind: "event.append", event: command.event },
        ], command.assessmentId ? { activeInteractionKind: "practice" } : {});
      }
      case "record_event":
        if (state.phase === "completed") {
          return failure("conflict", "Completed Session cannot append runtime events");
        }
        return transition(state, state.phase, [
          { kind: "event.append", event: command.event },
        ]);
      case "start_session":
        return transition(
          state,
          "playing",
          [{ kind: "player.play" }],
          {},
          [
            "activeInteractionId",
            "activeInteractionKind",
            "resumePhase",
            "resumePositionMs",
            "lastFailureCode",
          ],
        );
      case "playback_started":
        return transition(
          state,
          "playing",
          [
            ...(command.event ? [{ kind: "event.append", event: command.event } as const] : []),
            { kind: "player.play" },
          ],
          {},
          ["lastFailureCode"],
        );
      case "playback_paused":
        if (state.phase !== "playing") {
          return failure("conflict", "Only active playback can be paused", true);
        }
        return transition(state, "playing", [
          { kind: "event.append", event: command.event },
          { kind: "player.pause" },
        ]);
      case "learner_started_speaking":
        if (
          ["listening", "tutor_intervention", "practice", "reviewing"].includes(state.phase) &&
          state.activeInteractionId === command.interactionId
        ) {
          return transition(state, state.phase, [
            { kind: "player.pause" },
            { kind: "speech.listen.start" },
          ]);
        }
        if (state.phase !== "playing" || state.activeInteractionId) {
          return failure("conflict", "Another Tutor interaction is already active", true);
        }
        return transition(
          state,
          "listening",
          [{ kind: "player.pause" }, { kind: "speech.listen.start" }],
          {
            activeInteractionId: command.interactionId,
            activeInteractionKind: "learner_question",
            resumePhase: "playing",
            resumePositionMs: command.positionMs,
          },
        );
      case "learner_cancelled_speaking": {
        const interactionFailure = requireInteraction(state, command.interactionId);
        if (interactionFailure) return interactionFailure;
        if (["tutor_intervention", "practice", "reviewing"].includes(state.phase)) {
          return transition(state, state.phase, [{ kind: "speech.listen.stop" }]);
        }
        if (state.phase !== "listening") {
          return failure("conflict", "Tutor Runtime is not listening", true);
        }
        return transition(
          state,
          "playing",
          [{ kind: "speech.listen.stop" }, { kind: "player.play" }],
          {},
          [
            "activeInteractionId",
            "activeInteractionKind",
            "resumePhase",
            "resumePositionMs",
          ],
        );
      }
      case "learner_answered":
      case "learner_asked_question":
        if (command.kind === "learner_answered" &&
            (command.event.kind !== "learner.response" || !state.activeInteractionId ||
              !["tutor_intervention", "practice", "reviewing"].includes(state.phase))) {
          return failure("conflict", "Answer review requires an active question", true);
        }
        if (
          ![
            "playing",
            "listening",
            "tutor_intervention",
            "practice",
            "reviewing",
          ].includes(state.phase) ||
          (state.activeInteractionId && state.activeInteractionId !== command.interactionId)
        ) {
          return failure("conflict", "Another Tutor interaction is already active", true);
        }
        return transition(
          state,
          "learner_question",
          [
            { kind: "player.pause" },
            ...(state.phase === "listening" ? [{ kind: "speech.listen.stop" } as const] : []),
            { kind: "event.append", event: command.event },
            { kind: "ai.request", taskRef: command.taskRef },
          ],
          {
            activeInteractionId: command.interactionId,
            activeInteractionKind: "learner_question",
            resumePhase: "playing",
            resumePositionMs: state.resumePositionMs ?? command.positionMs,
          },
        );
      case "planned_intervention_started": {
        if (state.phase !== "playing" || state.activeInteractionId) {
          return failure("conflict", "Another Tutor interaction is already active", true);
        }
        if (
          !sessionPlan.plannedInterventions.some(
            ({ interventionId }) => interventionId === command.interventionId,
          )
        ) {
          return failure("invalid_input", "Intervention is not part of the Session Plan");
        }
        return transition(
          state,
          "tutor_intervention",
          [
            { kind: "player.pause" },
            { kind: "event.append", event: command.event },
          ],
          {
            activeInteractionId: command.interactionId,
            activeInteractionKind: "planned_intervention",
            resumePhase: "playing",
            resumePositionMs: command.positionMs,
          },
        );
      }
      case "ai_result_received": {
        const interactionFailure = requireInteraction(state, command.interactionId);
        if (interactionFailure) return interactionFailure;
        if (state.phase !== "learner_question") {
          return failure("conflict", "AI result is not expected in the current phase", true);
        }
        return transition(state, "tutor_intervention", [
          { kind: "event.append", event: command.event },
        ]);
      }
      case "practice_started": {
        if (!["tutor_intervention", "post_session"].includes(state.phase)) {
          return failure("conflict", "Practice cannot start in the current phase", true);
        }
        if (state.activeInteractionId && state.activeInteractionId !== command.interactionId) {
          return failure("conflict", "Another Tutor interaction is already active", true);
        }
        const assessmentExists = [
          ...sessionPlan.prerequisiteChecks,
          ...sessionPlan.assessmentPlan,
        ].some(({ assessmentId }) => assessmentId === command.assessmentId);
        if (!assessmentExists) {
          return failure("invalid_input", "Practice is outside the Session Plan");
        }
        return transition(
          state,
          "practice",
          [{ kind: "event.append", event: command.event }],
          {
            activeInteractionId: command.interactionId,
            activeInteractionKind: "practice",
          },
        );
      }
      case "hint_recorded":
      case "practice_response_recorded": {
        const interactionFailure = requireInteraction(state, command.interactionId);
        if (interactionFailure) return interactionFailure;
        if (state.phase !== "practice") {
          return failure("conflict", "Practice is not active", true);
        }
        return transition(state, "practice", [
          { kind: "event.append", event: command.event },
        ]);
      }
      case "review_requested": {
        if (!["tutor_intervention", "practice"].includes(state.phase)) {
          return failure("conflict", "Review cannot start in the current phase", true);
        }
        if (state.activeInteractionId && state.activeInteractionId !== command.interactionId) {
          return failure("conflict", "Another Tutor interaction is already active", true);
        }
        const segment = sessionPlan.focusMediaSegmentIds.includes(command.mediaSegmentId);
        if (!segment) return failure("invalid_input", "Review segment is outside the Session Plan");
        return transition(
          state,
          "reviewing",
          [
            { kind: "event.append", event: command.event },
            { kind: "player.seek", positionMs: command.positionMs },
            { kind: "player.play" },
          ],
          { activeInteractionKind: "review" },
        );
      }
      case "resume_playback": {
        const interactionFailure = requireInteraction(state, command.interactionId);
        if (interactionFailure) return interactionFailure;
        if (!["learner_question", "tutor_intervention", "practice", "reviewing"].includes(state.phase)) {
          return failure("conflict", "No Tutor interaction is ready to resume", true);
        }
        return transition(
          state,
          "playing",
          [
            { kind: "event.append", event: command.event },
            { kind: "player.seek", positionMs: command.positionMs },
            { kind: "player.play" },
          ],
          {},
          [
            "activeInteractionId",
            "activeInteractionKind",
            "resumePhase",
            "resumePositionMs",
            "lastFailureCode",
          ],
        );
      }
      case "return_to_post_session": {
        const interactionFailure = requireInteraction(state, command.interactionId);
        if (interactionFailure) return interactionFailure;
        if (state.phase !== "practice") {
          return failure(
            "conflict",
            "Only an active practice can return to post-session review",
            true,
          );
        }
        return transition(
          state,
          "post_session",
          [],
          {},
          ["activeInteractionId", "activeInteractionKind"],
        );
      }
      case "post_session_started":
        return transition(state, "post_session", [{ kind: "player.pause" }]);
      case "session_completed":
        return transition(state, "completed", []);
      case "recoverable_failure":
        return transition(state, "recoverable_failure", [{ kind: "player.pause" }], {
          resumePhase: state.phase,
          lastFailureCode: command.failureCode,
        });
      case "resume_after_failure": {
        if (state.phase !== "recoverable_failure" || !state.resumePhase) {
          return failure("conflict", "Tutor Runtime has no recoverable phase", true);
        }
        return transition(
          state,
          state.resumePhase,
          [],
          {},
          ["resumePhase", "lastFailureCode"],
        );
      }
    }
  }
}
