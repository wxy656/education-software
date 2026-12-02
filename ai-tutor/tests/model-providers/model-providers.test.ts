import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import {
  AIHarness,
  buildModelProviderRequest,
  getTeachingTaskDefinition,
  type ModelProviderRequest,
} from "@education-software/ai-core";
import type { SessionExampleBundle } from "../contracts/session-example.js";
import {
  ChromeExtensionRuntimeTransport,
  DemoModelProvider,
  EXTENSION_BRIDGE_PROTOCOL_VERSION,
  ExtensionBridgeModelProvider,
  LocalModelProvider,
  MODEL_PROVIDER_IDS,
  RemoteAPIModelProvider,
  createControlledExtensionHandler,
  createDefaultModelProviderSet,
  probeChromeBuiltInAI,
  type ChromeBuiltInAvailability,
  type ChromeExternalRuntime,
} from "@education-software/ai-core";
import type {
  TeachingTaskRequest,
  TeachingTaskType,
} from "../../src/modules/index.js";

const BRIDGE_EXTENSION_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

async function loadBundle(): Promise<SessionExampleBundle> {
  return JSON.parse(
    await readFile(
      path.resolve("contracts/examples/primary-math.session.json"),
      "utf8",
    ),
  ) as SessionExampleBundle;
}

function teachingRequest(
  bundle: SessionExampleBundle,
  taskType: TeachingTaskType,
): TeachingTaskRequest {
  const contextRefs =
    taskType === "evidence_proposal"
      ? [`learning-event://${bundle.learningEvents[0]!.eventId}`]
      : ["session-context://synthetic/provider-test"];
  const base = {
    taskType,
    sessionPlan: bundle.sessionPlan,
    coursePackage: bundle.coursePackage,
    learnerModel: bundle.learnerBefore,
    tutorProfile: bundle.tutorProfile,
    contextRefs,
  };
  return taskType === "in_session_question"
    ? { ...base, userInput: "What should I review?" }
    : base;
}

function modelRequest(
  bundle: SessionExampleBundle,
  taskType: TeachingTaskType = "in_session_question",
): ModelProviderRequest {
  const request = teachingRequest(bundle, taskType);
  return buildModelProviderRequest(
    request,
    getTeachingTaskDefinition(taskType),
  );
}

function remoteSuccess(content = "remote result"): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              content,
              actionProposals: [],
              candidateEvidence: [],
            }),
          },
        },
      ],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

test("Demo Provider completes all five teaching tasks with candidate-only evidence", async () => {
  const bundle = await loadBundle();
  const demo = new DemoModelProvider({
    now: () => new Date("2026-01-01T00:00:00Z"),
  });
  const harness = new AIHarness({
    providers: [demo],
    maxAttemptsPerProvider: 1,
  });

  for (const taskType of [
    "session_planning",
    "in_session_question",
    "practice_generation",
    "evidence_proposal",
    "session_summary",
  ] as const) {
    const result = await harness.executeTeachingTask(
      teachingRequest(bundle, taskType),
    );
    assert.equal(result.ok, true, taskType);
    if (!result.ok) continue;
    assert.equal(result.value.trace.attempts[0]?.providerId, MODEL_PROVIDER_IDS.demo);
    if (taskType === "evidence_proposal") {
      const evidence = result.value.candidateEvidence[0];
      assert.ok(evidence);
      assert.equal(evidence.status, "candidate");
      assert.equal(evidence.proposedBy, "ai_harness");
      assert.deepEqual(evidence.eventIds, [bundle.learningEvents[0]!.eventId]);
    }
  }
});

test("default Provider set always ends with Demo and needs no credentials", () => {
  const withoutRemote = createDefaultModelProviderSet();
  assert.deepEqual(
    withoutRemote.map(({ capability }) => capability.providerClass),
    ["demo"],
  );
  const withUnconfiguredRemote = createDefaultModelProviderSet({
    remote: {
      baseUrl: "https://models.example.test/v1",
      modelRef: "model-a",
    },
  });
  assert.deepEqual(
    withUnconfiguredRemote.map(({ capability }) => capability.health),
    ["unavailable", "available"],
  );
});

test("Remote API Provider sends strict JSON instructions without leaking credentials", async () => {
  const bundle = await loadBundle();
  const secret = "synthetic-secret-never-log";
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;
  const provider = new RemoteAPIModelProvider({
    baseUrl: "https://models.example.test/v1/",
    apiKey: secret,
    modelRef: "model-a",
    observedAt: "2026-01-01T00:00:00Z",
    fetch: async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return remoteSuccess();
    },
  });
  const result = await new AIHarness({
    providers: [provider],
    maxAttemptsPerProvider: 1,
  }).executeTeachingTask(teachingRequest(bundle, "in_session_question"));

  assert.equal(result.ok, true);
  assert.equal(capturedUrl, "https://models.example.test/v1/chat/completions");
  assert.ok(capturedInit);
  const headers = capturedInit.headers as Record<string, string>;
  assert.equal(headers.Authorization, `Bearer ${secret}`);
  const body = String(capturedInit.body);
  assert.match(body, /Return one JSON object/);
  assert.doesNotMatch(body, new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(provider.capability), new RegExp(secret));
  if (result.ok) {
    assert.doesNotMatch(JSON.stringify(result.value.trace), new RegExp(secret));
  }
});

