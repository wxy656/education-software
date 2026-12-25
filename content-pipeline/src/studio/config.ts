import { optionalJson } from "../v6/io.js";
import { DEFAULT_PIPELINE_CONCURRENCY, MAX_PIPELINE_CONCURRENCY } from "../v6/task-scheduler.js";
import { SemanticConfigError } from "../v6/semantic-config.js";
import { ResourcePoolManager, type ResourcePoolId, type ScheduleStrategy } from "../pipeline/scheduler.js";

type Service = {
  apiKey?: string; apiKeyEnv: string; baseUrl: string; model: string; graphModel?: string;
  provider?: string; voice?: string; resourceId?: string; reasoningEffort?: string; graphReasoningEffort?: string; timeoutMs?: number;
};
type Config = { semanticMode: "rule" | "llm"; concurrency: number; llm: Service; tts: Service; asr: Service;
  scheduleStrategy?: ScheduleStrategy; poolLimits?: Partial<Record<ResourcePoolId, number>> };
const pools = new ResourcePoolManager().getSnapshot();
const defaults: Config = {
  semanticMode: "rule", concurrency: DEFAULT_PIPELINE_CONCURRENCY, scheduleStrategy: "balanced",
  llm: { baseUrl: "https://api.openai.com/v1", model: "gpt-6-luna",
    reasoningEffort: "high", apiKeyEnv: "OPENAI_API_KEY", timeoutMs: 120000 },
  tts: { provider: "doubao", apiKeyEnv: "DOUBAO_TTS_API_KEY", baseUrl: "https://openspeech.bytedance.com/api/v3", model: "doubao-seed-tts-2.0", voice: "zh_female_vv_uranus_bigtts" },
  asr: { provider: "doubao", apiKeyEnv: "DOUBAO_ASR_API_KEY", baseUrl: "https://openspeech.bytedance.com/api/v3/auc/bigmodel/submit", model: "bigmodel", resourceId: "volc.seedasr.auc" },
};

export function readConfig(path: string, patch: Partial<Config> = {}): Config {
  const saved = optionalJson<Config>(path);
  const config = { ...defaults, ...saved, ...patch };
  if (!["balanced", "module_first", "work_first"].includes(config.scheduleStrategy!))
    throw new SemanticConfigError("调度策略无效");
  if (config.poolLimits !== undefined) {
    if (!config.poolLimits || typeof config.poolLimits !== "object" || Array.isArray(config.poolLimits)
      || Object.entries(config.poolLimits).some(([key, n]) => !Object.hasOwn(pools, key) || !Number.isSafeInteger(n) || n < 1))
      throw new SemanticConfigError("资源池名称无效或上限不是正整数");
    config.poolLimits = { ...saved?.poolLimits, ...config.poolLimits };
    config.concurrency = patch.concurrency ?? config.poolLimits.llm_total ?? config.concurrency;
    config.poolLimits.llm_total = config.concurrency;
  }
  for (const name of ["llm", "tts", "asr"] as const) {
    const preset = { ...defaults[name] };
    if (name === "llm") {
      preset.baseUrl = process.env.OPENAI_BASE_URL || preset.baseUrl;
      preset.model = process.env.OPENAI_MODEL || preset.model;
    } else if (name === "tts") {
      preset.baseUrl = process.env.DOUBAO_TTS_BASE_URL || preset.baseUrl;
      preset.model = process.env.DOUBAO_TTS_MODEL || preset.model;
      preset.voice = process.env.DOUBAO_TTS_VOICE || preset.voice;
    } else if (name === "asr") {
      preset.baseUrl = process.env.DOUBAO_BATCH_ASR_URL || preset.baseUrl;
      preset.model = process.env.DOUBAO_ASR_MODEL || preset.model;
    }
    const service = { ...preset, ...saved?.[name], ...patch[name] };
    config[name] = service;
    if (patch[name]?.apiKey === "") service.apiKey = saved?.[name]?.apiKey;
    for (const field of ["hasApiKey", "hasEnvApiKey", "hasInlineApiKey"]) Reflect.deleteProperty(service, field);
  }
  if (!["llm", "rule"].includes(config.semanticMode)) throw new SemanticConfigError("语义模式应为 llm 或 rule");
  if (!Number.isInteger(config.concurrency) || config.concurrency < 1 || config.concurrency > MAX_PIPELINE_CONCURRENCY)
    throw new SemanticConfigError("并发度应为 1 至 " + MAX_PIPELINE_CONCURRENCY + " 的整数");
  if (!config.llm.model.trim() || !/^https?:\/\//i.test(config.llm.baseUrl) || !URL.canParse(config.llm.baseUrl))
    throw new SemanticConfigError("请填写有效的模型名称和 HTTP(S) 服务地址");
  if (!Number.isInteger(config.llm.timeoutMs) || config.llm.timeoutMs! <= 0)
    throw new SemanticConfigError("请填写有效的超时毫秒数");
  return config;
}

export function publicConfig({ semanticMode, concurrency, llm, tts, asr, scheduleStrategy, poolLimits }: Config) {
  function view({ apiKey, ...service }: Service) {
    const hasEnvApiKey = !!process.env[service.apiKeyEnv];
    return { ...service, hasApiKey: !!apiKey || hasEnvApiKey, hasInlineApiKey: !!apiKey, hasEnvApiKey };
  }
  return { semanticMode, concurrency, scheduleStrategy, poolLimits, llm: view(llm), tts: view(tts), asr: view(asr) };
}

export async function testConnection({ llm }: Config) {
  const key = llm.apiKey || process.env[llm.apiKeyEnv];
  const response = await fetch(llm.baseUrl.replace(/\/+$/, "") + "/models", {
    headers: key ? { Authorization: "Bearer " + key } : {},
    signal: AbortSignal.timeout(llm.timeoutMs!), redirect: "error",
  });
  if (!response.ok) throw new SemanticConfigError("模型服务连接失败，HTTP " + response.status);
  const result = await response.json() as { data: { id: string }[] };
  if (!Array.isArray(result.data)) throw new SemanticConfigError("模型服务未返回模型列表");
  return { ok: true, models: result.data.map(model => model.id) };
}
