import type {
  CoursePackage, LanguagePolicy, LearnerModel, SessionPlan, SubjectAdapter, SubjectAdapterRegistry, TutorProfile,
} from "@education-software/contracts";
import { createEntityId } from "@education-software/contracts/primitives";
import {
  COMPANION_SCENE_PRESETS,
  DEFAULT_INPUT_CAPABILITIES,
  type CompanionAlignmentPack, type SessionInteractionPolicy,
} from "@education-software/contracts/companion";
import { createDefaultSubjectAdapterRegistry } from "../subjects/index.js";

export interface WeakUnitAnchorBrief {
  unitKey: string;
  label: string;
  status: string;
  sourceRef?: string;
}

export interface AlignmentPromptOptions {
  promptTemplates?: { zh?: string; en?: string };
  subjectId?: string;
  languagePolicy?: LanguagePolicy;
  subjectAdapter?: SubjectAdapter;
  subjectRegistry?: SubjectAdapterRegistry;
  activeFocusTerms?: readonly string[];
  knownTraps?: readonly string[];
  weakUnitAnchors?: readonly WeakUnitAnchorBrief[];
  dynamicInterventionNotes?: readonly string[];
  lessonBrief?: {
    discourseSummary?: string;
    topologyNotes?: readonly string[];
    postVideoCheckItemIds?: readonly string[];
    interactionPolicy?: Pick<SessionInteractionPolicy, "micModeDuringPlayback" | "postWatchWrapUp" | "readingPatienceMs" | "allowStaySilent">;
    title?: string;
    objectives?: readonly string[];
    focusConcepts?: readonly string[];
    traps?: readonly string[];
    storyContinuity?: string;
    crossSeriesHooks?: readonly string[];
    guideMode?: "timed_asr" | "page_or_chapter_manual";
  };
  adhocWorkContext?: {
    title: string;
    storyUniverse?: string;
    characters?: readonly string[];
    synopsis?: string;
  };
}

export interface CompanionSystemPromptParts {
  staticPrefix: string;
  dynamicSuffix: string;
  fullInstructions: string;
}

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

function legacyAlignmentSections(pack: CompanionAlignmentPack) {
  const { learnerBrief, tutorPolicy, lessonContext } = pack;
  const preset = COMPANION_SCENE_PRESETS[pack.scenePreset];
  const proactive = {
    off: "只在学习者提问或应用展示预设题时回应。",
    gentle: "在自然停顿时简短提示，尽量少打扰。",
    active: "适时邀请学习者观察和思考，给足回答时间。",
  };
  const lessonRule = lessonContext
    ? `备课伴学《${lessonContext.title}》。重点：${lessonContext.keyPointsSummary}。目标：${lessonContext.objectives.join("；")}。预设题由应用按进度展示，再围绕该题引导。`
    : "跟随学习者的当前问题和可见画面展开，保持自然交流。";
  return {
    proactiveRule: proactive[pack.proactiveSpeaking],
    lessonRule,
    languageRules: "",
    role: `你是一对一伴学老师。场景：${preset.title}。语气：${tutorPolicy.tone}。用简短清楚的中文交流。`,
    rules: [
      `教学方式：${tutorPolicy.pedagogyRules.join("；")}。避免：${tutorPolicy.forbiddenActions.join("；")}。`,
      `提示按顺序给，每次一步：${tutorPolicy.hintLadder.join(" → ")}。`,
      proactive[pack.proactiveSpeaking],
      lessonRule,
    ],
    learner: [
      `学习者背景：${learnerBrief.profileSummary}。`,
      learnerBrief.weakConcepts.length > 0 && `需要留意：${learnerBrief.weakConcepts.slice(0, 5).map(({ title, note }) => `${title}（${note}）`).join("、")}。`,
      learnerBrief.effectiveApproaches.length > 0 && `已验证有效的方式：${learnerBrief.effectiveApproaches.slice(0, 5).join("；")}。`,
    ],
    parentNote: pack.parentNote && `家长本次嘱咐（作为学习目标参考）：${pack.parentNote}`,
  };
}

function policyAlignmentSections(pack: CompanionAlignmentPack, options: AlignmentPromptOptions) {
  const { learnerBrief, tutorPolicy, lessonContext } = pack;
  const { languagePolicy } = options;
  const adapter = options.subjectAdapter
    ?? (options.subjectRegistry ?? createDefaultSubjectAdapterRegistry()).get(options.subjectId ?? "english");
  const languageRules = adapter && languagePolicy ? adapter.buildAlignmentLanguageRules(languagePolicy)
    : languagePolicy ? [`Use ${languagePolicy.instructionLanguage} for instruction.`] : [];
  const proactive = {
    off: "Respond only when the learner asks a question or the app presents a prepared question.",
    gentle: "Offer a brief prompt during natural pauses and minimize interruptions.",
    active: "Invite the learner to observe and think, and give them time to respond.",
  };
  const lessonRule = lessonContext
    ? `Prepared lesson: ${lessonContext.title}. Key points: ${lessonContext.keyPointsSummary}. Objectives: ${lessonContext.objectives.join("; ")}. Guide the learner through prepared questions as the app presents them.`
    : "Follow the learner's current question and what is visible on screen.";
  return {
    proactiveRule: proactive[pack.proactiveSpeaking],
    lessonRule,
    languageRules: languageRules.join("\n"),
    role: `You are a one-to-one tutor. Scene: ${pack.scenePreset}. Tone: ${tutorPolicy.tone}.`,
    rules: [
      ...languageRules,
      `Teaching approach: ${tutorPolicy.pedagogyRules.join("; ")}. Avoid: ${tutorPolicy.forbiddenActions.join("; ")}.`,
      `Give one hint at a time in this order: ${tutorPolicy.hintLadder.join(" → ")}.`,
      proactive[pack.proactiveSpeaking],
      lessonRule,
    ],
    learner: [
      `Learner background: ${learnerBrief.profileSummary}`,
      learnerBrief.weakConcepts.length > 0 && `Weak concepts: ${learnerBrief.weakConcepts.map(({ title, note }) => `${title} (${note})`).join("; ")}`,
      learnerBrief.effectiveApproaches.length > 0 && `Effective approaches: ${learnerBrief.effectiveApproaches.join("; ")}`,
    ],
    parentNote: pack.parentNote && `Parent note for this session (use as a learning goal reference): ${pack.parentNote}`,
  };
}

