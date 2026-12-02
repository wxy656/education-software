import { Ajv2020, type AnySchema, type ValidateFunction } from "ajv/dist/2020.js";
import { ContractSchemas, type ContractName, type CoursePackage } from "./schemas.js";

export interface ValidationResult {
  ok: boolean;
  errors: string[];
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

export function compileJsonSchema<T>(schema: AnySchema): ValidateFunction<T> {
  return ajv.compile<T>(schema);
}

const validators = new Map<ContractName, ValidateFunction>();

export function validateContract(name: ContractName, value: unknown): ValidationResult {
  let validator = validators.get(name);
  if (!validator) {
    validator = compileJsonSchema(ContractSchemas[name]);
    validators.set(name, validator);
  }
  const ok = validator(value);
  return { ok, errors: ok ? [] : (validator.errors ?? []).map(error =>
    `${error.instancePath || "/"} ${error.message ?? "is invalid"}`) };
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

export function courseReferenceErrors(coursePackage: CoursePackage): string[] {
  const errors: string[] = [];
  const courseId = coursePackage.course.courseId;
  const lessonIds = new Set(coursePackage.lessons.map((item) => item.lessonId));
  const conceptIds = new Set(coursePackage.concepts.map((item) => item.conceptId));
  const segments = new Map(coursePackage.mediaSegments.map(item => [item.mediaSegmentId, item]));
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
      if (segments.get(segmentId)?.lessonId !== lesson.lessonId) {
        errors.push(`Lesson ${lesson.lessonId} references unavailable segment ${segmentId}`);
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
    const cue = segment.questionCue;
    if (cue && (cue.atMs < segment.startMs || cue.atMs > segment.endMs ||
      cue.evidenceStartMs < segment.startMs || cue.evidenceEndMs > segment.endMs ||
      cue.evidenceStartMs >= cue.evidenceEndMs)) {
      errors.push(`Media segment ${segment.mediaSegmentId} has an invalid question cue`);
    }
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
  return errors;
}
