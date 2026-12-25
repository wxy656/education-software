import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const bodyLimit = 50 * 1024 * 1024;
const roles = new Set(["system", "developer", "user", "assistant"]);
const quotaError = /usage[_ ]limit[_ ](?:reached|exceeded)|hit your usage limit|insufficient_quota|quota[_ ](?:exceeded|exhausted|reached)|exceeded your current quota|resource_exhausted|out of credits|额度(?:已)?(?:用尽|用完|耗尽)/i;

class ProxyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function integer(name, value, min, max = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!String(value).trim() || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`Invalid ${name}: expected an integer between ${min} and ${max}`);
  }
  return number;
}

function sendJson(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

async function readRequest(request) {
  const tooLarge = () => new ProxyError(413, "Request body exceeds 50 MB");
  if (Number(request.headers["content-length"]) > bodyLimit) throw tooLarge();
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > bodyLimit) throw tooLarge();
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } catch {
    throw new ProxyError(400, "Invalid JSON request body");
  }
  if (!Array.isArray(body?.messages) || body.messages.length === 0) {
    throw new ProxyError(400, "messages must be a non-empty array");
  }
  if (body.model !== undefined && (typeof body.model !== "string" || !body.model.trim())) {
    throw new ProxyError(400, "model must be a non-empty string");
  }
  return body;
}

function prepareRequest(body, tmpDir, args, backend = "codex") {
  const turns = [];
  const imageFiles = [];
  let imageCount = 0;
  for (const message of body.messages) {
    if (!roles.has(message?.role)) continue;
    const parts = Array.isArray(message.content) ? message.content : [{ type: "text", text: message.content }];
    const text = [];
    for (const part of parts) {
      if (part?.type === "text" && typeof part.text === "string") text.push(part.text);
      if (part?.type !== "image_url") continue;
      const url = part.image_url?.url;
      const match = typeof url === "string" && /^data:image\/(png|jpe?g|webp|gif);base64,([a-z\d+/]+={0,2})$/i.exec(url);
      if (!match || match[2].length % 4 === 1 || (match[2].endsWith("=") && match[2].length % 4 !== 0)) {
        throw new ProxyError(400, "image_url must be a base64 PNG, JPEG, WebP, or GIF data URL");
      }
      const extension = match[1].toLowerCase().replace("jpeg", "jpg");
      const filename = `img-${String(++imageCount).padStart(2, "0")}.${extension}`;
      const imagePath = join(tmpDir, filename);
      writeFileSync(imagePath, Buffer.from(match[2], "base64"));
      imageFiles.push(filename);
      if (backend === "codex") {
        args.push("-i", imagePath);
        text.push(`[Image ${imageCount}]`);
      } else {
        text.push(`[Image ${imageCount}: ${filename}]`);
      }
    }
    if (text.length) turns.push(`${message.role}:\n${text.join("\n")}`);
  }
  const format = body.response_format;
  const schema = format?.json_schema?.schema;
  if (format?.type === "json_schema" && schema && typeof schema === "object" && !Array.isArray(schema)) {
    const schemaPath = join(tmpDir, "schema.json");
    writeFileSync(schemaPath, JSON.stringify(schema));
    args.push(backend === "codex" ? "--output-schema" : "--json-schema", schemaPath);
  }
  const header = backend === "agy" && imageFiles.length
    ? `Before answering, inspect every attached image file in the working directory using view_file: ${imageFiles.join(", ")}. Do not modify any files.\n\n`
    : "";
  return header + turns.join("\n\n");
}

function createQueue(limit) {
  let active = 0;
  const waiting = [];
  return async (signal, task) => {
    signal.throwIfAborted();
    if (active < limit) active++;
    else await new Promise((resolve, reject) => {
      const start = () => {
        signal.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        waiting.splice(waiting.indexOf(start), 1);
        reject(signal.reason);
      };
      waiting.push(start);
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      signal.throwIfAborted();
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

function runCodexProcess({ codexBin, args, prompt, tmpDir, signal }) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const detached = process.platform !== "win32";
    const child = spawn(codexBin, args, {
      cwd: tmpDir, detached, env: { ...process.env, PWD: tmpDir }, stdio: ["pipe", "ignore", "pipe"],
    });
    const abort = () => {
      if (!child.pid) return;
      try {
        if (detached) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") child.kill("SIGKILL");
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-1500); });
    child.once("error", reject);
    child.once("close", (code) => {
      signal.removeEventListener("abort", abort);
      resolve({ code, stderr });
    });
    child.stdin.on("error", () => {}); // Codex can exit before consuming stdin.
    child.stdin.end(prompt);
  });
}

