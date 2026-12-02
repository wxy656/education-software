import assert from "node:assert/strict";
import test from "node:test";

import { createEntityId, validateContract } from "@education-software/contracts";
import {
  DeterministicLiveSpeechRuntime,
  hasCriticalNumberUncertainty,
  reviewReasonsFor,
  type StreamingASRFinalResult,
  type StreamingASRProvider,
  type StreamingASRProviderSession,
  type StreamingASRStartRequest,
  type StreamingASRUpdate,
} from "@education-software/ai-core";

const request: StreamingASRStartRequest = {
  sessionId: createEntityId("session"),
  audioStreamRef: "live-audio://synthetic/session-1",
  language: "zh-CN",
  glossaryRefs: ["course-glossary://synthetic/lesson-1"],
};

class SyntheticStreamingProvider implements StreamingASRProvider {
  readonly providerId = createEntityId("provider");
  readonly modelRef = "synthetic-live-asr-v1";
  readonly capabilities = {
    audioChunks: true,
    endpointDetection: true,
    intermediateResults: true,
  };
  starts = 0;
  cancels = 0;
  chunks: Uint8Array[] = [];
  finalResult: StreamingASRFinalResult = {
    text: "三十五加七等于四十二",
    confidence: 0.96,
    alternatives: [],
    startMs: 0,
    endMs: 1_200,
  };
  stopError: Error | undefined;
  onUpdate: ((update: StreamingASRUpdate) => void) | undefined;
  deferredStop:
    | {
        promise: Promise<StreamingASRFinalResult>;
        resolve: (result: StreamingASRFinalResult) => void;
      }
    | undefined;

  async start(
    _request: StreamingASRStartRequest,
    onUpdate: (update: StreamingASRUpdate) => void,
  ): Promise<StreamingASRProviderSession> {
    this.starts += 1;
    this.onUpdate = onUpdate;
    return {
      providerSessionId: `synthetic-${this.starts}`,
      pushAudio: async (chunk) => {
        this.chunks.push(chunk);
      },
      stop: async () => {
        if (this.stopError) throw this.stopError;
        return this.deferredStop?.promise ?? this.finalResult;
      },
      cancel: async () => {
        this.cancels += 1;
      },
    };
  }

  emit(update: StreamingASRUpdate): void {
    this.onUpdate?.(update);
  }

  deferNextStop(): void {
    let resolve!: (result: StreamingASRFinalResult) => void;
    const promise = new Promise<StreamingASRFinalResult>((done) => {
      resolve = done;
    });
    this.deferredStop = { promise, resolve };
  }
}

test("runtime exposes ordered interim and endpoint updates, audio chunks, and a confirmation gate", async () => {
  const provider = new SyntheticStreamingProvider();
  const runtime = new DeterministicLiveSpeechRuntime(provider, {
    highWeightEvidenceEnabled: true,
  });
  const observed: string[] = [];
  const unsubscribe = runtime.subscribe((snapshot) => {
    observed.push(`${snapshot.state}:${snapshot.interimText}:${snapshot.endpointDetected}`);
  });

  const started = await runtime.start(request);
  assert.equal(started.ok, true);
  assert.equal(runtime.snapshot().state, "listening");

  provider.emit({ sequence: 1, kind: "interim", text: "三十五加" });
  provider.emit({ sequence: 1, kind: "interim", text: "迟到结果" });
  provider.emit({ sequence: 2, kind: "endpoint" });
  assert.equal(runtime.snapshot().interimText, "三十五加");
  assert.equal(runtime.snapshot().endpointDetected, true);

  const pushed = await runtime.pushAudio(new Uint8Array([1, 2, 3]));
  assert.equal(pushed.ok, true);
  assert.equal(provider.chunks.length, 1);

  const stopped = await runtime.stop();
  assert.equal(stopped.ok, true);
  if (!stopped.ok) return;
  assert.equal(stopped.value.state, "awaiting_confirmation");
  assert.equal(stopped.value.candidate?.reviewReasons.length, 0);
  assert.equal(stopped.value.candidate?.eligibleForHighWeightEvidence, false);
  assert.equal(validateContract("asrTranscript", stopped.value.candidate?.transcript).ok, true);

  const confirmed = runtime.confirm();
  assert.equal(confirmed.ok, true);
  if (!confirmed.ok) return;
  assert.equal(confirmed.value.state, "confirmed");
  assert.equal(confirmed.value.candidate?.eligibleForHighWeightEvidence, true);
  assert.equal(
    confirmed.value.candidate?.transcript.segments[0]?.confirmation.status,
    "learner_confirmed",
  );
  assert.equal(validateContract("asrTranscript", confirmed.value.candidate?.transcript).ok, true);
  unsubscribe();
  assert.deepEqual(observed.slice(0, 6), [
    "idle::false",
    "listening::false",
    "listening:三十五加:false",
    "listening:三十五加:true",
    "stopping:三十五加:true",
    "awaiting_confirmation::true",
  ]);
});

