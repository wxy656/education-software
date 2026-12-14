import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';

export async function plannerServer(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'planner-'));
  const root = resolve(import.meta.dirname, '../../..');
  const child = spawn(process.execPath, ['dist/mvp/server.js'], { cwd: join(root, 'ai-tutor'), env: {
    ...process.env, PORT: '0', HOST: '127.0.0.1', HTTPS_CERT_FILE: '', HTTPS_KEY_FILE: '',
    DSH_TUTOR_URL: '', OPENAI_API_KEY: '', COURSE_LIBRARY_MODE: 'mock',
    LEARNER_DB_PATH: join(dir, 'learner.sqlite'), COURSE_LIBRARY_ROOT: dir,
    KNOWLEDGE_GRAPH_DB_PATH: join(root, 'runtime-data/english-v6/knowledge-graph.sqlite'),
    COURSE_INDEX_FILE: join(dir, 'index.json'), COURSE_LIBRARY_DB: join(dir, 'library.sqlite'),
    COURSE_LIBRARY_OUTPUT: join(dir, 'output'), PRACTICE_BANKS_DIR: join(dir, 'banks'),
  } });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
    await rm(dir, { recursive: true, force: true });
  });
  let logs = '';
  child.stderr.on('data', chunk => { logs += chunk; });
  for await (const line of createInterface({ input: child.stdout })) {
    const origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (!origin) continue;
    const get = async (path: string) => (await fetch(origin + '/api/' + path)).json();
    const post = (path: string, body: object, token?: string) => fetch(origin + '/api/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
      body: JSON.stringify(body),
    });
    const state = async () => ({
      active: await get('planner/delivery/active'), snapshot: await get('learner/snapshot'), policies: (await get('planner/policies')).policies,
    });
    return { origin, get, post, state };
  }
  throw new Error(logs);
}
