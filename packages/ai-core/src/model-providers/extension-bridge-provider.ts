import type { ProviderCapability } from "@education-software/contracts";
import type {
  ModelCapability,
  ModelProvider,
  ModelProviderRequest,
  ModelProviderResult,
} from "../ai-harness/index.js";
import { createModelCapability, MODEL_PROVIDER_IDS } from "./capabilities.js";
import {
  EXTENSION_BRIDGE_PROTOCOL_VERSION,
  isExtensionBridgeInvokeResponse,
  isJSONSerializable,
  type ExtensionBridgeInvokeRequest,
} from "./extension-bridge-protocol.js";

export interface ExtensionBridgeTransport {
  send(message: unknown, options: { signal: AbortSignal }): Promise<unknown>;
}

export interface ExtensionBridgeProviderOptions {
  transport: ExtensionBridgeTransport;
  modelRef: string;
  providerId?: string;
  displayName?: string;
  supportedTasks?: readonly ModelCapability[];
  health?: ProviderCapability["health"];
  observedAt?: string;
  createRequestId?: () => string;
  localExecution?: boolean;
}

export class ExtensionBridgeModelProvider implements ModelProvider {
  readonly capability: ProviderCapability;
  readonly modelRef: string;
  readonly #transport: ExtensionBridgeTransport;
  readonly #createRequestId: () => string;

  constructor(options: ExtensionBridgeProviderOptions) {
    if (options.modelRef.length === 0) {
      throw new Error("Extension Bridge modelRef must not be empty");
    }
    this.modelRef = options.modelRef;
    this.#transport = options.transport;
    this.#createRequestId =
      options.createRequestId ?? (() => globalThis.crypto.randomUUID());
    this.capability = createModelCapability({
      providerId: options.providerId ?? MODEL_PROVIDER_IDS.extensionBridge,
      providerClass: "extension_bridge",
      displayName: options.displayName ?? "Controlled Chrome Extension Bridge",
      supportedTasks: options.supportedTasks ?? [
        "text_generation",
        "structured_output",
      ],
      authMode: "bridge_permission",
      health: options.health ?? "unknown",
      latencyClass: "interactive",
      ...(options.observedAt !== undefined
        ? { observedAt: options.observedAt }
        : {}),
      localExecution: options.localExecution ?? false,
      backgroundInvocation: true,
      cancellation: true,
    });
  }

  async invoke(
    request: ModelProviderRequest,
    options: { signal: AbortSignal },
  ): Promise<ModelProviderResult> {
    if (!isJSONSerializable(request)) {
      return {
        ok: false,
        code: "bridge_request_not_json",
        message: "Extension Bridge request must be JSON serializable",
        recoverable: false,
      };
    }
    const requestId = this.#createRequestId();
    const envelope: ExtensionBridgeInvokeRequest = {
      protocolVersion: EXTENSION_BRIDGE_PROTOCOL_VERSION,
      kind: "model.invoke",
      requestId,
      request,
    };
    let response: unknown;
    try {
      response = await this.#transport.send(envelope, options);
    } catch (error) {
      if (options.signal.aborted) throw error;
      return {
        ok: false,
        code: "bridge_unavailable",
        message: "Controlled Extension Bridge is unavailable",
        recoverable: true,
      };
    }
    if (
      !isExtensionBridgeInvokeResponse(response) ||
      response.requestId !== requestId
    ) {
      return {
        ok: false,
        code: "invalid_bridge_response",
        message: "Extension Bridge returned an invalid response envelope",
        recoverable: true,
      };
    }
    return response.result;
  }
}
