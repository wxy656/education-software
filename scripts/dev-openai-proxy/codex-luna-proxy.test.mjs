import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { startCodexOpenAiProxy } from "./codex-luna-proxy.mjs";

async function listen(t, options) {
  const server = startCodexOpenAiProxy({ host: "127.0.0.1", port: 0, ...options });
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  return { base: `http://127.0.0.1:${server.address().port}`, server };
}

const messages = [{ role: "user", content: "Hello" }];

function complete(base, body, { path = "/v1/chat/completions", signal } = {}) {
  return fetch(base + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
}

test("lists the configured model on both model endpoints", async (t) => {
  const { base } = await listen(t, { model: "gpt-6-luna" });
  for (const path of ["/v1/models", "/models"]) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    const { object, data } = await response.json();
    assert.equal(object, "list");
    assert.equal(data.length, 1);
    const [{ created, ...model }] = data;
    assert.ok(Number.isInteger(created) && created > 0);
    assert.deepEqual(model, { id: "gpt-6-luna", object: "model", owned_by: "dev-codex-proxy" });
  }
});

test("passes decoded PNG and schema files to Codex and removes the request directory", async (t) => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC", "base64");
  const schema = {
    type: "object", properties: { color: { type: "string" } }, required: ["color"], additionalProperties: false,
  };
  const answer = { color: "white" };
  let requestDirectory;
  const { base } = await listen(t, {
    model: "gpt-6-luna", reasoningEffort: "high", codexBin: "codex",
    runCodex({ codexBin, args, prompt, tmpDir, outputPath }) {
      requestDirectory = tmpDir;
      const imagePath = join(tmpDir, "img-01.png");
      const schemaPath = join(tmpDir, "schema.json");
      assert.equal(codexBin, "codex");
      assert.equal(outputPath, join(tmpDir, "out.txt"));
      assert.deepEqual(args, [
        "exec", "--dangerously-bypass-approvals-and-sandbox", "--ephemeral", "--skip-git-repo-check",
        "-C", tmpDir, "-m", "gpt-6-luna", "-c", 'model_reasoning_effort="high"',
        "-i", imagePath, "--output-schema", schemaPath, "-o", outputPath, "-",
      ]);
      assert.deepEqual(readFileSync(imagePath), png);
      assert.deepEqual(JSON.parse(readFileSync(schemaPath, "utf8")), schema);
      assert.equal(prompt, "system:\nAnswer briefly.\n\ndeveloper:\nUse the schema.\n\nassistant:\nReady.\n\nuser:\nWhat color is this?\n[Image 1]\nUse one word.");
      writeFileSync(outputPath, JSON.stringify(answer));
      return { code: 0 };
    },
  });

  const response = await complete(base, {
    messages: [
      { role: "system", content: "Answer briefly." },
      { role: "developer", content: [{ type: "text", text: "Use the schema." }] },
      { role: "assistant", content: "Ready." },
      { role: "user", content: [
        { type: "text", text: "What color is this?" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } },
        { type: "text", text: "Use one word." },
      ] },
    ],
    response_format: { type: "json_schema", json_schema: { name: "color", schema } },
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.match(result.id, /^chatcmpl-/);
  assert.equal(result.object, "chat.completion");
  assert.ok(Number.isInteger(result.created));
  assert.equal(result.model, "gpt-6-luna");
  assert.deepEqual(result.choices, [{
    index: 0, message: { role: "assistant", content: JSON.stringify(answer) }, finish_reason: "stop",
  }]);
  assert.equal(existsSync(requestDirectory), false);
});

test("returns a 502 with Codex stderr and cleans up after failure", async (t) => {
  let requestDirectory;
  const { base } = await listen(t, { runCodex({ tmpDir }) {
    requestDirectory = tmpDir;
    return { code: 1, stderr: "  Codex authentication failed\n" };
  } });
  const response = await complete(base, { messages }, { path: "/chat/completions" });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: { message: "Codex authentication failed", type: "proxy_error" } });
  assert.equal(existsSync(requestDirectory), false);
});

