import type { Context } from '@deepseek-ai/cordis';
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { randomUUID } from 'node:crypto';

type Tool = { name: string; description: string; inputSchema: Record<string, unknown> };
type Block = { type: 'text'; text: string } | { type: 'image'; mimeType: ImageMediaType; data: string };
type Result = { content: Block[]; isError?: boolean };
type Args = Record<string, unknown>;

export class McpHttpError extends Error {
  constructor(readonly statusCode: number, readonly code: string, readonly missingScopes: string[] = []) {
    super(`MCP HTTP ${statusCode}: ${code}`);
  }
}

async function rpc<T>(url: string, token: string, method: string, params: Args, signal?: AbortSignal): Promise<T> {
  const id = method === 'notifications/initialized' ? undefined : randomUUID();
  const response = await fetch(url, {
    method: 'POST', signal, redirect: 'error',
    headers: {
      Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-03-26',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  if (!response.ok) {
    const body = await response.json();
    throw new McpHttpError(response.status, body.error, body.missingScopes);
  }
  if (!id) return undefined as T;
  const message = response.headers.get('content-type')?.startsWith('text/event-stream')
    ? await readEvent(response, id) : await response.json();
  if (message.error) throw new Error(message.error.message);
  return message.result;
}

async function readEvent(response: Response, id: string) {
  let pending = '';
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    const events = (pending + chunk).split(/\r?\n\r?\n/);
    pending = events.pop()!;
    for (const event of events) {
      const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
      if (!data) continue;
      const message = JSON.parse(data);
      if (message.id === id) return message;
    }
  }
  throw new Error('MCP stream ended before the response');
}

export async function mcpInitialize(url: string, token: string, signal?: AbortSignal) {
  const result = await rpc<{ protocolVersion: string }>(url, token, 'initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'dsh-tutor', version: '1.0.0' },
  }, signal);
  await rpc<void>(url, token, 'notifications/initialized', {}, signal);
  return result;
}

export async function mcpListTools(url: string, token: string, signal?: AbortSignal) {
  return (await rpc<{ tools: Tool[] }>(url, token, 'tools/list', {}, signal)).tools;
}

export function mcpCallTool(url: string, token: string, name: string, args: Args, signal?: AbortSignal, advisorPrompt?: string) {
  return rpc<Result>(url, token, 'tools/call', { name, arguments: args, _meta: advisorPrompt ? { advisorPrompt } : undefined }, signal);
}

export interface McpOptions {
  endpointUrl: string;
  advisorPrompt?: string;
  mcpToken: string;
  signal?: AbortSignal;
  onToolCall?: (name: string, args: Args) => void;
  onToolResult?: (name: string, result: Result) => void;
}

export async function bindMcpToolsToAgent(ctx: Context, options: McpOptions) {
  const { endpointUrl, mcpToken } = options;
  const tools = await mcpListTools(endpointUrl, mcpToken, options.signal);
  for (const { name, description, inputSchema } of tools) {
    if (name === 'ask_user_question') continue;
    const tool = defineTool({
      name, description, parameters: {},
      output: { schema: { type: 'array' }, render: (_, blocks) => blocks as unknown as ContentBlock[] },
      async execute(input, { signal }) {
        const args = { ...input };
        options.onToolCall?.(name, args);
        const result = await mcpCallTool(endpointUrl, mcpToken, name, args, signal, options.advisorPrompt);
        options.onToolResult?.(name, result);
        return Promise.all(result.content.map(async block => {
          if (block.type === 'text') return block;
          const attachment = await ctx.get('attachments')!.saveImage({
            mediaType: block.mimeType, data: Buffer.from(block.data, 'base64'),
          });
          return { type: 'image', attachment: { ...attachment } };
        }));
      },
    });
    ctx.tools.register({ ...tool, parameters: inputSchema });
  }
}
