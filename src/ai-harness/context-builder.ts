import type { TeachingTaskRequest } from "../modules/index.js";
import type {
  ModelProviderRequest,
  TeachingContextSection,
} from "./model-provider.js";
import type { TeachingTaskDefinition } from "./tasks.js";
import { getTutorToolDefinitions } from "./tools.js";

export function buildTeachingContext(
  request: TeachingTaskRequest,
): TeachingContextSection[] {
  const objectiveConceptIds = new Set(
    request.sessionPlan.learningObjectives.map(({ conceptId }) => conceptId),
  );
  const focusSegmentIds = new Set(request.sessionPlan.focusMediaSegmentIds);
  const lesson = request.coursePackage.lessons.find(
    ({ lessonId }) => lessonId === request.sessionPlan.lessonId,
  );

  const sections: TeachingContextSection[] = [
    {
      name: "course_facts",
      value: {
        course: request.coursePackage.course,
        lesson,
        concepts: request.coursePackage.concepts.filter(({ conceptId }) =>
          objectiveConceptIds.has(conceptId),
        ),
        mediaSegments: request.coursePackage.mediaSegments.filter(
          ({ mediaSegmentId }) => focusSegmentIds.has(mediaSegmentId),
        ),
      },
    },
    {
      name: "learner_snapshot",
      value: {
        learnerId: request.learnerModel.learnerId,
        revision: request.learnerModel.revision,
        profile: request.learnerModel.profile,
        conceptStates: request.learnerModel.conceptStates.filter(
          ({ conceptId }) => objectiveConceptIds.has(conceptId),
        ),
      },
    },
    { name: "tutor_policy", value: request.tutorProfile },
    { name: "session_plan", value: request.sessionPlan },
  ];

  if (request.userInput !== undefined) {
    sections.push({ name: "live_input", value: request.userInput });
  }
  return sections;
}

export function buildModelProviderRequest(
  request: TeachingTaskRequest,
  definition: TeachingTaskDefinition,
): ModelProviderRequest {
  return {
    taskType: request.taskType,
    instructions: definition.instructions,
    requiredCapabilities: definition.requiredCapabilities,
    outputMode: definition.outputMode,
    context: buildTeachingContext(request),
    inputRefs: [...request.contextRefs],
    tools: getTutorToolDefinitions(definition.allowedActionKinds),
  };
}
