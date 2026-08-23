import {
  CONTRACT_SCHEMA_VERSION,
  createEntityId,
  validateContract,
  type AICallTrace,
} from "../contracts/index.js";
import type {
  AIHarnessPort,
  InvocationOptions,
  ModuleFailure,
  ModuleResult,
  TeachingTaskRequest,
  TeachingTaskResult,
} from "../modules/index.js";
import { buildModelProviderRequest } from "./context-builder.js";
import type {
  ModelProvider,
  ModelProviderRequest,
  ModelProviderResult,
} from "./model-provider.js";
import {
  getTeachingTaskDefinition,
  type TeachingTaskDefinition,
} from "./tasks.js";
import {
  validateTeachingTaskOutput,
  validateTeachingTaskRequest,
} from "./validation.js";

type ProviderAttempt = AICallTrace["attempts"][number];

export interface AIHarnessOptions {
  providers: readonly ModelProvider[];
  maxAttemptsPerProvider?: number;
  timeoutMsByTask?: Partial<Record<TeachingTaskRequest["taskType"], number>>;
  now?: () => Date;
}

type InvocationOutcome =
  | { kind: "completed"; result: ModelProviderResult }
  | { kind: "timed_out" }
  | { kind: "cancelled" }
  | { kind: "threw"; message: string };

function failure(
  code: ModuleFailure["code"],
  message: string,
  recoverable: boolean,
  trace?: AICallTrace,
  errors?: string[],
): ModuleResult<never> {
  const details: Record<string, unknown> = {};
  if (trace !== undefined) details.trace = trace;
  if (errors !== undefined) details.errors = errors;
  return {
    ok: false,
    error: {
      code,
      message,
      recoverable,
      ...(Object.keys(details).length > 0 ? { details } : {}),
    },
  };
}

function providerSupports(
  provider: ModelProvider,
  definition: TeachingTaskDefinition,
): boolean {
  const capabilityValidation = validateContract(
    "providerCapability",
    provider.capability,
  );
  const supported = new Set(provider.capability.capabilities.supportedTasks);
  return (
    capabilityValidation.ok &&
    typeof provider.modelRef === "string" &&
    provider.modelRef.length > 0 &&
    provider.capability.providerDomain === "model" &&
    (provider.capability.health === "available" ||
      provider.capability.health === "degraded") &&
    definition.requiredCapabilities.every((item) => supported.has(item))
  );
}

export class AIHarness implements AIHarnessPort {
  readonly #providers: readonly ModelProvider[];
  readonly #maxAttemptsPerProvider: number;
  readonly #timeoutMsByTask: Partial<
    Record<TeachingTaskRequest["taskType"], number>
  >;
  readonly #now: () => Date;

