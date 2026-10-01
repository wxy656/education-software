function partialContent(json: string): string {
  const start = /^\s*\{\s*"content"\s*:\s*"/.exec(json);
  if (!start) return "";
  let encoded = "";
  for (let index = start[0].length; index < json.length; index += 1) {
    const character = json[index]!;
    if (character === '"') break;
    if (character === "\\") {
      const length = json[index + 1] === "u" ? 6 : 2;
      if (index + length > json.length) break;
      encoded += json.slice(index, index + length);
      index += length - 1;
    } else encoded += character;
  }
  try {
    return (JSON.parse(`"${encoded}"`) as string).replace(/[\uD800-\uDBFF]$/, "");
  } catch { return ""; }
}

export async function readChatStream(
  response: Response,
  onTextDelta: (text: string) => void,
): Promise<string> {
  if (!response.body) throw new Error("Model stream is empty");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let content = "";
  let shown = "";
  let completed = false;
  const consume = (line: string) => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload) return;
    if (payload === "[DONE]") { completed = true; return; }
    const event = JSON.parse(payload);
    if (event.error) throw new Error("Model stream returned an error");
    const choice = event.choices?.[0];
    if (choice?.finish_reason && choice.finish_reason !== "stop") {
      throw new Error("Model stream ended without a complete answer");
    }
    if (typeof choice?.delta?.content === "string") content += choice.delta.content;
    const text = partialContent(content);
    if (text.startsWith(shown) && text.length > shown.length) {
      onTextDelta(text.slice(shown.length));
      shown = text;
    }
  };
  try {
    while (!completed) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || "";
      for (const line of lines) consume(line);
      if (done) { if (pending) consume(pending); break; }
    }
    if (!completed) throw new Error("Model stream was interrupted");
    return content;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
