import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createStudioServer } from "./api.js";

const pipelineRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(pipelineRoot, "..");
for (const dir of ["content-pipeline", "ai-tutor"]) {
  const path = resolve(repoRoot, dir, ".env");
  if (existsSync(path)) process.loadEnvFile(path);
}
const env = process.env;
const host = env.PIPELINE_HOST || "127.0.0.1";
const port = Number(env.PIPELINE_PORT || 4280);
const server = createStudioServer({
  preparedDir: resolve(env.PIPELINE_PREPARED_DIR || env.PREPARED_ENGLISH_DIR || resolve(pipelineRoot, "../../_local-data/english-prepared")),
  mediaRoot: resolve(env.MEDIA_ROOT || "/data/英语资料"),
  contentRoot: resolve(env.EDU_CONTENT_ROOT || "/data/edu-content"),
  runtimeDir: resolve(env.PIPELINE_RUNTIME_DIR || resolve(repoRoot, "runtime-data/english-v6")),
});
server.listen(port, host, () => {
  const address = server.address();
  console.log(`内容生产工作台 http://${host}:${typeof address === "object" && address?.port}`);
});
