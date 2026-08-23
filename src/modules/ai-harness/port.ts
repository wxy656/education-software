import type {
  AICallTrace,
  CoursePackage,
  LearnerModel,
  LearningEvidence,
  SessionPlan,
  TutorProfile,
} from "../../contracts/index.js";
import type { InvocationOptions, ModuleResult } from "../shared.js";

export type TeachingTaskType =
  | "session_planning"
  | "in_session_question"
  | "practice_generation"
  | "evidence_proposal"
  | "session_summary";

export interface TeachingTaskRequest {
  taskType: TeachingTaskType;
  sessionPlan: SessionPlan;
  coursePackage: CoursePackage;
  learnerModel: LearnerModel;
  tutorProfile: TutorProfile;
  contextRefs: string[];
  userInput?: string;
}

export type TutorActionProposal =
  | { kind: "request_pause"; reason: string }
  | { kind: "request_resume"; reason: string }
  | { kind: "request_review"; mediaSegmentId: string; reason: string }
  | { kind: "present_prompt"; content: string }
  | { kind: "present_practice"; assessmentRef: string };

export type CandidateLearningEvidence = LearningEvidence & {
  status: "candidate";
  resolution?: never;
};

export interface TeachingTaskResult {
  content?: string;
  actionProposals: TutorActionProposal[];
  candidateEvidence: CandidateLearningEvidence[];
  trace: AICallTrace;
}

export interface AIHarnessPort {
  executeTeachingTask(
    request: TeachingTaskRequest,
    options?: InvocationOptions,
  ): Promise<ModuleResult<TeachingTaskResult>>;
}