test("Remote API Provider classifies HTTP, network, and invalid response failures", async () => {
  const bundle = await loadBundle();
  const request = modelRequest(bundle);
  const signal = new AbortController().signal;
  const cases: Array<{
    name: string;
    fetch: typeof fetch;
    code: string;
    recoverable: boolean;
  }> = [
    {
      name: "unauthorized",
      fetch: async () => new Response("denied synthetic-secret", { status: 401 }),
      code: "http_401",
      recoverable: false,
    },
    {
      name: "rate limited",
      fetch: async () => new Response("later", { status: 429 }),
      code: "http_429",
      recoverable: true,
    },
    {
      name: "server failure",
      fetch: async () => new Response("later", { status: 503 }),
      code: "http_503",
      recoverable: true,
    },
    {
      name: "network failure",
      fetch: async () => {
        throw new Error("offline");
      },
      code: "network_error",
      recoverable: true,
    },
    {
      name: "invalid response body",
      fetch: async () => new Response("not-json", { status: 200 }),
      code: "invalid_response_json",
      recoverable: true,
    },
    {
      name: "invalid model output",
      fetch: async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: "```json" } }] }),
          { status: 200 },
        ),
      code: "invalid_model_json",
      recoverable: true,
    },
  ];

  for (const item of cases) {
    const provider = new RemoteAPIModelProvider({
      baseUrl: "https://models.example.test/v1",
      apiKey: "synthetic-key",
      modelRef: "model-a",
      fetch: item.fetch,
    });
    const result = await provider.invoke(request, { signal });
    assert.equal(result.ok, false, item.name);
    if (result.ok) continue;
    assert.equal(result.code, item.code, item.name);
    assert.equal(result.recoverable, item.recoverable, item.name);
    assert.doesNotMatch(result.message, /synthetic-secret|synthetic-key/);
  }
});

test("Remote API Provider forwards cancellation to fetch", async () => {
  const bundle = await loadBundle();
  const controller = new AbortController();
  let receivedSignal: AbortSignal | undefined;
  const provider = new RemoteAPIModelProvider({
    baseUrl: "https://models.example.test/v1",
    apiKey: "synthetic-key",
    modelRef: "model-a",
    fetch: async (_input, init) => {
      receivedSignal = init?.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        receivedSignal?.addEventListener(
          "abort",
          () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          },
          { once: true },
        );
      });
    },
  });
  const pending = provider.invoke(modelRequest(bundle), {
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(receivedSignal, controller.signal);
});

test("non-retryable Remote failure skips to Demo without changing the caller", async () => {
  const bundle = await loadBundle();
  let remoteCalls = 0;
  const providers = createDefaultModelProviderSet({
    remote: {
      baseUrl: "https://models.example.test/v1",
      apiKey: "synthetic-key",
      modelRef: "model-a",
      fetch: async () => {
        remoteCalls += 1;
        return new Response("denied", { status: 401 });
      },
    },
  });
  const result = await new AIHarness({
    providers,
    maxAttemptsPerProvider: 3,
  }).executeTeachingTask(teachingRequest(bundle, "in_session_question"));

  assert.equal(result.ok, true);
  assert.equal(remoteCalls, 1);
  if (!result.ok) return;
  assert.deepEqual(
    result.value.trace.attempts.map(({ providerId, failureCode }) => ({
      providerId,
      failureCode,
    })),
    [
      { providerId: MODEL_PROVIDER_IDS.remoteApi, failureCode: "http_401" },
      { providerId: MODEL_PROVIDER_IDS.demo, failureCode: undefined },
    ],
  );

  const withoutFallback = await new AIHarness({
    providers: [providers[0]!],
    maxAttemptsPerProvider: 3,
  }).executeTeachingTask(teachingRequest(bundle, "in_session_question"));
  assert.equal(withoutFallback.ok, false);
  if (!withoutFallback.ok) {
    assert.equal(withoutFallback.error.code, "unavailable");
    assert.equal(withoutFallback.error.recoverable, true);
    const trace = withoutFallback.error.details?.trace as {
      attempts: unknown[];
      outcome: string;
    };
    assert.equal(trace.attempts.length, 1);
    assert.equal(trace.outcome, "recoverable_failure");
  }
});

