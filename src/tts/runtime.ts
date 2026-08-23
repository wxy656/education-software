import { randomUUID } from "node:crypto";

import type { ModuleFailure, ModuleResult } from "../modules/shared.js";
import type {
  AudioPlaybackAdapter,
  TTSAudio,
  TTSAttempt,
  TTSProvider,
  TTSRequest,
  TTSRunSnapshot,
} from "./types.js";

export class TTSProviderError extends Error {
  readonly code: string;
  readonly recoverable: boolean;

  constructor(code: string, message: string, recoverable = true) {
    super(message);
    this.name = "TTSProviderError";
    this.code = code;
    this.recoverable = recoverable;
  }
}

export interface DeterministicTTSRuntimeOptions {
  maxTextLength?: number;
  now?: () => Date;
  createRunId?: () => string;
}

const failure = (
  code: ModuleFailure["code"],
  message: string,
  recoverable: boolean,
): ModuleFailure => ({ code, message, recoverable });

function isValidAudio(audio: TTSAudio): boolean {
  return (
    /^[a-z][a-z0-9+.-]*:\/\/\S+$/u.test(audio.audioRef) &&
    /^audio\/[a-z0-9.+-]+$/iu.test(audio.mimeType) &&
    (audio.durationMs === undefined ||
      (Number.isFinite(audio.durationMs) && audio.durationMs > 0))
  );
}

function providerFailureCode(error: unknown, fallback: string): string {
  return error instanceof TTSProviderError ? error.code : fallback;
}

export class DeterministicTTSRuntime {
  readonly #providers: readonly TTSProvider[];
  readonly #player: AudioPlaybackAdapter;
  readonly #maxTextLength: number;
  readonly #now: () => Date;
  readonly #createRunId: () => string;
  readonly #listeners = new Set<(snapshot: TTSRunSnapshot) => void>();
  #state: TTSRunSnapshot = { state: "idle", text: "", attempts: [] };
  #generation = 0;
  #activeAbort: AbortController | undefined;

