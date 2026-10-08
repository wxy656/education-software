import type {
  TeachingTaskType,
  TutorActionProposal,
} from "../modules/index.js";
import type { ModelCapability } from "./model-provider.js";

export interface TeachingTaskDefinition {
  taskType: TeachingTaskType;
  requiredCapabilities: readonly ModelCapability[];
  outputMode: "text" | "structured";
  requiredOutput: "content" | "practice" | "candidate_evidence";
  allowedActionKinds: readonly TutorActionProposal["kind"][];
  allowsCandidateEvidence: boolean;
  defaultTimeoutMs: number;
  instructions: readonly string[];
}

export const TEACHING_TASK_DEFINITIONS: Readonly<
  Record<TeachingTaskType, TeachingTaskDefinition>
> = {
  session_planning: {
    taskType: "session_planning",
    requiredCapabilities: ["text_generation", "structured_output"],
    outputMode: "structured",
    requiredOutput: "content",
    allowedActionKinds: [],
    allowsCandidateEvidence: false,
    defaultTimeoutMs: 30_000,
    instructions: [
      "Prepare bounded teaching guidance from the supplied session inputs.",
      "Do not control playback or modify durable learner state.",
    ],
  },
  in_session_question: {
    taskType: "in_session_question",
    requiredCapabilities: ["text_generation"],
    outputMode: "text",
    requiredOutput: "content",
    allowedActionKinds: [
      "request_pause",
      "request_resume",
      "request_review",
      "present_prompt",
    ],
    allowsCandidateEvidence: false,
    defaultTimeoutMs: 30_000,
    instructions: [
      "Answer the learner using only the supplied course and session context.",
      "Playback changes are proposals for Tutor Runtime, never direct effects.",
    ],
  },
  answer_review: {
    taskType: "answer_review",
    requiredCapabilities: ["text_generation", "structured_output"],
    outputMode: "structured",
    requiredOutput: "content",
    allowedActionKinds: ["present_prompt"],
    allowsCandidateEvidence: true,
    defaultTimeoutMs: 30_000,
    instructions: [
      "Review the answer to the exact supplied question using its recorded assessmentBasis only.",
      "Return answerReview: {intent: answer|question|mixed, judgment: correct|incorrect|partial|insufficient|not_answer, rationale: string}.",
      "A question is not a wrong answer: use question/not_answer; mixed input can contain both an answer and a question.",
      "If assessmentBasis is insufficient, use insufficient or not_answer, explain the limitation and clarify instead of guessing correctness.",
      "Explain feedback in content; use present_prompt for a follow-up without replacing the original question. Never claim mastery.",
      "Candidate evidence is optional, must cite the presented question and answer events, and must remain unresolved. No durable state or memory writes.",
    ],
  },
  practice_generation: {
    taskType: "practice_generation",
    requiredCapabilities: ["structured_output"],
    outputMode: "structured",
    requiredOutput: "practice",
    allowedActionKinds: ["present_prompt", "present_practice"],
    allowsCandidateEvidence: false,
    defaultTimeoutMs: 15_000,
    instructions: [
      "Propose practice that follows the Session Plan assessment boundary.",
      "Return a proposal only; Tutor Runtime decides whether to present it.",
    ],
  },
  evidence_proposal: {
    taskType: "evidence_proposal",
    requiredCapabilities: ["structured_output"],
    outputMode: "structured",
    requiredOutput: "candidate_evidence",
    allowedActionKinds: [],
    allowsCandidateEvidence: true,
    defaultTimeoutMs: 15_000,
    instructions: [
      "Propose traceable candidate learning evidence from referenced events.",
      "Evidence must remain candidate and cannot update Learner Model.",
    ],
  },
  session_summary: {
    taskType: "session_summary",
    requiredCapabilities: ["text_generation"],
    outputMode: "text",
    requiredOutput: "content",
    allowedActionKinds: [],
    allowsCandidateEvidence: false,
    defaultTimeoutMs: 20_000,
    instructions: [
      "Summarize the session from supplied facts and accepted state only.",
      "Do not infer or persist a new Learner Model state.",
    ],
  },
};

export function getTeachingTaskDefinition(
  taskType: TeachingTaskType,
): TeachingTaskDefinition {
  return TEACHING_TASK_DEFINITIONS[taskType];
}
