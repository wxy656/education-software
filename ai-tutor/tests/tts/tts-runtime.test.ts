import assert from "node:assert/strict";
import test from "node:test";

import {
  DeterministicTTSRuntime,
  TTSProviderError,
  type AudioPlaybackAdapter,
  type TTSAudio,
  type TTSProvider,
  type TTSRequest,
} from "@education-software/ai-core";

const request: TTSRequest = {
  sessionId: "session_synthetic",
  text: "这是一段合成回答。",
  language: "zh-CN",
  voiceProfileRef: "voice-profile://synthetic/default",
};

class SyntheticProvider implements TTSProvider {
  readonly capabilities = {
    outputMimeTypes: ["audio/mpeg"],
    requiresNetwork: false,
    supportsCancellation: true,
  };
  calls = 0;

  constructor(
    readonly providerId: string,
    readonly modelRef: string,
    readonly synthesizeImpl: TTSProvider["synthesize"],
  ) {}

  async synthesize(
    ttsRequest: TTSRequest,
    options: { signal: AbortSignal },
  ): Promise<TTSAudio> {
    this.calls += 1;
    return this.synthesizeImpl(ttsRequest, options);
  }
}

class SyntheticPlayer implements AudioPlaybackAdapter {
  played: string[] = [];
  released: string[] = [];
  failures = new Set<string>();

  async play(audio: TTSAudio): Promise<void> {
    this.played.push(audio.audioRef);
    if (this.failures.has(audio.audioRef)) throw new Error("synthetic playback failure");
  }

  release(audio: TTSAudio): void {
    this.released.push(audio.audioRef);
  }
}

const audio = (name: string): TTSAudio => ({
  audioRef: `memory-audio://synthetic/${name}`,
  mimeType: "audio/mpeg",
});

test("runtime falls back between providers without changing its caller or player", async () => {
  const unavailable = new SyntheticProvider(
    "provider-unavailable",
    "synthetic-unavailable",
    async () => {
      throw new TTSProviderError("provider_unavailable", "not available");
    },
  );
  const available = new SyntheticProvider(
    "provider-available",
    "synthetic-available",
    async () => audio("available"),
  );
  const player = new SyntheticPlayer();
  const runtime = new DeterministicTTSRuntime([unavailable, available], player, {
    createRunId: () => "tts-run-1",
  });

  const result = await runtime.speak(request);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.outcome, "played");
  assert.deepEqual(result.value.attempts.map((attempt) => attempt.status), [
    "synthesis_failed",
    "played",
  ]);
  assert.equal(result.value.attempts[0]?.failureCode, "provider_unavailable");
  assert.deepEqual(player.played, ["memory-audio://synthetic/available"]);
  assert.deepEqual(player.released, ["memory-audio://synthetic/available"]);
});

test("invalid audio and playback failures are released before the next provider", async () => {
  const invalid = new SyntheticProvider(
    "provider-invalid",
    "synthetic-invalid",
    async () => ({ audioRef: "not-a-logical-ref", mimeType: "text/plain" }),
  );
  const playbackFailure = new SyntheticProvider(
    "provider-playback-failure",
    "synthetic-playback-failure",
    async () => audio("broken"),
  );
  const final = new SyntheticProvider(
    "provider-final",
    "synthetic-final",
    async () => audio("final"),
  );
  const player = new SyntheticPlayer();
  player.failures.add("memory-audio://synthetic/broken");
  const runtime = new DeterministicTTSRuntime(
    [invalid, playbackFailure, final],
    player,
  );

  const result = await runtime.speak(request);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value.attempts.map((attempt) => attempt.status), [
    "invalid_audio",
    "playback_failed",
    "played",
  ]);
  assert.deepEqual(player.released, [
    "not-a-logical-ref",
    "memory-audio://synthetic/broken",
    "memory-audio://synthetic/final",
  ]);
});

