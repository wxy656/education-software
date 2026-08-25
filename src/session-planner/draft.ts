import type { CoursePackage } from "../contracts/index.js";
import { validateContract } from "../contracts/index.js";
import type {
  CoursePlanDraft,
  ModuleFailure,
  ModuleResult,
} from "../modules/index.js";

function invalidInput(
  message: string,
  details?: Record<string, unknown>,
): ModuleResult<never> {
  const error: ModuleFailure = {
    code: "invalid_input",
    message,
    recoverable: false,
    ...(details ? { details } : {}),
  };
  return { ok: false, error };
}

export function buildCoursePlanDraft(
  coursePackage: CoursePackage,
  lessonId: string,
): ModuleResult<CoursePlanDraft> {
  const validation = validateContract("coursePackage", coursePackage);
  if (!validation.ok) {
    return invalidInput("Course Package failed contract validation", {
      errors: validation.errors,
    });
  }
  if (!lessonId) {
    return invalidInput("Lesson ID is required");
  }

  const lesson = coursePackage.lessons.find(
    (candidate) => candidate.lessonId === lessonId,
  );
  if (!lesson) {
    return {
      ok: false,
      error: {
        code: "not_found",
        message: `Lesson ${lessonId} was not found in the Course Package`,
        recoverable: false,
      },
    };
  }
  if (lesson.courseId !== coursePackage.course.courseId) {
    return invalidInput("Lesson belongs to another course");
  }

  const conceptsById = new Map(
    coursePackage.concepts.map((concept) => [concept.conceptId, concept]),
  );
  const segmentsById = new Map(
    coursePackage.mediaSegments.map((segment) => [
      segment.mediaSegmentId,
      segment,
    ]),
  );
  const materialIds = new Set(
    coursePackage.materials.map((material) => material.materialId),
  );

  for (const segmentId of lesson.mediaSegmentIds) {
    const segment = segmentsById.get(segmentId);
    if (!segment || segment.lessonId !== lesson.lessonId) {
      return invalidInput(
        `Lesson references unavailable media segment ${segmentId}`,
      );
    }
    if (!materialIds.has(segment.materialId)) {
      return invalidInput(
        `Media segment ${segmentId} references an unavailable material`,
      );
    }
    if (segment.conceptIds.some((conceptId) => !conceptsById.has(conceptId))) {
      return invalidInput(
        `Media segment ${segmentId} references an unavailable concept`,
      );
    }
  }

  const concepts: CoursePlanDraft["concepts"] = [];
  for (const conceptId of lesson.conceptIds) {
    const concept = conceptsById.get(conceptId);
    if (!concept) {
      return invalidInput(`Lesson references unavailable concept ${conceptId}`);
    }
    if (
      concept.prerequisiteConceptIds.some(
        (prerequisiteId) => !conceptsById.has(prerequisiteId),
      )
    ) {
      return invalidInput(
        `Concept ${conceptId} references an unavailable prerequisite`,
      );
    }
    concepts.push({
      conceptId,
      learningObjectives: [...concept.learningObjectives],
      prerequisiteConceptIds: [...concept.prerequisiteConceptIds],
      mediaSegmentIds: lesson.mediaSegmentIds.filter((segmentId) =>
        segmentsById.get(segmentId)?.conceptIds.includes(conceptId),
      ),
    });
  }

  return {
    ok: true,
    value: {
      courseId: coursePackage.course.courseId,
      lessonId: lesson.lessonId,
      lessonTitle: lesson.title,
      coursePackageSchemaVersion: coursePackage.schemaVersion,
      concepts,
    },
  };
}
