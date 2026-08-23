import type { TutorActionProposal } from "../modules/index.js";
import type { TutorToolDefinition } from "./model-provider.js";

const TOOL_DEFINITIONS: Readonly<
  Record<TutorActionProposal["kind"], TutorToolDefinition>
> = {
  request_pause: {
    name: "request_pause",
    description: "Propose pausing playback for a stated teaching reason.",
    inputFields: ["reason"],
  },
  request_resume: {
    name: "request_resume",
    description: "Propose resuming playback for a stated teaching reason.",
    inputFields: ["reason"],
  },
  request_review: {
    name: "request_review",
    description: "Propose reviewing a Course Package media segment.",
    inputFields: ["mediaSegmentId", "reason"],
  },
  present_prompt: {
    name: "present_prompt",
    description: "Propose a learner-visible prompt.",
    inputFields: ["content"],
  },
  present_practice: {
    name: "present_practice",
    description: "Propose a planned assessment by logical reference.",
    inputFields: ["assessmentRef"],
  },
};

export function getTutorToolDefinitions(
  allowedKinds: readonly TutorActionProposal["kind"][],
): TutorToolDefinition[] {
  return allowedKinds.map((kind) => TOOL_DEFINITIONS[kind]);
}