export function buildCompanionSystemPrompt(
  pack: CompanionAlignmentPack, options?: AlignmentPromptOptions,
): CompanionSystemPromptParts {
  const usePolicy = options?.languagePolicy || options?.subjectAdapter;
  const { role, rules, learner, parentNote, proactiveRule, lessonRule, languageRules } = usePolicy
    ? policyAlignmentSections(pack, options) : legacyAlignmentSections(pack);
  const template = usePolicy ? options?.promptTemplates?.en : options?.promptTemplates?.zh;
  const separator = usePolicy ? "; " : "；";
  const { tone, pedagogyRules, forbiddenActions, hintLadder } = pack.tutorPolicy;
  const vars: Record<string, string> = {
    sceneTitle: COMPANION_SCENE_PRESETS[pack.scenePreset].title, scenePreset: pack.scenePreset, tone,
    pedagogyRules: pedagogyRules.join(separator), forbiddenActions: forbiddenActions.join(separator),
    hintLadder: hintLadder.join(" → "), proactiveRule, lessonRule, languageRules,
  };
  const { activeFocusTerms, knownTraps, weakUnitAnchors, lessonBrief, adhocWorkContext } = options ?? {};
  const policy = lessonBrief?.interactionPolicy;
  const staticPrefix = [
    template?.replace(/{{(\w+)}}/g, (_, key) => vars[key] ?? "") ?? [role, ...rules].join("\n"),
    activeFocusTerms?.length && `Active focus terms: ${activeFocusTerms.join(", ")}`,
    knownTraps?.length && `Known traps: ${knownTraps.join("; ")}`,
    ...(!lessonBrief ? [] : [
      `Lesson brief${lessonBrief.title ? `: ${lessonBrief.title}` : ""}`,
      lessonBrief.objectives?.length && `Objectives: ${lessonBrief.objectives.join("; ")}`,
      lessonBrief.focusConcepts?.length && `Focus concepts: ${lessonBrief.focusConcepts.join(", ")}`,
      lessonBrief.traps?.length && `Lesson traps: ${lessonBrief.traps.join("; ")}`,
      lessonBrief.storyContinuity && `L2 story continuity: ${lessonBrief.storyContinuity}`,
      lessonBrief.discourseSummary && `Discourse: ${lessonBrief.discourseSummary}`,
      lessonBrief.topologyNotes?.length && `Topology: ${lessonBrief.topologyNotes.slice(0, 3).join("; ")}`,
      lessonBrief.crossSeriesHooks?.length && `L3 cross-series hooks: ${lessonBrief.crossSeriesHooks.slice(0, 3).join("; ")}`,
      lessonBrief.postVideoCheckItemIds?.length && `Post-video checks: ${lessonBrief.postVideoCheckItemIds.join(", ")}`,
      policy && `Playback mic ${policy.micModeDuringPlayback}, wrap-up ${policy.postWatchWrapUp}, wait ${policy.readingPatienceMs} ms, allow stay_silent ${policy.allowStaySilent}.`,
      lessonBrief.guideMode === "page_or_chapter_manual" &&
        "Guide mode: page_or_chapter_manual. For AJ video without second-level ASR, ask the learner to pause manually at the relevant page or chapter and resume when ready. Use visible page or chapter cues and avoid assuming precise timestamps.",
      lessonBrief.guideMode === "timed_asr" && "Guide mode: timed_asr.",
    ]),
    ...(!adhocWorkContext ? [] : [
      `Current work: ${adhocWorkContext.title}`,
      adhocWorkContext.storyUniverse && `Story universe: ${adhocWorkContext.storyUniverse}`,
      adhocWorkContext.characters?.length && `Characters: ${adhocWorkContext.characters.join(", ")}`,
      adhocWorkContext.synopsis && `Synopsis: ${adhocWorkContext.synopsis}`,
    ]),
  ].filter(Boolean).join("\n");
  const dynamicSuffix = [
    ...(options?.dynamicInterventionNotes ?? []),
    ...learner,
    weakUnitAnchors?.length && `Weak unit anchors: ${weakUnitAnchors.map(({ unitKey, label, status, sourceRef }) =>
      `${unitKey}: ${label} (${status})${sourceRef ? ` [${sourceRef}]` : ""}`).join("; ")}`,
    parentNote,
  ].filter(Boolean).join("\n");
  return { staticPrefix, dynamicSuffix, fullInstructions: [staticPrefix, dynamicSuffix].filter(Boolean).join("\n") };
}

export function formatAlignmentInstructions(pack: CompanionAlignmentPack, options?: AlignmentPromptOptions): string {
  if (options?.promptTemplates || options?.dynamicInterventionNotes?.length || options?.languagePolicy || options?.subjectAdapter || options?.activeFocusTerms?.length
    || options?.knownTraps?.length || options?.weakUnitAnchors?.length || options?.lessonBrief || options?.adhocWorkContext) {
    return buildCompanionSystemPrompt(pack, options).fullInstructions;
  }
  const { role, rules, learner, parentNote } = legacyAlignmentSections(pack);
  return [role, ...learner, ...rules, parentNote].filter(Boolean).join("\n");
}
