import type { TaskLimiter } from "./task-scheduler.js";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { type Static, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { outputPath } from "../output-path.js";
import { optionalJson, writeJson } from "./io.js";
import { requestOpenAiJson, type OpenAiJsonRequest, type OpenAiJsonRequester } from "./openai-llm.js";
import { SemanticConfigError, type ResolvedOpenAiConfig, type SemanticMode } from "./semantic-config.js";

export interface SemanticStageOptions {
  runLimited?: TaskLimiter;
  semanticMode: SemanticMode;
  llmConfig?: ResolvedOpenAiConfig;
  cacheDir?: string;
  requestJson?: OpenAiJsonRequester;
  readonlyRoots?: readonly string[];
}

export function semanticHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function stageRequest({ llmConfig, requestJson }: SemanticStageOptions) {
  if (!llmConfig && !requestJson) {
    throw new SemanticConfigError('semanticMode "llm" requires resolved OpenAI configuration. Configure baseUrl, model, and apiKey or explicitly switch semanticMode to "rule".');
  }
  const request = requestJson ?? requestOpenAiJson;
  return async <S extends TSchema>(data: Omit<OpenAiJsonRequest, "config" | "schema"> & { schema: S }): Promise<Static<S>> => {
    // An injected requester can run without credentials.
    const config = llmConfig ?? { baseUrl: "", model: "", apiKey: "", timeoutMs: 0 };
    const raw = await request({ ...data, config });
    // JSON-object mode may echo fields from the input outside the requested slice.
    return validateSemanticJson(data.schema, data.jsonObject ? Value.Clean(data.schema, raw) : raw, data.schemaName);
  };
}

export class InvalidSemanticJson extends Error {}

export function validateSemanticJson<S extends TSchema>(schema: S, value: unknown, context: string): Static<S> {
  if (!Value.Check(schema, value)) {
    const error = Value.Errors(schema, value).First();
    throw new InvalidSemanticJson(`${context}: invalid LLM JSON at ${error?.path || "/"} (${error?.message}).`);
  }
  return value;
}

export async function cachedTask<T>(
  options: SemanticStageOptions, stage: "step1" | "step2" | "step3" | "v23-digitize" | "enrich-readers", scopeId: string, taskId: string,
  promptVersion: string, taxonomyVersions: Record<string, string>, input: unknown,
  validate: (value: unknown) => T | undefined, build: () => Promise<T>,
): Promise<T> {
  const { readonlyRoots } = options;
  const path = semanticCachePath(options, stage, scopeId, taskId, promptVersion, taxonomyVersions, input);
  if (path) {
    const existing = optionalJson<unknown>(path);
    if (existing !== undefined) {
      const cached = validate(existing);
      if (cached !== undefined) return cached;
    }
  }
  const result = await build();
  if (path) writeJson(path, result, readonlyRoots);
  return result;
}

export function semanticCachePath({ cacheDir, llmConfig, readonlyRoots }: SemanticStageOptions,
  stage: string, scopeId: string, taskId: string, promptVersion: string, taxonomyVersions: Record<string, string>, input: unknown) {
  const hash = semanticHash([stage, taskId, llmConfig?.baseUrl, llmConfig?.model, promptVersion, taxonomyVersions, input]);
  return cacheDir && outputPath(join(cacheDir, stage, encodeURIComponent(scopeId), `${taskId}.${hash}.json`), readonlyRoots);
}
