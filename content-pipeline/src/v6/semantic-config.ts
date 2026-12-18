import { DEFAULT_PIPELINE_CONCURRENCY, MAX_PIPELINE_CONCURRENCY } from "./task-scheduler.js";
import { readJson, writeJson } from "./io.js";

export type SemanticMode = "llm" | "rule";
export type OpenAiLlmConfig = {
  baseUrl: string;
  model: string;
  apiKey?: string;
  apiKeyEnv?: string;
  reasoningEffort?: string;
  timeoutMs?: number;
};
export type PipelineSemanticConfig = { semanticMode: SemanticMode; concurrency?: number; llm?: OpenAiLlmConfig };
export type ResolvedOpenAiConfig = { baseUrl: string; model: string; apiKey: string; timeoutMs: number; reasoningEffort?: string };
export type ResolvedPipelineConfig =
  | { semanticMode: "rule"; concurrency: number; llm?: undefined }
  | { semanticMode: "llm"; concurrency: number; llm: ResolvedOpenAiConfig };

export class SemanticConfigError extends Error {
  constructor(message: string, readonly statusCode: 400 | 503 = 400, options?: ErrorOptions) {
    super(message, options);
    this.name = "SemanticConfigError";
  }
}

function mode(value: unknown): SemanticMode {
  if (value !== "llm" && value !== "rule") {
    throw new SemanticConfigError('Set semanticMode (or --semantic-mode) to "llm" or "rule".');
  }
  return value;
}

function parseConcurrency(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_PIPELINE_CONCURRENCY) {
    throw new SemanticConfigError(`concurrency must be an integer between 1 and ${MAX_PIPELINE_CONCURRENCY}.`);
  }
  return value;
}

function parseConfig(value: unknown): PipelineSemanticConfig {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("semanticMode" in value)) {
    throw new SemanticConfigError('Pipeline config must be a JSON object with semanticMode set to "llm" or "rule".');
  }
  const config = {
    semanticMode: mode(value.semanticMode),
    ...("concurrency" in value && value.concurrency !== undefined && { concurrency: parseConcurrency(value.concurrency) }),
  };
  if (!("llm" in value) || value.llm === undefined) return config;
  const llm = value.llm as OpenAiLlmConfig;
  if (!llm || typeof llm !== "object" || Array.isArray(llm)) {
    throw new SemanticConfigError("Pipeline config llm must be a JSON object.");
  }
  const { baseUrl, model, apiKey, apiKeyEnv, timeoutMs } = llm;
  return { ...config, llm: {
    baseUrl, model,
    ...(llm.reasoningEffort && { reasoningEffort: llm.reasoningEffort }),
    ...(apiKey !== undefined && { apiKey }),
    ...(apiKeyEnv !== undefined && { apiKeyEnv }),
    ...(timeoutMs !== undefined && { timeoutMs }),
  } };
}

export function readPipelineConfig(configPath: string): PipelineSemanticConfig {
  try {
    return parseConfig(readJson(configPath));
  } catch (cause) {
    const detail = cause instanceof SemanticConfigError ? cause.message : "Check that the file exists and contains valid JSON.";
    throw new SemanticConfigError(`Cannot read pipeline config ${configPath}. ${detail}`, 400, { cause });
  }
}

export function writePipelineConfig(configPath: string, config: PipelineSemanticConfig, readonlyRoots?: readonly string[]): void {
  writeJson(configPath, parseConfig(config), readonlyRoots, 0o600);
}

const trimmed = (value: unknown) => typeof value === "string" ? value.trim() : "";

export function resolveOpenAiConfig(config: PipelineSemanticConfig, env = process.env): ResolvedOpenAiConfig {
  if (config.semanticMode !== "llm") throw new SemanticConfigError('OpenAI configuration requires semanticMode "llm".');
  const llm = config.llm;
  const baseUrl = trimmed(llm?.baseUrl);
  const url = URL.canParse(baseUrl) ? new URL(baseUrl) : undefined;
  const model = trimmed(llm?.model);
  const keyEnv = trimmed(llm?.apiKeyEnv) || "OPENAI_API_KEY";
  const apiKey = trimmed(llm?.apiKey) || trimmed(env[keyEnv]);
  const timeoutMs = llm?.timeoutMs ?? 120_000;
  const invalid = [
    ...(!/^https?:\/\//i.test(baseUrl) || !url?.hostname || url.username || url.password || url.search || url.hash
      ? ["baseUrl (an HTTP(S) API root, for example https://api.openai.com/v1)"] : []),
    ...(!model ? ["model"] : []),
    ...(!apiKey ? [`apiKey (or set ${keyEnv})`] : []),
    ...(!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647 ? ["timeoutMs (positive milliseconds)"] : []),
  ];
  if (invalid.length) {
    throw new SemanticConfigError(`semanticMode "llm" requires valid ${invalid.join(", ")}. Configure these settings or explicitly switch semanticMode to "rule".`);
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ""), model, apiKey, timeoutMs,
    ...(llm?.reasoningEffort && { reasoningEffort: llm.reasoningEffort }) };
}

export function resolvePipelineConfig({
  configPath, modeOverride, concurrencyOverride, llmOverride, defaultMode = "rule", env = process.env,
}: {
  configPath?: string;
  modeOverride?: string;
  concurrencyOverride?: number | string;
  llmOverride?: Partial<OpenAiLlmConfig>;
  defaultMode?: SemanticMode;
  env?: NodeJS.ProcessEnv;
} = {}): ResolvedPipelineConfig {
  const file = configPath === undefined ? undefined : readPipelineConfig(configPath);
  const semanticMode = mode(modeOverride ?? file?.semanticMode ?? defaultMode);
  const concurrency = concurrencyOverride === undefined
    ? file?.concurrency ?? DEFAULT_PIPELINE_CONCURRENCY : parseConcurrency(Number(concurrencyOverride));
  if (semanticMode === "rule") return { semanticMode, concurrency };
  const overrides = Object.fromEntries(Object.entries(llmOverride ?? {}).filter(([, value]) => value !== undefined));
  const llm = { baseUrl: "", model: "", ...file?.llm, ...overrides };
  return { semanticMode, concurrency, llm: resolveOpenAiConfig({ semanticMode, llm }, env) };
}
