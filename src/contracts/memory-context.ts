import type { MemoryScope } from "./schemas.js";

export interface RecalledMemoryItem {
  kind: "dialogue" | "event" | "subtitle" | "handout" | "session_memory";
  ref: string;
  value: unknown;
}

export interface MemoryContext {
  scope: MemoryScope;
  positionMs: number;
  items: RecalledMemoryItem[];
  gaps: string[];
  omitted: { budget: number; unrelated: number; stale: number };
  uncoveredEvents: { count: number; firstSequence: number | null; lastSequence: number | null };
  budgetChars: number;
  usedChars: number;
}
