import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { resolve } from "node:path";
import { createStudioServer } from "./api.js";
import { readConfig } from "./config.js";
import { scanAndPlanSeries } from "../src/intake/intake-planner.js";
import { resolveOpenAiConfig } from "../src/v6/semantic-config.js";
import { resolveLayer0Asr, runLayer0Task } from "../src/pipeline/layer0-runner.js";

const pipelineRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(pipelineRoot, "..");
for (const dir of ["content-pipeline", "ai-tutor"]) {
  const path = resolve(repoRoot, dir, ".env");
  if (existsSync(path)) process.loadEnvFile(path);
}
const env = process.env;
const sharedEnv = resolve(repoRoot, "../_local-data/ai-tutor.env");
if (existsSync(sharedEnv)) {
  const values = parseEnv(readFileSync(sharedEnv, "utf8"));
  for (const key of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_MODEL", "DOUBAO_ASR_API_KEY",
    "DOUBAO_ASR_WS_URL", "DOUBAO_ASR_MODEL", "DOUBAO_TTS_API_KEY"]) {
    if (values[key]) env[key] ??= values[key];
  }
}
const host = env.PIPELINE_HOST || "127.0.0.1";
const port = Number(env.PIPELINE_PORT || 4280);
const roots = {
  preparedDir: resolve(env.PIPELINE_PREPARED_DIR || env.PREPARED_ENGLISH_DIR || resolve(pipelineRoot, "../../_local-data/english-prepared")),
  mediaRoot: resolve(env.MEDIA_ROOT || "/data/英语资料"),
  contentRoot: resolve(env.EDU_CONTENT_ROOT || "/data/edu-content"),
  runtimeDir: resolve(env.PIPELINE_RUNTIME_DIR || resolve(repoRoot, "runtime-data/english-v6")),
};
const shared = resolve(roots.contentRoot, "user-data/pipeline-config.json");
const configPath = env.PIPELINE_CONFIG_PATH ? resolve(env.PIPELINE_CONFIG_PATH)
  : existsSync(shared) ? shared : resolve(roots.runtimeDir, "pipeline-config.json");
const automatic = process.argv[2] === "--auto"
  ? (await import("./auto.js")).createSupervisor(process.argv.slice(3), roots.preparedDir, configPath)
  : undefined;
const server = createStudioServer({
  ...roots, configPath, automatic,
  async intakeTaskRunner(input) {
    const config = readConfig(configPath);
    const llmConfig = config.llm.apiKey || env[config.llm.apiKeyEnv]
      ? resolveOpenAiConfig({ ...config, semanticMode: "llm" }) : undefined;
    await runLayer0Task({ ...roots, ...input, runtimeDir: resolve(roots.runtimeDir, "studio", input.plan.seriesKey),
      llmConfig, asrConfig: resolveLayer0Asr(configPath), concurrency: config.concurrency });
  },
  async intakePlanner(input) {
    const llmConfig = resolveOpenAiConfig({ ...readConfig(configPath), semanticMode: "llm" });
    return (await scanAndPlanSeries({ ...roots, ...input, llmConfig })).plan;
  },
});
server.once("error", async (error: NodeJS.ErrnoException) => {
  if (error.code !== "EADDRINUSE") throw error;
  const url = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  const health = await fetch(url + "/api/studio/health", { signal: AbortSignal.timeout(2000), redirect: "error" })
    .then(response => response.ok ? response.json() : null).catch(() => null);
  if (health?.ok && Object.entries(roots).every(([key, path]) => health[key] === path)) {
    if (automatic || health.automatic) {
      console.error("端口已被占用，未启动新工作台或切换运维模式。");
      process.exitCode = 1;
      return;
    }
    console.log(`内容生产工作台已在运行，请直接打开 ${url}`);
    return;
  }
  console.error(`无法启动工作台，${host}:${port} 已被占用。请检查占用进程或设置 PIPELINE_PORT。`);
  process.exitCode = 1;
});
server.listen(port, host, () => {
  const address = server.address();
  console.log(`内容生产工作台 http://${host}:${typeof address === "object" && address?.port}`);
  automatic?.start();
});
server.once("close", () => automatic?.stop());