  constructor(
    providers: readonly TTSProvider[],
    player: AudioPlaybackAdapter,
    options: DeterministicTTSRuntimeOptions = {},
  ) {
    this.#providers = [...providers];
    this.#player = player;
    this.#maxTextLength = options.maxTextLength ?? 4_000;
    if (!Number.isInteger(this.#maxTextLength) || this.#maxTextLength < 1) {
      throw new Error("maxTextLength must be a positive integer");
    }
    this.#now = options.now ?? (() => new Date());
    this.#createRunId = options.createRunId ?? (() => `tts_run_${randomUUID()}`);
  }

  snapshot(): TTSRunSnapshot {
    return structuredClone(this.#state);
  }

  subscribe(listener: (snapshot: TTSRunSnapshot) => void): () => void {
    this.#listeners.add(listener);
    listener(this.snapshot());
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async speak(
    request: TTSRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<ModuleResult<TTSRunSnapshot>> {
    const text = request.text.trim();
    if (!request.sessionId.trim() || !request.language.trim() || !text) {
      return {
        ok: false,
        error: failure("invalid_input", "TTS session, language, and text are required", true),
      };
    }
    if (text.length > this.#maxTextLength) {
      return {
        ok: false,
        error: failure("invalid_input", "TTS text exceeds the configured limit", true),
      };
    }

    if (["synthesizing", "playing"].includes(this.#state.state)) this.cancel();
    const generation = ++this.#generation;
    const ttsRunId = this.#createRunId();
    const controller = new AbortController();
    this.#activeAbort = controller;
    const attempts: TTSAttempt[] = [];
    const onExternalAbort = () => {
      if (generation === this.#generation) this.cancel();
    };
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (options.signal?.aborted) onExternalAbort();

    if (generation !== this.#generation) {
      options.signal?.removeEventListener("abort", onExternalAbort);
      return { ok: true, value: this.#cancelledSnapshot(ttsRunId, text, attempts) };
    }

    this.#setState({
      state: "synthesizing",
      ttsRunId,
      text,
      attempts: [],
    });

    try {
      for (const provider of this.#providers) {
        if (generation !== this.#generation) {
          return { ok: true, value: this.#cancelledSnapshot(ttsRunId, text, attempts) };
        }
        const startedAt = this.#now().toISOString();
        this.#setState({
          state: "synthesizing",
          ttsRunId,
          text,
          activeProviderId: provider.providerId,
          attempts: [...attempts],
        });

        let audio: TTSAudio;
        try {
          audio = await provider.synthesize(request, { signal: controller.signal });
        } catch (error) {
          if (generation !== this.#generation) {
            return { ok: true, value: this.#cancelledSnapshot(ttsRunId, text, attempts) };
          }
          attempts.push({
            providerId: provider.providerId,
            modelRef: provider.modelRef,
            startedAt,
            endedAt: this.#now().toISOString(),
            status: "synthesis_failed",
            failureCode: providerFailureCode(error, "provider_error"),
          });
          continue;
        }

        if (generation !== this.#generation) {
          await this.#safeRelease(audio);
          return { ok: true, value: this.#cancelledSnapshot(ttsRunId, text, attempts) };
        }
        if (!isValidAudio(audio)) {
          attempts.push({
            providerId: provider.providerId,
            modelRef: provider.modelRef,
            startedAt,
            endedAt: this.#now().toISOString(),
            status: "invalid_audio",
            failureCode: "invalid_audio",
          });
          await this.#safeRelease(audio);
          continue;
        }

        this.#setState({
          state: "playing",
          ttsRunId,
          text,
          activeProviderId: provider.providerId,
          attempts: [...attempts],
        });
        try {
          await this.#player.play(audio, { signal: controller.signal });
          if (generation !== this.#generation) {
            return { ok: true, value: this.#cancelledSnapshot(ttsRunId, text, attempts) };
          }
          attempts.push({
            providerId: provider.providerId,
            modelRef: provider.modelRef,
            startedAt,
            endedAt: this.#now().toISOString(),
            status: "played",
          });
          const completed: TTSRunSnapshot = {
            state: "completed",
            ttsRunId,
            text,
            activeProviderId: provider.providerId,
            attempts: [...attempts],
            outcome: "played",
          };
          this.#setState(completed);
          return { ok: true, value: structuredClone(completed) };
        } catch (error) {
          if (generation !== this.#generation) {
            return { ok: true, value: this.#cancelledSnapshot(ttsRunId, text, attempts) };
          }
          attempts.push({
            providerId: provider.providerId,
            modelRef: provider.modelRef,
            startedAt,
            endedAt: this.#now().toISOString(),
            status: "playback_failed",
            failureCode: providerFailureCode(error, "playback_error"),
          });
        } finally {
          await this.#safeRelease(audio);
        }
      }

      if (generation !== this.#generation) {
        return { ok: true, value: this.#cancelledSnapshot(ttsRunId, text, attempts) };
      }
      const textOnly: TTSRunSnapshot = {
        state: "text_only",
        ttsRunId,
        text,
        attempts: [...attempts],
        outcome: "text_only",
      };
      this.#setState(textOnly);
      return { ok: true, value: structuredClone(textOnly) };
    } finally {
      options.signal?.removeEventListener("abort", onExternalAbort);
      if (generation === this.#generation) this.#activeAbort = undefined;
    }
  }

  cancel(): ModuleResult<TTSRunSnapshot> {
    if (!["synthesizing", "playing"].includes(this.#state.state)) {
      return { ok: true, value: this.snapshot() };
    }
    ++this.#generation;
    this.#activeAbort?.abort();
    this.#activeAbort = undefined;
    const cancelled: TTSRunSnapshot = {
      state: "cancelled",
      ...(this.#state.ttsRunId ? { ttsRunId: this.#state.ttsRunId } : {}),
      text: this.#state.text,
      attempts: this.#state.attempts.map((attempt) => ({ ...attempt })),
      outcome: "cancelled",
    };
    this.#setState(cancelled);
    return { ok: true, value: this.snapshot() };
  }

  #cancelledSnapshot(
    ttsRunId: string,
    text: string,
    attempts: readonly TTSAttempt[],
  ): TTSRunSnapshot {
    return {
      state: "cancelled",
      ttsRunId,
      text,
      attempts: attempts.map((attempt) => ({ ...attempt })),
      outcome: "cancelled",
    };
  }

  async #safeRelease(audio: TTSAudio): Promise<void> {
    try {
      await this.#player.release(audio);
    } catch {
      // Resource cleanup must not turn an available text response into a failure.
    }
  }

  #setState(state: TTSRunSnapshot): void {
    this.#state = state;
    for (const listener of this.#listeners) {
      try {
        listener(this.snapshot());
      } catch {
        // UI observers cannot alter playback lifecycle decisions.
      }
    }
  }
}
