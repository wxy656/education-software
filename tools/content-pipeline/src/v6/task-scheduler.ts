import { availableParallelism } from "node:os";
import type { ChapterSource, EpisodeSource, ReaderSource, TextbookSource } from "./source-data.js";
import type { CleanSourceBundle, WorkProfile } from "@education-software/contracts/pipeline-protocols";

export const DEFAULT_PIPELINE_CONCURRENCY = 4;
export const MAX_PIPELINE_CONCURRENCY = 16;
export type TaskLimiter = <T>(fn: () => Promise<T>) => Promise<T>;

export function createLimiter(slots: number): TaskLimiter {
  const waiting: (() => void)[] = [];
  return async fn => {
    if (slots) slots--;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try {
      return await fn();
    } finally {
      if (waiting.length) waiting.shift()!();
      else slots++;
    }
  };
}

export function estimateWorkWeight(bundle: CleanSourceBundle): number {
  const source = bundle.metadata as unknown;
  switch (bundle.genre) {
    case "structured_textbook": {
      const { items, books } = source as TextbookSource;
      return 2 + Math.ceil(items.length / 25) * 1.2 + books.length * 0.5;
    }
    case "authentic_video": return 3.5 + (source as EpisodeSource).cleanedCues.length / 120;
    case "chapter_book": return 2 + Math.max(1, (source as ChapterSource).chapters.length * 0.4);
    case "graded_reader": return 2 + ((source as ReaderSource).uniqueStoryPages?.length ?? 0) * 0.05;
  }
}

export function estimateSeriesWeight(profiles: readonly WorkProfile[], genre: string): number {
  return profiles.length + profiles.reduce((sum, p) => sum + p.atoms.length, 0) / 50 + (genre === "structured_textbook" ? 20 : 0);
}

export async function runWeightedPool<T, R>(items: readonly T[], options: {
  concurrency: number;
  weight: (item: T) => number;
  worker: (item: T, meta: { index: number; workerId: number; weight: number; total: number }) => Promise<R>;
  onDone?: (meta: { item: T; index: number; workerId: number; done: number; total: number; weight: number }) => void;
}): Promise<R[]> {
  const total = items.length;
  const queue = items.map((item, index) => ({ index, weight: options.weight(item) }))
    .sort((a, b) => b.weight - a.weight || a.index - b.index);
  const results = new Array<R>(total);
  let next = 0;
  let done = 0;
  async function run(workerId: number) {
    try {
      while (next < total) {
        const { index, weight } = queue[next++];
        const item = items[index];
        const meta = { index, workerId, weight, total };
        results[index] = await options.worker(item, meta);
        options.onDone?.({ ...meta, item, done: ++done });
      }
    } catch (error) {
      next = total;
      throw error;
    }
  }
  await Promise.all(Array.from({ length: Math.min(options.concurrency, total) }, (_, i) => run(i + 1)));
  return results;
}

export function createTaskScheduler(concurrency: number) {
  const mediaConcurrency = Math.min(concurrency, Math.max(2, availableParallelism()));
  return { concurrency, mediaConcurrency, llmLimit: createLimiter(concurrency), mediaLimit: createLimiter(mediaConcurrency) };
}
