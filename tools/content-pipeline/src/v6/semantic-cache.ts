import { createHash } from "node:crypto";
import { join } from "node:path";
import { type Static, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { outputPath } from "../output-path.js";
import { optionalJson, writeJson } from "./io.js";
import { requestOpenAiJson, type OpenAiJsonRequest, type OpenAiJsonRequester } from "./openai-llm.js";
import { SemanticConfigError, type ResolvedOpenAiConfig, type SemanticMode } from "./semantic-config.js";

export interface SemanticStageOptions {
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
    return validateSemanticJson(data.schema, await request({ ...data, config }), data.schemaName);
  };
}

export function validateSemanticJson<S extends TSchema>(schema: S, value: unknown, context: string): Static<S> {
  if (!Value.Check(schema, value)) {
    const error = Value.Errors(schema, value).First();
    throw new Error(`${context}: invalid LLM JSON at ${error?.path || "/"} (${error?.message}).`);
  }
  return value;
}

export async function cachedSemantic<T>(
  options: SemanticStageOptions, stage: "step1" | "step2" | "step3", prefix: string, input: unknown,
  validate: (value: unknown) => T, build: () => Promise<T>,
): Promise<T> {
  const { cacheDir, llmConfig, readonlyRoots } = options;
  const path = cacheDir && outputPath(
    join(cacheDir, stage, `${prefix}${semanticHash([llmConfig?.baseUrl, llmConfig?.model, input])}.json`), readonlyRoots,
  );
  if (path) {
    const existing = optionalJson<unknown>(path);
    if (existing !== undefined) return validate(existing);
  }
  const result = await build();
  if (path) writeJson(path, result, readonlyRoots);
  return result;
}