test("low confidence, absent confidence, and competing critical numbers are explicit review reasons", () => {
  assert.deepEqual(
    reviewReasonsFor({ text: "答案是35", confidence: 0.4, alternatives: [] }, 0.75),
    ["low_confidence"],
  );
  assert.deepEqual(
    reviewReasonsFor({ text: "答案是35", alternatives: [] }, 0.75),
    ["confidence_unavailable"],
  );
  assert.deepEqual(
    reviewReasonsFor(
      { text: "答案是35", confidence: 0.92, alternatives: ["答案是53"] },
      0.75,
    ),
    ["critical_number_uncertain"],
  );
  assert.equal(hasCriticalNumberUncertainty("没有阿拉伯数字", ["没有数字"]), false);
});

test("learner correction preserves provider text and adds a traceable revision", async () => {
  const provider = new SyntheticStreamingProvider();
  provider.finalResult = {
    text: "答案是53",
    confidence: 0.52,
    alternatives: ["答案是35"],
  };
  const runtime = new DeterministicLiveSpeechRuntime(provider, {
    highWeightEvidenceEnabled: true,
    now: (() => {
      let tick = 0;
      return () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++));
    })(),
  });
  await runtime.start(request);
  const stopped = await runtime.stop();
  assert.equal(stopped.ok, true);
  assert.deepEqual(runtime.snapshot().candidate?.reviewReasons, [
    "low_confidence",
    "critical_number_uncertain",
  ]);
  assert.equal(runtime.snapshot().candidate?.eligibleForHighWeightEvidence, false);

  const confirmed = runtime.confirm("答案是35");
  assert.equal(confirmed.ok, true);
  if (!confirmed.ok) return;
  const segment = confirmed.value.candidate?.transcript.segments[0];
  assert.equal(segment?.originalText, "答案是53");
  assert.equal(segment?.finalText, "答案是35");
  assert.equal(segment?.reviewRequired, false);
  assert.equal(segment?.reviewReasons, undefined);
  assert.deepEqual(segment?.revisions.map((revision) => revision.source), [
    "learner_confirmation",
  ]);
  assert.equal(validateContract("asrTranscript", confirmed.value.candidate?.transcript).ok, true);
});

test("learner confirmation cannot bypass the deferred real-ASR quality gate", async () => {
  const provider = new SyntheticStreamingProvider();
  const runtime = new DeterministicLiveSpeechRuntime(provider);
  await runtime.start(request);
  await runtime.stop();
  const confirmed = runtime.confirm();
  assert.equal(confirmed.ok, true);
  if (!confirmed.ok) return;
  assert.equal(confirmed.value.candidate?.eligibleForHighWeightEvidence, false);
  assert.deepEqual(confirmed.value.candidate?.evidenceEligibilityBlockers, [
    "asr_quality_gate_incomplete",
  ]);
});

test("cancellation invalidates an in-flight final result and late updates", async () => {
  const provider = new SyntheticStreamingProvider();
  provider.deferNextStop();
  const runtime = new DeterministicLiveSpeechRuntime(provider);
  await runtime.start(request);
  const stopping = runtime.stop();
  const cancelled = await runtime.cancel();
  assert.equal(cancelled.ok, true);
  provider.emit({ sequence: 9, kind: "interim", text: "不应出现" });
  provider.deferredStop?.resolve(provider.finalResult);
  const stopped = await stopping;

  assert.equal(stopped.ok, false);
  assert.equal(runtime.snapshot().state, "cancelled");
  assert.equal(runtime.snapshot().candidate, undefined);
  assert.equal(runtime.snapshot().interimText, "");
  assert.equal(provider.cancels, 1);
});

test("retry cancels the previous provider session and starts a fresh live session", async () => {
  const provider = new SyntheticStreamingProvider();
  const runtime = new DeterministicLiveSpeechRuntime(provider);
  const first = await runtime.start(request);
  assert.equal(first.ok, true);
  const firstId = runtime.snapshot().liveSessionId;

  const retried = await runtime.retry();
  assert.equal(retried.ok, true);
  assert.equal(provider.starts, 2);
  assert.equal(provider.cancels, 1);
  assert.notEqual(runtime.snapshot().liveSessionId, firstId);
  assert.equal(runtime.snapshot().candidate, undefined);
});

test("provider errors stay explicit and never create evidence-eligible candidates", async () => {
  const provider = new SyntheticStreamingProvider();
  const runtime = new DeterministicLiveSpeechRuntime(provider);
  await runtime.start(request);
  provider.emit({
    sequence: 1,
    kind: "error",
    code: "network_timeout",
    message: "synthetic timeout",
    recoverable: true,
  });

  const snapshot = runtime.snapshot();
  assert.equal(snapshot.state, "failed");
  assert.equal(snapshot.candidate, undefined);
  assert.equal(snapshot.error?.recoverable, true);
  assert.match(snapshot.error?.message ?? "", /timeout/);
  assert.equal((await runtime.stop()).ok, false);
});