test("Local Model Provider declares local execution and delegates to a replaceable transport", async () => {
  const bundle = await loadBundle();
  let calls = 0;
  const provider = new LocalModelProvider({
    modelRef: "local-model-a",
    health: "available",
    supportedTasks: ["text_generation"],
    transport: {
      async invoke() {
        calls += 1;
        return {
          ok: true,
          output: {
            content: "local result",
            actionProposals: [],
            candidateEvidence: [],
          },
        };
      },
    },
  });
  const result = await new AIHarness({
    providers: [provider],
    maxAttemptsPerProvider: 1,
  }).executeTeachingTask(teachingRequest(bundle, "in_session_question"));
  assert.equal(result.ok, true);
  assert.equal(calls, 1);
  assert.equal(provider.capability.providerClass, "local_model");
  assert.equal(provider.capability.capabilities.localExecution, true);
});

test("Chrome Built-in AI probe reports every availability state without creating a session", async () => {
  const expectedOptions = {
    expectedInputs: [{ type: "text", languages: ["en"] }],
    expectedOutputs: [{ type: "text", languages: ["en"] }],
  };
  for (const status of [
    "available",
    "downloadable",
    "downloading",
    "unavailable",
  ] as ChromeBuiltInAvailability[]) {
    let calls = 0;
    const result = await probeChromeBuiltInAI({
      languageModel: {
        async availability(options) {
          calls += 1;
          assert.deepEqual(options, expectedOptions);
          return status;
        },
      },
      inputLanguages: ["en"],
      outputLanguages: ["en"],
      observedAt: "2026-01-01T00:00:00Z",
    });
    assert.equal(calls, 1);
    assert.equal(result.status, status);
    assert.equal(
      result.capability.health,
      status === "available"
        ? "available"
        : status === "unavailable"
          ? "unavailable"
          : "degraded",
    );
    assert.equal(result.capability.capabilities.userGestureRequired, true);
    assert.equal(result.capability.capabilities.backgroundInvocation, false);
  }

  const missing = await probeChromeBuiltInAI({
    inputLanguages: ["en"],
    outputLanguages: ["en"],
  });
  assert.equal(missing.status, "api_missing");
  assert.equal(missing.capability.health, "unavailable");

  const failed = await probeChromeBuiltInAI({
    languageModel: {
      async availability() {
        throw new DOMException("blocked", "NotAllowedError");
      },
    },
    inputLanguages: ["en"],
    outputLanguages: ["en"],
  });
  assert.equal(failed.status, "probe_failed");
  assert.equal(failed.errorCode, "NotAllowedError");
  assert.equal(failed.capability.health, "unknown");

  await assert.rejects(
    probeChromeBuiltInAI({ inputLanguages: [], outputLanguages: ["en"] }),
    /requires configured languages/,
  );
});

test("AI Harness completes a structured round trip through the controlled Extension Bridge", async () => {
  const bundle = await loadBundle();
  const backend = new DemoModelProvider();
  const handler = createControlledExtensionHandler({
    allowedOrigins: ["http://127.0.0.1:4173"],
    invoke: (request) =>
      backend.invoke(request, { signal: new AbortController().signal }),
  });
  let sentExtensionId = "";
  const runtime: ChromeExternalRuntime = {
    sendMessage(extensionId, message, callback) {
      sentExtensionId = extensionId;
      void handler(message, "http://127.0.0.1:4173/course").then(callback);
    },
  };
  const bridge = new ExtensionBridgeModelProvider({
    transport: new ChromeExtensionRuntimeTransport({
      runtime,
      extensionId: BRIDGE_EXTENSION_ID,
    }),
    modelRef: "controlled-bridge-smoke-v1",
    health: "available",
    createRequestId: () => "request-001",
  });
  const result = await new AIHarness({
    providers: [bridge],
    maxAttemptsPerProvider: 1,
  }).executeTeachingTask(teachingRequest(bundle, "in_session_question"));

  assert.equal(result.ok, true);
  assert.equal(sentExtensionId, BRIDGE_EXTENSION_ID);
  if (result.ok) {
    assert.match(result.value.content ?? "", /Demo tutor received/);
    assert.equal(
      result.value.trace.attempts[0]?.providerId,
      MODEL_PROVIDER_IDS.extensionBridge,
    );
  }
});