function runAgyProcess({ agyBin, args, prompt, tmpDir, signal }) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const detached = process.platform !== "win32";
    const child = spawn(agyBin, args, {
      cwd: tmpDir, detached, env: { ...process.env, PWD: tmpDir }, stdio: ["pipe", "pipe", "pipe"],
    });
    const abort = () => {
      if (!child.pid) return;
      try {
        if (detached) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") child.kill("SIGKILL");
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-1500); });
    child.once("error", reject);
    child.once("close", (code) => {
      signal.removeEventListener("abort", abort);
      resolve({ code, stdout, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ event: "user", message: { content: prompt } }) + "\n");
  });
}

function parseAgyResult(stdout = "") {
  let last;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed?.event === "result" && parsed.result) last = parsed.result;
    } catch {
      // ignore non-JSON diagnostic lines
    }
  }
  return last;
}

function hasImageParts(body) {
  return body.messages.some((m) => Array.isArray(m?.content) && m.content.some((p) => p?.type === "image_url"));
}

function chatEndpoint(route) {
  const raw = (route.url ?? route.baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!raw) throw new ProxyError(500, "OpenAI route requires baseUrl or url");
  return /\/chat\/completions$/i.test(raw) ? raw : `${raw}/chat/completions`;
}

function responsesEndpoint(route) {
  const raw = (route.url ?? route.baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!raw) throw new ProxyError(500, "Responses route requires baseUrl or url");
  return /\/responses$/i.test(raw) ? raw : `${raw}/responses`;
}

function parseUsage(raw) {
  if (!raw || typeof raw !== "object") return { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 };
  const inputTokens = Number(raw.input_tokens ?? raw.prompt_tokens ?? 0) || 0;
  const outputTokens = Number(raw.output_tokens ?? raw.completion_tokens ?? 0) || 0;
  const reasoningTokens = Number(raw.output_tokens_details?.reasoning_tokens ?? raw.completion_tokens_details?.reasoning_tokens ?? 0) || 0;
  const reportedTotal = Number(raw.total_tokens ?? 0) || 0;
  const totalTokens = Math.max(reportedTotal, inputTokens + outputTokens);
  return { inputTokens, outputTokens, reasoningTokens, totalTokens };
}

function buildResponsesPayload(route, body) {
  const input = body.messages.map((m) => {
    if (!Array.isArray(m?.content)) return { role: m.role, content: m.content };
    return {
      role: m.role,
      content: m.content.flatMap((part) => {
        if (part?.type === "text" && typeof part.text === "string") return [{ type: "input_text", text: part.text }];
        if (part?.type === "image_url" && typeof part.image_url?.url === "string") {
          return [{ type: "input_image", image_url: part.image_url.url }];
        }
        return [];
      }),
    };
  });
  const payload = { model: route.model ?? body.model, input, stream: route.stream !== false };
  if (route.reasoningEffort) payload.reasoning = { effort: route.reasoningEffort };
  const rf = body.response_format;
  if (rf?.type === "json_schema" && rf.json_schema?.schema) {
    payload.text = {
      format: {
        type: "json_schema",
        name: rf.json_schema.name ?? "response",
        strict: rf.json_schema.strict ?? true,
        schema: sanitizeJsonSchema(rf.json_schema.schema),
      },
    };
  } else if (rf?.type === "json_object") {
    payload.text = { format: { type: "json_object" } };
  }
  return payload;
}

function extractResponsesOutputText(resp) {
  if (typeof resp?.output_text === "string" && resp.output_text) return resp.output_text;
  if (!Array.isArray(resp?.output)) return undefined;
  const parts = [];
  for (const item of resp.output) {
    if (item?.type !== "message" || !Array.isArray(item.content)) continue;
    for (const c of item.content) {
      if ((c?.type === "output_text" || c?.type === "text") && typeof c.text === "string") parts.push(c.text);
    }
  }
  return parts.length ? parts.join("") : undefined;
}

