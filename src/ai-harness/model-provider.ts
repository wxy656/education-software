import type { ProviderCapability } from "../contracts/index.js";
import type {
  TeachingTaskType,
  TutorActionProposal,
} from "../modules/index.js";

export type ModelCapability =
  | "text_generation"
  | "structured_output"
  | "multimodal_input";

export type TeachingContextSectionName =
  | "course_facts"
  | "learner_snapshot"
  | "tutor_policy"
  | "session_plan"
  | "live_input"
  | "teaching_memory"
  | "answer_context";

export interface TeachingContextSection {
  name: TeachingContextSectionName;
  value: unknown;
}

export interface TutorToolDefinition {
  name: TutorActionProposal["kind"];
  description: string;
  inputFields: readonly string[];
}

export interface ModelProviderRequest {
  taskType: TeachingTaskType;
  instructions: readonly string[];
  requiredCapabilities: readonly ModelCapability[];
  outputMode: "text" | "structured";
  context: readonly TeachingContextSection[];
  inputRefs: readonly string[];
  tools: readonly TutorToolDefinition[];
}

export type ModelProviderResult =
  | { ok: true; output: unknown }
  | {
      ok: false;
      code: string;
      message: string;
      recoverable: boolean;
    };

export interface ModelProvider {
  readonly capability: ProviderCapability;
  readonly modelRef: string;
  invoke(
    request: ModelProviderRequest,
    options: { signal: AbortSignal; onTextDelta?: (text: string) => void },
  ): Promise<ModelProviderResult>;
}
