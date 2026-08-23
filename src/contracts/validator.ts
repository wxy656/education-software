import {
  Ajv2020,
  type ErrorObject,
  type ValidateFunction,
} from "ajv/dist/2020.js";

import {
  ContractSchemas,
  type AICallTrace,
  type ASRTranscript,
  type ContractName,
  type CoursePackage,
  type LearnerModel,
  type LearningEvent,
  type LearningEvidence,
  type ProviderCapability,
  type SessionPlan,
  type TutorProfile,
} from "./schemas.js";

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

export interface SessionExampleBundle {
  exampleId: string;
  coursePackage: CoursePackage;
  learnerBefore: LearnerModel;
  tutorProfile: TutorProfile;
  sessionPlan: SessionPlan;
  providerCapabilities: ProviderCapability[];
  aiCallTraces: AICallTrace[];
  asrTranscripts: ASRTranscript[];
  learningEvents: LearningEvent[];
  learningEvidence: LearningEvidence[];
  learnerAfter: LearnerModel;
}

const ajv = new Ajv2020({ allErrors: true, strict: true });
ajv.addFormat("date-time", {
  type: "string",
  validate(value: string) {
    return (
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
        value,
      ) && !Number.isNaN(Date.parse(value))
    );
  },
});

const validators = new Map<ContractName, ValidateFunction>();
for (const [name, schema] of Object.entries(ContractSchemas) as Array<
  [ContractName, (typeof ContractSchemas)[ContractName]]
>) {
  validators.set(name, ajv.compile(schema));
}

function formatErrors(errors: ErrorObject[] | null | undefined): string[] {
  return (errors ?? []).map((error) => {
    const location = error.instancePath || "/";
    return `${location} ${error.message ?? "is invalid"}`;
  });
}

