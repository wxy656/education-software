import type { ProviderCapability } from "@education-software/contracts";
import type {
  ModelCapability,
  ModelProvider,
  ModelProviderRequest,
  ModelProviderResult,
} from "../ai-harness/index.js";
import { createModelCapability, MODEL_PROVIDER_IDS } from "./capabilities.js";

export interface LocalModelTransport {
  invoke(
    request: ModelProviderRequest,
    options: { signal: AbortSignal },
  ): Promise<ModelProviderResult>;
}

export interface LocalModelProviderOptions {
  transport: LocalModelTransport;
  modelRef: string;
  providerId?: string;
  displayName?: string;
  supportedTasks?: readonly ModelCapability[];
  health?: ProviderCapability["health"];
  contextWindowTokens?: number;
  observedAt?: string;
}

export class LocalModelProvider implements ModelProvider {
  readonly capability: ProviderCapability;
  readonly modelRef: string;
  readonly #transport: LocalModelTransport;

  constructor(options: LocalModelProviderOptions) {
    if (options.modelRef.length === 0) {
      throw new Error("Local modelRef must not be empty");
    }
    this.modelRef = options.modelRef;
    this.#transport = options.transport;
    this.capability = createModelCapability({
      providerId: options.providerId ?? MODEL_PROVIDER_IDS.localModel,
      providerClass: "local_model",
      displayName: options.displayName ?? "Local Model Transport",
      supportedTasks: options.supportedTasks ?? ["text_generation"],
      authMode: "none",
      health: options.health ?? "unknown",
      latencyClass: "unknown",
      ...(options.observedAt !== undefined
        ? { observedAt: options.observedAt }
        : {}),
      localExecution: true,
      backgroundInvocation: true,
      cancellation: true,
      ...(options.contextWindowTokens !== undefined
        ? { contextWindowTokens: options.contextWindowTokens }
        : {}),
    });
  }

  invoke(
    request: ModelProviderRequest,
    options: { signal: AbortSignal },
  ): Promise<ModelProviderResult> {
    return this.#transport.invoke(request, options);
  }
}
