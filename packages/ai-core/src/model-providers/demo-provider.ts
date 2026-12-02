import type { LearningEvidence, ProviderCapability } from "@education-software/contracts";
import {
  CONTRACT_SCHEMA_VERSION,
  createEntityId,
} from "@education-software/contracts/primitives";
import type {
  ModelProvider,
  ModelProviderRequest,
  ModelProviderResult,
} from "../ai-harness/index.js";
import { createModelCapability, MODEL_PROVIDER_IDS } from "./capabilities.js";

const EVENT_REF_PATTERN =
  /^learning-event:\/\/(event_[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sectionValue(
  request: ModelProviderRequest,
  name: ModelProviderRequest["context"][number]["name"],
): unknown {
  return request.context.find((section) => section.name === name)?.value;
}

function stringProperty(value: unknown, property: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const candidate = value[property];
  return typeof candidate === "string" && candidate.length > 0
    ? candidate
    : undefined;
}

function firstArrayRecord(
  value: unknown,
  property: string,
): Record<string, unknown> | undefined {
  if (!isRecord(value) || !Array.isArray(value[property])) return undefined;
  const first = value[property][0];
  return isRecord(first) ? first : undefined;
}

export interface DemoModelProviderOptions {
  providerId?: string;
  modelRef?: string;
  now?: () => Date;
}

export class DemoModelProvider implements ModelProvider {
  readonly capability: ProviderCapability;
  readonly modelRef: string;
  readonly #now: () => Date;

  constructor(options: DemoModelProviderOptions = {}) {
    this.modelRef = options.modelRef ?? "deterministic-demo-v1";
    this.#now = options.now ?? (() => new Date());
    this.capability = createModelCapability({
      providerId: options.providerId ?? MODEL_PROVIDER_IDS.demo,
      providerClass: "demo",
      displayName: "Deterministic Demo Provider",
      supportedTasks: ["text_generation", "structured_output"],
      authMode: "none",
      health: "available",
      latencyClass: "interactive",
      localExecution: true,
    });
  }

  async invoke(
    request: ModelProviderRequest,
    options: { signal: AbortSignal },
  ): Promise<ModelProviderResult> {
    if (options.signal.aborted) {
      return {
        ok: false,
        code: "cancelled",
        message: "Demo invocation was cancelled",
        recoverable: false,
      };
    }

    const sessionPlan = sectionValue(request, "session_plan");
    const courseFacts = sectionValue(request, "course_facts");
    const learner = sectionValue(request, "learner_snapshot");
    const course = isRecord(courseFacts) ? courseFacts.course : undefined;
    const courseTitle = stringProperty(course, "title") ?? "the selected course";
    const liveInput = sectionValue(request, "live_input");

    switch (request.taskType) {
      case "session_planning":
        return {
          ok: true,
          output: {
            content: `Demo preparation is ready for ${courseTitle}.`,
            actionProposals: [],
            candidateEvidence: [],
          },
        };
      case "in_session_question":
        return {
          ok: true,
          output: {
            content: `Demo tutor received: ${typeof liveInput === "string" ? liveInput : "the learner question"}`,
            actionProposals: [],
            candidateEvidence: [],
          },
        };
      case "answer_review":
        return { ok: true, output: {
          content: "演示模式已记录回答，尚不能判断对错。可以说说你的思路吗？",
          answerReview: { intent: "answer", judgment: "insufficient", rationale: "Demo provider does not grade answers." },
          actionProposals: [], candidateEvidence: [],
        } };
      case "practice_generation": {
        const assessment = firstArrayRecord(sessionPlan, "assessmentPlan");
        const assessmentRef = stringProperty(assessment, "assessmentId");
        if (assessmentRef === undefined) {
          return {
            ok: false,
            code: "missing_planned_assessment",
            message: "Demo practice requires a planned assessment",
            recoverable: false,
          };
        }
        return {
          ok: true,
          output: {
            actionProposals: [{ kind: "present_practice", assessmentRef }],
            candidateEvidence: [],
          },
        };
      }
      case "evidence_proposal": {
        const sessionId = stringProperty(sessionPlan, "sessionId");
        const learnerId = stringProperty(learner, "learnerId");
        const objective = firstArrayRecord(sessionPlan, "learningObjectives");
        const conceptId = stringProperty(objective, "conceptId");
        const eventIds = request.inputRefs.flatMap((ref) => {
          const match = EVENT_REF_PATTERN.exec(ref);
          return match?.[1] === undefined ? [] : [match[1]];
        });
        if (
          sessionId === undefined ||
          learnerId === undefined ||
          conceptId === undefined ||
          eventIds.length === 0
        ) {
          return {
            ok: false,
            code: "missing_evidence_source",
            message: "Demo evidence requires a learning-event logical reference",
            recoverable: false,
          };
        }
        const evidence: LearningEvidence = {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          evidenceId: createEntityId("evidence"),
          sessionId,
          learnerId,
          conceptId,
          createdAt: this.#now().toISOString(),
          eventIds,
          evidenceType: "observed_explanation",
          judgment: "inconclusive",
          independence: "not_observable",
          confidence: 0,
          rationale: "Deterministic demo evidence requires later evaluation.",
          proposedBy: "ai_harness",
          status: "candidate",
        };
        return {
          ok: true,
          output: { actionProposals: [], candidateEvidence: [evidence] },
        };
      }
      case "session_summary":
        return {
          ok: true,
          output: {
            content: `Demo summary completed for ${courseTitle}.`,
            actionProposals: [],
            candidateEvidence: [],
          },
        };
    }
  }
}
