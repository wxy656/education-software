import {
  createEntityId,
  type LearnerModel,
  type LearningEvent,
  type LearningEvidence,
  type SessionPlan,
  type TutorProfile,
  validateContract,
} from "../contracts/index.js";
import type {
  AdjustSessionPlanRequest,
  CoursePlanDraft,
  CreateSessionPlanRequest,
  InvocationOptions,
  ModuleFailure,
  ModuleResult,
  SessionPlannerPort,
} from "../modules/index.js";
import { buildCoursePlanDraft } from "./draft.js";

type ObjectivePriority = SessionPlan["learningObjectives"][number]["priority"];
type ConceptState = LearnerModel["conceptStates"][number];

interface AdjustmentChange {
  policyVersion: string;
  evidenceId: string;
  judgment: LearningEvidence["judgment"];
  actions: string[];
}

export interface DeterministicSessionPlannerOptions {
  createSessionId?: () => string;
  now?: () => string;
  masteryConfidenceThreshold?: number;
}

function failure(
  code: ModuleFailure["code"],
  message: string,
  recoverable = false,
  details?: Record<string, unknown>,
): ModuleResult<never> {
  return {
    ok: false,
    error: {
      code,
      message,
      recoverable,
      ...(details ? { details } : {}),
    },
  };
}