export function validateContract(
  name: ContractName,
  value: unknown,
): ValidationResult {
  const validator = validators.get(name);
  if (!validator) {
    return { ok: false, errors: [`Unknown contract: ${name}`] };
  }
  const ok = validator(value);
  return { ok: Boolean(ok), errors: ok ? [] : formatErrors(validator.errors) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateBundleShape(value: unknown): string[] {
  if (!isRecord(value)) return ["Bundle must be an object"];

  const errors: string[] = [];
  const singles: Array<[string, ContractName]> = [
    ["coursePackage", "coursePackage"],
    ["learnerBefore", "learnerModel"],
    ["tutorProfile", "tutorProfile"],
    ["sessionPlan", "sessionPlan"],
    ["learnerAfter", "learnerModel"],
  ];
  const collections: Array<[string, ContractName]> = [
    ["providerCapabilities", "providerCapability"],
    ["aiCallTraces", "aiCallTrace"],
    ["asrTranscripts", "asrTranscript"],
    ["learningEvents", "learningEvent"],
    ["learningEvidence", "learningEvidence"],
  ];

  if (typeof value.exampleId !== "string" || value.exampleId.length === 0) {
    errors.push("/exampleId must be a non-empty string");
  }

  for (const [property, contractName] of singles) {
    const result = validateContract(contractName, value[property]);
    errors.push(...result.errors.map((error) => `/${property}${error}`));
  }

  for (const [property, contractName] of collections) {
    const items = value[property];
    if (!Array.isArray(items)) {
      errors.push(`/${property} must be an array`);
      continue;
    }
    items.forEach((item, index) => {
      const result = validateContract(contractName, item);
      errors.push(
        ...result.errors.map((error) => `/${property}/${index}${error}`),
      );
    });
  }

  return errors;
}

function duplicateValues(values: string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return [...duplicates];
}

function validateCourseReferences(
  bundle: SessionExampleBundle,
  errors: string[],
): void {
  const coursePackage = bundle.coursePackage;
  const courseId = coursePackage.course.courseId;
  const lessonIds = new Set(coursePackage.lessons.map((item) => item.lessonId));
  const conceptIds = new Set(coursePackage.concepts.map((item) => item.conceptId));
  const segmentIds = new Set(
    coursePackage.mediaSegments.map((item) => item.mediaSegmentId),
  );
  const materialIds = new Set(
    coursePackage.materials.map((item) => item.materialId),
  );

  const identityGroups: Array<[string, string[]]> = [
    ["lesson", coursePackage.lessons.map((item) => item.lessonId)],
    ["concept", coursePackage.concepts.map((item) => item.conceptId)],
    [
      "media segment",
      coursePackage.mediaSegments.map((item) => item.mediaSegmentId),
    ],
    ["material", coursePackage.materials.map((item) => item.materialId)],
  ];
  for (const [name, ids] of identityGroups) {
    for (const duplicate of duplicateValues(ids)) {
      errors.push(`Duplicate ${name} id: ${duplicate}`);
    }
  }

  for (const lesson of coursePackage.lessons) {
    if (lesson.courseId !== courseId) {
      errors.push(`Lesson ${lesson.lessonId} references another course`);
    }
    for (const conceptId of lesson.conceptIds) {
      if (!conceptIds.has(conceptId)) {
        errors.push(`Lesson ${lesson.lessonId} references missing concept ${conceptId}`);
      }
    }
    for (const segmentId of lesson.mediaSegmentIds) {
      if (!segmentIds.has(segmentId)) {
        errors.push(`Lesson ${lesson.lessonId} references missing segment ${segmentId}`);
      }
    }
    for (const materialId of lesson.materialIds) {
      if (!materialIds.has(materialId)) {
        errors.push(`Lesson ${lesson.lessonId} references missing material ${materialId}`);
      }
    }
  }

  for (const concept of coursePackage.concepts) {
    for (const prerequisiteId of concept.prerequisiteConceptIds) {
      if (!conceptIds.has(prerequisiteId)) {
        errors.push(
          `Concept ${concept.conceptId} references missing prerequisite ${prerequisiteId}`,
        );
      }
    }
  }

  for (const segment of coursePackage.mediaSegments) {
    if (segment.endMs <= segment.startMs) {
      errors.push(`Media segment ${segment.mediaSegmentId} has an invalid time range`);
    }
    if (!lessonIds.has(segment.lessonId)) {
      errors.push(
        `Media segment ${segment.mediaSegmentId} references missing lesson ${segment.lessonId}`,
      );
    }
    if (!materialIds.has(segment.materialId)) {
      errors.push(
        `Media segment ${segment.mediaSegmentId} references missing material ${segment.materialId}`,
      );
    }
    for (const conceptId of segment.conceptIds) {
      if (!conceptIds.has(conceptId)) {
        errors.push(
          `Media segment ${segment.mediaSegmentId} references missing concept ${conceptId}`,
        );
      }
    }
  }
}

function validatePlanReferences(
  bundle: SessionExampleBundle,
  errors: string[],
): void {
  const plan = bundle.sessionPlan;
  const coursePackage = bundle.coursePackage;
  const lessonIds = new Set(coursePackage.lessons.map((item) => item.lessonId));
  const conceptIds = new Set(coursePackage.concepts.map((item) => item.conceptId));
  const segmentIds = new Set(
    coursePackage.mediaSegments.map((item) => item.mediaSegmentId),
  );

  if (plan.courseId !== coursePackage.course.courseId) {
    errors.push("Session Plan courseId does not match Course Package");
  }
  if (!lessonIds.has(plan.lessonId)) {
    errors.push(`Session Plan references missing lesson ${plan.lessonId}`);
  }
  if (plan.learnerId !== bundle.learnerBefore.learnerId) {
    errors.push("Session Plan learnerId does not match Learner Model");
  }
  if (plan.tutorProfileId !== bundle.tutorProfile.tutorProfileId) {
    errors.push("Session Plan tutorProfileId does not match Tutor Profile");
  }
  if (plan.tutorProfileVersion !== bundle.tutorProfile.profileVersion) {
    errors.push("Session Plan Tutor Profile version does not match");
  }
  if (plan.inputs.learnerRevision !== bundle.learnerBefore.revision) {
    errors.push("Session Plan learner revision does not match its input snapshot");
  }
  for (const objective of plan.learningObjectives) {
    if (!conceptIds.has(objective.conceptId)) {
      errors.push(`Session Plan references missing concept ${objective.conceptId}`);
    }
  }
  for (const assessment of [
    ...plan.prerequisiteChecks,
    ...plan.assessmentPlan,
  ]) {
    if (!conceptIds.has(assessment.conceptId)) {
      errors.push(
        `Planned assessment ${assessment.assessmentId} references missing concept ${assessment.conceptId}`,
      );
    }
  }
  for (const segmentId of plan.focusMediaSegmentIds) {
    if (!segmentIds.has(segmentId)) {
      errors.push(`Session Plan references missing segment ${segmentId}`);
    }
  }
  for (const intervention of plan.plannedInterventions) {
    if (!segmentIds.has(intervention.mediaSegmentId)) {
      errors.push(
        `Intervention ${intervention.interventionId} references missing segment`,
      );
    }
  }
}

function validateRuntimeRecords(
  bundle: SessionExampleBundle,
  errors: string[],
): void {
  const plan = bundle.sessionPlan;
  const providersById = new Map(
    bundle.providerCapabilities.map((item) => [item.providerId, item]),
  );
  const eventIds = new Set(bundle.learningEvents.map((item) => item.eventId));
  const conceptIds = new Set(
    bundle.coursePackage.concepts.map((item) => item.conceptId),
  );

  for (const duplicate of duplicateValues(
    bundle.learningEvents.map((item) => item.eventId),
  )) {
    errors.push(`Duplicate event id: ${duplicate}`);
  }
  for (const duplicate of duplicateValues(
    bundle.learningEvidence.map((item) => item.evidenceId),
  )) {
    errors.push(`Duplicate evidence id: ${duplicate}`);
  }
  for (const duplicate of duplicateValues(
    bundle.providerCapabilities.map((item) => item.providerId),
  )) {
    errors.push(`Duplicate provider id: ${duplicate}`);
  }
  for (const duplicate of duplicateValues(
    bundle.aiCallTraces.map((item) => item.traceId),
  )) {
    errors.push(`Duplicate AI Call Trace id: ${duplicate}`);
  }
  for (const duplicate of duplicateValues(
    bundle.asrTranscripts.map((item) => item.transcriptId),
  )) {
    errors.push(`Duplicate ASR Transcript id: ${duplicate}`);
  }

  let previousSequence = -1;
  for (const event of bundle.learningEvents) {
    if (event.sequence <= previousSequence) {
      errors.push("Learning Events must be ordered by strictly increasing sequence");
    }
    previousSequence = event.sequence;
    if (
      event.sessionId !== plan.sessionId ||
      event.learnerId !== plan.learnerId ||
      event.lessonId !== plan.lessonId
    ) {
      errors.push(`Learning Event ${event.eventId} is outside this Session`);
    }
    for (const parentId of event.parentEventIds) {
      if (!eventIds.has(parentId)) {
        errors.push(`Learning Event ${event.eventId} has missing parent ${parentId}`);
      }
    }
    for (const conceptId of event.conceptIds) {
      if (!conceptIds.has(conceptId)) {
        errors.push(`Learning Event ${event.eventId} has missing concept ${conceptId}`);
      }
    }
  }

  for (const evidence of bundle.learningEvidence) {
    if (
      evidence.sessionId !== plan.sessionId ||
      evidence.learnerId !== plan.learnerId
    ) {
      errors.push(`Learning Evidence ${evidence.evidenceId} is outside this Session`);
    }
    if (!conceptIds.has(evidence.conceptId)) {
      errors.push(
        `Learning Evidence ${evidence.evidenceId} has missing concept ${evidence.conceptId}`,
      );
    }
    for (const eventId of evidence.eventIds) {
      if (!eventIds.has(eventId)) {
        errors.push(
          `Learning Evidence ${evidence.evidenceId} references missing event ${eventId}`,
        );
      }
    }
    if (
      !bundle.learningEvents.some(
        (event) =>
          evidence.eventIds.includes(event.eventId) &&
          event.conceptIds.includes(evidence.conceptId),
      )
    ) {
      errors.push(
        `Learning Evidence ${evidence.evidenceId} is not grounded in an event for its concept`,
      );
    }
    if (evidence.status !== "candidate" && !evidence.resolution) {
      errors.push(
        `Resolved Learning Evidence ${evidence.evidenceId} requires a deterministic or human resolution`,
      );
    }
  }

  for (const adjustment of plan.adjustments) {
    for (const eventId of adjustment.reasonEventIds) {
      if (!eventIds.has(eventId)) {
        errors.push(`Session Plan adjustment references missing event ${eventId}`);
      }
    }
  }

  for (const trace of bundle.aiCallTraces) {
    if (trace.sessionId !== plan.sessionId) {
      errors.push(`AI Call Trace ${trace.traceId} is outside this Session`);
    }
    for (const attempt of trace.attempts) {
      const provider = providersById.get(attempt.providerId);
      if (!provider) {
        errors.push(
          `AI Call Trace ${trace.traceId} references missing provider ${attempt.providerId}`,
        );
      } else {
        if (provider.providerDomain !== "model") {
          errors.push(
            `AI Call Trace ${trace.traceId} must use a model Provider`,
          );
        }
        for (const capability of trace.requestedCapabilities) {
          if (!provider.capabilities.supportedTasks.includes(capability)) {
            errors.push(
              `Provider ${provider.providerId} does not declare requested capability ${capability}`,
            );
          }
        }
      }
    }
    if (
      trace.outcome === "success" &&
      !trace.attempts.some((attempt) => attempt.status === "success")
    ) {
      errors.push(`AI Call Trace ${trace.traceId} has no successful attempt`);
    }
  }

  for (const transcript of bundle.asrTranscripts) {
    const provider = providersById.get(transcript.providerId);
    if (!provider) {
      errors.push(
        `ASR Transcript ${transcript.transcriptId} references missing provider ${transcript.providerId}`,
      );
    } else {
      const requiredCapability =
        transcript.mode === "course_batch"
          ? "course_batch_asr"
          : "live_learner_asr";
      if (provider.providerDomain !== "speech") {
        errors.push(
          `ASR Transcript ${transcript.transcriptId} must use a speech Provider`,
        );
      }
      if (!provider.capabilities.supportedTasks.includes(requiredCapability)) {
        errors.push(
          `Speech Provider ${provider.providerId} does not declare ${requiredCapability}`,
        );
      }
    }
    for (const duplicate of duplicateValues(
      transcript.segments.map((item) => item.transcriptSegmentId),
    )) {
      errors.push(
        `ASR Transcript ${transcript.transcriptId} has duplicate segment ${duplicate}`,
      );
    }
    for (const segment of transcript.segments) {
      if (segment.endMs <= segment.startMs) {
        errors.push(
          `ASR Transcript segment ${segment.transcriptSegmentId} has an invalid time range`,
        );
      }
      if (
        segment.confirmation.status !== "unconfirmed" &&
        !segment.confirmation.confirmedAt
      ) {
        errors.push(
          `Confirmed ASR segment ${segment.transcriptSegmentId} requires confirmedAt`,
        );
      }
      if (segment.reviewRequired === true && !segment.reviewReasons?.length) {
        errors.push(
          `ASR Transcript segment ${segment.transcriptSegmentId} requires at least one review reason`,
        );
      }
      if (segment.reviewRequired === false && (segment.reviewReasons?.length ?? 0) > 0) {
        errors.push(
          `ASR Transcript segment ${segment.transcriptSegmentId} has review reasons but is not review-required`,
        );
      }
      if (
        segment.reviewRequired === true &&
        ["human_confirmed", "learner_confirmed"].includes(
          segment.confirmation.status,
        )
      ) {
        errors.push(
          `Confirmed ASR Transcript segment ${segment.transcriptSegmentId} cannot remain review-required`,
        );
      }
    }
  }
}

function stateMap(model: LearnerModel) {
  return new Map(model.conceptStates.map((state) => [state.conceptId, state]));
}

function validateLearnerModelSnapshot(
  model: LearnerModel,
  label: string,
  conceptIds: Set<string>,
  errors: string[],
): void {
  for (const duplicate of duplicateValues(
    model.conceptStates.map((item) => item.conceptId),
  )) {
    errors.push(`${label} has duplicate Concept State ${duplicate}`);
  }
  for (const state of model.conceptStates) {
    if (!conceptIds.has(state.conceptId)) {
      errors.push(`${label} references missing concept ${state.conceptId}`);
    }
    if (state.status !== "unknown") {
      if (state.evidenceIds.length === 0) {
        errors.push(`${label} Concept State ${state.conceptId} has no evidence history`);
      }
      if (!state.lastTransition) {
        errors.push(`${label} Concept State ${state.conceptId} has no transition record`);
      } else if (state.lastTransition.to !== state.status) {
        errors.push(`${label} Concept State ${state.conceptId} has a mismatched transition`);
      }
    }
  }
}

function validateLearnerTransition(
  bundle: SessionExampleBundle,
  errors: string[],
): void {
  const before = bundle.learnerBefore;
  const after = bundle.learnerAfter;
  const acceptedEvidence = new Map(
    bundle.learningEvidence
      .filter((item) => item.status === "accepted")
      .map((item) => [item.evidenceId, item]),
  );
  const conceptIds = new Set(
    bundle.coursePackage.concepts.map((item) => item.conceptId),
  );

  validateLearnerModelSnapshot(before, "Learner Model before Session", conceptIds, errors);
  validateLearnerModelSnapshot(after, "Learner Model after Session", conceptIds, errors);

  if (before.learnerId !== after.learnerId) {
    errors.push("Learner identity changed across the Session");
  }
  if (after.revision !== before.revision + 1) {
    errors.push("Learner Model revision must increase by exactly one");
  }

  const beforeStates = stateMap(before);
  for (const state of after.conceptStates) {
    const previous = beforeStates.get(state.conceptId);
    const changed =
      !previous ||
      previous.status !== state.status ||
      previous.confidence !== state.confidence ||
      previous.evidenceIds.join("|") !== state.evidenceIds.join("|");

    if (!changed) continue;
    if (!state.lastTransition) {
      errors.push(`Changed Concept State ${state.conceptId} has no transition record`);
      continue;
    }
    if (previous && state.lastTransition.from !== previous.status) {
      errors.push(`Concept State ${state.conceptId} transition has the wrong source`);
    }
    if (state.lastTransition.to !== state.status) {
      errors.push(`Concept State ${state.conceptId} transition has the wrong target`);
    }
    for (const evidenceId of state.lastTransition.evidenceIds) {
      const evidence = acceptedEvidence.get(evidenceId);
      if (!evidence) {
        errors.push(
          `Concept State ${state.conceptId} uses evidence ${evidenceId} that was not accepted`,
        );
      } else if (evidence.conceptId !== state.conceptId) {
        errors.push(
          `Concept State ${state.conceptId} uses evidence for another concept`,
        );
      }
      if (!state.evidenceIds.includes(evidenceId)) {
        errors.push(
          `Concept State ${state.conceptId} transition evidence is absent from its evidence history`,
        );
      }
    }
  }

  const observationGroups = [
    [before.observedMisconceptions, after.observedMisconceptions],
    [before.effectiveTeachingApproaches, after.effectiveTeachingApproaches],
    [before.interactionPreferences, after.interactionPreferences],
  ] as const;
  for (const [previousItems, currentItems] of observationGroups) {
    const previousValues = new Set(previousItems.map((item) => item.value));
    for (const item of currentItems) {
      if (previousValues.has(item.value)) continue;
      for (const evidenceId of item.evidenceIds) {
        if (!acceptedEvidence.has(evidenceId)) {
          errors.push(
            `New Learner Model observation uses evidence ${evidenceId} that was not accepted`,
          );
        }
      }
    }
  }
}

export function validateSessionExampleBundle(value: unknown): ValidationResult {
  const errors = validateBundleShape(value);
  if (errors.length > 0) return { ok: false, errors };

  const bundle = value as SessionExampleBundle;
  validateCourseReferences(bundle, errors);
  validatePlanReferences(bundle, errors);
  validateRuntimeRecords(bundle, errors);
  validateLearnerTransition(bundle, errors);
  return { ok: errors.length === 0, errors };
}

export function assertValidSessionExampleBundle(value: unknown): asserts value is SessionExampleBundle {
  const result = validateSessionExampleBundle(value);
  if (!result.ok) {
    throw new Error(`Invalid Session example bundle:\n${result.errors.join("\n")}`);
  }
}
