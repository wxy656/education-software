import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveFfmpegBinary } from "../../atoms/media-ffmpeg.js";
import { DEFAULT_CAPABILITIES } from "./capabilities/index.js";
import type { AtomicCapability, ExecutionPlan, ExecutionStep, ExecutorKind, MaterialInspection, PipelineGoal, RuntimeCapabilities } from "./types.js";

export function detectRuntimeCapabilities(options: Partial<RuntimeCapabilities> & {
  llmConfig?: { apiKey: string }; asrConfig?: { apiKey: string }; ttsConfig?: { apiKey: string };
} = {}): RuntimeCapabilities {
  const env = process.env;
  const llm = !!(options.llmConfig?.apiKey || (env.OPENAI_API_KEY && env.OPENAI_MODEL));
  const hub = env.HF_HUB_CACHE ?? join(env.HF_HOME ?? join(homedir(), ".cache/huggingface"), "hub");
  return {
    hasFfmpeg: options.hasFfmpeg ?? !!resolveFfmpegBinary(),
    hasLocalWhisper: options.hasLocalWhisper ?? existsSync(join(hub, "models--Systran--faster-whisper-small.en", "refs/main")),
    hasLlmText: options.hasLlmText ?? llm, hasLlmVision: options.hasLlmVision ?? llm,
    hasRemoteAsr: options.hasRemoteAsr ?? !!(options.asrConfig?.apiKey || env.OPENAI_ASR_API_KEY || env.OPENAI_API_KEY),
    hasRemoteTts: options.hasRemoteTts ?? !!(options.ttsConfig?.apiKey || env.DOUBAO_TTS_API_KEY || env.DOUBAO_ASR_API_KEY || env.OPENAI_API_KEY),
  };
}

const availability: Record<ExecutorKind, keyof RuntimeCapabilities> = {
  local_media: "hasFfmpeg", local_align: "hasLocalWhisper", remote_asr: "hasRemoteAsr",
  remote_tts: "hasRemoteTts", llm_text: "hasLlmText", llm_vision: "hasLlmVision",
};

export function planMaterial(inspection: MaterialInspection, {
  runtime, force, capabilities = DEFAULT_CAPABILITIES, disabledCapabilities = [],
  goals = [...new Set(capabilities.map(c => c.goal))],
}: {
  goals?: PipelineGoal[]; runtime: RuntimeCapabilities; force?: boolean;
  disabledCapabilities?: readonly string[]; capabilities?: readonly AtomicCapability[];
}): ExecutionPlan {
  const { workId, seriesId } = inspection;
  const plan: ExecutionPlan = { workId, seriesId, inspection, runtime, goals, steps: [], satisfiedCapabilities: [], skippedCapabilities: [] };
  const pending = new Map<AtomicCapability, ExecutorKind>();
  const blocked = new Set<string>();
  function skip(cap: AtomicCapability, reason: string) {
    plan.skippedCapabilities.push({ capabilityId: cap.id, reason });
    pending.delete(cap);
    cap.produces.forEach(key => blocked.add(key));
  }
  for (const cap of capabilities) {
    const extra = cap.additionalGoal?.(inspection);
    if (!goals.includes(cap.goal) && !(extra && goals.includes(extra))) continue;
    if (!cap.applicable(inspection)) continue;
    if (!force && cap.isSatisfied(inspection)) { plan.satisfiedCapabilities.push(cap.id); continue; }
    const executor = cap.resolveExecutor(inspection, runtime);
    if (disabledCapabilities.includes(cap.id)) skip(cap, "disabled");
    else if (!runtime[availability[executor]]) skip(cap, `${executor} unavailable (${availability[executor]})`);
    else pending.set(cap, executor);
  }

  const group = (c: AtomicCapability) => [pending.get(c), c.granularity, c.inputKey, c.mergeMode ?? "top_level",
    c.arrayKey, c.recordKey, c.batchSize].join("/");
  while (pending.size) {
    const producers = new Map<string, AtomicCapability>();
    for (const cap of pending.keys()) for (const key of cap.produces) producers.set(key, cap);
    const wave = new Set<AtomicCapability>();
    // A dependent can join this wave only when its producer can share the same request.
    let before;
    do {
      before = wave.size;
      for (const cap of pending.keys()) {
        const unavailable = cap.requires.find(key => blocked.has(key));
        if (unavailable) { skip(cap, `missing prerequisite ${unavailable}`); continue; }
        if (cap.requires.every(key => {
          const producer = producers.get(key);
          return !producer || (wave.has(producer) && cap.canCoGenerateWith?.includes(producer.id) && group(cap) === group(producer));
        })) wave.add(cap);
      }
    } while (before !== wave.size);
    if (!wave.size) {
      for (const cap of pending.keys()) skip(cap, "unresolved prerequisites: " + cap.requires.join(", "));
      break;
    }
    const llmGroups = new Map<string, ExecutionStep>();
    for (const cap of wave) {
      const executor = pending.get(cap)!;
      const { id, granularity, inputKey, batchSize } = cap;
      const key = group(cap);
      const existing = llmGroups.get(key);
      if (existing) {
        existing.kind = "bundled_llm";
        existing.capabilityIds.push(id);
        existing.reason = `shared ${inputKey} request`;
      } else {
        const step: ExecutionStep = { kind: "single", capabilityIds: [id], executor, granularity, inputKey, batchSize,
          reason: `${force ? "refresh" : "produce"} ${cap.produces.join(", ")}` };
        plan.steps.push(step);
        if (executor.startsWith("llm_")) llmGroups.set(key, step);
      }
      pending.delete(cap);
    }
  }
  return plan;
}

export function formatExecutionPlan(plan: ExecutionPlan) {
  return [`${plan.seriesId} / ${plan.workId} (${plan.satisfiedCapabilities.length} ready)`,
    ...plan.steps.map((s, i) => `  ${i + 1}. ${s.executor} ${s.capabilityIds.join(" + ")}`),
    ...plan.skippedCapabilities.map(s => `  skip ${s.capabilityId} (${s.reason})`)].join("\n");
}

export function formatCatalogPlanSummary(plans: ExecutionPlan[]) {
  return [`${plans.length} works, ${plans.flatMap(p => p.steps).length} steps, ${plans.flatMap(p => p.skippedCapabilities).length} skipped`,
    ...plans.map(formatExecutionPlan)].join("\n");
}

// Semantic passes already have a requester. Only plan the LLM atoms for this input.
export function planLlmSteps<C extends AtomicCapability>(inspection: MaterialInspection, capabilities: readonly C[]) {
  const runtime = detectRuntimeCapabilities({ hasLlmText: true, hasLlmVision: true, hasFfmpeg: false });
  const { steps } = planMaterial(inspection, { capabilities, runtime });
  return steps.map(step => step.capabilityIds.map(id => capabilities.find(c => c.id === id && c.inputKey === step.inputKey)!));
}
