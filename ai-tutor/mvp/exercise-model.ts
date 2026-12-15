import { requestError } from './knowledge-api.js';

export type ChatModel = { apiKey?: string; baseUrl: string; model: string; timeoutMs?: number };

export async function exerciseJson(config: ChatModel, text: string, photos: string[] = []): Promise<unknown> {
  const content = photos.length ? [{ type: 'text', text },
    ...photos.map(url => ({ type: 'image_url', image_url: { url } }))] : text;
  const response = await fetch(config.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST', signal: AbortSignal.timeout(config.timeoutMs ?? 60000),
    headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: config.model, temperature: 0, response_format: { type: 'json_object' },
      messages: [{ role: 'user', content }] }),
  });
  if (!response.ok) throw requestError('Evaluation provider returned ' + response.status, 502);
  try {
    return JSON.parse((await response.json()).choices[0].message.content);
  } catch {
    throw requestError('Invalid evaluation JSON', 502);
  }
}
