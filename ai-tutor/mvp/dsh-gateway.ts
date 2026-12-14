import type { CompanionPrewarmProgress } from '@education-software/contracts/companion';
import type { McpAuthorizer, McpTokenParams } from './mcp-authorizer.js';

export async function readPrewarmStream(response: Response, emit: (progress: CompanionPrewarmProgress) => void) {
  let pending = '';
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) throw new Error('DSH prewarm stream ended before completion');
    const events = (pending + chunk).split(/\r?\n\r?\n/);
    pending = events.pop()!;
    for (const event of events) {
      const lines = event.split(/\r?\n/);
      if (!lines.includes('event: progress')) continue;
      const progress = JSON.parse(lines.find(line => line.startsWith('data:'))!.slice(5));
      emit(progress);
      if (progress.stage === 'ready' || progress.stage === 'failed') return reader.cancel();
    }
  }
}

export function createDshGateway({ authorizer, dshTutorUrl = process.env.DSH_TUTOR_URL, fetchImpl = fetch }: {
  authorizer: McpAuthorizer;
  dshTutorUrl?: string;
  fetchImpl?: typeof fetch;
}) {
  const baseUrl = dshTutorUrl?.trim().replace(/\/+$/, '');
  function request(path: string, init?: RequestInit) {
    if (!baseUrl) throw new Error('DSH_TUTOR_URL is not configured');
    return fetchImpl(baseUrl + '/' + path.replace(/^\/+/, ''), { ...init, redirect: 'error' });
  }
  async function proxyJson(path: string, init?: RequestInit) {
    const response = await request(path, init);
    if (!response.ok) throw new Error(`DSH HTTP ${response.status}`);
    return response.json();
  }
  return {
    isConfigured: () => Boolean(baseUrl),
    async checkHealth(timeoutMs = 1500) {
      if (!baseUrl) return { configured: false, available: false };
      try {
        const body = await proxyJson('/health', { signal: AbortSignal.timeout(timeoutMs) });
        return { configured: true, available: true, ...body };
      } catch {
        return { configured: true, available: false };
      }
    },
    issueAgentToken(params: McpTokenParams & { agentId: Exclude<McpTokenParams['agentId'], 'local-cli'> }) {
      return authorizer.issueToken(params);
    },
    async cancelRun(runId: string) {
      if (!baseUrl) return { ok: false };
      const response = await request(`/v1/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' })
        .catch(error => {
          if (error instanceof TypeError) return null;
          throw error;
        });
      return response?.ok ? response.json() : { ok: false };
    },
    proxyJson,
    proxySse(path: string, init?: RequestInit) {
      const headers = new Headers(init?.headers);
      headers.set('Accept', 'text/event-stream');
      return request(path, { ...init, headers });
    },
  };
}
