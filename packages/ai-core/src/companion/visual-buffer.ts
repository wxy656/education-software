import type { CompanionInputSource } from "./types.js";

export function createVisualContextBuffer(
  source: Pick<CompanionInputSource, "captureFrame">,
  { intervalMs = 3000, maxFrames = 3 } = {},
) {
  const frames: Blob[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let generation = 0;
  let capturing = false;

  async function capture() {
    if (capturing) return;
    capturing = true;
    const current = generation;
    try {
      const frame = await source.captureFrame();
      if (frame && current === generation) {
        frames.push(frame);
        if (frames.length > maxFrames) frames.shift();
      }
    } catch {
      // A temporarily unavailable frame can be skipped.
    } finally {
      capturing = false;
    }
  }

  return {
    start() {
      if (timer !== undefined) return;
      void capture();
      timer = setInterval(capture, intervalMs);
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
      generation++;
    },
    getRecentFrames: () => [...frames],
    clear() {
      frames.length = 0;
      generation++;
    },
  };
}