function cancelled(signal: AbortSignal | undefined): ModuleResult<never> | undefined {
  return signal?.aborted
    ? failure("cancelled", "Session planning was cancelled", true)
    : undefined;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function draftsEqual(left: CoursePlanDraft, right: CoursePlanDraft): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function validateContractInput(
  name: "learnerModel" | "tutorProfile" | "sessionPlan" | "learningEvent" | "learningEvidence",
  value: unknown,
): ModuleResult<never> | undefined {
  const result = validateContract(name, value);
  return result.ok
    ? undefined
    : failure("invalid_input", `${name} failed contract validation`, false, {
        errors: result.errors,
      });
}

function conceptStateMap(model: LearnerModel): ModuleResult<Map<string, ConceptState>> {
  const states = new Map<string, ConceptState>();
  for (const state of model.conceptStates) {
    if (states.has(state.conceptId)) {
      return failure(
        "invalid_input",
        `Learner Model contains duplicate state for ${state.conceptId}`,
      );
    }
    states.set(state.conceptId, state);
  }
  return { ok: true, value: states };
}

function priorityForState(
  state: ConceptState | undefined,
  masteryConfidenceThreshold: number,
): ObjectivePriority {
  if (!state || state.status === "unknown") return "medium";
  if (state.status === "review_due" || state.status === "unstable") {
    return "high";
  }
  if (state.status === "learning") return "high";
  return state.confidence >= masteryConfidenceThreshold ? "low" : "medium";
}

function isSecurelyMastered(
  state: ConceptState | undefined,
  masteryConfidenceThreshold: number,
): boolean {
  return (
    state?.status === "mastered" &&
    state.confidence >= masteryConfidenceThreshold
  );
}

function shouldPlanIntervention(
  frequency: TutorProfile["interventionPolicy"]["frequency"],
  priority: ObjectivePriority,
): boolean {
  if (frequency === "high") return true;
  if (frequency === "medium") return priority !== "low";
  return priority === "high";
}

function parseAdjustmentChange(change: string): AdjustmentChange | undefined {
  try {
    const parsed = JSON.parse(change) as Partial<AdjustmentChange>;
    if (
      typeof parsed.policyVersion === "string" &&
      typeof parsed.evidenceId === "string" &&
      typeof parsed.judgment === "string" &&
      Array.isArray(parsed.actions)
    ) {
      return parsed as AdjustmentChange;
    }
  } catch {
    // Older or externally authored plans may use human-readable change text.
  }
  return undefined;
}

export class DeterministicSessionPlanner implements SessionPlannerPort {
  readonly #createSessionId: () => string;
  readonly #now: () => string;
  readonly #masteryConfidenceThreshold: number;

  constructor(options: DeterministicSessionPlannerOptions = {}) {
    this.#createSessionId =
      options.createSessionId ?? (() => createEntityId("session"));
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#masteryConfidenceThreshold =
      options.masteryConfidenceThreshold ?? 0.8;
    if (
      !Number.isFinite(this.#masteryConfidenceThreshold) ||
      this.#masteryConfidenceThreshold < 0 ||
      this.#masteryConfidenceThreshold > 1
    ) {
      throw new TypeError("masteryConfidenceThreshold must be between 0 and 1");
    }
  }

  async createPlan(
    request: CreateSessionPlanRequest,
    options: InvocationOptions = {},
  ): Promise<ModuleResult<SessionPlan>> {
    const cancelledResult = cancelled(options.signal);
    if (cancelledResult) return cancelledResult;

    try {
      if (!request.plannerPolicyVersion?.trim()) {
        return failure("invalid_input", "Planner policy version is required");
      }
      const learnerFailure = validateContractInput(
        "learnerModel",
        request.learnerModel,
      );
      if (learnerFailure) return learnerFailure;
      const tutorFailure = validateContractInput(
        "tutorProfile",
        request.tutorProfile,
      );
      if (tutorFailure) return tutorFailure;

      const draftResult = buildCoursePlanDraft(
        request.coursePackage,
        request.lessonId,
      );
      if (!draftResult.ok) return draftResult;
      const draft = request.coursePlanDraft ?? draftResult.value;
      if (!draftsEqual(draft, draftResult.value)) {
        return failure(
          "invalid_input",
          "Course plan draft does not match the supplied Course Package and lesson",
        );
      }

      const statesResult = conceptStateMap(request.learnerModel);
      if (!statesResult.ok) return statesResult;
      const states = statesResult.value;
      const maximumHints = Math.max(
        ...request.tutorProfile.hintLadder.map(({ level }) => level),
      );
      const priorities = new Map<string, ObjectivePriority>();
      for (const concept of draft.concepts) {
        priorities.set(
          concept.conceptId,
          priorityForState(
            states.get(concept.conceptId),
            this.#masteryConfidenceThreshold,
          ),
        );
      }

      const prerequisiteConceptIds = unique(
        draft.concepts.flatMap(({ prerequisiteConceptIds }) =>
          prerequisiteConceptIds,
        ),
      );
      const conceptsById = new Map(
        request.coursePackage.concepts.map((concept) => [
          concept.conceptId,
          concept,
        ]),
      );
      const prerequisiteChecks: SessionPlan["prerequisiteChecks"] = [];
      for (const conceptId of prerequisiteConceptIds) {
        const concept = conceptsById.get(conceptId);
        if (!concept) {
          return failure(
            "invalid_input",
            `Course plan draft references unavailable prerequisite ${conceptId}`,
          );
        }
        if (
          isSecurelyMastered(
            states.get(conceptId),
            this.#masteryConfidenceThreshold,
          )
        ) {
          continue;
        }
        prerequisiteChecks.push({
          assessmentId: `prerequisite-${conceptId}`,
          conceptId,
          purpose: `Check prerequisite: ${concept.title}`,
          successCriteria: concept.learningObjectives[0]!,
          maximumHints,
        });
      }

      const learningObjectives: SessionPlan["learningObjectives"] =
        draft.concepts.flatMap((concept) =>
          concept.learningObjectives.map((objective) => ({
            conceptId: concept.conceptId,
            objective,
            priority: priorities.get(concept.conceptId)!,
          })),
        );
      const priorityFocusSegments = unique(
        draft.concepts
          .filter(({ conceptId }) => priorities.get(conceptId) !== "low")
          .flatMap(({ mediaSegmentIds }) => mediaSegmentIds),
      );
      const allDraftSegments = unique(
        draft.concepts.flatMap(({ mediaSegmentIds }) => mediaSegmentIds),
      );
      const lesson = request.coursePackage.lessons.find(
        ({ lessonId }) => lessonId === draft.lessonId,
      )!;
      const focusMediaSegmentIds =
        priorityFocusSegments.length > 0
          ? priorityFocusSegments
          : allDraftSegments.length > 0
            ? allDraftSegments
            : [...lesson.mediaSegmentIds];

      const trigger =
        request.tutorProfile.interventionPolicy.allowedTriggers[0]!;
      const plannedInterventions: SessionPlan["plannedInterventions"] = [];
      for (const concept of draft.concepts) {
        const priority = priorities.get(concept.conceptId)!;
        const mediaSegmentId = concept.mediaSegmentIds[0];
        if (
          !mediaSegmentId ||
          !shouldPlanIntervention(
            request.tutorProfile.interventionPolicy.frequency,
            priority,
          )
        ) {
          continue;
        }
        plannedInterventions.push({
          interventionId: `intervention-${concept.conceptId}`,
          mediaSegmentId,
          condition: `${trigger}; priority=${priority}; cooldownMs=${request.tutorProfile.interventionPolicy.cooldownMs}`,
          action: request.coursePackage.mediaSegments.find(item => item.mediaSegmentId === mediaSegmentId)?.questionCue?.question
            ?? `Check objective: ${concept.learningObjectives[0]!}`,
        });
      }

      const assessmentPlan: SessionPlan["assessmentPlan"] =
        draft.concepts.map((concept) => {
          const state = states.get(concept.conceptId);
          return {
            assessmentId: `assessment-${concept.conceptId}`,
            conceptId: concept.conceptId,
            purpose: `Verify objective: ${concept.learningObjectives[0]!}`,
            successCriteria: `independentSuccesses>=${request.tutorProfile.masteryPolicy.minimumIndependentSuccesses}; transferTask=${request.tutorProfile.masteryPolicy.requireTransferTask ? "required" : "not_required"}`,
            maximumHints: isSecurelyMastered(
              state,
              this.#masteryConfidenceThreshold,
            )
              ? 0
              : maximumHints,
          };
        });

      const signalCancellation = cancelled(options.signal);
      if (signalCancellation) return signalCancellation;
      const plan: SessionPlan = {
        schemaVersion: "1.0.0",
        sessionId: this.#createSessionId(),
        courseId: draft.courseId,
        lessonId: draft.lessonId,
        learnerId: request.learnerModel.learnerId,
        tutorProfileId: request.tutorProfile.tutorProfileId,
        tutorProfileVersion: request.tutorProfile.profileVersion,
        generatedAt: this.#now(),
        status: "planned",
        inputs: {
          coursePackageSchemaVersion: draft.coursePackageSchemaVersion,
          learnerRevision: request.learnerModel.revision,
          plannerPolicyVersion: request.plannerPolicyVersion,
        },
        learningObjectives,
        prerequisiteChecks,
        focusMediaSegmentIds,
        plannedInterventions,
        assessmentPlan,
        adjustments: [],
      };
      const planFailure = validateContractInput("sessionPlan", plan);
      return planFailure ?? { ok: true, value: plan };
    } catch {
      return failure(
        "internal_error",
        "Session Planner could not create a plan",
        true,
      );
    }
  }

  async adjustPlan(
    request: AdjustSessionPlanRequest,
    options: InvocationOptions = {},
  ): Promise<ModuleResult<SessionPlan>> {
    const cancelledResult = cancelled(options.signal);
    if (cancelledResult) return cancelledResult;

    try {
      const planFailure = validateContractInput(
        "sessionPlan",
        request.currentPlan,
      );
      if (planFailure) return planFailure;
      if (request.currentPlan.status === "completed") {
        return failure("conflict", "A completed Session Plan cannot be adjusted");
      }

      const eventsById = new Map<string, LearningEvent>();
      for (const event of request.newEvents) {
        const eventFailure = validateContractInput("learningEvent", event);
        if (eventFailure) return eventFailure;
        if (eventsById.has(event.eventId)) {
          return failure(
            "invalid_input",
            `Learning Event ${event.eventId} was supplied more than once`,
          );
        }
        if (
          event.sessionId !== request.currentPlan.sessionId ||
          event.learnerId !== request.currentPlan.learnerId ||
          event.lessonId !== request.currentPlan.lessonId
        ) {
          return failure(
            "invalid_input",
            `Learning Event ${event.eventId} does not belong to the current Session`,
          );
        }
        eventsById.set(event.eventId, event);
      }

      const relevantConceptIds = new Set([
        ...request.currentPlan.learningObjectives.map(({ conceptId }) =>
          conceptId,
        ),
        ...request.currentPlan.prerequisiteChecks.map(({ conceptId }) =>
          conceptId,
        ),
        ...request.currentPlan.assessmentPlan.map(({ conceptId }) => conceptId),
      ]);
      const evidenceIds = new Set<string>();
      for (const evidence of request.acceptedEvidence) {
        const evidenceFailure = validateContractInput(
          "learningEvidence",
          evidence,
        );
        if (evidenceFailure) return evidenceFailure;
        if (evidenceIds.has(evidence.evidenceId)) {
          return failure(
            "invalid_input",
            `Learning Evidence ${evidence.evidenceId} was supplied more than once`,
          );
        }
        evidenceIds.add(evidence.evidenceId);
        if (evidence.status !== "accepted" || !evidence.resolution) {
          return failure(
            "invalid_input",
            `Learning Evidence ${evidence.evidenceId} is not accepted`,
          );
        }
        if (
          evidence.sessionId !== request.currentPlan.sessionId ||
          evidence.learnerId !== request.currentPlan.learnerId ||
          !relevantConceptIds.has(evidence.conceptId)
        ) {
          return failure(
            "invalid_input",
            `Learning Evidence ${evidence.evidenceId} is outside the current plan`,
          );
        }
        const sourceEvents = evidence.eventIds.map((eventId) =>
          eventsById.get(eventId),
        );
        if (sourceEvents.some((event) => !event)) {
          return failure(
            "invalid_input",
            `Learning Evidence ${evidence.evidenceId} has an unavailable source event`,
          );
        }
        if (
          !sourceEvents.some((event) =>
            event!.conceptIds.includes(evidence.conceptId),
          )
        ) {
          return failure(
            "invalid_input",
            `Learning Evidence ${evidence.evidenceId} is not linked to its concept by a source event`,
          );
        }
      }

      const processedEvidenceIds = new Set(
        request.currentPlan.adjustments
          .map(({ change }) => parseAdjustmentChange(change)?.evidenceId)
          .filter((evidenceId): evidenceId is string => Boolean(evidenceId)),
      );
      const nextPlan = structuredClone(request.currentPlan);
      const orderedEvidence = [...request.acceptedEvidence].sort(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) ||
          left.evidenceId.localeCompare(right.evidenceId),
      );

      for (const evidence of orderedEvidence) {
        const signalCancellation = cancelled(options.signal);
        if (signalCancellation) return signalCancellation;
        if (processedEvidenceIds.has(evidence.evidenceId)) continue;

        const actions: string[] = [];
        if (
          evidence.judgment === "shows_partial_understanding" ||
          evidence.judgment === "shows_misconception"
        ) {
          for (const objective of nextPlan.learningObjectives) {
            if (objective.conceptId === evidence.conceptId && objective.priority !== "high") {
              objective.priority = "high";
              actions.push("raise_objective_priority");
            }
          }
          const assessmentId = `reassessment-${evidence.evidenceId}`;
          if (
            nextPlan.learningObjectives.some(
              ({ conceptId }) => conceptId === evidence.conceptId,
            ) &&
            !nextPlan.assessmentPlan.some(
              (assessment) => assessment.assessmentId === assessmentId,
            )
          ) {
            const existing = nextPlan.assessmentPlan.find(
              ({ conceptId }) => conceptId === evidence.conceptId,
            );
            nextPlan.assessmentPlan.push({
              assessmentId,
              conceptId: evidence.conceptId,
              purpose: `Recheck after ${evidence.judgment}`,
              successCriteria:
                existing?.successCriteria ?? "Independent successful response",
              maximumHints: Math.max(existing?.maximumHints ?? 0, 1),
            });
            actions.push("add_reassessment");
          }
        } else if (
          evidence.judgment === "supports_mastery" &&
          evidence.independence === "independent" &&
          evidence.confidence >= this.#masteryConfidenceThreshold
        ) {
          for (const objective of nextPlan.learningObjectives) {
            if (objective.conceptId === evidence.conceptId && objective.priority !== "low") {
              objective.priority = "low";
              actions.push("lower_objective_priority");
            }
          }
          const previousCount = nextPlan.prerequisiteChecks.length;
          nextPlan.prerequisiteChecks = nextPlan.prerequisiteChecks.filter(
            ({ conceptId }) => conceptId !== evidence.conceptId,
          );
          if (nextPlan.prerequisiteChecks.length !== previousCount) {
            actions.push("remove_prerequisite_check");
          }
        }

        const recordedActions = unique(actions);
        if (recordedActions.length === 0) continue;
        const change: AdjustmentChange = {
          policyVersion: request.currentPlan.inputs.plannerPolicyVersion,
          evidenceId: evidence.evidenceId,
          judgment: evidence.judgment,
          actions: recordedActions,
        };
        nextPlan.adjustments.push({
          adjustedAt: this.#now(),
          reasonEventIds: [...evidence.eventIds],
          change: JSON.stringify(change),
        });
        processedEvidenceIds.add(evidence.evidenceId);
      }

      const outputFailure = validateContractInput("sessionPlan", nextPlan);
      return outputFailure ?? { ok: true, value: nextPlan };
    } catch {
      return failure(
        "internal_error",
        "Session Planner could not adjust the plan",
        true,
      );
    }
  }
}
