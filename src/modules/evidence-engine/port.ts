import type {
  LearnerModel,
  LearningEvent,
  LearningEvidence,
  TutorProfile,
} from "../../contracts/index.js";
import type { InvocationOptions, ModuleResult } from "../shared.js";

export interface EvaluateEvidenceRequest {
  candidate: LearningEvidence;
  sourceEvents: LearningEvent[];
  learnerModel: LearnerModel;
  tutorProfile: TutorProfile;
}

export interface EvidenceDecision {
  evidence: LearningEvidence;
  decision: "accepted" | "rejected";
  ruleId?: string;
}

export interface BuildLearnerRevisionRequest {
  learnerModel: LearnerModel;
  acceptedEvidence: LearningEvidence[];
}

export interface EvidenceEnginePort {
  evaluate(
    request: EvaluateEvidenceRequest,
    options?: InvocationOptions,
  ): Promise<ModuleResult<EvidenceDecision>>;

  buildLearnerRevision(
    request: BuildLearnerRevisionRequest,
    options?: InvocationOptions,
  ): Promise<ModuleResult<LearnerModel>>;
}
