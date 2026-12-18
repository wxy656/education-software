import { runBundledLlmStep, type BundleRequest } from "../assembler.js";
import type { AtomicCapability, ExecutionStep } from "../types.js";
import { assessmentCapabilities } from "./assessment.js";
import { executeMediaStep, mediaCapabilities } from "./media.js";
import { pedagogyCapabilities } from "./pedagogy.js";
import { readingCapabilities } from "./reading.js";

export * from "./assessment.js";
export * from "./media.js";
export * from "./pedagogy.js";
export * from "./reading.js";

export const DEFAULT_CAPABILITIES = [
  ...readingCapabilities, ...assessmentCapabilities, ...mediaCapabilities, ...pedagogyCapabilities,
];

// The caller supplies one batch or stream and owns persistence of the resulting artifacts.
export async function executePipelineStep(step: Pick<ExecutionStep, "capabilityIds"> & Partial<Pick<ExecutionStep, "executor" | "inputKey">>,
  request: Omit<BundleRequest, "capabilities"> | Parameters<typeof executeMediaStep>[1],
  registry: readonly AtomicCapability[] = DEFAULT_CAPABILITIES): Promise<Record<string, unknown>> {
  if ("stage" in request) {
    const capabilities = step.capabilityIds.map(id => registry.find(c => c.id === id && (!step.inputKey || c.inputKey === step.inputKey))!);
    return runBundledLlmStep({ ...request, capabilities });
  }
  const [id] = step.capabilityIds;
  return { [id]: await executeMediaStep(id, request, step.executor) };
}
