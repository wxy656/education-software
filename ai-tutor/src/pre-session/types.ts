import type {
  AICallTrace,
  LearningEvent,
  SessionPlan,
} from "@education-software/contracts";
import type {
  CreateSessionPlanRequest,
  TutorRuntimeState,
} from "../modules/index.js";

export interface PreSessionWarmupPolicy {
  visibility: "when_prerequisite_checks" | "never";
  maximumQuestions: number;
  allowSkip: true;
}

export interface PreSessionFocusObjective {
  conceptId: string;
  objective: string;
  priority: "low" | "medium" | "high";
}

export interface PreSessionIntervention {
  interventionId: string;
  mediaSegmentId: string;
  condition: string;
  action: string;
}

export interface PreSessionPostGoal {
  assessmentId: string;
  conceptId: string;
  purpose: string;
  successCriteria: string;
}

export interface PreSessionOverview {
  focusObjectives: PreSessionFocusObjective[];
  interventionConditions: PreSessionIntervention[];
  postSessionGoals: PreSessionPostGoal[];
}

export interface PreSessionWarmupItem {
  assessmentId: string;
  conceptId: string;
  prompt: string;
  successCriteria: string;
  maximumHints: number;
}

export interface PreparedPreSession {
  plan: SessionPlan;
  runtimeState: TutorRuntimeState & { phase: "pre_session" };
  overview: PreSessionOverview;
  warmup: {
    visible: boolean;
    allowSkip: true;
    maximumQuestions: number;
    items: PreSessionWarmupItem[];
  };
  preparationMode: "ai_augmented" | "deterministic_fallback";
  preparationGuidance?: string;
  aiCallTrace?: AICallTrace;
  initialEvents: LearningEvent[];
}

export type PreparePreSessionRequest = CreateSessionPlanRequest;

export interface CreateWarmupResponseEventRequest {
  prepared: PreparedPreSession;
  assessmentId: string;
  response: string;
  sequence: number;
  parentEventId?: string;
}

export interface CreateWarmupSkipEventRequest {
  prepared: PreparedPreSession;
  assessmentIds: string[];
  sequence: number;
  parentEventId?: string;
}

export interface CreatePreSessionStartEventRequest {
  prepared: PreparedPreSession;
  sequence: number;
  answeredAssessmentIds: string[];
  skippedAssessmentIds: string[];
  parentEventId?: string;
}
