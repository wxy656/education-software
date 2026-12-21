import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const bodyLimit = 50 * 1024 * 1024;
const roles = new Set(["system", "developer", "user", "assistant"]);
const quotaError = /usage[_ ]limit[_ ](?:reached|exceeded)|hit your usage limit|insufficient_quota|quota[_ ](?:exceeded|exhausted)|exceeded your current quota|out of credits|额度(?:已)?(?:用尽|用完|耗尽)/i;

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

function prepareRequest(body, tmpDir, args) {
  const turns = [];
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
      const imagePath = join(tmpDir, `img-${String(++imageCount).padStart(2, "0")}.${extension}`);
      writeFileSync(imagePath, Buffer.from(match[2], "base64"));
      args.push("-i", imagePath);
      text.push(`[Image ${imageCount}]`);
    }
    if (text.length) turns.push(`${message.role}:\n${text.join("\n")}`);
  }
  const format = body.response_format;
  const schema = format?.json_schema?.schema;
  if (format?.type === "json_schema" && schema && typeof schema === "object" && !Array.isArray(schema)) {
    const schemaPath = join(tmpDir, "schema.json");
    writeFileSync(schemaPath, JSON.stringify(schema));
    args.push("--output-schema", schemaPath);
  }
  return turns.join("\n\n");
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

/** An injected runCodex writes outputPath, honors signal, and returns { code, stderr } after it stops. */
export function createCodexOpenAiProxy({
  model = process.env.CODEX_PROXY_MODEL ?? "gpt-6-luna",
  reasoningEffort = process.env.CODEX_PROXY_REASONING_EFFORT ?? "high",
  maxConcurrency = process.env.CODEX_PROXY_MAX_CONCURRENCY ?? 2,
  timeoutMs = process.env.CODEX_PROXY_TIMEOUT_MS ?? 300000,
  codexBin = process.env.CODEX_BIN ?? "codex",
  runCodex = runCodexProcess,
} = {}) {
  const queue = createQueue(integer("max-concurrency", maxConcurrency, 1));
  const timeout = integer("timeout-ms", timeoutMs, 1, 2_147_483_647);
  const executable = /[/\\]/.test(codexBin) ? resolve(codexBin) : codexBin;
  const created = () => Math.floor(Date.now() / 1000);
  const models = { object: "list", data: [{ id: model, object: "model", created: created(), owned_by: "dev-codex-proxy" }] };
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
    if (request.method === "GET" && ["/v1/models", "/models"].includes(pathname)) {
      return sendJson(response, 200, models);
    }
    if (request.method !== "POST" || !["/v1/chat/completions", "/chat/completions"].includes(pathname)) {
      return sendJson(response, 404, { error: { message: "Endpoint not found", type: "invalid_request_error" } });
    }

    const controller = new AbortController();
    response.once("close", () => { if (!response.writableEnded) controller.abort(); });
    try {
      const body = await readRequest(request);
      const selectedModel = body.model ?? model;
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
      if (status === 429) {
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
    const selectedModel = body.model ?? model;
    return queue(signal, async () => {
      if (nextProbe && !probe) throw new ProxyError(429, "Luna quota paused");
      const tmpDir = mkdtempSync(join(tmpdir(), "codex-luna-proxy-"));
      let timer;
      try {
        const outputPath = join(tmpDir, "out.txt");
        const args = ["exec", "--dangerously-bypass-approvals-and-sandbox", "--ephemeral", "--skip-git-repo-check",
          "-C", tmpDir, "-m", selectedModel, "-c", `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`];
        const prompt = prepareRequest(body, tmpDir, args);
        args.push("-o", outputPath, "-");
        const deadline = new ProxyError(504, `Codex timed out after ${timeout} ms`);
        timer = setTimeout(() => controller.abort(deadline), timeout);
        const { code, stderr = "" } = await runCodex({ codexBin: executable, args, prompt, tmpDir, outputPath, signal });
        const detail = stderr.trim().slice(-1500);
        if (signal.reason === deadline && detail) deadline.message += `: ${detail}`;
        signal.throwIfAborted();
        if (code !== 0 && selectedModel === model && quotaError.test(detail)) {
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
  const flags = ["host", "port", "model", "reasoning-effort", "max-concurrency", "timeout-ms", "codex-bin"];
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