async function readResponsesSse(response) {
  const chunks = [];
  let completed = null;
  let incomplete = null;
  const decoder = new TextDecoder("utf8");
  let buffer = "";
  const consumeLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let ev;
    try {
      ev = JSON.parse(payload);
    } catch {
      return;
    }
    if (ev?.error) throw new ProxyError(502, ev.error.message || JSON.stringify(ev.error));
    if (ev?.type === "response.failed") {
      throw new ProxyError(502, ev.response?.error?.message || JSON.stringify(ev.response?.error || ev));
    }
    if (ev?.type === "response.output_text.delta" && typeof ev.delta === "string") chunks.push(ev.delta);
    if (ev?.type === "response.completed" && ev.response) completed = ev.response;
    if (ev?.type === "response.incomplete" && ev.response) incomplete = ev.response;
  };
  for await (const bytes of response.body) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) consumeLine(line);
  }
  buffer += decoder.decode();
  for (const line of buffer.split(/\r?\n/)) consumeLine(line);
  if (incomplete && !completed) {
    const reason = incomplete.incomplete_details?.reason ?? "incomplete";
    const err = new ProxyError(502, `Upstream response incomplete (${reason})`);
    err.usage = parseUsage(incomplete.usage);
    throw err;
  }
  const content = chunks.length ? chunks.join("") : extractResponsesOutputText(completed);
  if (!content) throw new ProxyError(502, "Upstream responses stream returned empty content");
  return { content, usage: parseUsage(completed?.usage) };
}

async function callResponsesUpstream(route, body, { signal, fetchImpl, retryDelaysMs }) {
  const apiKey = route.apiKey ?? (route.apiKeyEnv ? process.env[route.apiKeyEnv] : undefined);
  const payload = buildResponsesPayload(route, body);
  const headers = { "Content-Type": "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) };
  const endpoint = responsesEndpoint(route);
  const serialized = JSON.stringify(payload);
  let response;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await fetchImpl(endpoint, { method: "POST", headers, body: serialized, signal });
      if (![502, 503, 529].includes(response.status) || attempt >= retryDelaysMs.length) break;
      await response.text().catch(() => {});
    } catch (error) {
      if (signal.aborted || attempt >= retryDelaysMs.length) throw error;
    }
    await abortableDelay(retryDelaysMs[attempt], signal);
  }
  if (!response.ok) {
    const text = await response.text();
    throw new ProxyError(response.status, text.trim().slice(0, 1500) || `Upstream HTTP ${response.status}`);
  }
  const ct = response.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream") && response.body) return readResponsesSse(response);
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ProxyError(502, "Upstream responses returned invalid JSON");
  }
  const content = extractResponsesOutputText(data);
  if (content !== undefined) return { content, usage: parseUsage(data?.usage) };
  throw new ProxyError(502, "Upstream responses missing output_text");
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.flatMap((p) => p?.type === "text" && typeof p.text === "string" ? [p.text] : []).join("");
  return undefined;
}

async function readSseContent(response) {
  const chunks = [];
  const decoder = new TextDecoder("utf8");
  let buffer = "";
  const consumeLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if (parsed?.error) throw new ProxyError(502, parsed.error.message || JSON.stringify(parsed.error));
    const choice = parsed?.choices?.[0];
    const piece = extractText(choice?.delta?.content ?? choice?.message?.content);
    if (piece) chunks.push(piece);
  };
  for await (const bytes of response.body) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) consumeLine(line);
  }
  buffer += decoder.decode();
  for (const line of buffer.split(/\r?\n/)) consumeLine(line);
  if (!chunks.length) throw new ProxyError(502, "Upstream stream returned empty content");
  return chunks.join("");
}

function sanitizeJsonSchema(node) {
  if (Array.isArray(node)) return node.map(sanitizeJsonSchema);
  if (!node || typeof node !== "object") return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "pattern" && v === "\\S") continue;
    out[k] = sanitizeJsonSchema(v);
  }
  return out;
}

