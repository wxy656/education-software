import { createEntityId } from "../contracts/index.js";
import type { ASRTranscript } from "../contracts/index.js";
import type { ModuleFailure, ModuleResult } from "../modules/shared.js";
import type {
  LiveASRCandidate,
  LiveASRReviewReason,
  LiveASRSnapshot,
  StreamingASRFinalResult,
  StreamingASRProvider,
  StreamingASRProviderSession,
  StreamingASRStartRequest,
  StreamingASRUpdate,
} from "./types.js";

export interface LiveSpeechRuntimeOptions {
  confidenceThreshold?: number;
  highWeightEvidenceEnabled?: boolean;
  now?: () => Date;
  createId?: typeof createEntityId;
}

const failure = (
  code: ModuleFailure["code"],
  message: string,
  recoverable: boolean,
  details?: Record<string, unknown>,
): ModuleFailure => ({
  code,
  message,
  recoverable,
  ...(details ? { details } : {}),
});

function numberTokens(text: string): string[] {
  return text.match(/[+-]?\d+(?:[.,]\d+)?%?/gu) ?? [];
}

export function hasCriticalNumberUncertainty(
  text: string,
  alternatives: readonly string[],
): boolean {
  const primary = numberTokens(text);
  if (primary.length === 0) return false;
  return alternatives.some((alternative) => {
    const candidate = numberTokens(alternative);
    return candidate.length !== primary.length || candidate.some((value, index) => value !== primary[index]);
  });
}

export function reviewReasonsFor(
  result: StreamingASRFinalResult,
  confidenceThreshold: number,
): LiveASRReviewReason[] {
  const reasons: LiveASRReviewReason[] = [];
  if (result.confidence === undefined) reasons.push("confidence_unavailable");
  else if (result.confidence < confidenceThreshold) reasons.push("low_confidence");
  if (hasCriticalNumberUncertainty(result.text, result.alternatives)) {
    reasons.push("critical_number_uncertain");
  }
  return reasons;
}

