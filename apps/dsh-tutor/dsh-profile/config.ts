import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const parent = resolve(import.meta.dirname, '..');
export const root = existsSync(join(parent, 'package.json')) ? parent : resolve(parent, '..');

export function loadDshTutorConfig(env = process.env) {
  const dataDir = resolve(env.DSH_DATA_DIR ?? join(root, 'data'));
  return {
    port: Number(env.DSH_TUTOR_PORT ?? env.DSH_PORT ?? 3100),
    host: '127.0.0.1' as const,
    dataDir,
    sessionsDir: join(dataDir, 'sessions'),
    storageDir: join(dataDir, 'storage'),
    sqlitePath: env.DSH_SQLITE_PATH ?? join(dataDir, 'session-query.sqlite'),
    attachmentsDir: join(dataDir, 'attachments'),
    credentialsPath: join(dataDir, 'credentials.json'),
    skillsDir: join(root, 'skills'),
    overrideSkillsDir: env.EDU_SKILLS_DIR,
    companionMcpUrl: env.COMPANION_MCP_URL ?? 'http://127.0.0.1:3000/api/companion/mcp',
    plannerMcpUrl: env.PLANNER_MCP_URL ?? 'http://127.0.0.1:3000/api/planner/mcp',
    llm: {
      baseUrl: env.LLM_BASE_URL ?? env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
      apiKeyEnv: env.LLM_API_KEY_ENV ?? (env.LLM_API_KEY ? 'LLM_API_KEY' : 'OPENAI_API_KEY'),
      model: env.LLM_MODEL ?? env.OPENAI_MODEL ?? 'gpt-4o-mini',
      contextWindow: Number(env.LLM_CONTEXT_WINDOW ?? 128000),
      maxTokens: Number(env.LLM_MAX_TOKENS ?? 4096),
    },
  };
}

export type DshTutorConfig = ReturnType<typeof loadDshTutorConfig>;
