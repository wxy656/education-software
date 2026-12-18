import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { constants } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const serverFile = path.join(repoRoot, 'ai-tutor/dist/mvp/server.js');
const dshRoot = path.join(repoRoot, 'apps/dsh-tutor');
const dshFile = path.join(dshRoot, 'dist/src/index.js');
const dshPort = process.env.DSH_TUTOR_PORT || process.env.DSH_PORT || '3100';
const startDsh = process.env.START_DSH !== '0';
const v6Runtime = path.join(repoRoot, 'runtime-data/english-v6');
const legacyRuntime = existsSync(path.join(v6Runtime, 'knowledge-graph.sqlite'))
  ? v6Runtime : path.join(repoRoot, 'runtime-data/m2-unit7-unit8');
const contentRoot = process.env.CONTENT_ROOT || '/data/edu-content';
const userDataDir = process.env.USER_DATA_DIR || path.join(contentRoot, 'user-data');
const globalGraph = path.join(contentRoot, 'global/knowledge-graph.sqlite');
const packaged = existsSync(globalGraph);
const runtime = packaged ? userDataDir : legacyRuntime;
const graphDbPath = packaged ? globalGraph : path.join(runtime, 'knowledge-graph.sqlite');
const preparedDir = path.resolve(repoRoot, '../_local-data/english-prepared');
const env = {
  LEARNER_DB_PATH: path.join(runtime, 'learner.sqlite'),
  PIPELINE_CONFIG_PATH: path.join(runtime, 'pipeline-config.json'),
  ...(existsSync(preparedDir) && { PREPARED_ENGLISH_DIR: preparedDir }),
  ...(existsSync(graphDbPath) && { KNOWLEDGE_GRAPH_DB_PATH: graphDbPath }),
  PRACTICE_BANKS_DIR: path.join(runtime, 'practice-banks'),
  PAPER_TASKS_FILE: path.join(runtime, 'paper-tasks.json'),
  REVIEW_MEDIA_DIR: path.join(runtime, 'review-media'),
  TUTOR_PROFILE_FILE: path.join(repoRoot, 'ai-tutor/profiles/tutors/english-early-native.v1.json'),
  ...(packaged && { CONTENT_ROOT: contentRoot, LOCAL_MEDIA_ROOT: contentRoot }),
  PORT: '4173',
  HOST: '127.0.0.1',
  ...(startDsh && { DSH_TUTOR_URL: `http://127.0.0.1:${dshPort}` }),
  ...process.env,
};

function build(script, cwd = repoRoot) {
  const result = spawnSync('npm', ['run', script], {
    cwd, env, stdio: 'inherit', shell: process.platform === 'win32',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (!existsSync(serverFile)) {
  build('build:packages');
  build('build:tutor');
}

const children = [];
if (startDsh) {
  if (!existsSync(dshFile)) build('build', dshRoot);
  if (!existsSync(path.join(repoRoot, 'practice-app/dist/index.html'))) build('build:practice');
  const dshEnv = {
    COMPANION_MCP_URL: `http://127.0.0.1:${env.PORT}/api/companion/mcp`,
    PLANNER_MCP_URL: `http://127.0.0.1:${env.PORT}/api/planner/mcp`,
    ...process.env,
    DSH_TUTOR_PORT: dshPort,
  };
  children.push(spawn(process.execPath, [dshFile], { cwd: dshRoot, env: dshEnv, stdio: 'inherit' }));
}
children.push(spawn(process.execPath, [serverFile], { cwd: repoRoot, env, stdio: 'inherit' }));

function stop(signal) {
  for (const child of children) {
    if (!child.killed) child.kill(signal);
  }
}

process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
for (const child of children) {
  child.on('error', error => {
    console.error(error.message);
    process.exitCode ??= 1;
    stop('SIGTERM');
  });
  child.on('exit', (code, signal) => {
    process.exitCode ??= code ?? (128 + constants.signals[signal]);
    stop('SIGTERM');
  });
}
