import type { InvocationOptions, ModuleResult } from "@education-software/contracts";

export interface TTSRequest {
  sessionId: string;
  text: string;
  language: string;
  voiceProfileRef?: string;
}

export interface TTSProviderCapabilities {
  outputMimeTypes: string[];
  requiresNetwork: boolean;
  supportsCancellation: boolean;
}

export interface TTSAudio {
  audioRef: string;
  mimeType: string;
  durationMs?: number;
}

export interface TTSProvider {
  providerId: string;
  modelRef: string;
  capabilities: TTSProviderCapabilities;
  synthesize(
    request: TTSRequest,
    options: { signal: AbortSignal },
  ): Promise<TTSAudio>;
}

export interface AudioPlaybackAdapter {
  play(audio: TTSAudio, options: { signal: AbortSignal }): Promise<void>;
  release(audio: TTSAudio): void | Promise<void>;
}

export type TTSAttemptStatus =
  | "synthesis_failed"
  | "invalid_audio"
  | "playback_failed"
  | "played";

export interface TTSAttempt {
  providerId: string;
  modelRef: string;
  startedAt: string;
  endedAt: string;
  status: TTSAttemptStatus;
  failureCode?: string;
}

export type TTSRunState =
  | "idle"
  | "synthesizing"
  | "playing"
  | "completed"
  | "text_only"
  | "cancelled";

export interface TTSRunSnapshot {
  state: TTSRunState;
  ttsRunId?: string;
  text: string;
  activeProviderId?: string;
  attempts: TTSAttempt[];
  outcome?: "played" | "text_only" | "cancelled";
}

export interface TTSRuntime {
  snapshot(): TTSRunSnapshot;
  subscribe(listener: (snapshot: TTSRunSnapshot) => void): () => void;
  speak(
    request: TTSRequest,
    options?: InvocationOptions,
  ): Promise<ModuleResult<TTSRunSnapshot>>;
  cancel(): ModuleResult<TTSRunSnapshot>;
}
