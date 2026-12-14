import type { IncomingMessage, ServerResponse } from 'node:http';
import { asRecord } from '@education-software/contracts';
import type { CompanionControlPlane } from './companion-control-plane.js';
import { COMPANION_TOOL_POLICIES, type McpAuthorizer } from './mcp-authorizer.js';
import { applyCrossOriginHeaders, isText } from './knowledge-api.js';

const name = 'ai-tutor-companion';
const protocolVersion = '2025-03-26';

export async function handleCompanionMcpRequest(req: IncomingMessage, res: ServerResponse, url: URL,
  toolkit: CompanionControlPlane, authorizer: McpAuthorizer, jsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>,
  send: (res: ServerResponse, status: number, body: unknown) => void) {
  if (!applyCrossOriginHeaders(req, res, url, 'POST, OPTIONS', 'Content-Type, Authorization, Mcp-Session-Id')) return;
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return send(res, 405, { error: 'Method not allowed' });
  }
  const caller = authorizer.resolveBearer(req.headers.authorization);
  if (!caller) {
    res.setHeader('WWW-Authenticate', 'Bearer error="invalid_token"');
    return send(res, 401, { error: 'Unauthorized' });
  }
  let body;
  try {
    body = await jsonBody(req);
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode !== 400) throw error;
    return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
  }
  const { id, method } = body;
  const validId = typeof id === 'string' || typeof id === 'number';
  const envelope = { jsonrpc: '2.0', id: validId ? id : null };
  const fail = (code: number, message: string) => send(res, 200, { ...envelope, error: { code, message } });
  const reply = (result: object) => send(res, 200, { ...envelope, result });
  if (body.jsonrpc !== '2.0' || !isText(method) || (id !== undefined && !validId)) return fail(-32600, 'Invalid request');
  if (id === undefined) {
    res.writeHead(202);
    return res.end();
  }
  const params = body.params === undefined ? {} : asRecord(body.params);
  if (!params) return fail(-32602, 'Invalid params');
  const { sessionId, learnerId } = caller.target;
  const session = sessionId ? toolkit.getSession(sessionId) : undefined;
  const tools = toolkit.listToolDefinitions();
  const allowed = (name: string) => authorizer.isToolAllowed(caller, COMPANION_TOOL_POLICIES[name],
    name !== 'stay_silent' || (session?.interactionPolicy.allowStaySilent ?? false));
  switch (method) {
    case 'initialize':
      return reply({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: '1.0.0' } });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: tools.filter(tool => allowed(tool.name)) });
    case 'tools/call': {
      const args = params.arguments === undefined ? {} : asRecord(params.arguments);
      const toolName = params.name;
      if (!args || !isText(toolName) || !tools.some(tool => tool.name === toolName)) return fail(-32602, 'Invalid tool or arguments');
      if (!allowed(toolName)) {
        const missingScopes = authorizer.missingScopes(caller, COMPANION_TOOL_POLICIES[toolName]);
        if (missingScopes.length) res.setHeader('WWW-Authenticate',
          `Bearer error="insufficient_scope", scope="${missingScopes.join(' ')}"`);
        return send(res, 403, { error: 'insufficient_scope', missingScopes });
      }
      const supplied = [req.headers['mcp-session-id'], ...url.searchParams.getAll('sessionId'), body.sessionId, params.sessionId, args.sessionId];
      if (!sessionId || supplied.some(id => id !== undefined && id !== sessionId) || (session && session.learnerId !== learnerId)) {
        return send(res, 403, { error: 'session_scope_mismatch' });
      }
      delete args.sessionId;
      try {
        const result = await toolkit.callTool(sessionId, toolName, args);
        if (toolName === 'get_current_frame' && 'imageDataUrl' in result && typeof result.imageDataUrl === 'string') {
          const match = /^data:([^;]+);base64,(.+)$/i.exec(result.imageDataUrl);
          if (match) {
            const { imageDataUrl: _imageDataUrl, ...meta } = result as Record<string, unknown>;
            return reply({
              content: [
                { type: 'text', text: JSON.stringify(meta) },
                { type: 'image', mimeType: match[1], data: match[2] },
              ],
            });
          }
        }
        return reply({ content: [{ type: 'text', text: JSON.stringify(result) }] });
      } catch (error) {
        if (!(error instanceof Error && 'statusCode' in error)) throw error;
        return reply({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: error.message }) }] });
      }
    }
    default: return fail(-32601, 'Method not found');
  }
}
