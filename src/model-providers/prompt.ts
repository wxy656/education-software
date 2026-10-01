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
    type: "object",
    description,
    additionalProperties: false,
    properties: {
      kind: { const: name },
      ...Object.fromEntries(inputFields.map(field => [field, { type: "string", minLength: 1 }])),
    },
    required: ["kind", ...inputFields],
  }));
  const system = [
    ...request.instructions,
    "Return one JSON object and no markdown or surrounding commentary.",
    "Write the content property first, before actionProposals and candidateEvidence, so the answer can be read aloud as it arrives.",
    "The object may contain only content, actionProposals, and candidateEvidence.",
    "actionProposals and candidateEvidence are always required arrays.",
    'For a plain answer, use {"content":"your answer","actionProposals":[],"candidateEvidence":[]}.',
    "Each action proposal must use kind and its required fields directly on the same object. Do not wrap fields in name, inputFields, arguments, or parameters.",
    "Only propose an action when needed. Use existing mediaSegmentId and assessmentId values from the supplied context for mediaSegmentId and assessmentRef.",
    ...(request.taskType !== "evidence_proposal" ? ["candidateEvidence must be an empty array for this task."] : []),
    "Never return player effects, persistence commands, or Learner Model updates.",
    `Each action must match one of these JSON schemas (an empty list means no actions are allowed): ${JSON.stringify(allowedTools)}.`,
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
