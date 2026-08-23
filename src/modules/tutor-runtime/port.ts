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
  resumePhase?: TutorSessionPhase;
}

export type TutorRuntimeCommand =
  | { kind: "start_session" }
  | { kind: "playback_started"; positionMs: number }
  | { kind: "learner_started_speaking" }
  | { kind: "learner_asked_question"; event: LearningEvent }
  | { kind: "ai_result_received"; resultRef: string }
  | { kind: "practice_started"; assessmentId: string }
  | { kind: "review_requested"; mediaSegmentId: string }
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
