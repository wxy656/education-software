import type {
  LearningEvent,
  SessionPlan,
} from "../../contracts/index.js";
import type { ModuleResult } from "../shared.js";
import type { TutorSessionPhase } from "./session-phases.js";

export interface TutorRuntimeState {
  sessionId: string;
  phase: TutorSessionPhase;
  sequence: number;
  activeInteractionId?: string;
  activeInteractionKind?:
    | "learner_question"
    | "planned_intervention"
    | "practice"
    | "review";
  resumePhase?: TutorSessionPhase;
  resumePositionMs?: number;
  lastFailureCode?: string;
}

export type TutorRuntimeCommand =
  | { kind: "start_session" }
  | { kind: "dialogue_opened"; interactionId: string; positionMs: number; event: LearningEvent }
  | { kind: "return_to_question"; interactionId: string; assessmentId?: string; event: LearningEvent }
  | { kind: "record_event"; event: LearningEvent }
  | { kind: "playback_started"; positionMs: number; event?: LearningEvent }
  | { kind: "playback_paused"; positionMs: number; event: LearningEvent }
  | { kind: "learner_started_speaking"; interactionId: string; positionMs: number }
  | { kind: "learner_cancelled_speaking"; interactionId: string }
  | {
      kind: "learner_asked_question" | "learner_answered";
      interactionId: string;
      positionMs: number;
      event: LearningEvent;
      taskRef: string;
    }
  | {
      kind: "planned_intervention_started";
      interactionId: string;
      interventionId: string;
      positionMs: number;
      event: LearningEvent;
    }
  | {
      kind: "ai_result_received";
      interactionId: string;
      resultRef: string;
      event: LearningEvent;
    }
  | {
      kind: "practice_started";
      interactionId: string;
      assessmentId: string;
      event: LearningEvent;
    }
  | { kind: "hint_recorded"; interactionId: string; event: LearningEvent }
  | {
      kind: "practice_response_recorded";
      interactionId: string;
      event: LearningEvent;
    }
  | {
      kind: "review_requested";
      interactionId: string;
      mediaSegmentId: string;
      positionMs: number;
      event: LearningEvent;
    }
  | {
      kind: "resume_playback";
      interactionId: string;
      positionMs: number;
      event: LearningEvent;
    }
  | { kind: "return_to_post_session"; interactionId: string }
  | { kind: "post_session_started" }
  | { kind: "session_completed" }
  | { kind: "recoverable_failure"; failureCode: string }
  | { kind: "resume_after_failure" };

export type RuntimeEffect =
  | { kind: "player.play" }
  | { kind: "player.pause" }
  | { kind: "player.seek"; positionMs: number }
  | { kind: "ai.request"; taskRef: string }
  | { kind: "speech.listen.start" }
  | { kind: "speech.listen.stop" }
  | { kind: "event.append"; event: LearningEvent };

export interface AdvanceTutorRuntimeRequest {
  state: TutorRuntimeState;
  sessionPlan: SessionPlan;
  command: TutorRuntimeCommand;
}

export interface AdvanceTutorRuntimeResult {
  state: TutorRuntimeState;
  effects: RuntimeEffect[];
}

export interface TutorRuntimePort {
  advance(
    request: AdvanceTutorRuntimeRequest,
  ): ModuleResult<AdvanceTutorRuntimeResult>;
}
