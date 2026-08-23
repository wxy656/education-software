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

export interface LiveASRSession {
  liveSessionId: string;
  stop(options?: InvocationOptions): Promise<ModuleResult<ASRTranscript>>;
  cancel(): Promise<ModuleResult<void>>;
}

export interface TTSRequest {
  sessionId: string;
  text: string;
  language: string;
  voiceProfileRef?: string;
}

export interface TTSResult {
  audioRef: string;
  text: string;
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

  synthesize(
    request: TTSRequest,
    options?: InvocationOptions,
  ): Promise<ModuleResult<TTSResult>>;
}