test("Extension Bridge rejects wrong origins and mismatched response IDs, then permits fallback", async () => {
  const bundle = await loadBundle();
  const handler = createControlledExtensionHandler({
    allowedOrigins: ["http://127.0.0.1:4173"],
    invoke: async () => ({
      ok: true,
      output: {
        content: "should not be reached",
        actionProposals: [],
        candidateEvidence: [],
      },
    }),
  });
  const runtime: ChromeExternalRuntime = {
    sendMessage(_extensionId, message, callback) {
      void handler(message, "https://untrusted.example/").then(callback);
    },
  };
  const unavailableBridge = new ExtensionBridgeModelProvider({
    transport: new ChromeExtensionRuntimeTransport({
      runtime,
      extensionId: BRIDGE_EXTENSION_ID,
    }),
    modelRef: "controlled-bridge-smoke-v1",
    health: "available",
    createRequestId: () => "request-001",
  });
  const result = await new AIHarness({
    providers: [unavailableBridge, new DemoModelProvider()],
    maxAttemptsPerProvider: 1,
  }).executeTeachingTask(teachingRequest(bundle, "in_session_question"));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.trace.attempts[0]?.failureCode, "invalid_bridge_response");
    assert.equal(result.value.trace.attempts[1]?.providerId, MODEL_PROVIDER_IDS.demo);
  }

  const mismatched = new ExtensionBridgeModelProvider({
    transport: {
      async send() {
        return {
          protocolVersion: EXTENSION_BRIDGE_PROTOCOL_VERSION,
          kind: "model.result",
          requestId: "another-request",
          result: {
            ok: true,
            output: {
              content: "wrong request",
              actionProposals: [],
              candidateEvidence: [],
            },
          },
        };
      },
    },
    modelRef: "controlled-bridge-smoke-v1",
    health: "available",
    createRequestId: () => "request-001",
  });
  const direct = await mismatched.invoke(modelRequest(bundle), {
    signal: new AbortController().signal,
  });
  assert.equal(direct.ok, false);
  if (!direct.ok) assert.equal(direct.code, "invalid_bridge_response");

  const wrongProtocol = new ExtensionBridgeModelProvider({
    transport: {
      async send() {
        return {
          protocolVersion: "2.0.0",
          kind: "model.result",
          requestId: "request-001",
          result: {
            ok: true,
            output: {
              content: "wrong protocol",
              actionProposals: [],
              candidateEvidence: [],
            },
          },
        };
      },
    },
    modelRef: "controlled-bridge-smoke-v1",
    health: "available",
    createRequestId: () => "request-001",
  });
  const wrongProtocolResult = await wrongProtocol.invoke(modelRequest(bundle), {
    signal: new AbortController().signal,
  });
  assert.equal(wrongProtocolResult.ok, false);
  if (!wrongProtocolResult.ok) {
    assert.equal(wrongProtocolResult.code, "invalid_bridge_response");
  }

  const nonJsonRequest = modelRequest(bundle);
  const requestWithFunction = {
    ...nonJsonRequest,
    context: [
      ...nonJsonRequest.context,
      { name: "live_input" as const, value: () => "not JSON" },
    ],
  };
  const nonJsonResult = await mismatched.invoke(requestWithFunction, {
    signal: new AbortController().signal,
  });
  assert.equal(nonJsonResult.ok, false);
  if (!nonJsonResult.ok) assert.equal(nonJsonResult.code, "bridge_request_not_json");
});

test("controlled extension manifest is origin-limited and contains no UI automation", async () => {
  const manifestText = await readFile(
    path.resolve("experiments/ai-tutor-bridge-extension/manifest.json"),
    "utf8",
  );
  const worker = await readFile(
    path.resolve("experiments/ai-tutor-bridge-extension/service-worker.js"),
    "utf8",
  );
  const manifest = JSON.parse(manifestText) as Record<string, any>;
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.externally_connectable.matches, [
    "http://127.0.0.1/*",
    "http://localhost/*",
  ]);
  assert.equal("permissions" in manifest, false);
  assert.equal("content_scripts" in manifest, false);
  assert.match(worker, /onMessageExternal/);
  assert.doesNotMatch(
    `${manifestText}\n${worker}`,
    /querySelector|document\.|\.click\(|dispatchEvent|chrome\.tabs|<all_urls>/,
  );
});

test("Model Provider implementations remain outside Runtime, persistence, and speech", async () => {
  const providerFiles = [
    "capabilities.ts",
    "chat-stream.ts",
    "chrome-built-in-ai.ts",
    "chrome-extension-transport.ts",
    "controlled-extension-handler.ts",
    "demo-provider.ts",
    "extension-bridge-protocol.ts",
    "extension-bridge-provider.ts",
    "local-model-provider.ts",
    "prompt.ts",
    "provider-set.ts",
    "remote-api-provider.ts",
  ];
  for (const fileName of providerFiles) {
    const source = await readFile(
      path.resolve("../packages/ai-core/src/model-providers", fileName),
      "utf8",
    );
    assert.doesNotMatch(source, /local-data|speech-runtime|tutor-runtime|mvp\//);
    assert.doesNotMatch(source, /小学|儿童|孩子|数学/);
  }
});
