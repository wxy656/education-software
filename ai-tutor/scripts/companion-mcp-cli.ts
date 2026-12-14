import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const { values, positionals: [command, name, args] } = parseArgs({
  allowPositionals: true, options: { stdio: { type: 'boolean' }, url: { type: 'string' }, 'session-id': { type: 'string' }, token: { type: 'string' } },
});
const url = values.url ?? process.env.COMPANION_MCP_URL ?? 'http://127.0.0.1:3000/api/companion/mcp';
const sessionId = values['session-id'];
const token = values.token ?? process.env.COMPANION_MCP_TOKEN;

async function forward(body: string) {
  const response = await fetch(url, {
    method: 'POST', body, headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(sessionId && { 'Mcp-Session-Id': sessionId }) },
  });
  if (response.status !== 202) console.log(JSON.stringify(await response.json()));
}

if (values.stdio || !command) {
  for await (const line of createInterface({ input: process.stdin })) {
    if (line.trim()) await forward(line);
  }
} else if (command === 'tools' || (command === 'call' && name)) {
  await forward(JSON.stringify({ jsonrpc: '2.0', id: 1, method: command === 'tools' ? 'tools/list' : 'tools/call',
    params: command === 'call' ? { name, arguments: JSON.parse(args ?? '{}') } : {} }));
} else {
  throw new Error('Expected --stdio, tools or call <toolName> [jsonArgs]');
}
