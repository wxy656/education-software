import type { ASRTranscript } from "../contracts/index.js";
import type { ModuleFailure, ModuleResult } from "../modules/shared.js";

export interface StreamingASRCapabilities {
  audioChunks: boolean;
  endpointDetection: boolean;
  intermediateResults: boolean;
}

export interface StreamingASRStartRequest {
  sessionId: string;
  audioStreamRef: string;
  language: string;
  glossaryRefs: string[];
}

export type StreamingASRUpdate =
  | {
      sequence: number;
      kind: "interim";
      text: string;
      confidence?: number;
    }
  | { sequence: number; kind: "endpoint" }
  | {
      sequence: number;
      kind: "error";
      code: string;
      message: string;
      recoverable: boolean;
    };

export interface StreamingASRFinalResult {
  text: string;
  confidence?: number;
  alternatives: string[];
  startMs?: number;
  endMs?: number;
}

export interface StreamingASRProviderSession {
  providerSessionId: string;
  pushAudio?(chunk: Uint8Array): Promise<void>;
  stop(): Promise<StreamingASRFinalResult>;
  cancel(): Promise<void>;
}

export interface StreamingASRProvider {
  providerId: string;
  modelRef: string;
  capabilities: StreamingASRCapabilities;
  start(
    request: StreamingASRStartRequest,
    onUpdate: (update: StreamingASRUpdate) => void,
  ): Promise<StreamingASRProviderSession>;
}

export type LiveASRState =
  | "idle"
  | "listening"
  | "stopping"
  | "awaiting_confirmation"
  | "confirmed"
  | "cancelled"
  | "failed";

export type LiveASRReviewReason =
  | "low_confidence"
  | "confidence_unavailable"
  | "critical_number_uncertain";

export interface LiveASRCandidate {
  transcript: ASRTranscript;
  reviewReasons: LiveASRReviewReason[];
  needsLearnerConfirmation: true;
  eligibleForHighWeightEvidence: boolean;
  evidenceEligibilityBlockers: Array<
    "learner_confirmation_required" | "asr_quality_gate_incomplete"
  >;
}

export interface LiveASRSnapshot {
  state: LiveASRState;
  liveSessionId?: string;
  interimText: string;
  endpointDetected: boolean;
  candidate?: LiveASRCandidate;
  error?: ModuleFailure;
}

export interface LiveASRRuntime {
  snapshot(): LiveASRSnapshot;
  subscribe(listener: (snapshot: LiveASRSnapshot) => void): () => void;
  start(request: StreamingASRStartRequest): Promise<ModuleResult<LiveASRSnapshot>>;
  pushAudio(chunk: Uint8Array): Promise<ModuleResult<void>>;
  stop(): Promise<ModuleResult<LiveASRSnapshot>>;
  cancel(): Promise<ModuleResult<LiveASRSnapshot>>;
  retry(): Promise<ModuleResult<LiveASRSnapshot>>;
  confirm(text?: string): ModuleResult<LiveASRSnapshot>;
}
