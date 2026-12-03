import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  explainWrongPracticeQuestion, type PracticeExplanationInput,
} from '@education-software/ai-core/practice-explainer';
import { parseSpokenOptionSelection } from '@education-software/learner-engine/voice-options';

const input: PracticeExplanationInput = {
  question: {
    id: 'synthetic', displayNumber: '1', revision: 1, type: 'single',
    stem: '哪个数比三大一？',
    options: ['二', '三', '四', '五'].map((text, i) => ({
      id: `option-${i + 1}`, label: 'ABCD'[i]!, text,
    })),
    correctOptionIds: ['option-3'],
    explanation: '从三往后数一个就是四。',
  },
  selectedOptionIds: ['option-2'],
  correctOptionIds: ['option-3'],
};

test('spoken options resolve labels, IDs, grouped letters and positions', () => {
  const cases: [string, string[]][] = [
    ['选B', ['option-2']],
    ['A', ['option-1']],
    ['我选B', ['option-2']],
    ['A和C', ['option-1', 'option-3']],
    ['这道题选 A 和 C。', ['option-1', 'option-3']],
    ['AC', ['option-1', 'option-3']],
    ['选c、d', ['option-3', 'option-4']],
    ['我觉得是，第二个！', ['option-2']],
    ['第一和第三个', ['option-1', 'option-3']],
    ['选1', ['option-1']],
    ['选２和4', ['option-2', 'option-4']],
    ['最后一个', ['option-4']],
    ['选 OPTION-2', ['option-2']],
    ['选第99个和第一个', ['option-1']],
    ['选A和A', ['option-1']],
  ];
  for (const [rawText, optionIds] of cases) {
    assert.deepEqual(parseSpokenOptionSelection(rawText, input.question.options,
      optionIds.length > 1 ? 'multiple' : 'single'), { kind: 'select', optionIds, rawText });
  }
});

test('spoken commands require a clear intent and doubtful selections do not guess', () => {
  const cases = {
    submit: ['提交', '确认', '确定', '好了', '嗯，提交答案！'],
    clear: ['重选', '清空', '取消'],
    ambiguous: ['选A还是B', '选A还是选B', 'A和C', '选A和没听清'],
    unknown: ['', '嗯……', '今天真开心', 'hello B', '先不要确认', '提交 A', '选第99个', '选0', '选20和30'],
  } as const;
  for (const [kind, samples] of Object.entries(cases)) {
    for (const sample of samples) {
      const result = parseSpokenOptionSelection(sample, input.question.options, 'single');
      assert.equal(result.kind, kind, sample);
      assert.equal(result.rawText, sample);
      if (result.kind === 'ambiguous') assert.ok(result.reason);
    }
  }
  assert.equal(parseSpokenOptionSelection('A或者C', input.question.options, 'multiple').kind, 'ambiguous');
});

async function listen(server: Server) {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  return (server.address() as { port: number }).port;
}

