import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { extname } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { SemanticConfigError, type ResolvedOpenAiConfig } from "./semantic-config.js";

function longFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const send = parsed.protocol === "https:" ? httpsRequest : httpRequest;
    const headers: Record<string, string> = {};
    if (init.headers) {
      for (const [k, v] of new Headers(init.headers)) headers[k] = v;
    }
    const req = send(parsed, { method: init.method ?? "GET", headers, signal: init.signal ?? undefined }, res => {
      const responseHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) for (const item of v) responseHeaders.append(k, item);
        else if (v !== undefined) responseHeaders.set(k, v);
      }
      const status = res.statusCode ?? 502;
      const body = [204, 205, 304].includes(status) ? null : (Readable.toWeb(res) as ReadableStream);
      resolve(new Response(body, { status, statusText: res.statusMessage, headers: responseHeaders }));
    });
    req.setTimeout(0);
    req.on("error", reject);
    if (typeof init.body === "string" || Buffer.isBuffer(init.body)) req.end(init.body);
    else req.end();
  });
}

async function parseSseChatResponse(response: Response): Promise<unknown> {
  const chunks: string[] = [];
  const decoder = new TextDecoder("utf8");
  let buffer = "";
  const consume = (raw: string) => {
    const line = raw.trim();
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    try {
      const parsed = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: unknown }; message?: { content?: unknown } }> };
      const content = parsed?.choices?.[0]?.delta?.content ?? parsed?.choices?.[0]?.message?.content;
      if (typeof content === "string") chunks.push(content);
      else if (Array.isArray(content)) chunks.push(...content.flatMap(p => p?.type === "text" && typeof p.text === "string" ? [p.text] : []));
    } catch { /* ignore non-JSON SSE comments */ }
  };
  if (response.body) {
    for await (const bytes of response.body) {
      buffer += decoder.decode(bytes, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) consume(line);
    }
  }
  buffer += decoder.decode();
  for (const line of buffer.split(/\r?\n/)) consume(line);
  return { choices: [{ message: { content: chunks.join("") } }] };
}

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
  let signal = init.signal;
  try {
    for (;;) {
      const timeout = AbortSignal.timeout(init.method === "GET" ? 15_000 : config.timeoutMs);
      signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      const transport = fetchImpl === fetch ? longFetch : fetchImpl;
      const response = await transport(path, {
        ...init, signal, headers: { Authorization: `Bearer ${config.apiKey}`, ...init.headers },
      });
      if (response.ok) {
        return (response.headers.get("content-type") ?? "").includes("text/event-stream")
          ? await parseSseChatResponse(response) : await response.json();
      }
      const body = (await response.text()).trim().slice(0, 300);
      if (response.status === 429 && body.includes('"luna_quota_paused"') && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(path).hostname)) {
        const seconds = Number(response.headers.get("retry-after")) || 900;
        await delay(Math.max(10, Math.min(seconds, 900)) * 1000, undefined, { signal: init.signal ?? undefined });
        continue;
      }
      const RequestError = [408, 429].includes(response.status) || response.status >= 500 ? TransientOpenAiError : SemanticConfigError;
      throw new RequestError(`${context} returned HTTP ${response.status}.${body ? " " + body : ""} ${advice}`, 503);
    }
  } catch (cause) {
    if (cause instanceof SemanticConfigError) throw cause;
    const detail = signal?.aborted ? `was aborted (${signal.reason?.name ?? "AbortError"})`
      : cause instanceof SyntaxError ? "returned invalid JSON" : "is unreachable";
    const RequestError = cause instanceof SyntaxError ? SemanticConfigError : TransientOpenAiError;
    throw new RequestError(`${context} ${detail}. ${advice}`, 503, { cause });
  }
}

export async function checkOpenAiReady(
  config: ResolvedOpenAiConfig, fetchImpl = fetch,
): Promise<{ ok: true; models?: string[] }> {
  const result = await fetchJson(config, "/models", fetchImpl, { method: "GET" }) as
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
  const result = await fetchJson(config, "/chat/completions", fetchImpl, {
    method: "POST", headers: { "Content-Type": "application/json" },
    signal,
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
