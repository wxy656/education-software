import type { ASRTranscript } from "../../contracts/index.js";
import type { InvocationOptions, ModuleResult } from "../shared.js";

export interface BatchASRRequest {
  audioRef: string;
  language: string;
  glossaryRefs: string[];
  processingProfileRef?: string;
}

export interface LiveASRStartRequest {
  sessionId: string;
  audioStreamRef: string;
  language: string;
  glossaryRefs: string[];
}

export interface LiveASRProviderCapabilities {
  audioChunks: boolean;
  endpointDetection: boolean;
  intermediateResults: boolean;
}

export type LiveASRUpdate =
  | { sequence: number; kind: "interim"; text: string; confidence?: number }
  | { sequence: number; kind: "endpoint" }
  | {
      sequence: number;
      kind: "error";
      code: string;
      message: string;
      recoverable: boolean;
    };

export interface LiveASRCandidate {
  transcript: ASRTranscript;
  needsLearnerConfirmation: true;
  eligibleForHighWeightEvidence: boolean;
  evidenceEligibilityBlockers: string[];
}

export interface LiveASRSession {
  liveSessionId: string;
  providerCapabilities: LiveASRProviderCapabilities;
  subscribe(listener: (update: LiveASRUpdate) => void): () => void;
  pushAudio(
    chunk: Uint8Array,
    options?: InvocationOptions,
  ): Promise<ModuleResult<void>>;
  stop(options?: InvocationOptions): Promise<ModuleResult<LiveASRCandidate>>;
  cancel(): Promise<ModuleResult<void>>;
  confirm(text?: string): Promise<ModuleResult<LiveASRCandidate>>;
  retry(options?: InvocationOptions): Promise<ModuleResult<LiveASRSession>>;
}

export interface TTSRequest {
  sessionId: string;
  text: string;
  language: string;
  voiceProfileRef?: string;
}

export interface TTSResult {
  text: string;
  outcome: "played" | "text_only" | "cancelled";
  providerId?: string;
  attempts: Array<{
    providerId: string;
    modelRef: string;
    status:
      | "synthesis_failed"
      | "invalid_audio"
      | "playback_failed"
      | "played";
    failureCode?: string;
  }>;
}

export interface SpeechRuntimePort {
  transcribeCourse(
    request: BatchASRRequest,
    options?: InvocationOptions,
  ): Promise<ModuleResult<ASRTranscript>>;

  startLiveTranscription(
    request: LiveASRStartRequest,
    options?: InvocationOptions,
  ): Promise<ModuleResult<LiveASRSession>>;

  speak(
    request: TTSRequest,
    options?: InvocationOptions,
  ): Promise<ModuleResult<TTSResult>>;

  cancelSpeech(): ModuleResult<void>;
}
