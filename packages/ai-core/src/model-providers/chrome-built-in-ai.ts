import type { ProviderCapability } from "@education-software/contracts";
import { createModelCapability, MODEL_PROVIDER_IDS } from "./capabilities.js";

export type ChromeBuiltInAvailability =
  | "available"
  | "downloadable"
  | "downloading"
  | "unavailable";

export interface ChromeLanguageModelOptions {
  expectedInputs: Array<{ type: "text"; languages: string[] }>;
  expectedOutputs: Array<{ type: "text"; languages: string[] }>;
}

export interface ChromeLanguageModelAPI {
  availability(
    options: ChromeLanguageModelOptions,
  ): Promise<ChromeBuiltInAvailability>;
}

export type ChromeBuiltInProbeStatus =
  | ChromeBuiltInAvailability
  | "api_missing"
  | "probe_failed";

export interface ChromeBuiltInProbeResult {
  status: ChromeBuiltInProbeStatus;
  capability: ProviderCapability;
  options: ChromeLanguageModelOptions;
  errorCode?: string;
}

export interface ChromeBuiltInProbeOptions {
  languageModel?: ChromeLanguageModelAPI;
  inputLanguages: readonly string[];
  outputLanguages: readonly string[];
  providerId?: string;
  observedAt?: string;
}

function healthForStatus(
  status: ChromeBuiltInProbeStatus,
): ProviderCapability["health"] {
  switch (status) {
    case "available":
      return "available";
    case "downloadable":
    case "downloading":
      return "degraded";
    case "probe_failed":
      return "unknown";
    case "api_missing":
    case "unavailable":
      return "unavailable";
  }
}

function probeCapability(
  options: ChromeBuiltInProbeOptions,
  status: ChromeBuiltInProbeStatus,
): ProviderCapability {
  return createModelCapability({
    providerId: options.providerId ?? MODEL_PROVIDER_IDS.chromeBuiltIn,
    providerClass: "browser_builtin",
    displayName: "Chrome Built-in Prompt API",
    supportedTasks: ["text_generation", "structured_output"],
    authMode: "browser_permission",
    health: healthForStatus(status),
    latencyClass: status === "available" ? "interactive" : "unknown",
    ...(options.observedAt !== undefined
      ? { observedAt: options.observedAt }
      : {}),
    localExecution: true,
    backgroundInvocation: false,
    userGestureRequired: true,
    cancellation: true,
  });
}

export async function probeChromeBuiltInAI(
  options: ChromeBuiltInProbeOptions,
): Promise<ChromeBuiltInProbeResult> {
  if (
    options.inputLanguages.length === 0 ||
    options.outputLanguages.length === 0 ||
    [...options.inputLanguages, ...options.outputLanguages].some(
      (language) => language.length === 0,
    )
  ) {
    throw new Error("Chrome Built-in AI probe requires configured languages");
  }
  const languageOptions: ChromeLanguageModelOptions = {
    expectedInputs: [
      { type: "text", languages: [...options.inputLanguages] },
    ],
    expectedOutputs: [
      { type: "text", languages: [...options.outputLanguages] },
    ],
  };
  if (options.languageModel === undefined) {
    return {
      status: "api_missing",
      capability: probeCapability(options, "api_missing"),
      options: languageOptions,
    };
  }
  try {
    const status = await options.languageModel.availability(languageOptions);
    return {
      status,
      capability: probeCapability(options, status),
      options: languageOptions,
    };
  } catch (error) {
    return {
      status: "probe_failed",
      capability: probeCapability(options, "probe_failed"),
      options: languageOptions,
      errorCode: error instanceof DOMException ? error.name : "probe_error",
    };
  }
}
