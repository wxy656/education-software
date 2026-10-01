export async function readEvents(response, onEvent) {
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `请求失败 (${response.status})`);
  }
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    onEvent({ type: 'complete', state: await response.json() });
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let completed = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const event = JSON.parse(line.slice(5));
        if (event.type === 'error') throw new Error(event.message);
        if (event.type === 'complete') completed = true;
        onEvent(event);
      }
      if (done) break;
    }
    if (!completed) throw new Error('回答连接已中断，请重试');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
