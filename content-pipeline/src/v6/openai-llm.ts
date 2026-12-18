import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { SemanticConfigError, type ResolvedOpenAiConfig } from "./semantic-config.js";

export interface OpenAiJsonRequest {
  config: ResolvedOpenAiConfig;
  systemPrompt: string;
  userPrompt: string;
  images?: readonly string[];
  schemaName: string;
  schema: object;
  jsonObject?: boolean;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}
export type OpenAiJsonRequester = (request: OpenAiJsonRequest) => Promise<unknown>;

export class TransientOpenAiError extends SemanticConfigError {}

async function fetchJson(
  config: ResolvedOpenAiConfig, endpoint: string, fetchImpl: typeof fetch, init: RequestInit,
): Promise<unknown> {
  const path = `${config.baseUrl.replace(/\/+$/, "")}${endpoint}`;
  const context = `semanticMode "llm": OpenAI API ${init.method} ${endpoint}`;
  const advice = "Check the base URL, credentials, and model, or explicitly switch semanticMode to \"rule\".";
  try {
    const response = await fetchImpl(path, {
      ...init, headers: { Authorization: `Bearer ${config.apiKey}`, ...init.headers },
    });
    if (!response.ok) {
      const body = (await response.text()).trim().slice(0, 300);
      const RequestError = [408, 429].includes(response.status) || response.status >= 500 ? TransientOpenAiError : SemanticConfigError;
      throw new RequestError(`${context} returned HTTP ${response.status}.${body ? " " + body : ""} ${advice}`, 503);
    }
    return await response.json();
  } catch (cause) {
    if (cause instanceof SemanticConfigError) throw cause;
    const detail = init.signal?.aborted ? `was aborted (${init.signal.reason?.name ?? "AbortError"})`
      : cause instanceof SyntaxError ? "returned invalid JSON" : "is unreachable";
    const RequestError = cause instanceof SyntaxError ? SemanticConfigError : TransientOpenAiError;
    throw new RequestError(`${context} ${detail}. ${advice}`, 503, { cause });
  }
}

export async function checkOpenAiReady(
  config: ResolvedOpenAiConfig, fetchImpl = fetch,
): Promise<{ ok: true; models?: string[] }> {
  const result = await fetchJson(config, "/models", fetchImpl, { method: "GET", signal: AbortSignal.timeout(15_000) }) as
    { data?: Array<{ id?: string }> } | null;
  if (!Array.isArray(result?.data) || result.data.some(model => typeof model?.id !== "string" || !model.id.trim())) {
    throw new SemanticConfigError('semanticMode "llm": /models must return a data array of model IDs. Check the OpenAI API base URL or explicitly switch semanticMode to "rule".', 503);
  }
  return { ok: true, models: result.data.map(model => model.id!) };
}

const imageTypes: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif",
};

export async function requestOpenAiJson<T>({
  config, systemPrompt, userPrompt, images = [], schemaName, schema, jsonObject, signal, fetchImpl = fetch,
}: OpenAiJsonRequest): Promise<T> {
  const content = images.length ? [
    { type: "text", text: userPrompt },
    ...await Promise.all(images.map(async path => {
      const mime = imageTypes[extname(path).toLowerCase()];
      if (!mime) throw new Error(`Unsupported OpenAI image type: ${path}`);
      const bytes = await readFile(path);
      if (!bytes.length) throw new Error(`Empty OpenAI image: ${path}`);
      return { type: "image_url", image_url: { url: `data:${mime};base64,${bytes.toString("base64")}` } };
    })),
  ] : userPrompt;
  const timeout = AbortSignal.timeout(config.timeoutMs);
  const result = await fetchJson(config, "/chat/completions", fetchImpl, {
    method: "POST", headers: { "Content-Type": "application/json" },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    body: JSON.stringify({
      model: config.model,
      reasoning_effort: config.reasoningEffort,
      messages: [{ role: "system", content: systemPrompt }, { role: "user", content }],
      response_format: jsonObject ? { type: "json_object" } : { type: "json_schema", json_schema: { name: schemaName, strict: true, schema } },
    }),
  }) as { choices?: Array<{ message?: { content?: unknown; refusal?: string } }> } | null;
  const message = result?.choices?.[0]?.message;
  const response = message?.content;
  const text = typeof response === "string" ? response : Array.isArray(response)
    ? response.flatMap(part => part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("") : "";
  if (message?.refusal || !text.trim()) {
    throw new SemanticConfigError(`OpenAI did not return JSON content for ${schemaName}.`, 503);
  }
  const json = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
  try {
    return JSON.parse(json) as T;
  } catch (cause) {
    const start = json.search(/[{\[]/);
    const end = json.lastIndexOf(json[start] === "{" ? "}" : "]");
    if (start >= 0 && end > start) {
      try { return JSON.parse(json.slice(start, end + 1)) as T; }
      catch (error) { cause = error; }
    }
    throw new SemanticConfigError(`OpenAI returned invalid JSON content for ${schemaName}. ${(cause as Error).message}`, 503, { cause });
  }
}