function abortableDelay(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => { clearTimeout(id); reject(signal.reason); };
    const id = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolvePromise(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function callOpenAiUpstream(route, body, { signal, fetchImpl, retryDelaysMs }) {
  const apiKey = route.apiKey ?? (route.apiKeyEnv ? process.env[route.apiKeyEnv] : undefined);
  const useStream = route.stream !== false;
  const payload = { ...body, model: route.model ?? body.model, stream: useStream };
  if (payload.response_format?.type === "json_schema" && payload.response_format.json_schema?.schema) {
    payload.response_format = {
      ...payload.response_format,
      json_schema: {
        ...payload.response_format.json_schema,
        schema: sanitizeJsonSchema(payload.response_format.json_schema.schema),
      },
    };
  }
  if (route.reasoningEffort) payload.reasoning_effort = route.reasoningEffort;
  const headers = { "Content-Type": "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) };
  const endpoint = chatEndpoint(route);
  const serialized = JSON.stringify(payload);
  let response;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await fetchImpl(endpoint, { method: "POST", headers, body: serialized, signal });
      if (![502, 503, 529].includes(response.status) || attempt >= retryDelaysMs.length) break;
      await response.text().catch(() => {});
    } catch (error) {
      if (signal.aborted || attempt >= retryDelaysMs.length) throw error;
    }
    await abortableDelay(retryDelaysMs[attempt], signal);
  }
  if (!response.ok) {
    const text = await response.text();
    throw new ProxyError(response.status, text.trim().slice(0, 1500) || `Upstream HTTP ${response.status}`);
  }
  const ct = response.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream") && response.body) return readSseContent(response);
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ProxyError(502, "Upstream returned invalid JSON");
  }
  const content = extractText(data?.choices?.[0]?.message?.content);
  if (content !== undefined) return content;
  throw new ProxyError(502, "Upstream response missing choices[0].message.content");
}

function longFetch(url, init = {}) {
  return new Promise((resolvePromise, reject) => {
    const parsed = new URL(url);
    const send = parsed.protocol === "https:" ? httpsRequest : httpRequest;
    const headers = {};
    if (init.headers) {
      for (const [k, v] of new Headers(init.headers)) headers[k] = v;
    }
    const req = send(parsed, { method: init.method ?? "GET", headers, signal: init.signal ?? undefined }, (res) => {
      const responseHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) for (const item of v) responseHeaders.append(k, item);
        else if (v !== undefined) responseHeaders.set(k, v);
      }
      const status = res.statusCode ?? 502;
      const body = [204, 205, 304].includes(status) ? null : Readable.toWeb(res);
      resolvePromise(new Response(body, { status, statusText: res.statusMessage, headers: responseHeaders }));
    });
    req.setTimeout(0);
    req.on("error", reject);
    if (typeof init.body === "string" || Buffer.isBuffer(init.body)) req.end(init.body);
    else req.end();
  });
}