test("all provider failures become a non-blocking text-only outcome", async () => {
  const failing = new SyntheticProvider(
    "provider-failing",
    "synthetic-failing",
    async () => {
      throw new Error("credential-shaped details must not enter attempts");
    },
  );
  const player = new SyntheticPlayer();
  const runtime = new DeterministicTTSRuntime([failing], player);
  const observed: string[] = [];
  runtime.subscribe((snapshot) => {
    observed.push(`${snapshot.state}:${snapshot.text}`);
  });

  const result = await runtime.speak(request);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.state, "text_only");
  assert.equal(result.value.outcome, "text_only");
  assert.equal(result.value.text, request.text);
  assert.equal(result.value.attempts[0]?.failureCode, "provider_error");
  assert.doesNotMatch(JSON.stringify(result.value.attempts), /credential-shaped/);
  assert.ok(observed.includes(`synthesizing:${request.text}`));
});

test("cancelling synthesis releases a late result and never starts playback", async () => {
  let resolveAudio!: (value: TTSAudio) => void;
  const deferred = new Promise<TTSAudio>((resolve) => {
    resolveAudio = resolve;
  });
  const provider = new SyntheticProvider(
    "provider-deferred",
    "synthetic-deferred",
    async () => deferred,
  );
  const player = new SyntheticPlayer();
  const runtime = new DeterministicTTSRuntime([provider], player);

  const speaking = runtime.speak(request);
  await Promise.resolve();
  const cancelled = runtime.cancel();
  assert.equal(cancelled.ok, true);
  assert.equal(runtime.snapshot().state, "cancelled");
  resolveAudio(audio("late"));
  const result = await speaking;

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.outcome, "cancelled");
  assert.deepEqual(player.played, []);
  assert.deepEqual(player.released, ["memory-audio://synthetic/late"]);
});

test("cancelling playback aborts the player and releases its audio", async () => {
  let playbackStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    playbackStarted = resolve;
  });
  const provider = new SyntheticProvider(
    "provider-playback",
    "synthetic-playback",
    async () => audio("long"),
  );
  const player: AudioPlaybackAdapter & { released: string[] } = {
    released: [],
    async play(_audio, options) {
      playbackStarted();
      await new Promise<void>((_resolve, reject) => {
        options.signal.addEventListener(
          "abort",
          () => reject(new DOMException("cancelled", "AbortError")),
          { once: true },
        );
      });
    },
    release(ttsAudio) {
      this.released.push(ttsAudio.audioRef);
    },
  };
  const runtime = new DeterministicTTSRuntime([provider], player);
  const speaking = runtime.speak(request);
  await started;
  runtime.cancel();
  const result = await speaking;

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.outcome, "cancelled");
  assert.deepEqual(player.released, ["memory-audio://synthetic/long"]);
});

test("a new speech run supersedes an older run and late completion cannot overwrite it", async () => {
  let resolveOld!: (value: TTSAudio) => void;
  const oldAudio = new Promise<TTSAudio>((resolve) => {
    resolveOld = resolve;
  });
  const provider = new SyntheticProvider(
    "provider-shared",
    "synthetic-shared",
    async (ttsRequest) =>
      ttsRequest.text === "旧回答" ? oldAudio : audio("new-answer"),
  );
  const player = new SyntheticPlayer();
  const runtime = new DeterministicTTSRuntime([provider], player);

  const oldRun = runtime.speak({ ...request, text: "旧回答" });
  await Promise.resolve();
  const newRun = await runtime.speak({ ...request, text: "新回答" });
  resolveOld(audio("old-late"));
  const oldResult = await oldRun;

  assert.equal(newRun.ok, true);
  assert.equal(oldResult.ok, true);
  if (!newRun.ok || !oldResult.ok) return;
  assert.equal(newRun.value.outcome, "played");
  assert.equal(oldResult.value.outcome, "cancelled");
  assert.equal(runtime.snapshot().text, "新回答");
  assert.equal(runtime.snapshot().state, "completed");
  assert.deepEqual(player.played, ["memory-audio://synthetic/new-answer"]);
  assert.ok(player.released.includes("memory-audio://synthetic/old-late"));
});

test("invalid requests fail before any provider call", async () => {
  const provider = new SyntheticProvider(
    "provider-unused",
    "synthetic-unused",
    async () => audio("unused"),
  );
  const runtime = new DeterministicTTSRuntime([provider], new SyntheticPlayer(), {
    maxTextLength: 4,
  });
  assert.equal((await runtime.speak({ ...request, text: "" })).ok, false);
  assert.equal((await runtime.speak({ ...request, text: "12345" })).ok, false);
  assert.equal(provider.calls, 0);
});
