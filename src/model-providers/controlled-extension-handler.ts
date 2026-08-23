import type {
  ModelProviderRequest,
  ModelProviderResult,
} from "../ai-harness/index.js";
import {
  EXTENSION_BRIDGE_PROTOCOL_VERSION,
  isExtensionBridgeInvokeRequest,
  type ExtensionBridgeInvokeResponse,
} from "./extension-bridge-protocol.js";

export type ControlledExtensionHandler = (
  message: unknown,
  senderUrl: string | undefined,
) => Promise<ExtensionBridgeInvokeResponse | undefined>;

function senderOrigin(senderUrl: string | undefined): string | undefined {
  if (senderUrl === undefined) return undefined;
  try {
    return new URL(senderUrl).origin;
  } catch {
    return undefined;
  }
}

export function createControlledExtensionHandler(options: {
  allowedOrigins: readonly string[];
  invoke: (request: ModelProviderRequest) => Promise<ModelProviderResult>;
}): ControlledExtensionHandler {
  const allowedOrigins = new Set(options.allowedOrigins);
  return async (message, senderUrl) => {
    const origin = senderOrigin(senderUrl);
    if (origin === undefined || !allowedOrigins.has(origin)) return undefined;
    if (!isExtensionBridgeInvokeRequest(message)) return undefined;
    const result = await options.invoke(message.request);
    return {
      protocolVersion: EXTENSION_BRIDGE_PROTOCOL_VERSION,
      kind: "model.result",
      requestId: message.requestId,
      result,
    };
  };
}
