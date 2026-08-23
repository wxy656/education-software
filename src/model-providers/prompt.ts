import type { ModelProviderRequest } from "../ai-harness/index.js";

export const MODEL_PROVIDER_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    content: { type: "string", minLength: 1 },
    actionProposals: { type: "array", items: { type: "object" } },
    candidateEvidence: { type: "array", items: { type: "object" } },
  },
  required: ["actionProposals", "candidateEvidence"],
} as const;

export interface ProviderPrompt {
  system: string;
  user: string;
}

export function buildProviderPrompt(
  request: ModelProviderRequest,
): ProviderPrompt {
  const allowedTools = request.tools.map(({ name, description, inputFields }) => ({
    name,
    description,
    inputFields,
  }));
  const system = [
    ...request.instructions,
    "Return one JSON object and no markdown or surrounding commentary.",
    "The object may contain only content, actionProposals, and candidateEvidence.",
    "actionProposals and candidateEvidence are always required arrays.",
    "Never return player effects, persistence commands, or Learner Model updates.",
    `Allowed action proposals: ${JSON.stringify(allowedTools)}.`,
  ].join("\n");
  const user = JSON.stringify({
    taskType: request.taskType,
    outputMode: request.outputMode,
    inputRefs: request.inputRefs,
    context: request.context,
  });
  return { system, user };
}

export function parseProviderJSON(text: string): unknown {
  if (text.trim().length === 0) {
    throw new Error("Model response is empty");
  }
  return JSON.parse(text);
}
