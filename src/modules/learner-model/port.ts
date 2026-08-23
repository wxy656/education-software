import type {
  LearnerModel,
  LearningEvidence,
} from "../../contracts/index.js";
import type { InvocationOptions, ModuleResult } from "../shared.js";

export interface ReadLearnerModelRequest {
  learnerId: string;
}

export interface ApplyLearnerModelRevisionRequest {
  learnerId: string;
  expectedRevision: number;
  acceptedEvidence: LearningEvidence[];
  nextSnapshot: LearnerModel;
}

export interface LearnerModelPort {
  read(
    request: ReadLearnerModelRequest,
    options?: InvocationOptions,
  ): Promise<ModuleResult<LearnerModel>>;

  applyRevision(
    request: ApplyLearnerModelRevisionRequest,
    options?: InvocationOptions,
  ): Promise<ModuleResult<LearnerModel>>;
}
