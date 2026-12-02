import type { ProviderCapability } from "@education-software/contracts";
import type {
  ModelCapability,
  ModelProvider,
  ModelProviderRequest,
  ModelProviderResult,
} from "../ai-harness/index.js";
import { createModelCapability, MODEL_PROVIDER_IDS } from "./capabilities.js";
import { buildProviderPrompt, parseProviderJSON } from "./prompt.js";
import { readChatStream } from "./chat-stream.js";

export interface RemoteAPIProviderOptions {
  baseUrl: string;
  apiKey?: string;
  modelRef: string;
  providerId?: string;
  displayName?: string;
  supportedTasks?: readonly ModelCapability[];
  extraHeaders?: Readonly<Record<string, string>>;
  fetch?: typeof fetch;
  observedAt?: string;
}

function normalizedBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Remote API baseUrl must be an absolute HTTP(S) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Remote API baseUrl must use HTTP(S)");
  }
  if (
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    throw new Error(
      "Remote API baseUrl must not contain credentials, query, or fragment",
    );
  }
  return url.toString().replace(/\/$/, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function responseContent(value: unknown): string | undefined {
  if (!isRecord(value) || !Array.isArray(value.choices)) return undefined;
  const first = value.choices[0];
  if (!isRecord(first) || !isRecord(first.message)) return undefined;
  return typeof first.message.content === "string"
    ? first.message.content
    : undefined;
}

function isRecoverableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export class RemoteAPIModelProvider implements ModelProvider {
  readonly capability: ProviderCapability;
  readonly modelRef: string;
  readonly #baseUrl: string;
  readonly #apiKey: string | undefined;
  readonly #extraHeaders: Readonly<Record<string, string>>;
  readonly #fetch: typeof fetch;

  constructor(options: RemoteAPIProviderOptions) {
    if (options.modelRef.length === 0) {
      throw new Error("Remote API modelRef must not be empty");
    }
    this.#baseUrl = normalizedBaseUrl(options.baseUrl);
    this.#apiKey = options.apiKey;
    this.modelRef = options.modelRef;
    this.#extraHeaders = { ...options.extraHeaders };
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.capability = createModelCapability({
      providerId: options.providerId ?? MODEL_PROVIDER_IDS.remoteApi,
      providerClass: "remote_api",
      displayName: options.displayName ?? "Remote Chat Completions Provider",
      supportedTasks: options.supportedTasks ?? [
        "text_generation",
        "structured_output",
      ],
      authMode: "api_key",
      health:
        options.apiKey === undefined || options.apiKey.length === 0
          ? "unavailable"
          : "available",
      latencyClass: "standard",
      ...(options.observedAt !== undefined
        ? { observedAt: options.observedAt }
        : {}),
      localExecution: false,
      streamingOutput: true,
      backgroundInvocation: true,
      cancellation: true,
    });
  }

  async invoke(
    request: ModelProviderRequest,
    options: { signal: AbortSignal; onTextDelta?: (text: string) => void },
  ): Promise<ModelProviderResult> {
    if (this.#apiKey === undefined || this.#apiKey.length === 0) {
      return {
        ok: false,
        code: "missing_credentials",
        message: "Remote API credentials are not configured",
        recoverable: false,
      };
    }
    const prompt = buildProviderPrompt(request);
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          ...this.#extraHeaders,
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.#apiKey}`,
        },
        body: JSON.stringify({
          model: this.modelRef,
          ...(options.onTextDelta ? { stream: true } : {}),
          messages: [
            { role: "system", content: prompt.system },
            { role: "user", content: prompt.user },
          ],
        }),
        signal: options.signal,
      });
    } catch (error) {
      if (options.signal.aborted) throw error;
      return {
        ok: false,
        code: "network_error",
        message: "Remote API request failed before receiving a response",
        recoverable: true,
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        code: `http_${response.status}`,
        message: `Remote API returned HTTP ${response.status}`,
        recoverable: isRecoverableStatus(response.status),
      };
    }

    if (options.onTextDelta && response.headers.get("content-type")?.includes("text/event-stream")) {
      try {
        const content = await readChatStream(response, options.onTextDelta);
        return { ok: true, output: parseProviderJSON(content) };
      } catch (error) {
        if (options.signal.aborted) throw error;
        return { ok: false, code: "invalid_model_stream", message: "Remote model stream is incomplete or invalid", recoverable: true };
      }
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        ok: false,
        code: "invalid_response_json",
        message: "Remote API response is not valid JSON",
        recoverable: true,
      };
    }
    const content = responseContent(payload);
    if (content === undefined) {
      return {
        ok: false,
        code: "missing_response_content",
        message: "Remote API response does not contain message content",
        recoverable: true,
      };
    }
    try {
      return { ok: true, output: parseProviderJSON(content) };
    } catch {
      return {
        ok: false,
        code: "invalid_model_json",
        message: "Remote model output is not strict JSON",
        recoverable: true,
      };
    }
  }
}
