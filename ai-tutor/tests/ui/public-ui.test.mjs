import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const workspace = fileURLToPath(new URL('../../', import.meta.url));
const publicDir = join(workspace, 'mvp', 'public');
const checkFile = promisify(execFile);

const pages = {
  'index.html': ['player', 'playerEmpty', 'courseNavigation', 'assistantLauncher', 'assistantDialog', 'chat'],
  'live.html': ['video', 'chat', 'questionForm', 'voice', 'mute'],
  'library.html': ['tree', 'preview', 'video'],
};
const rawUiIcons = /[☰⚙🤖🎙⌨✕📷🖥⏹📸🔇🔊✅❌🎉👀]/u;

test('MVP serves public HTML pages and shared tokens.css', { timeout: 30_000 }, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'tutor-public-ui-'));
  let child;
  let exited;
  context.after(async () => {
    if (child) {
      child.kill();
      await exited;
      child.stdout.destroy();
      child.stderr.destroy();
    }
    await rm(directory, { recursive: true, force: true });
  });

  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise(resolve => reservation.close(resolve));

  child = spawn(process.execPath, ['--import', 'tsx', 'mvp/server.ts'], {
    cwd: workspace,
    env: {
      ...process.env,
      PORT: String(port),
      COURSE_INDEX_FILE: join(directory, 'no-index.json'),
      COURSE_LIBRARY_ROOT: join(directory, 'courses'),
      COURSE_LIBRARY_OUTPUT: join(directory, 'output'),
      COURSE_LIBRARY_DB: join(directory, 'library.sqlite'),
      LEARNER_DB_PATH: join(directory, 'learner.sqlite'),
      TUTOR_PROFILE_FILE: join(workspace, 'profiles', 'tutors', 'default.v1.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  exited = once(child, 'exit');
  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  await Promise.race([
    new Promise(resolve => {
      child.stdout.setEncoding('utf8').on('data', chunk => {
        stdout += chunk;
        if (stdout.includes('学习MVP已启动')) resolve();
      });
    }),
    exited.then(() => assert.fail(`MVP exited before startup.\n${stdout}\n${stderr}`)),
  ]);

  for (const [route, type] of [['/', 'text/html'], ['/live.html', 'text/html'], ['/library.html', 'text/html'], ['/tokens.css', 'text/css']]) {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200, route);
    assert.equal(response.headers.get('content-type'), `${type}; charset=utf-8`, route);
  }
});

for (const [page, coreIds] of Object.entries(pages)) {
  test(`${page} links tokens.css, uses inline SVG icons, and keeps core hooks`, async () => {
    const html = await readFile(join(publicDir, page), 'utf8');
    assert.ok(html.includes('href="/tokens.css"'), 'Missing /tokens.css link');
    assert.ok(html.includes('<svg '), 'Expected inline SVG icons');
    assert.doesNotMatch(html, rawUiIcons);
    for (const id of coreIds) assert.ok(html.includes(`id="${id}"`), `Missing #${id}`);
  });
}

test('every public JavaScript file passes node --check', async (context) => {
  const scripts = (await readdir(publicDir)).filter(file => file.endsWith('.js')).sort();
  for (const file of scripts) {
    await context.test(file, () => checkFile(process.execPath, ['--check', join(publicDir, file)]));
  }
});
