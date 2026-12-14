import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { root } from '../dsh-profile/config.js';
import { createEduHarness } from '../dsh-profile/harness.js';
import { createRuntimeAdapter } from '../dsh-adapter/runtime-adapter.js';
import { createTutorServer } from './server.js';

for (const file of [join(root, '.env'), resolve(root, '../../ai-tutor/.env')]) {
  if (existsSync(file)) process.loadEnvFile(file);
}

const harness = await createEduHarness();
const runtime = createRuntimeAdapter(harness);
const server = createTutorServer(runtime);
server.listen(harness.config.port, harness.config.host, () => {
  console.log(`DSH Tutor 已启动：http://${harness.config.host}:${harness.config.port} | 模型：${harness.config.llm.model} | MCP：${harness.config.companionMcpUrl}`);
});

function shutdown() {
  server.close(() => runtime.dispose());
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
