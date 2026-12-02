import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import {
  AIHarness,
  TEACHING_TASK_DEFINITIONS,
  validateTeachingTaskOutput,
  type ModelCapability,
  type ModelProvider,
  type ModelProviderRequest,
  type ModelProviderResult,
} from "../../src/ai-harness/index.js";
import {
  validateContract,
  type AICallTrace,
  type ProviderCapability,
} from "../../src/contracts/index.js";
import type {
  AIHarnessPort,
  TeachingTaskRequest,
  TeachingTaskType,
} from "../../src/modules/index.js";
import type { SessionExampleBundle } from "../contracts/session-example.js";

const PROVIDER_A = "provider_21111111-1111-4111-8111-111111111111";
const PROVIDER_B = "provider_22222222-2222-4222-8222-222222222222";
const PROVIDER_C = "provider_23333333-3333-4333-8333-333333333333";

async function loadBundle(): Promise<SessionExampleBundle> {
  return JSON.parse(
    await readFile(
      path.resolve("contracts/examples/primary-math.session.json"),
      "utf8",
    ),
  ) as SessionExampleBundle;
}

function createCapability(
  providerId: string,
  supportedTasks: ModelCapability[] = [
    "text_generation",
    "structured_output",
  ],
): ProviderCapability {
  return {
    schemaVersion: "1.0.0",
    providerId,
    providerDomain: "model",
    providerClass: "demo",
    displayName: `Synthetic ${providerId}`,
    capabilities: {
      supportedTasks,
      streamingOutput: false,
      cancellation: true,
      backgroundInvocation: true,
      userGestureRequired: false,
      localExecution: true,
      contextWindowTokens: 4096,
    },
    authMode: "none",
    health: "available",
    latencyClass: "interactive",
    observedAt: "2026-01-01T00:00:00Z",
  };
}

function createProvider(
  providerId: string,
  handler: (
    request: ModelProviderRequest,
    signal: AbortSignal,
    callNumber: number,
  ) => Promise<ModelProviderResult> | ModelProviderResult,
  supportedTasks?: ModelCapability[],
): ModelProvider & { calls: number; requests: ModelProviderRequest[] } {
  const provider = {
    capability: createCapability(providerId, supportedTasks),
    modelRef: `synthetic-${providerId.slice(9, 13)}`,
    calls: 0,
    requests: [] as ModelProviderRequest[],
    async invoke(
      request: ModelProviderRequest,
      options: { signal: AbortSignal },
    ): Promise<ModelProviderResult> {
      provider.calls += 1;
      provider.requests.push(request);
      return handler(request, options.signal, provider.calls);
    },
  };
  return provider;
}

function textOutput(content: string): ModelProviderResult {
  return {
    ok: true,
    output: { content, actionProposals: [], candidateEvidence: [] },
  };
}

function makeRequest(
  bundle: SessionExampleBundle,
  taskType: TeachingTaskType = "in_session_question",
): TeachingTaskRequest {
  const base = {
    taskType,
    sessionPlan: bundle.sessionPlan,
    coursePackage: bundle.coursePackage,
    learnerModel: bundle.learnerBefore,
    tutorProfile: bundle.tutorProfile,
    contextRefs: ["session-context://synthetic/session-01/events/1-2"],
  };
  return taskType === "in_session_question"
    ? { ...base, userInput: "Can you explain this part?" }
    : base;
}

function failureTrace(result: Awaited<ReturnType<AIHarnessPort["executeTeachingTask"]>>): AICallTrace {
  assert.equal(result.ok, false);
  const trace = result.error.details?.trace as AICallTrace | undefined;
  assert.ok(trace);
  return trace;
}

test("six teaching tasks declare separate capability and output boundaries", () => {
  assert.deepEqual(Object.keys(TEACHING_TASK_DEFINITIONS), [
    "session_planning",
    "in_session_question",
    "answer_review",
    "practice_generation",
    "evidence_proposal",
    "session_summary",
  ]);
  assert.deepEqual(
    TEACHING_TASK_DEFINITIONS.in_session_question.requiredCapabilities,
    ["text_generation"],
  );
  assert.equal(
    TEACHING_TASK_DEFINITIONS.practice_generation.requiredOutput,
    "practice",
  );
  assert.equal(
    TEACHING_TASK_DEFINITIONS.evidence_proposal.allowsCandidateEvidence,
    true,
  );
  assert.equal(
    TEACHING_TASK_DEFINITIONS.session_summary.allowedActionKinds.length,
    0,
  );
});

