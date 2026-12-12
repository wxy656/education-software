import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const serverFile = path.join(repoRoot, 'ai-tutor/dist/mvp/server.js');
const v6Runtime = path.join(repoRoot, 'runtime-data/english-v6');
const runtime = existsSync(path.join(v6Runtime, 'knowledge-graph.sqlite'))
  ? v6Runtime : path.join(repoRoot, 'runtime-data/m2-unit7-unit8');
const graphDbPath = path.join(runtime, 'knowledge-graph.sqlite');
const localMedia = '/data/英语资料';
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
  ...(existsSync(localMedia) && { LOCAL_MEDIA_ROOT: localMedia }),
  PORT: '4173',
  HOST: '127.0.0.1',
  ...process.env,
};

if (!existsSync(serverFile)) {
  for (const script of ['build:packages', 'build:tutor']) {
    const result = spawnSync('npm', ['run', script], {
      cwd: repoRoot, env, stdio: 'inherit', shell: process.platform === 'win32',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}

const server = spawn(process.execPath, [serverFile], { cwd: repoRoot, env, stdio: 'inherit' });
process.on('SIGINT', () => server.kill('SIGINT'));
process.on('SIGTERM', () => server.kill('SIGTERM'));
server.on('error', error => {
  console.error(error.message);
  process.exitCode = 1;
});
server.on('exit', (code, signal) => {
  process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 143);
});
