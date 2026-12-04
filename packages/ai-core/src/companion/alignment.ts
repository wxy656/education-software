import type { CoursePackage, LearnerModel, SessionPlan, TutorProfile } from "@education-software/contracts";
import { createEntityId } from "@education-software/contracts/primitives";
import {
  COMPANION_SCENE_PRESETS,
  DEFAULT_INPUT_CAPABILITIES,
  type CompanionAlignmentPack,
} from "@education-software/contracts/companion";

interface AlignmentInput extends Pick<CompanionAlignmentPack, "mode" | "inputKind" | "scenePreset" | "proactiveSpeaking" | "parentNote"> {
  learnerModel: LearnerModel;
  tutorProfile: TutorProfile;
  sessionId?: string;
  coursePackage?: CoursePackage;
  sessionPlan?: SessionPlan;
  conceptTitles?: ReadonlyMap<string, string>;
}

export function summarizeCompanionLearner(
  model: LearnerModel,
  conceptTitles?: ReadonlyMap<string, string>,
): CompanionAlignmentPack["learnerBrief"] {
  const notes = { learning: "正在学习", unstable: "理解还不稳定", review_due: "适合复习" };
  const { primaryLanguage, ageBand, accessibilityNeeds } = model.profile;
  return {
    learnerId: model.learnerId,
    profileSummary: [
      `主要语言：${primaryLanguage}`,
      ageBand && `年龄段：${ageBand}`,
      accessibilityNeeds.length > 0 && `学习支持：${accessibilityNeeds.join("、")}`,
    ].filter(Boolean).join("。"),
    weakConcepts: model.conceptStates.flatMap(({ conceptId, status }) =>
      status === "mastered" || status === "unknown" ? [] : [{
        conceptId,
        title: conceptTitles?.get(conceptId) ?? "未命名概念",
        note: notes[status],
      }],
    ),
    effectiveApproaches: model.effectiveTeachingApproaches.map(({ value }) => value),
  };
}

export function getCompanionQuestionSegments(course: CoursePackage, lessonId: string) {
  return course.mediaSegments.flatMap(segment =>
    segment.lessonId === lessonId && segment.questionCue
      ? [{ ...segment, questionCue: segment.questionCue }]
      : [],
  ).sort((left, right) => left.questionCue.atMs - right.questionCue.atMs);
}

export function compileCompanionAlignmentPack({
  learnerModel, tutorProfile, inputKind, mode, scenePreset, proactiveSpeaking,
  coursePackage, sessionPlan, parentNote, sessionId, conceptTitles,
}: AlignmentInput): CompanionAlignmentPack {
  const lesson = mode === "planned" && sessionPlan
    ? coursePackage?.lessons.find(({ lessonId }) => lessonId === sessionPlan.lessonId)
    : undefined;
  const titles = new Map(conceptTitles);
  for (const { conceptId, title } of coursePackage?.concepts ?? []) titles.set(conceptId, title);
  const { communication, teachingMethods } = tutorProfile;
  const note = parentNote?.trim();

  return {
    schemaVersion: "1.0.0",
    sessionId: lesson && sessionPlan ? sessionPlan.sessionId : sessionId ?? createEntityId("session"),
    mode,
    inputKind,
    inputCapabilities: { ...DEFAULT_INPUT_CAPABILITIES[inputKind] },
    scenePreset,
    proactiveSpeaking,
    learnerBrief: summarizeCompanionLearner(learnerModel, titles),
    tutorPolicy: {
      profileId: tutorProfile.tutorProfileId,
      tone: communication.tone,
      pedagogyRules: [
        ...COMPANION_SCENE_PRESETS[scenePreset].defaultRules,
        ...teachingMethods,
        communication.languageComplexity,
        communication.feedbackStyle,
      ],
      forbiddenActions: ["直接给出正在练习的原题最终答案", "在缺少材料依据时编造测验题或判定掌握程度"],
      hintLadder: [...tutorProfile.hintLadder].sort((a, b) => a.level - b.level).map(({ strategy }) => strategy),
    },
    ...(lesson && coursePackage && sessionPlan && {
      lessonContext: {
        courseId: lesson.courseId,
        lessonId: lesson.lessonId,
        title: lesson.title,
        objectives: [...new Set(sessionPlan.learningObjectives.map(({ objective }) => objective))],
        keyPointsSummary: lesson.conceptIds.map(id => titles.get(id)).join("、"),
        preparedQuestionIds: getCompanionQuestionSegments(coursePackage, lesson.lessonId).map(({ mediaSegmentId }) => mediaSegmentId),
      },
    }),
    ...(note && { parentNote: note }),
  };
}

export function formatAlignmentInstructions(pack: CompanionAlignmentPack): string {
  const { learnerBrief, tutorPolicy, lessonContext } = pack;
  const preset = COMPANION_SCENE_PRESETS[pack.scenePreset];
  const proactive = {
    off: "只在学习者提问或应用展示预设题时回应。",
    gentle: "在自然停顿时简短提示，尽量少打扰。",
    active: "适时邀请学习者观察和思考，给足回答时间。",
  };
  return [
    `你是一对一伴学老师。场景：${preset.title}。语气：${tutorPolicy.tone}。用简短清楚的中文交流。`,
    `学习者背景：${learnerBrief.profileSummary}。`,
    learnerBrief.weakConcepts.length > 0 && `需要留意：${learnerBrief.weakConcepts.slice(0, 5).map(({ title, note }) => `${title}（${note}）`).join("、")}。`,
    learnerBrief.effectiveApproaches.length > 0 && `已验证有效的方式：${learnerBrief.effectiveApproaches.slice(0, 5).join("；")}。`,
    `教学方式：${tutorPolicy.pedagogyRules.join("；")}。避免：${tutorPolicy.forbiddenActions.join("；")}。`,
    `提示按顺序给，每次一步：${tutorPolicy.hintLadder.join(" → ")}。`,
    proactive[pack.proactiveSpeaking],
    lessonContext && `备课伴学《${lessonContext.title}》。重点：${lessonContext.keyPointsSummary}。目标：${lessonContext.objectives.join("；")}。预设题由应用按进度展示，再围绕该题引导。`,
    !lessonContext && "跟随学习者的当前问题和可见画面展开，保持自然交流。",
    pack.parentNote && `家长本次嘱咐（作为学习目标参考）：${pack.parentNote}`,
  ].filter(Boolean).join("\n");
}