test("the same AI Harness caller switches providers through configuration only", async () => {
  const bundle = await loadBundle();
  const providerA = createProvider(PROVIDER_A, () => textOutput("from A"));
  const providerB = createProvider(PROVIDER_B, () => textOutput("from B"));
  const request = makeRequest(bundle);
  const invokeFromRuntime = (harness: AIHarnessPort) =>
    harness.executeTeachingTask(request);

  const fromA = await invokeFromRuntime(
    new AIHarness({ providers: [providerA, providerB], maxAttemptsPerProvider: 1 }),
  );
  const fromB = await invokeFromRuntime(
    new AIHarness({ providers: [providerB, providerA], maxAttemptsPerProvider: 1 }),
  );

  assert.equal(fromA.ok, true);
  assert.equal(fromB.ok, true);
  if (!fromA.ok || !fromB.ok) return;
  assert.equal(fromA.value.content, "from A");
  assert.equal(fromB.value.content, "from B");
  assert.equal(fromA.value.trace.attempts[0]?.providerId, PROVIDER_A);
  assert.equal(fromB.value.trace.attempts[0]?.providerId, PROVIDER_B);
});

test("recoverable failures are retried before falling back with a complete trace", async () => {
  const bundle = await loadBundle();
  const primary = createProvider(PROVIDER_A, () => ({
    ok: false,
    code: "temporary_failure",
    message: "try another attempt",
    recoverable: true,
  }));
  const fallback = createProvider(PROVIDER_B, () => textOutput("fallback"));
  const result = await new AIHarness({
    providers: [primary, fallback],
    maxAttemptsPerProvider: 2,
  }).executeTeachingTask(makeRequest(bundle));

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(
    result.value.trace.attempts.map(({ providerId, status }) => ({ providerId, status })),
    [
      { providerId: PROVIDER_A, status: "failed" },
      { providerId: PROVIDER_A, status: "failed" },
      { providerId: PROVIDER_B, status: "success" },
    ],
  );
  assert.equal(result.value.trace.outcome, "success");
  assert.equal(validateContract("aiCallTrace", result.value.trace).ok, true);
});

test("provider output is normalized without forwarding unknown fields", async () => {
  const bundle = await loadBundle();
  const provider = createProvider(PROVIDER_A, () => ({
    ok: true,
    output: {
      content: "Teaching reply",
      actionProposals: [{ kind: "request_pause", runtimeEffect: { kind: "player.pause" } }],
      learnerModelUpdate: { revision: 99 },
    },
  }));
  const request = makeRequest(bundle);
  request.contextRefs = ["internal course ref"];
  const result = await new AIHarness({ providers: [provider] }).executeTeachingTask(request);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.content, "Teaching reply");
  assert.deepEqual(result.value.actionProposals, [{ kind: "request_pause", reason: "Tutor proposal" }]);
  assert.deepEqual(result.value.candidateEvidence, []);
  assert.equal("learnerModelUpdate" in result.value, false);
  assert.equal(result.value.trace.attempts.length, 1);
});