test("rejects malformed JSON and missing messages with a 400", async (t) => {
  const { base } = await listen(t, { runCodex: () => assert.fail("Invalid requests must not run Codex") });
  for (const [body, message] of [["{", "Invalid JSON request body"], ["{}", "messages must be a non-empty array"]]) {
    const response = await fetch(`${base}/v1/chat/completions`, { method: "POST", body });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: { message, type: "invalid_request_error" } });
  }
});

test("aborts a timed-out runner and returns a 504", async (t) => {
  let requestDirectory;
  const { base } = await listen(t, { timeoutMs: 25, async runCodex({ signal, tmpDir }) {
    requestDirectory = tmpDir;
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    return { code: null, stderr: "Waiting for Codex" };
  } });
  const response = await complete(base, { messages });
  assert.equal(response.status, 504);
  assert.deepEqual(await response.json(), {
    error: { message: "Codex timed out after 25 ms: Waiting for Codex", type: "proxy_error" },
  });
  assert.equal(existsSync(requestDirectory), false);
});

test("queues requests and releases the running slot when its client disconnects", { timeout: 3000 }, async (t) => {
  const firstStarted = Promise.withResolvers();
  const controller = new AbortController();
  t.after(() => controller.abort());
  let firstDirectory;
  let calls = 0;
  const { base, server } = await listen(t, { maxConcurrency: 1, async runCodex({ signal, tmpDir, outputPath }) {
    if (++calls === 1) {
      firstDirectory = tmpDir;
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve({ code: null }), { once: true });
        firstStarted.resolve();
      });
    }
    assert.equal(existsSync(firstDirectory), false);
    writeFileSync(outputPath, "Second request completed");
    return { code: 0 };
  } });

  const first = complete(base, { messages }, { signal: controller.signal });
  const firstAborted = assert.rejects(first, { name: "AbortError" });
  await firstStarted.promise;
  const received = new Promise((resolve) => server.once("request", (request) => request.once("end", resolve)));
  const second = complete(base, { model: "custom-model", messages });
  await received;
  assert.equal(calls, 1);
  controller.abort();
  await firstAborted;
  const response = await second;
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.model, "custom-model");
  assert.equal(result.choices[0].message.content, "Second request completed");
  assert.equal(calls, 2);
});

test("agy backend lists helium and neon models, passes schema and image view_file prompt, and routes requested model", async (t) => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC", "base64");
  const schema = {
    type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false,
  };
  const seen = [];
  const { base } = await listen(t, {
    backend: "agy", agyBin: "agy",
    runAgy({ agyBin, args, prompt, tmpDir }) {
      seen.push({ agyBin, args, prompt, imgExists: existsSync(join(tmpDir, "img-01.png")) });
      const label = args.includes("gemini-4-neon-high") ? "neon" : "helium";
      return { code: 0, stdout: JSON.stringify({ event: "result", result: { status: "SUCCESS", structured_output: { label } } }) + "\n" };
    },
  });

  const modelsRes = await fetch(base + "/v1/models");
  assert.equal(modelsRes.status, 200);
  const { data } = await modelsRes.json();
  assert.deepEqual(data.map((m) => m.id), ["gemini-helium-high", "gemini-4-neon-high"]);

  const r1 = await complete(base, {
    messages: [{ role: "user", content: [
      { type: "text", text: "Describe" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } },
    ] }],
    response_format: { type: "json_schema", json_schema: { name: "label", schema } },
  });
  assert.equal(r1.status, 200);
  assert.equal((await r1.json()).choices[0].message.content, '{"label":"helium"}');
  assert.equal(seen[0].imgExists, true);
  assert.match(seen[0].prompt, /view_file: img-01\.png/);
  assert.ok(seen[0].args.includes("--json-schema"));
  assert.ok(seen[0].args.includes("gemini-helium-high"));

  const r2 = await complete(base, { model: "gemini-4-neon-high", messages });
  assert.equal(r2.status, 200);
  assert.equal((await r2.json()).choices[0].message.content, '{"label":"neon"}');
  assert.ok(seen[1].args.includes("gemini-4-neon-high"));
});