/** An injected runCodex writes outputPath, honors signal, and returns { code, stderr } after it stops. */
export function createCodexOpenAiProxy({
  backend = process.env.PROXY_BACKEND ?? "codex",
  model = (backend === "agy" ? process.env.AGY_PROXY_MODEL ?? "gemini-helium-high" : process.env.CODEX_PROXY_MODEL ?? "gpt-6-luna"),
  baseUrl = process.env.PROXY_BASE_URL,
  apiKey = process.env.PROXY_API_KEY,
  reasoningEffort = process.env.CODEX_PROXY_REASONING_EFFORT ?? "high",
  maxConcurrency = process.env.CODEX_PROXY_MAX_CONCURRENCY ?? 2,
  timeoutMs = process.env.CODEX_PROXY_TIMEOUT_MS ?? 300000,
  codexBin = process.env.CODEX_BIN ?? "codex",
  agyBin = process.env.AGY_BIN ?? ([join(homedir(), ".gemini/bin/agy"), "/root/.gemini/bin/agy"].find((p) => existsSync(p)) ?? "agy"),
  config = process.env.PROXY_CONFIG_PATH,
  routes,
  retryDelaysMs = [5_000, 15_000, 30_000, 60_000, 60_000, 60_000],
  fetchImpl = longFetch,
  runCodex = runCodexProcess,
  runAgy = runAgyProcess,
} = {}) {
  if (!["codex", "agy", "openai", "responses"].includes(backend)) throw new Error(`Invalid backend: ${backend}`);
  const queue = createQueue(integer("max-concurrency", maxConcurrency, 1));
  const defaultTimeout = integer("timeout-ms", timeoutMs, 1, 2_147_483_647);
  const resolveBin = (bin) => /[/\\]/.test(bin) ? resolve(bin) : bin;
  const created = () => Math.floor(Date.now() / 1000);
  const fallbackRoute = {
    backend, model, baseUrl, apiKey, reasoningEffort: backend === "openai" || backend === "responses" ? undefined : reasoningEffort,
    codexBin, agyBin, timeoutMs: defaultTimeout,
  };
  let cachedMtime = -1;
  let cachedTable = null;
  const laneLedger = new Map();
  const laneActive = new Map();
  const laneWaiters = [];
  let loadedUsageFile = null;

  function loadUsageLedger(usageFile) {
    if (!usageFile || usageFile === loadedUsageFile) return;
    loadedUsageFile = usageFile;
    if (!existsSync(usageFile)) return;
    try {
      const saved = JSON.parse(readFileSync(usageFile, "utf8"));
      for (const [id, entry] of Object.entries(saved?.lanes ?? saved ?? {})) {
        if (entry && typeof entry === "object") {
          laneLedger.set(id, {
            requests: Number(entry.requests) || 0,
            inputTokens: Number(entry.inputTokens) || 0,
            outputTokens: Number(entry.outputTokens) || 0,
            reasoningTokens: Number(entry.reasoningTokens) || 0,
            totalTokens: Number(entry.totalTokens) || 0,
          });
        }
      }
    } catch {
      // ignore corrupted usage ledger
    }
  }

  function saveUsageLedger(usageFile, route) {
    if (!usageFile) return;
    const summary = getUsageSnapshot(route);
    writeFileSync(usageFile, JSON.stringify(summary, null, 2));
  }

  function laneStats(id) {
    let entry = laneLedger.get(id);
    if (!entry) {
      entry = { requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 };
      laneLedger.set(id, entry);
    }
    return entry;
  }

  function getUsageSnapshot(routeOverride) {
    const table = loadRoutes();
    if (table.usageFile) loadUsageLedger(table.usageFile);
    const route = routeOverride ?? table.default ?? fallbackRoute;
    const maxDefault = route.maxTokensPerLane ?? null;
    const lanes = {};
    const ids = new Set([
      ...(route.lanes ?? []).map((l) => l.id ?? l.model),
      ...laneLedger.keys(),
    ]);
    for (const id of ids) {
      const cfg = (route.lanes ?? []).find((l) => (l.id ?? l.model) === id);
      const limit = cfg?.maxTokens ?? maxDefault;
      const stats = laneStats(id);
      lanes[id] = {
        ...stats,
        limit,
        remaining: limit ? Math.max(0, limit - stats.totalTokens) : null,
        active: laneActive.get(id) ?? 0,
        stopped: limit ? stats.totalTokens >= limit : false,
      };
    }
    return { updatedAt: new Date().toISOString(), lanes };
  }

  function wakeLaneWaiters() {
    while (laneWaiters.length) laneWaiters.shift()();
  }

  async function acquireLane(route, needVision, signal) {
    const table = loadRoutes();
    if (table.usageFile) loadUsageLedger(table.usageFile);
    const all = route.lanes;
    const eligible = needVision && all.some((l) => l.vision === true)
      ? all.filter((l) => l.vision === true)
      : all.filter((l) => !needVision || l.vision !== false);
    for (;;) {
      signal.throwIfAborted();
      const underBudget = eligible.filter((l) => {
        const limit = l.maxTokens ?? route.maxTokensPerLane ?? Infinity;
        return laneStats(l.id ?? l.model).totalTokens < limit;
      });
      if (!underBudget.length) {
        throw new ProxyError(429, `All ${eligible.length} lane(s) reached token budget`);
      }
      const idle = underBudget
        .filter((l) => (laneActive.get(l.id ?? l.model) ?? 0) < (l.maxConcurrency ?? 1))
        .sort((a, b) => laneStats(a.id ?? a.model).totalTokens - laneStats(b.id ?? b.model).totalTokens);
      if (idle.length) {
        const chosen = idle[0];
        const id = chosen.id ?? chosen.model;
        laneActive.set(id, (laneActive.get(id) ?? 0) + 1);
        return { id, lane: chosen };
      }
      await new Promise((resolvePromise, reject) => {
        const wake = () => {
          signal.removeEventListener("abort", abort);
          resolvePromise();
        };
        const abort = () => {
          const idx = laneWaiters.indexOf(wake);
          if (idx >= 0) laneWaiters.splice(idx, 1);
          reject(signal.reason);
        };
        laneWaiters.push(wake);
        signal.addEventListener("abort", abort, { once: true });
      });
    }
  }

  function releaseLane(id, usage, route) {
    laneActive.set(id, Math.max(0, (laneActive.get(id) ?? 1) - 1));
    if (usage) {
      const stats = laneStats(id);
      const limit = route.lanes?.find((l) => (l.id ?? l.model) === id)?.maxTokens ?? route.maxTokensPerLane ?? null;
      const wasStopped = limit ? stats.totalTokens >= limit : false;
      stats.requests += 1;
      stats.inputTokens += usage.inputTokens;
      stats.outputTokens += usage.outputTokens;
      stats.reasoningTokens += usage.reasoningTokens;
      stats.totalTokens += usage.totalTokens;
      const table = loadRoutes();
      if (table.usageFile) saveUsageLedger(table.usageFile, route);
      if (limit) {
        console.log(`[lane ${id}] +${usage.totalTokens} tok (in=${usage.inputTokens} out=${usage.outputTokens} think=${usage.reasoningTokens}) => ${stats.totalTokens}/${limit}`);
        if (!wasStopped && stats.totalTokens >= limit) {
          console.warn(`[lane ${id}] STOPPED: reached ${limit} token cap (${stats.totalTokens})`);
        }
      }
    }
    wakeLaneWaiters();
  }
  function loadRoutes() {
    if (routes) return routes;
    if (!config) return { default: fallbackRoute };
    const mtime = statSync(config).mtimeMs;
    if (mtime !== cachedMtime) {
      cachedTable = JSON.parse(readFileSync(config, "utf8"));
      cachedMtime = mtime;
    }
    return cachedTable;
  }
  function resolveRoute(body) {
    const table = loadRoutes();
    const matched = (hasImageParts(body) && table.vision)
      || (body.model && table.models?.[body.model])
      || table.default
      || fallbackRoute;
    return { timeoutMs: defaultTimeout, codexBin, agyBin, ...matched };
  }
  function listModels() {
    const table = loadRoutes();
    const ids = new Set();
    const add = (id) => { if (typeof id === "string" && id.trim()) ids.add(id.trim()); };
    add(table.default?.model ?? model);
    if (Array.isArray(table.default?.lanes)) {
      for (const lane of table.default.lanes) add(lane?.model);
    }
    if (table.vision?.model) add(table.vision.model);
    if (table.models) {
      for (const [alias, route] of Object.entries(table.models)) {
        add(alias);
        add(route?.model);
      }
    }
    if (!config && !routes && backend === "agy") add("gemini-4-neon-high");
    const owner = config || routes ? "dev-model-proxy" : backend === "agy" ? "dev-agy-proxy" : backend === "openai" ? "dev-openai-proxy" : "dev-codex-proxy";
    return { object: "list", data: [...ids].map((id) => ({ id, object: "model", created: created(), owned_by: owner })) };
  }
  const probeInterval = 15 * 60_000;
  let nextProbe = 0;
  let probeTimer;

  function pause() {
    nextProbe = Date.now() + probeInterval;
    console.warn(`Luna 额度暂停，下次探测 ${new Date(nextProbe).toISOString()}`);
    probeTimer = setTimeout(async () => {
      try {
        const answer = await complete({ model, messages: [{ role: "user", content: "Reply with OK only." }] }, new AbortController(), true);
        if (!/^ok[.!]?$/i.test(answer.trim())) throw new Error("Unexpected probe response");
        nextProbe = 0;
        console.log("Luna 额度已恢复，继续处理");
      } catch {
        if (server.listening) pause();
      }
    }, probeInterval);
    probeTimer.unref();
  }

  const server = createServer(async (request, response) => {
    const pathname = request.url.split("?", 1)[0];
    if (request.method === "GET" && ["/v1/quota", "/quota"].includes(pathname)) {
      return sendJson(response, 200, { paused: !!nextProbe, nextProbeAt: nextProbe || null });
    }
    if (request.method === "GET" && ["/v1/usage", "/usage"].includes(pathname)) {
      return sendJson(response, 200, getUsageSnapshot());
    }
    if (request.method === "GET" && ["/v1/models", "/models"].includes(pathname)) {
      return sendJson(response, 200, listModels());
    }
    if (request.method !== "POST" || !["/v1/chat/completions", "/chat/completions"].includes(pathname)) {
      return sendJson(response, 404, { error: { message: "Endpoint not found", type: "invalid_request_error" } });
    }

    const controller = new AbortController();
    response.once("close", () => { if (!response.writableEnded) controller.abort(); });
    try {
      const body = await readRequest(request);
      const selectedModel = body.model ?? loadRoutes().default?.model ?? model;
      const content = await complete(body, controller);
      if (response.destroyed) return;
      sendJson(response, 200, {
        id: `chatcmpl-${randomUUID()}`, object: "chat.completion", created: created(), model: selectedModel,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      });
    } catch (error) {
      if (response.destroyed) return;
      const failure = controller.signal.aborted ? controller.signal.reason : error;
      const status = failure instanceof ProxyError ? failure.status : 502;
      if (status === 429 && nextProbe) {
        response.setHeader("Retry-After", Math.max(10, Math.ceil((nextProbe - Date.now()) / 1000)));
        return sendJson(response, 429, { error: { message: "Luna quota paused", type: "luna_quota_paused" } });
      }
      if (status === 413) {
        response.setHeader("Connection", "close");
        request.resume();
      }
      sendJson(response, status, {
        error: { message: failure.message, type: status < 500 ? "invalid_request_error" : "proxy_error" },
      });
    }
  });
  server.on("close", () => clearTimeout(probeTimer));
  return server;

  function complete(body, controller, probe = false) {
    const { signal } = controller;
    const route = resolveRoute(body);
    const routeBackend = route.backend ?? "codex";
    if (!["codex", "agy", "openai", "responses"].includes(routeBackend)) {
      return Promise.reject(new ProxyError(500, `Invalid route backend: ${routeBackend}`));
    }
    const timeout = integer("timeout-ms", route.timeoutMs ?? defaultTimeout, 1, 2_147_483_647);
    const selectedModel = routeBackend === "openai" || routeBackend === "responses"
      ? (route.model ?? body.model ?? model) : (body.model ?? route.model ?? model);
    return queue(signal, async () => {
      if (nextProbe && !probe && routeBackend !== "openai" && routeBackend !== "responses") throw new ProxyError(429, "Luna quota paused");
      let timer;
      const deadline = new ProxyError(504, `${routeBackend === "agy" ? "Agy" : (routeBackend === "openai" || routeBackend === "responses") ? "Upstream" : "Codex"} timed out after ${timeout} ms`);
      timer = setTimeout(() => controller.abort(deadline), timeout);
      if (routeBackend === "openai" || routeBackend === "responses") {
        let acquired = null;
        let effectiveRoute = route;
        let usage = null;
        try {
          if (Array.isArray(route.lanes) && route.lanes.length) {
            acquired = await acquireLane(route, hasImageParts(body), signal);
            effectiveRoute = { ...route, ...acquired.lane };
          }
          const effectiveBackend = effectiveRoute.backend ?? routeBackend;
          if (effectiveBackend === "responses") {
            const res = await callResponsesUpstream(effectiveRoute, body, { signal, fetchImpl, retryDelaysMs });
            usage = res.usage;
            return res.content;
          }
          return await callOpenAiUpstream(effectiveRoute, body, { signal, fetchImpl, retryDelaysMs });
        } catch (error) {
          if (error?.usage) usage = error.usage;
          signal.throwIfAborted();
          if (error instanceof ProxyError) throw error;
          const detail = [error?.message, error?.cause?.code, error?.cause?.message].filter(Boolean).join(": ");
          throw new ProxyError(502, detail || "Upstream request failed");
        } finally {
          if (acquired) releaseLane(acquired.id, usage, route);
          clearTimeout(timer);
        }
      }
      const executable = resolveBin(routeBackend === "agy" ? (route.agyBin ?? agyBin) : (route.codexBin ?? codexBin));
      const tmpDir = mkdtempSync(join(tmpdir(), "codex-luna-proxy-"));
      try {
        if (routeBackend === "agy") {
          const args = ["--dangerously-skip-permissions", "--disable-slash-commands", "--model", selectedModel,
            "--input-format", "stream-json", "--output-format", "stream-json"];
          const prompt = prepareRequest(body, tmpDir, args, "agy");
          const { code, stdout = "", stderr = "" } = await runAgy({ agyBin: executable, args, prompt, tmpDir, signal });
          const detail = stderr.trim().slice(-1500);
          if (signal.reason === deadline && detail) deadline.message += `: ${detail}`;
          signal.throwIfAborted();
          const result = parseAgyResult(stdout);
          const errorText = [result?.error, detail].filter(Boolean).join("\n");
          if ((code !== 0 || result?.status !== "SUCCESS") && quotaError.test(errorText)) {
            if (!nextProbe) pause();
            throw new ProxyError(429, "Quota paused");
          }
          if (code !== 0 || result?.status !== "SUCCESS") {
            throw new ProxyError(502, errorText || `Agy exited with code ${code}`);
          }
          return result.structured_output !== undefined ? JSON.stringify(result.structured_output) : String(result.response ?? "");
        }
        const outputPath = join(tmpDir, "out.txt");
        const args = ["exec", "--dangerously-bypass-approvals-and-sandbox", "--ephemeral", "--skip-git-repo-check",
          "-C", tmpDir, "-m", selectedModel, "-c", `model_reasoning_effort=${JSON.stringify(route.reasoningEffort ?? reasoningEffort)}`];
        const prompt = prepareRequest(body, tmpDir, args, "codex");
        args.push("-o", outputPath, "-");
        const { code, stderr = "" } = await runCodex({ codexBin: executable, args, prompt, tmpDir, outputPath, signal });
        const detail = stderr.trim().slice(-1500);
        if (signal.reason === deadline && detail) deadline.message += `: ${detail}`;
        signal.throwIfAborted();
        if (code !== 0 && selectedModel === (route.model ?? model) && quotaError.test(detail)) {
          if (!nextProbe) pause();
          throw new ProxyError(429, "Luna quota paused");
        }
        if (code !== 0) throw new ProxyError(502, detail || `Codex exited with code ${code}`);
        try {
          return readFileSync(outputPath, "utf8");
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          throw new ProxyError(502, detail || "Codex did not produce an output file");
        }
      } finally {
        clearTimeout(timer);
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  }
}

export function startCodexOpenAiProxy(options = {}) {
  const host = options.host ?? process.env.PROXY_HOST ?? "127.0.0.1";
  const port = integer("port", options.port ?? process.env.PROXY_PORT ?? 4199, 0, 65535);
  return createCodexOpenAiProxy(options).listen(port, host);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const flags = ["backend", "config", "host", "port", "model", "base-url", "api-key", "reasoning-effort", "max-concurrency", "timeout-ms", "codex-bin", "agy-bin"];
  const { values } = parseArgs({ options: Object.fromEntries(flags.map((flag) => [flag, { type: "string" }])) });
  const options = Object.fromEntries(Object.entries(values).map(([flag, value]) => [
    flag.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value,
  ]));
  const server = startCodexOpenAiProxy(options);
  server.once("listening", () => {
    const { address, family, port } = server.address();
    console.log(`Codex proxy listening on http://${family === "IPv6" ? `[${address}]` : address}:${port}`);
  });
}
