import type {
  CoursePackage,
  LearnerModel,
  LearningEvent,
  LearningEvidence,
  SessionPlan,
  TutorProfile,
} from "../../contracts/index.js";
import type { InvocationOptions, ModuleResult } from "../shared.js";

export interface CreateSessionPlanRequest {
  coursePackage: CoursePackage;
  lessonId: string;
  learnerModel: LearnerModel;
  tutorProfile: TutorProfile;
  plannerPolicyVersion: string;
}

export interface AdjustSessionPlanRequest {
  currentPlan: SessionPlan;
  newEvents: LearningEvent[];
  acceptedEvidence: LearningEvidence[];
}

export interface SessionPlannerPort {
  createPlan(
    request: CreateSessionPlanRequest,
    options?: InvocationOptions,
  ): Promise<ModuleResult<SessionPlan>>;

  adjustPlan(
    request: AdjustSessionPlanRequest,
    options?: InvocationOptions,
  ): Promise<ModuleResult<SessionPlan>>;
}