test("hot-reloadable config routes text, vision, and model aliases to openai upstreams without code edits", async (t) => {
  const { mkdtempSync, rmSync, writeFileSync, utimesSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "proxy-cfg-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, "routes.json");
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC";
  writeFileSync(configPath, JSON.stringify({
    default: { backend: "openai", baseUrl: "https://text.example/v1", apiKey: "k-text", model: "deepseek-flash" },
    vision: { backend: "openai", url: "https://vision.example/llm-api/v1/chat/completions", apiKey: "k-vis", model: "DeepSeek-V4.1-Flash", reasoningEffort: "high" },
  }));
  const calls = [];
  const { base } = await listen(t, {
    config: configPath,
    async fetchImpl(url, init) {
      const payload = JSON.parse(init.body);
      calls.push({ url, auth: init.headers.Authorization, model: payload.model, effort: payload.reasoning_effort });
      return new Response(JSON.stringify({ choices: [{ message: { content: `${payload.model}:${payload.reasoning_effort}` } }] }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    },
  });

  const m = await (await fetch(base + "/v1/models")).json();
  assert.deepEqual(m.data.map((x) => x.id), ["deepseek-flash", "DeepSeek-V4.1-Flash"]);

  const textRes = await complete(base, { model: "deepseek-flash", reasoning_effort: "low", messages });
  assert.equal(textRes.status, 200);
  assert.equal((await textRes.json()).choices[0].message.content, "deepseek-flash:low");
  assert.equal(calls[0].url, "https://text.example/v1/chat/completions");
  assert.equal(calls[0].auth, "Bearer k-text");

  const graphRes = await complete(base, { model: "deepseek-flash", reasoning_effort: "high", messages });
  assert.equal((await graphRes.json()).choices[0].message.content, "deepseek-flash:high");

  const visRes = await complete(base, {
    model: "deepseek-flash", reasoning_effort: "low",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: png } }] }],
  });
  assert.equal(visRes.status, 200);
  assert.equal((await visRes.json()).choices[0].message.content, "DeepSeek-V4.1-Flash:high");
  assert.equal(calls[2].url, "https://vision.example/llm-api/v1/chat/completions");
  assert.equal(calls[2].auth, "Bearer k-vis");

  // Hot-reload config without restarting server
  writeFileSync(configPath, JSON.stringify({
    default: { backend: "openai", baseUrl: "https://text2.example/v1", apiKey: "k2", model: "new-model", reasoningEffort: "medium" },
  }));
  const future = new Date(Date.now() + 5000);
  utimesSync(configPath, future, future);
  const hotRes = await complete(base, { model: "deepseek-flash", reasoning_effort: "low", messages });
  assert.equal((await hotRes.json()).choices[0].message.content, "new-model:medium");
  assert.equal(calls[3].url, "https://text2.example/v1/chat/completions");
});

test("openai upstream defaults to stream:true, strips vLLM-incompatible pattern:\\\\S, and reassembles SSE delta chunks", async (t) => {
  let seenPayload;
  const { base } = await listen(t, {
    routes: { default: { backend: "openai", url: "https://sse.example/v1/chat/completions", apiKey: "k", model: "DeepSeek-V4.1-Flash", reasoningEffort: "high" } },
    async fetchImpl(_url, init) {
      seenPayload = JSON.parse(init.body);
      const sse = [
        'data: {"choices":[{"delta":{"reasoning":"thinking..."}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"{\\"ok\\":"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"true}"}}]}\n\n',
        'data: [DONE]\n\n',
      ].join("");
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
    },
  });
  const res = await complete(base, {
    model: "DeepSeek-V4.1-Flash", messages,
    response_format: { type: "json_schema", json_schema: { name: "t", strict: true, schema: {
      type: "object",
      properties: {
        word: { type: "string", minLength: 1, pattern: "\\S" },
        code: { type: "string", pattern: "^[A-Z]+$" },
      },
      required: ["word", "code"], additionalProperties: false,
    } } },
  });
  assert.equal(res.status, 200);
  assert.equal(seenPayload.stream, true);
  assert.deepEqual(seenPayload.response_format.json_schema.schema.properties.word, { type: "string", minLength: 1 });
  assert.deepEqual(seenPayload.response_format.json_schema.schema.properties.code, { type: "string", pattern: "^[A-Z]+$" });
  assert.equal((await res.json()).choices[0].message.content, '{"ok":true}');
});

