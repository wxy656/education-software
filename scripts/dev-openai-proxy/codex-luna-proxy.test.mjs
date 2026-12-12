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
