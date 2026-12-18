import { existsSync } from "node:fs";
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
const host = env.PIPELINE_HOST || "127.0.0.1";
const port = Number(env.PIPELINE_PORT || 4280);
const roots = {
  preparedDir: resolve(env.PIPELINE_PREPARED_DIR || env.PREPARED_ENGLISH_DIR || resolve(pipelineRoot, "../../_local-data/english-prepared")),
  mediaRoot: resolve(env.MEDIA_ROOT || "/data/英语资料"),
  contentRoot: resolve(env.EDU_CONTENT_ROOT || "/data/edu-content"),
  runtimeDir: resolve(env.PIPELINE_RUNTIME_DIR || resolve(repoRoot, "runtime-data/english-v6")),
};
const shared = resolve(roots.contentRoot, "user-data/pipeline-config.json");
const configPath = existsSync(shared) ? shared : resolve(roots.runtimeDir, "pipeline-config.json");
const server = createStudioServer({
  ...roots, configPath,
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
server.listen(port, host, () => {
  const address = server.address();
  console.log(`内容生产工作台 http://${host}:${typeof address === "object" && address?.port}`);
});
