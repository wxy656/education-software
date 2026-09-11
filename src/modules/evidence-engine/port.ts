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
  sourceEvents: LearningEvent[];
  tutorProfile: TutorProfile;
}

export type ReviewSuggestionReason =
  | "mastery_review_scheduled"
  | "review_overdue"
  | "misconception_observed"
  | "partial_understanding"
  | "not_assessed";

export interface ReviewSuggestion {
  conceptId: string;
  status: "unknown" | "learning" | "unstable" | "mastered" | "review_due";
  reason: ReviewSuggestionReason;
  reviewDueAt?: string;
}

export interface BuildReviewSuggestionsRequest {
  learnerModel: LearnerModel;
  conceptIds?: string[];
  now?: string;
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

  buildReviewSuggestions(
    request: BuildReviewSuggestionsRequest,
    options?: InvocationOptions,
  ): Promise<ModuleResult<ReviewSuggestion[]>>;
}
