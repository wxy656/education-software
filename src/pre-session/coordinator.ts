import {
  createEntityId,
  type AICallTrace,
  type LearningEvent,
  validateContract,
} from "../contracts/index.js";
import type {
  AIHarnessPort,
  InvocationOptions,
  ModuleFailure,
  ModuleResult,
  SessionPlannerPort,
} from "../modules/index.js";
import type {
  CreatePreSessionStartEventRequest,
  CreateWarmupResponseEventRequest,
  CreateWarmupSkipEventRequest,
  PreparedPreSession,
  PreparePreSessionRequest,
  PreSessionOverview,
  PreSessionWarmupPolicy,
} from "./types.js";

type NewLearningEvent = Omit<LearningEvent, "schemaVersion">;

export interface PreSessionCoordinatorOptions {
  planner: SessionPlannerPort;
  aiHarness: AIHarnessPort;
  warmupPolicy?: Partial<PreSessionWarmupPolicy>;
  createEventId?: () => string;
  now?: () => string;
}

const DEFAULT_WARMUP_POLICY: PreSessionWarmupPolicy = {
  visibility: "when_prerequisite_checks",
  maximumQuestions: 2,
  allowSkip: true,
};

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

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function traceFromFailure(details: Record<string, unknown> | undefined):
  | AICallTrace
  | undefined {
  const trace = details?.trace;
  const validation = validateContract("aiCallTrace", trace);
  return validation.ok ? (trace as AICallTrace) : undefined;
}

function eventValidation(event: LearningEvent): ModuleResult<LearningEvent> {
  const validation = validateContract("learningEvent", event);
  return validation.ok
    ? { ok: true, value: event }
    : failure("internal_error", "Pre-session event failed contract validation", true, {
        errors: validation.errors,
      });
}

function assertSequence(sequence: number): ModuleResult<never> | undefined {
  return Number.isInteger(sequence) && sequence >= 0
    ? undefined
    : failure("invalid_input", "Event sequence must be a non-negative integer");
}

export class PreSessionCoordinator {
  readonly #planner: SessionPlannerPort;
  readonly #aiHarness: AIHarnessPort;
  readonly #warmupPolicy: PreSessionWarmupPolicy;
  readonly #createEventId: () => string;
  readonly #now: () => string;

  constructor(options: PreSessionCoordinatorOptions) {
    this.#planner = options.planner;
    this.#aiHarness = options.aiHarness;
    this.#warmupPolicy = {
      ...DEFAULT_WARMUP_POLICY,
      ...options.warmupPolicy,
      allowSkip: true,
    };
    if (
      !Number.isInteger(this.#warmupPolicy.maximumQuestions) ||
      this.#warmupPolicy.maximumQuestions < 1 ||
      this.#warmupPolicy.maximumQuestions > 2
    ) {
      throw new TypeError("Pre-session warmup must contain between one and two questions");
    }
    this.#createEventId = options.createEventId ?? (() => createEntityId("event"));
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  async prepare(
    request: PreparePreSessionRequest,
    options: InvocationOptions = {},
  ): Promise<ModuleResult<PreparedPreSession>> {
    if (options.signal?.aborted) {
      return failure("cancelled", "Pre-session preparation was cancelled", true);
    }
    const planResult = await this.#planner.createPlan(request, options);
    if (!planResult.ok) return planResult;
    const plan = planResult.value;
    const sessionStarted = this.#event({
      eventId: this.#createEventId(),
      sessionId: plan.sessionId,
      learnerId: plan.learnerId,
      lessonId: plan.lessonId,
      occurredAt: this.#now(),
      sequence: 0,
      kind: "session.started",
      actor: "tutor_runtime",
      conceptIds: unique(plan.learningObjectives.map(({ conceptId }) => conceptId)),
      parentEventIds: [],
      payload: {
        phase: "pre_session",
        preparationStatus: "started",
      },
    });
    if (!sessionStarted.ok) return sessionStarted;