async function mockOrigin(context: TestContext, server: Server) {
  const port = await listen(server);
  context.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${port}`;
}

async function readJson(req: IncomingMessage) {
  const buffers: Buffer[] = [];
  for await (const chunk of req) buffers.push(chunk);
  return JSON.parse(Buffer.concat(buffers).toString('utf8'));
}

const reply = '从三往后数一步就是四，记住“大一”就向后数一步。';

test('direct compatible API receives grounded tutoring context and honors cancellation', { timeout: 5000 }, async context => {
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/cancel/chat/completions') return;
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: await readJson(req) });
    res.end(JSON.stringify({ choices: [{ message: { content: ` ${reply} ` } }] }));
  });
  const origin = await mockOrigin(context, server);
  const config = { mode: 'direct', baseUrl: origin + '/v1/', apiKey: 'synthetic-key', model: 'tutor-test' } as const;
  assert.deepEqual(await explainWrongPracticeQuestion(input, config), { mode: 'live', explanation: reply });
  const [{ method, url, auth, body }] = requests as [{
    method: string; url: string; auth: string; body: { model: string; messages: { role: string; content: string }[] };
  }];
  assert.deepEqual([method, url, auth, body.model], ['POST', '/v1/chat/completions', 'Bearer synthetic-key', 'tutor-test']);
  assert.match(body.messages[0]!.content, /120到180字.*口语|口语.*120到180字/);
  const prompt = body.messages.find(message => message.role === 'user')!.content;
  assert.ok(prompt.includes(input.question.stem));
  assert.match(prompt, /所选答案：B、三/);
  assert.match(prompt, /正确答案：C、四/);
  assert.ok(prompt.includes(input.question.explanation!));

  const controller = new AbortController();
  const arrived = once(server, 'request');
  const pending = explainWrongPracticeQuestion(input, { ...config, baseUrl: origin + '/cancel', signal: controller.signal });
  const aborted = assert.rejects(pending, { name: 'AbortError' });
  const [, response] = await arrived;
  const closed = once(response, 'close');
  controller.abort();
  await Promise.all([aborted, closed]);
});

test('proxy posts just the practice input and preserves the server mode', async context => {
  const requests: unknown[] = [];
  const origin = await mockOrigin(context, createServer(async (req, res) => {
    requests.push({ url: req.url, method: req.method, auth: req.headers.authorization, body: await readJson(req) });
    res.end(JSON.stringify({ mode: 'demo', explanation: '演示模式。' }));
  }));
  const endpoint = origin + '/api/practice/explain';
  assert.deepEqual(await explainWrongPracticeQuestion(input, { mode: 'proxy', endpoint }), {
    mode: 'demo', explanation: '演示模式。',
  });
  assert.deepEqual(requests, [{ url: '/api/practice/explain', method: 'POST', auth: undefined, body: input }]);
});

async function startTutor(context: TestContext, provider?: string) {
  const directory = await mkdtemp(path.join(tmpdir(), 'tutor-practice-ai-'));
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const child = spawn(process.execPath, ['dist/mvp/server.js'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PORT: String(port), OPENAI_API_KEY: provider ? 'synthetic-key' : '',
      OPENAI_BASE_URL: provider ?? '', OPENAI_MODEL: 'tutor-test',
      DOUBAO_ASR_API_KEY: '', DOUBAO_REALTIME_API_KEY: '',
      COURSE_INDEX_FILE: path.join(directory, 'empty-index.json'),
      COURSE_LIBRARY_ROOT: directory, COURSE_LIBRARY_OUTPUT: path.join(directory, 'output'),
      COURSE_LIBRARY_DB: path.join(directory, 'library.sqlite'), LEARNER_DB_PATH: path.join(directory, 'learner.sqlite'),
    },
  });
  const closed = once(child, 'close');
  context.after(async () => {
    child.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  while (!logs.includes(origin) && child.exitCode === null && Date.now() < deadline) await delay(50);
  assert.ok(logs.includes(origin), `Timed out waiting for ${origin}; logs:\n${logs}`);
  return origin + '/api/practice/explain';
}

test('compiled tutor provides honest demo explanations and validates the HTTP request', { timeout: 45_000 }, async context => {
  const endpoint = await startTutor(context);
  const origin = 'http://127.0.0.1:5173';
  const post = (body: unknown) => fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify(body), signal: AbortSignal.timeout(3000),
  });
  const preflight = await fetch(endpoint, {
    method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST');

  const demo = await post(input);
  assert.equal(demo.status, 200);
  assert.equal(demo.headers.get('access-control-allow-origin'), origin);
  assert.deepEqual(await demo.json(), {
    mode: 'demo', explanation: `当前为演示模式。配置 OPENAI_API_KEY 后可使用 AI 讲解。题库解析：${input.question.explanation}`,
  });
  const noAnchor = await post({ ...input, question: { ...input.question, explanation: undefined } });
  assert.match((await noAnchor.json()).explanation, /本题暂无题库解析/);
  for (const bad of [
    {}, { ...input, question: { ...input.question, stem: '' } },
    { ...input, question: { ...input.question, options: [null] } },
    { ...input, selectedOptionIds: 'option-2' }, { ...input, correctOptionIds: [1] },
  ]) assert.equal((await post(bad)).status, 400);
});

test('compiled tutor forwards configured explanations to an OpenAI-compatible provider', { timeout: 45_000 }, async context => {
  const requests: unknown[] = [];
  const origin = await mockOrigin(context, createServer(async (req, res) => {
    requests.push([req.url, req.headers.authorization, (await readJson(req)).model]);
    res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
  }));
  const endpoint = await startTutor(context, origin + '/v1');
  assert.deepEqual(await explainWrongPracticeQuestion(input, { mode: 'proxy', endpoint }), { mode: 'live', explanation: reply });
  assert.deepEqual(requests, [['/v1/chat/completions', 'Bearer synthetic-key', 'tutor-test']]);
});
