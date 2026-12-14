import { createServer } from 'node:http';
import type { createRuntimeAdapter } from '../dsh-adapter/runtime-adapter.js';

export function createTutorServer(runtime: ReturnType<typeof createRuntimeAdapter>) {
  return createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url!, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const send = (body: unknown) => res.end(JSON.stringify(body));
    if (req.method === 'GET' && pathname === '/health') return send(runtime.getHealth());
    if (req.method === 'GET' && pathname === '/v1/skills') {
      return send({ skills: runtime.listSkills(Object.fromEntries(searchParams)) });
    }
    const cancel = /^\/v1\/runs\/([^/]+)\/cancel$/.exec(pathname);
    if (req.method === 'POST' && cancel) {
      let runId: string;
      try {
        runId = decodeURIComponent(cancel[1]);
      } catch {
        res.statusCode = 400;
        return send({ error: 'invalid_run_id' });
      }
      return send({ cancelled: runtime.cancelRun(runId) });
    }
    res.statusCode = 404;
    send({ error: 'not_found' });
  });
}
