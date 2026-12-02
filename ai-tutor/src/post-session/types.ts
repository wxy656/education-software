import type {
  LearningEvent,
  LearningEvidence,
  SessionPlan,
} from "@education-software/contracts";
import type { ReviewSuggestion } from "../modules/index.js";

export interface PostSessionVerificationItem {
  assessmentId: string;
  conceptId: string;
  prompt: string;
  successCriteria: string;
  maximumHints: number;
}

export type PostSessionVerificationStatus = "pending" | "answered" | "skipped";

export interface PostSessionVerificationResult {
  item: PostSessionVerificationItem;
  status: PostSessionVerificationStatus;
  hintCount: number;
  judgment?: LearningEvidence["judgment"];
  decision?: "accepted" | "rejected";
  ruleId?: string;
  evidenceId?: string;
}

export interface PostSessionStateChange {
  conceptId: string;
  from: string;
  to: string;
}

export interface PostSessionFacts {
  factLines: string[];
  summaryText: string;
}

export interface ComposeSessionFactsRequest {
  sessionPlan: SessionPlan;
  items: PostSessionVerificationItem[];
  conceptTitles: Record<string, string>;
  results: PostSessionVerificationResult[];
  acceptedEvidence: LearningEvidence[];
  stateChanges: PostSessionStateChange[];
  reviewSuggestions: ReviewSuggestion[];
  /**
   * BCP-47-ish tag of the course the summary is about. The deterministic
   * fallback summary is rendered in this language when a matching locale is
   * available; otherwise it falls back to the default locale. Kept optional so
   * existing callers and synthetic fixtures keep their current (default) output.
   */
  language?: string;
}

export type PostSessionAiCompletion =
  | { status: "completed"; traceId: string; outcome: string }
  | { status: "failed"; failureCode: string; recoverable: boolean };

export type PostSessionAiTaskType = "evidence_proposal" | "session_summary";

interface PostSessionEventRequestBase {
  sessionPlan: SessionPlan;
  sequence: number;
  parentEventId?: string;
}

export interface CreatePresentedEventRequest extends PostSessionEventRequestBase {
  item: PostSessionVerificationItem;
  interactionId: string;
  requestId: string;
}

export interface CreateHintEventRequest extends PostSessionEventRequestBase {
  item: PostSessionVerificationItem;
  interactionId: string;
  requestId: string;
  hintNumber: number;
  strategy: string;
}

export interface CreateResponseEventRequest extends PostSessionEventRequestBase {
  item: PostSessionVerificationItem;
  interactionId: string;
  requestId: string;
  response: string;
  hintCount: number;
}

export interface CreateSkipEventRequest extends PostSessionEventRequestBase {
  item: PostSessionVerificationItem;
  interactionId: string;
  requestId: string;
}

export interface CreateAiCompletedEventRequest extends PostSessionEventRequestBase {
  interactionId?: string;
  taskType: PostSessionAiTaskType;
  completion: PostSessionAiCompletion;
}

export interface CreateGradedEventRequest extends PostSessionEventRequestBase {
  item: PostSessionVerificationItem;
  interactionId: string;
  grading: {
    judgment: LearningEvidence["judgment"];
    independence: LearningEvidence["independence"];
    confidence: number;
    decision: "accepted" | "rejected";
    evidenceId: string;
    ruleId: string;
  };
}

export interface CreateSessionCompletedEventRequest extends PostSessionEventRequestBase {
  summaryMode: "ai_augmented" | "deterministic_fallback";
  verifiedCount: number;
  skippedCount: number;
  acceptedEvidenceCount: number;
}

export interface SelectVerificationItemsRequest {
  sessionPlan: SessionPlan;
  maximumVerifications?: number;
}

export interface VerificationResultRequest {
  sessionPlan: SessionPlan;
  items: PostSessionVerificationItem[];
  events: LearningEvent[];
}