test("openai upstream retries transient 503 errors with backoff before succeeding", async (t) => {
  let attempts = 0;
  const { base } = await listen(t, {
    routes: { default: { backend: "openai", url: "https://retry.example/v1/chat/completions", apiKey: "k", model: "m" } },
    retryDelaysMs: [10, 10, 10],
    async fetchImpl() {
      if (++attempts < 3) return new Response("upstream connect error", { status: 503 });
      return new Response(JSON.stringify({ choices: [{ message: { content: "recovered" } }] }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    },
  });
  const res = await complete(base, { model: "m", messages });
  assert.equal(res.status, 200);
  assert.equal(attempts, 3);
  assert.equal((await res.json()).choices[0].message.content, "recovered");
});

test("responses backend translates chat+image+schema, counts reasoning tokens, and stops each lane at token cap", async (t) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "proxy-lanes-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const usageFile = join(dir, "usage.json");
  const seen = [];
  const { base } = await listen(t, {
    maxConcurrency: 2,
    routes: {
      usageFile,
      default: {
        backend: "responses",
        url: "https://ark.example/api/v3/responses",
        apiKey: "ark-test",
        maxTokensPerLane: 100,
        lanes: [
          { id: "m-text", model: "m-text" },
          { id: "m-vision", model: "m-vision", vision: true },
        ],
      },
    },
    async fetchImpl(url, init) {
      const payload = JSON.parse(init.body);
      seen.push({ url, auth: init.headers.Authorization, payload });
      const usage = payload.model === "m-text"
        ? { input_tokens: 40, output_tokens: 70, total_tokens: 110, output_tokens_details: { reasoning_tokens: 50 } }
        : { input_tokens: 20, output_tokens: 40, total_tokens: 60, output_tokens_details: { reasoning_tokens: 30 } };
      const sse = [
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: `{"m":"${payload.model}"}` })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage } })}\n\n`,
      ].join("");
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    },
  });

  // 1st text request -> m-text (110 >= 100, immediately stops m-text)
  const r1 = await complete(base, {
    messages,
    response_format: { type: "json_schema", json_schema: { name: "s", strict: true, schema: { type: "object", properties: { m: { type: "string", pattern: "\\S" } }, required: ["m"], additionalProperties: false } } },
  });
  assert.equal(r1.status, 200);
  assert.equal((await r1.json()).choices[0].message.content, '{"m":"m-text"}');
  assert.equal(seen[0].url, "https://ark.example/api/v3/responses");
  assert.equal(seen[0].payload.text.format.type, "json_schema");
  assert.equal(seen[0].payload.text.format.schema.properties.m.pattern, undefined);

  // 2nd request with image -> m-vision (60 < 100)
  const r2 = await complete(base, {
    messages: [{ role: "user", content: [{ type: "text", text: "see" }, { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } }] }],
  });
  assert.equal(r2.status, 200);
  assert.equal((await r2.json()).choices[0].message.content, '{"m":"m-vision"}');
  assert.deepEqual(seen[1].payload.input[0].content, [
    { type: "input_text", text: "see" },
    { type: "input_image", image_url: "data:image/jpeg;base64,AAAA" },
  ]);

  // 3rd text request -> only m-vision is still under cap (120 >= 100 -> stops m-vision)
  const r3 = await complete(base, { messages });
  assert.equal(r3.status, 200);
  assert.equal((await r3.json()).choices[0].message.content, '{"m":"m-vision"}');

  // 4th request -> both lanes reached cap -> 429 without calling upstream
  const r4 = await complete(base, { messages });
  assert.equal(r4.status, 429);
  assert.equal(seen.length, 3);

  const usageRes = await (await fetch(base + "/v1/usage")).json();
  assert.equal(usageRes.lanes["m-text"].totalTokens, 110);
  assert.equal(usageRes.lanes["m-text"].reasoningTokens, 50);
  assert.equal(usageRes.lanes["m-text"].stopped, true);
  assert.equal(usageRes.lanes["m-vision"].totalTokens, 120);
  assert.equal(usageRes.lanes["m-vision"].stopped, true);
  assert.equal(existsSync(usageFile), true);
});
