import {
  CONTRACT_SCHEMA_VERSION,
  validateContract,
  type ProviderCapability,
} from "../contracts/index.js";
import type { ModelCapability } from "../ai-harness/index.js";

export const MODEL_PROVIDER_IDS = {
  demo: "provider_d0000000-0000-4000-8000-000000000001",
  remoteApi: "provider_d0000000-0000-4000-8000-000000000002",
  localModel: "provider_d0000000-0000-4000-8000-000000000003",
  chromeBuiltIn: "provider_d0000000-0000-4000-8000-000000000004",
  extensionBridge: "provider_d0000000-0000-4000-8000-000000000005",
} as const;

export interface ModelCapabilityOptions {
  providerId: string;
  providerClass: Extract<
    ProviderCapability["providerClass"],
    "remote_api" | "local_model" | "browser_builtin" | "extension_bridge" | "demo"
  >;
  displayName: string;
  supportedTasks: readonly ModelCapability[];
  authMode: ProviderCapability["authMode"];
  health: ProviderCapability["health"];
  latencyClass: ProviderCapability["latencyClass"];
  observedAt?: string;
  streamingOutput?: boolean;
  cancellation?: boolean;
  backgroundInvocation?: boolean;
  userGestureRequired?: boolean;
  localExecution?: boolean;
  contextWindowTokens?: number;
}

export function createModelCapability(
  options: ModelCapabilityOptions,
): ProviderCapability {
  const capability: ProviderCapability = {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    providerId: options.providerId,
    providerDomain: "model",
    providerClass: options.providerClass,
    displayName: options.displayName,
    capabilities: {
      supportedTasks: [...options.supportedTasks],
      streamingOutput: options.streamingOutput ?? false,
      cancellation: options.cancellation ?? true,
      backgroundInvocation: options.backgroundInvocation ?? true,
      userGestureRequired: options.userGestureRequired ?? false,
      localExecution: options.localExecution ?? false,
      ...(options.contextWindowTokens !== undefined
        ? { contextWindowTokens: options.contextWindowTokens }
        : {}),
    },
    authMode: options.authMode,
    health: options.health,
    latencyClass: options.latencyClass,
    observedAt: options.observedAt ?? new Date().toISOString(),
  };
  const validation = validateContract("providerCapability", capability);
  if (!validation.ok) {
    throw new Error(
      `Model Provider capability is invalid: ${validation.errors.join("; ")}`,
    );
  }
  return capability;
}