    const aiResult = await this.#aiHarness.executeTeachingTask(
      {
        taskType: "session_planning",
        sessionPlan: plan,
        coursePackage: request.coursePackage,
        learnerModel: request.learnerModel,
        tutorProfile: request.tutorProfile,
        contextRefs: [
          `course-package://${plan.courseId}/lessons/${plan.lessonId}`,
          `learner-model://${plan.learnerId}/revisions/${plan.inputs.learnerRevision}`,
          `session-plan://${plan.sessionId}`,
        ],
      },
      options,
    );
    if (!aiResult.ok && aiResult.error.code === "cancelled") {
      return failure("cancelled", "Pre-session preparation was cancelled", true);
    }
    if (!aiResult.ok && aiResult.error.code === "invalid_input") {
      return failure(
        "internal_error",
        "Background preparation received inconsistent Session inputs",
        true,
        aiResult.error.details,
      );
    }

    const trace = aiResult.ok
      ? aiResult.value.trace
      : traceFromFailure(aiResult.error.details);
    const preparationMode = aiResult.ok
      ? "ai_augmented" as const
      : "deterministic_fallback" as const;
    const aiCompleted = this.#event({
      eventId: this.#createEventId(),
      sessionId: plan.sessionId,
      learnerId: plan.learnerId,
      lessonId: plan.lessonId,
      occurredAt: this.#now(),
      sequence: 1,
      kind: "ai.call_completed",
      actor: "ai_harness",
      conceptIds: unique(plan.learningObjectives.map(({ conceptId }) => conceptId)),
      parentEventIds: [sessionStarted.value.eventId],
      payload: aiResult.ok
        ? {
            phase: "pre_session",
            taskType: "session_planning",
            status: "completed",
            traceId: aiResult.value.trace.traceId,
            outcome: aiResult.value.trace.outcome,
            preparationMode,
          }
        : {
            phase: "pre_session",
            taskType: "session_planning",
            status: "failed",
            failureCode: aiResult.error.code,
            recoverable: aiResult.error.recoverable,
            preparationMode,
            ...(trace ? { traceId: trace.traceId, outcome: trace.outcome } : {}),
          },
    });
    if (!aiCompleted.ok) return aiCompleted;

    const overview = this.#overview(plan);
    const items = this.#warmupPolicy.visibility === "when_prerequisite_checks"
      ? plan.prerequisiteChecks
          .slice(0, this.#warmupPolicy.maximumQuestions)
          .map((check) => ({
            assessmentId: check.assessmentId,
            conceptId: check.conceptId,
            prompt: check.purpose,
            successCriteria: check.successCriteria,
            maximumHints: check.maximumHints,
          }))
      : [];
    return {
      ok: true,
      value: {
        plan,
        runtimeState: {
          sessionId: plan.sessionId,
          phase: "pre_session",
          sequence: 2,
        },
        overview,
        warmup: {
          visible: items.length > 0,
          allowSkip: true,
          maximumQuestions: this.#warmupPolicy.maximumQuestions,
          items,
        },
        preparationMode,
        ...(aiResult.ok && aiResult.value.content
          ? { preparationGuidance: aiResult.value.content }
          : {}),
        ...(trace ? { aiCallTrace: trace } : {}),
        initialEvents: [sessionStarted.value, aiCompleted.value],
      },
    };
  }

  createWarmupResponseEvent(
    request: CreateWarmupResponseEventRequest,
  ): ModuleResult<LearningEvent> {
    const sequenceFailure = assertSequence(request.sequence);
    if (sequenceFailure) return sequenceFailure;
    const item = request.prepared.warmup.items.find(
      ({ assessmentId }) => assessmentId === request.assessmentId,
    );
    if (!item) {
      return failure(
        "not_found",
        `Warmup assessment ${request.assessmentId} is outside this Session`,
      );
    }
    const response = request.response.trim();
    if (response.length === 0 || response.length > 2_000) {
      return failure(
        "invalid_input",
        "Warmup response must contain between 1 and 2000 characters",
      );
    }
    return this.#event({
      eventId: this.#createEventId(),
      sessionId: request.prepared.plan.sessionId,
      learnerId: request.prepared.plan.learnerId,
      lessonId: request.prepared.plan.lessonId,
      occurredAt: this.#now(),
      sequence: request.sequence,
      kind: "learner.response",
      actor: "learner",
      conceptIds: [item.conceptId],
      parentEventIds: request.parentEventId ? [request.parentEventId] : [],
      payload: {
        phase: "pre_session",
        assessmentId: item.assessmentId,
        response,
        resultStatus: "ungraded",
        eligibleForLearnerModelUpdate: false,
      },
    });
  }

  createWarmupSkipEvent(
    request: CreateWarmupSkipEventRequest,
  ): ModuleResult<LearningEvent> {
    const sequenceFailure = assertSequence(request.sequence);
    if (sequenceFailure) return sequenceFailure;
    const assessmentIds = unique(request.assessmentIds);
    if (assessmentIds.length === 0) {
      return failure("invalid_input", "At least one warmup assessment is required");
    }
    const itemsById = new Map(
      request.prepared.warmup.items.map((item) => [item.assessmentId, item]),
    );
    if (assessmentIds.some((assessmentId) => !itemsById.has(assessmentId))) {
      return failure("invalid_input", "Warmup skip references another Session");
    }
    return this.#event({
      eventId: this.#createEventId(),
      sessionId: request.prepared.plan.sessionId,
      learnerId: request.prepared.plan.learnerId,
      lessonId: request.prepared.plan.lessonId,
      occurredAt: this.#now(),
      sequence: request.sequence,
      kind: "learner.response",
      actor: "learner",
      conceptIds: unique(
        assessmentIds.map((assessmentId) => itemsById.get(assessmentId)!.conceptId),
      ),
      parentEventIds: request.parentEventId ? [request.parentEventId] : [],
      payload: {
        phase: "pre_session",
        assessmentIds,
        responseStatus: "skipped",
        eligibleForLearnerModelUpdate: false,
      },
    });
  }

  createStartVideoEvent(
    request: CreatePreSessionStartEventRequest,
  ): ModuleResult<LearningEvent> {
    const sequenceFailure = assertSequence(request.sequence);
    if (sequenceFailure) return sequenceFailure;
    const warmupIds = new Set(
      request.prepared.warmup.items.map(({ assessmentId }) => assessmentId),
    );
    const answeredAssessmentIds = unique(request.answeredAssessmentIds);
    const skippedAssessmentIds = unique(request.skippedAssessmentIds);
    if (
      [...answeredAssessmentIds, ...skippedAssessmentIds].some(
        (assessmentId) => !warmupIds.has(assessmentId),
      )
    ) {
      return failure("invalid_input", "Pre-session start references another warmup");
    }
    return this.#event({
      eventId: this.#createEventId(),
      sessionId: request.prepared.plan.sessionId,
      learnerId: request.prepared.plan.learnerId,
      lessonId: request.prepared.plan.lessonId,
      occurredAt: this.#now(),
      sequence: request.sequence,
      kind: "playback.started",
      actor: "tutor_runtime",
      conceptIds: unique(
        request.prepared.plan.learningObjectives.map(({ conceptId }) => conceptId),
      ),
      parentEventIds: request.parentEventId ? [request.parentEventId] : [],
      payload: {
        phase: "pre_session",
        positionMs: 0,
        answeredAssessmentIds,
        skippedAssessmentIds,
      },
    });
  }

  #overview(plan: PreparedPreSession["plan"]): PreSessionOverview {
    const priorityOrder = { high: 0, medium: 1, low: 2 } as const;
    return {
      focusObjectives: [...plan.learningObjectives].sort(
        (left, right) =>
          priorityOrder[left.priority] - priorityOrder[right.priority],
      ),
      interventionConditions: plan.plannedInterventions.map((item) => ({
        ...item,
      })),
      postSessionGoals: plan.assessmentPlan.map((assessment) => ({
        assessmentId: assessment.assessmentId,
        conceptId: assessment.conceptId,
        purpose: assessment.purpose,
        successCriteria: assessment.successCriteria,
      })),
    };
  }

  #event(event: NewLearningEvent): ModuleResult<LearningEvent> {
    return eventValidation({ schemaVersion: "1.0.0", ...event });
  }
}
