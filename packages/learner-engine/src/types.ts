import type {
  LearnerModel,
  LearningEvent,
  LearningEvidence,
  TutorProfile,
} from "@education-software/contracts";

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