  constructor(options: AIHarnessOptions) {
    if (
      options.maxAttemptsPerProvider !== undefined &&
      (!Number.isInteger(options.maxAttemptsPerProvider) ||
        options.maxAttemptsPerProvider < 1)
    ) {
      throw new Error("maxAttemptsPerProvider must be a positive integer");
    }
    for (const timeoutMs of Object.values(options.timeoutMsByTask ?? {})) {
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
        throw new Error("Task timeout must be a positive integer");
      }
    }
    this.#providers = [...options.providers];
    this.#maxAttemptsPerProvider = options.maxAttemptsPerProvider ?? 2;
    this.#timeoutMsByTask = { ...options.timeoutMsByTask };
    this.#now = options.now ?? (() => new Date());
  }

  async executeTeachingTask(
    request: TeachingTaskRequest,
    options: InvocationOptions = {},
  ): Promise<ModuleResult<TeachingTaskResult>> {
    const requestValidation = validateTeachingTaskRequest(request);
    if (!requestValidation.ok) {
      return failure(
        "invalid_input",
        "Teaching task request failed validation",
        false,
        undefined,
        requestValidation.errors,
      );
    }

    const definition = getTeachingTaskDefinition(request.taskType);
    const providerRequest = buildModelProviderRequest(request, definition);
    const attempts: ProviderAttempt[] = [];
    const traceId = createEntityId("trace");
    const eligibleProviders = this.#providers.filter((provider) =>
      providerSupports(provider, definition),
    );

    if (options.signal?.aborted) {
      const trace = this.#createTrace(
        traceId,
        request,
        definition,
        attempts,
        "cancelled",
      );
      return failure("cancelled", "Teaching task was cancelled", true, trace);
    }

    if (eligibleProviders.length === 0) {
      const trace = this.#createTrace(
        traceId,
        request,
        definition,
        attempts,
        "recoverable_failure",
      );
      return failure(
        "unavailable",
        "No Model Provider satisfies the task capabilities",
        true,
        trace,
      );
    }

    const timeoutMs =
      this.#timeoutMsByTask[request.taskType] ?? definition.defaultTimeoutMs;
    for (const provider of eligibleProviders) {
      for (
        let providerAttempt = 0;
        providerAttempt < this.#maxAttemptsPerProvider;
        providerAttempt += 1
      ) {
        const started = this.#now();
        const outcome = await this.#invokeOnce(
          provider,
          providerRequest,
          timeoutMs,
          options.signal,
        );
        const completed = this.#now();
        const baseAttempt = {
          providerId: provider.capability.providerId,
          modelRef: provider.modelRef,
          startedAt: started.toISOString(),
          completedAt: completed.toISOString(),
          latencyMs: Math.max(0, completed.getTime() - started.getTime()),
        };

        if (outcome.kind === "cancelled") {
          attempts.push({ ...baseAttempt, status: "cancelled" });
          const trace = this.#createTrace(
            traceId,
            request,
            definition,
            attempts,
            "cancelled",
          );
          return failure("cancelled", "Teaching task was cancelled", true, trace);
        }
        if (outcome.kind === "timed_out") {
          attempts.push({
            ...baseAttempt,
            status: "timed_out",
            failureCode: "provider_timeout",
          });
          continue;
        }
        if (outcome.kind === "threw") {
          attempts.push({
            ...baseAttempt,
            status: "failed",
            failureCode: "provider_exception",
          });
          continue;
        }
        if (!outcome.result.ok) {
          attempts.push({
            ...baseAttempt,
            status: "failed",
            failureCode: outcome.result.code,
          });
          if (!outcome.result.recoverable) {
            const trace = this.#createTrace(
              traceId,
              request,
              definition,
              attempts,
              "terminal_failure",
            );
            return failure(
              "internal_error",
              outcome.result.message,
              false,
              trace,
            );
          }
          continue;
        }

        const outputValidation = validateTeachingTaskOutput(
          outcome.result.output,
          request,
          definition,
        );
        if (!outputValidation.ok) {
          attempts.push({
            ...baseAttempt,
            status: "failed",
            failureCode: "invalid_output",
          });
          continue;
        }

        attempts.push({ ...baseAttempt, status: "success" });
        const outputRef = `ai-output://${traceId}`;
        const trace = this.#createTrace(
          traceId,
          request,
          definition,
          attempts,
          "success",
          outputRef,
        );
        return {
          ok: true,
          value: { ...outputValidation.value, trace },
        };
      }
    }

    const trace = this.#createTrace(
      traceId,
      request,
      definition,
      attempts,
      "recoverable_failure",
    );
    return failure(
      "unavailable",
      "All eligible Model Providers failed",
      true,
      trace,
    );
  }

  #createTrace(
    traceId: AICallTrace["traceId"],
    request: TeachingTaskRequest,
    definition: TeachingTaskDefinition,
    attempts: ProviderAttempt[],
    outcome: AICallTrace["outcome"],
    outputRef?: string,
  ): AICallTrace {
    const trace: AICallTrace = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      traceId,
      sessionId: request.sessionPlan.sessionId,
      taskType: request.taskType,
      requestedCapabilities: [...definition.requiredCapabilities],
      inputRefs: [...request.contextRefs],
      attempts: [...attempts],
      outcome,
      ...(outputRef !== undefined ? { outputRef } : {}),
    };
    const validation = validateContract("aiCallTrace", trace);
    if (!validation.ok) {
      throw new Error(`AI Call Trace failed validation: ${validation.errors.join("; ")}`);
    }
    return trace;
  }

  async #invokeOnce(
    provider: ModelProvider,
    request: ModelProviderRequest,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<InvocationOutcome> {
    if (externalSignal?.aborted) return { kind: "cancelled" };

    const controller = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let removeExternalListener = (): void => undefined;

    const cancellation = new Promise<InvocationOutcome>((resolve) => {
      if (externalSignal === undefined) return;
      const onAbort = (): void => {
        resolve({ kind: "cancelled" });
        controller.abort(externalSignal.reason);
      };
      externalSignal.addEventListener("abort", onAbort, { once: true });
      removeExternalListener = () =>
        externalSignal.removeEventListener("abort", onAbort);
    });
    const providerInvocation = Promise.resolve()
      .then(() => provider.invoke(request, { signal: controller.signal }))
      .then<InvocationOutcome>((result) => ({ kind: "completed", result }))
      .catch<InvocationOutcome>((error: unknown) => ({
        kind: "threw",
        message: error instanceof Error ? error.message : String(error),
      }));
    const timeout = new Promise<InvocationOutcome>((resolve) => {
      timeoutHandle = setTimeout(() => {
        resolve({ kind: "timed_out" });
        controller.abort(new Error("Provider invocation timed out"));
      }, timeoutMs);
    });

    try {
      return await Promise.race([providerInvocation, timeout, cancellation]);
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      removeExternalListener();
    }
  }
}