export class DeterministicLiveSpeechRuntime {
  readonly #provider: StreamingASRProvider;
  readonly #confidenceThreshold: number;
  readonly #highWeightEvidenceEnabled: boolean;
  readonly #now: () => Date;
  readonly #createId: typeof createEntityId;
  #state: LiveASRSnapshot = {
    state: "idle",
    interimText: "",
    endpointDetected: false,
  };
  #providerSession: StreamingASRProviderSession | undefined;
  #lastRequest: StreamingASRStartRequest | undefined;
  #generation = 0;
  #lastUpdateSequence = -1;
  #startedAtMs = 0;
  #stopInFlight: Promise<ModuleResult<LiveASRSnapshot>> | undefined;
  readonly #listeners = new Set<(snapshot: LiveASRSnapshot) => void>();

  constructor(provider: StreamingASRProvider, options: LiveSpeechRuntimeOptions = {}) {
    this.#provider = provider;
    this.#confidenceThreshold = options.confidenceThreshold ?? 0.75;
    this.#highWeightEvidenceEnabled = options.highWeightEvidenceEnabled ?? false;
    if (this.#confidenceThreshold < 0 || this.#confidenceThreshold > 1) {
      throw new Error("confidenceThreshold must be between 0 and 1");
    }
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? createEntityId;
  }

  snapshot(): LiveASRSnapshot {
    return structuredClone(this.#state);
  }

  subscribe(listener: (snapshot: LiveASRSnapshot) => void): () => void {
    this.#listeners.add(listener);
    listener(this.snapshot());
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async start(request: StreamingASRStartRequest): Promise<ModuleResult<LiveASRSnapshot>> {
    if (!["idle", "cancelled", "failed", "confirmed"].includes(this.#state.state)) {
      return { ok: false, error: failure("conflict", `Cannot start while ${this.#state.state}`, true) };
    }
    if (!request.sessionId.trim() || !request.audioStreamRef.trim() || !request.language.trim()) {
      return { ok: false, error: failure("invalid_input", "Live ASR request fields cannot be empty", true) };
    }

    const generation = ++this.#generation;
    const liveSessionId = `live_asr_${this.#createId("transcript").slice("transcript_".length)}`;
    this.#lastRequest = structuredClone(request);
    this.#lastUpdateSequence = -1;
    this.#startedAtMs = this.#now().getTime();
    this.#setState({
      state: "listening",
      liveSessionId,
      interimText: "",
      endpointDetected: false,
    });

    try {
      const session = await this.#provider.start(request, (update) => {
        this.#applyUpdate(generation, update);
      });
      if (generation !== this.#generation || this.#state.state !== "listening") {
        await session.cancel().catch(() => undefined);
        return { ok: false, error: failure("cancelled", "Live ASR start was superseded", true) };
      }
      this.#providerSession = session;
      return { ok: true, value: this.snapshot() };
    } catch (error) {
      const providerFailure = failure(
        "unavailable",
        error instanceof Error ? error.message : "Streaming ASR Provider failed to start",
        true,
      );
      this.#setState({
        state: "failed",
        liveSessionId,
        interimText: "",
        endpointDetected: false,
        error: providerFailure,
      });
      return { ok: false, error: providerFailure };
    }
  }

  async pushAudio(chunk: Uint8Array): Promise<ModuleResult<void>> {
    if (this.#state.state !== "listening" || !this.#providerSession) {
      return { ok: false, error: failure("conflict", "Live ASR is not listening", true) };
    }
    if (!this.#provider.capabilities.audioChunks || !this.#providerSession.pushAudio) {
      return { ok: false, error: failure("unavailable", "Provider does not accept audio chunks", true) };
    }
    if (chunk.byteLength === 0) {
      return { ok: false, error: failure("invalid_input", "Audio chunk cannot be empty", true) };
    }
    try {
      await this.#providerSession.pushAudio(chunk);
      return { ok: true, value: undefined };
    } catch (error) {
      return {
        ok: false,
        error: failure(
          "unavailable",
          error instanceof Error ? error.message : "Provider rejected audio chunk",
          true,
        ),
      };
    }
  }

  stop(): Promise<ModuleResult<LiveASRSnapshot>> {
    if (this.#stopInFlight) return this.#stopInFlight;
    if (this.#state.state !== "listening" || !this.#providerSession || !this.#lastRequest) {
      return Promise.resolve({
        ok: false,
        error: failure("conflict", `Cannot stop while ${this.#state.state}`, true),
      });
    }
    this.#setState({ ...this.#state, state: "stopping" });
    const generation = this.#generation;
    const session = this.#providerSession;
    const request = this.#lastRequest;
    this.#stopInFlight = this.#finishStop(generation, session, request).finally(() => {
      this.#stopInFlight = undefined;
    });
    return this.#stopInFlight;
  }

  async cancel(): Promise<ModuleResult<LiveASRSnapshot>> {
    const session = this.#providerSession;
    ++this.#generation;
    this.#providerSession = undefined;
    this.#stopInFlight = undefined;
    this.#setState({
      state: "cancelled",
      ...(this.#state.liveSessionId ? { liveSessionId: this.#state.liveSessionId } : {}),
      interimText: "",
      endpointDetected: false,
    });
    if (session) {
      try {
        await session.cancel();
      } catch (error) {
        return {
          ok: false,
          error: failure(
            "unavailable",
            error instanceof Error ? error.message : "Provider cancellation failed",
            true,
          ),
        };
      }
    }
    return { ok: true, value: this.snapshot() };
  }

  async retry(): Promise<ModuleResult<LiveASRSnapshot>> {
    if (!this.#lastRequest) {
      return { ok: false, error: failure("conflict", "No Live ASR request is available to retry", true) };
    }
    const request = structuredClone(this.#lastRequest);
    const cancelled = await this.cancel();
    if (!cancelled.ok) return cancelled;
    return this.start(request);
  }

  confirm(text?: string): ModuleResult<LiveASRSnapshot> {
    const candidate = this.#state.candidate;
    if (this.#state.state !== "awaiting_confirmation" || !candidate) {
      return { ok: false, error: failure("conflict", "No ASR candidate is awaiting confirmation", true) };
    }
    const correctedText = (text ?? candidate.transcript.segments[0]?.finalText ?? "").trim();
    if (!correctedText) {
      return { ok: false, error: failure("invalid_input", "Confirmed transcript cannot be empty", true) };
    }

    const confirmedAt = this.#now().toISOString();
    const transcript = structuredClone(candidate.transcript);
    const segment = transcript.segments[0]!;
    if (correctedText !== segment.finalText) {
      segment.revisions.push({
        revisedAt: confirmedAt,
        source: "learner_confirmation",
        previousText: segment.finalText,
        revisedText: correctedText,
        reason: "Learner corrected the live ASR candidate before confirmation",
      });
      segment.finalText = correctedText;
    }
    segment.confirmation = { status: "learner_confirmed", confirmedAt };
    segment.reviewRequired = false;
    delete segment.reviewReasons;
    this.#setState({
      ...this.#state,
      state: "confirmed",
      interimText: "",
      candidate: {
        transcript,
        reviewReasons: candidate.reviewReasons,
        needsLearnerConfirmation: true,
        eligibleForHighWeightEvidence: this.#highWeightEvidenceEnabled,
        evidenceEligibilityBlockers: this.#highWeightEvidenceEnabled
          ? []
          : ["asr_quality_gate_incomplete"],
      },
    });
    return { ok: true, value: this.snapshot() };
  }

  async #finishStop(
    generation: number,
    session: StreamingASRProviderSession,
    request: StreamingASRStartRequest,
  ): Promise<ModuleResult<LiveASRSnapshot>> {
    try {
      const result = await session.stop();
      if (generation !== this.#generation) {
        return { ok: false, error: failure("cancelled", "Live ASR result arrived after cancellation", true) };
      }
      const text = result.text.trim();
      if (!text) {
        const emptyFailure = failure("invalid_input", "Provider returned an empty transcript", true);
        this.#setState({ ...this.#state, state: "failed", interimText: "", error: emptyFailure });
        return { ok: false, error: emptyFailure };
      }
      if (result.confidence !== undefined && (result.confidence < 0 || result.confidence > 1)) {
        const confidenceFailure = failure("invalid_input", "Provider returned invalid confidence", false);
        this.#setState({ ...this.#state, state: "failed", interimText: "", error: confidenceFailure });
        return { ok: false, error: confidenceFailure };
      }
      const candidate = this.#buildCandidate(request, result, text);
      this.#providerSession = undefined;
      this.#setState({
        ...this.#state,
        state: "awaiting_confirmation",
        interimText: "",
        candidate,
      });
      return { ok: true, value: this.snapshot() };
    } catch (error) {
      if (generation !== this.#generation) {
        return { ok: false, error: failure("cancelled", "Live ASR result arrived after cancellation", true) };
      }
      const providerFailure = failure(
        "unavailable",
        error instanceof Error ? error.message : "Streaming ASR Provider failed to stop",
        true,
      );
      this.#setState({ ...this.#state, state: "failed", interimText: "", error: providerFailure });
      return { ok: false, error: providerFailure };
    }
  }

  #buildCandidate(
    request: StreamingASRStartRequest,
    result: StreamingASRFinalResult,
    text: string,
  ): LiveASRCandidate {
    const createdAt = this.#now();
    const elapsedMs = Math.max(1, createdAt.getTime() - this.#startedAtMs);
    const startMs = Math.max(0, Math.round(result.startMs ?? 0));
    const endMs = Math.max(startMs + 1, Math.round(result.endMs ?? elapsedMs));
    const reasons = reviewReasonsFor(result, this.#confidenceThreshold);
    const transcript: ASRTranscript = {
      schemaVersion: "1.0.0",
      transcriptId: this.#createId("transcript"),
      mode: "live_learner",
      providerId: this.#provider.providerId as ASRTranscript["providerId"],
      modelRef: this.#provider.modelRef,
      audioRef: request.audioStreamRef,
      language: request.language,
      createdAt: createdAt.toISOString(),
      glossaryRefs: [...request.glossaryRefs],
      segments: [
        {
          transcriptSegmentId: this.#createId("transcript_segment"),
          startMs,
          endMs,
          originalText: text,
          finalText: text,
          ...(result.confidence === undefined ? {} : { confidence: result.confidence }),
          alternatives: [...new Set(result.alternatives.filter((item) => item.trim() && item.trim() !== text))],
          revisions: [],
          reviewRequired: reasons.length > 0,
          ...(reasons.length > 0 ? { reviewReasons: reasons } : {}),
          confirmation: { status: "unconfirmed" },
        },
      ],
    };
    return {
      transcript,
      reviewReasons: reasons,
      needsLearnerConfirmation: true,
      eligibleForHighWeightEvidence: false,
      evidenceEligibilityBlockers: [
        "learner_confirmation_required",
        ...(this.#highWeightEvidenceEnabled ? [] : ["asr_quality_gate_incomplete"] as const),
      ],
    };
  }

  #applyUpdate(generation: number, update: StreamingASRUpdate): void {
    if (generation !== this.#generation || this.#state.state !== "listening") return;
    if (!Number.isInteger(update.sequence) || update.sequence <= this.#lastUpdateSequence) return;
    this.#lastUpdateSequence = update.sequence;
    if (update.kind === "interim") {
      this.#setState({ ...this.#state, interimText: update.text });
      return;
    }
    if (update.kind === "endpoint") {
      this.#setState({ ...this.#state, endpointDetected: true });
      return;
    }
    const providerFailure = failure("unavailable", update.message, update.recoverable, {
      providerCode: update.code,
    });
    this.#setState({ ...this.#state, state: "failed", interimText: "", error: providerFailure });
  }

  #setState(state: LiveASRSnapshot): void {
    this.#state = state;
    for (const listener of this.#listeners) {
      try {
        listener(this.snapshot());
      } catch {
        // A UI observer cannot alter the deterministic recognition lifecycle.
      }
    }
  }
}