test("candidate evidence is contract-checked and bound to Session, learner, and concept", async () => {
  const bundle = await loadBundle();
  const candidate = structuredClone(bundle.learningEvidence[0]!);
  candidate.status = "candidate";
  delete candidate.resolution;
  const request = makeRequest(bundle, "evidence_proposal");
  const definition = TEACHING_TASK_DEFINITIONS.evidence_proposal;
  const validOutput = {
    actionProposals: [],
    candidateEvidence: [candidate],
  };

  assert.equal(
    validateTeachingTaskOutput(validOutput, request, definition).ok,
    true,
  );

  for (const mutation of [
    (item: Record<string, unknown>) => {
      item.status = "accepted";
    },
    (item: Record<string, unknown>) => {
      item.sessionId = "session_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    },
    (item: Record<string, unknown>) => {
      item.learnerId = "learner_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    },
    (item: Record<string, unknown>) => {
      item.conceptId = "concept_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    },
  ]) {
    const changed = structuredClone(candidate) as unknown as Record<string, unknown>;
    mutation(changed);
    assert.equal(
      validateTeachingTaskOutput(
        { actionProposals: [], candidateEvidence: [changed] },
        request,
        definition,
      ).ok,
      false,
    );
  }
});

test("context building is bounded, logical, and exposes proposals instead of effects", async () => {
  const bundle = await loadBundle();
  const provider = createProvider(PROVIDER_A, (request) => {
    assert.deepEqual(
      request.context.map(({ name }) => name),
      [
        "course_facts",
        "learner_snapshot",
        "tutor_policy",
        "session_plan",
        "live_input",
      ],
    );
    assert.deepEqual(
      request.tools.map(({ name }) => name),
      ["request_pause", "request_resume", "request_review", "present_prompt"],
    );
    assert.doesNotMatch(
      JSON.stringify(request),
      /file:|"(?:[A-Za-z]:[\\\\/]|\/(?:data|home|private|Users)\/)/,
    );
    return textOutput("bounded");
  });
  const result = await new AIHarness({
    providers: [provider],
    maxAttemptsPerProvider: 1,
  }).executeTeachingTask(makeRequest(bundle));
  assert.equal(result.ok, true);
});

test("timeouts fall back and external cancellation stops further providers", async () => {
  const bundle = await loadBundle();
  const hanging = createProvider(
    PROVIDER_A,
    () => new Promise<ModelProviderResult>(() => undefined),
  );
  const fallback = createProvider(PROVIDER_B, () => textOutput("after timeout"));
  const timeoutResult = await new AIHarness({
    providers: [hanging, fallback],
    maxAttemptsPerProvider: 1,
    timeoutMsByTask: { in_session_question: 10 },
  }).executeTeachingTask(makeRequest(bundle));
  assert.equal(timeoutResult.ok, true);
  if (timeoutResult.ok) {
    assert.equal(timeoutResult.value.trace.attempts[0]?.status, "timed_out");
    assert.equal(timeoutResult.value.trace.attempts[1]?.providerId, PROVIDER_B);
  }

  const controller = new AbortController();
  const cancellable = createProvider(
    PROVIDER_A,
    (_request, signal) =>
      new Promise<ModelProviderResult>((resolve) => {
        signal.addEventListener(
          "abort",
          () =>
            resolve({
              ok: false,
              code: "aborted",
              message: "aborted",
              recoverable: true,
            }),
          { once: true },
        );
      }),
  );
  const unusedFallback = createProvider(PROVIDER_C, () => textOutput("unused"));
  const pending = new AIHarness({
    providers: [cancellable, unusedFallback],
    maxAttemptsPerProvider: 1,
    timeoutMsByTask: { in_session_question: 500 },
  }).executeTeachingTask(makeRequest(bundle), { signal: controller.signal });
  controller.abort();
  const cancelled = await pending;
  assert.equal(cancelled.ok, false);
  if (!cancelled.ok) assert.equal(cancelled.error.code, "cancelled");
  assert.equal(unusedFallback.calls, 0);
  assert.equal(failureTrace(cancelled).outcome, "cancelled");
});

test("missing capabilities return a recoverable failure with a valid empty-attempt trace", async () => {
  const bundle = await loadBundle();
  const textOnly = createProvider(
    PROVIDER_A,
    () => textOutput("not selected"),
    ["text_generation"],
  );
  const result = await new AIHarness({ providers: [textOnly] }).executeTeachingTask(
    makeRequest(bundle, "evidence_proposal"),
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.code, "unavailable");
    assert.equal(result.error.recoverable, true);
  }
  const trace = failureTrace(result);
  assert.deepEqual(trace.attempts, []);
  assert.equal(validateContract("aiCallTrace", trace).ok, true);
});
