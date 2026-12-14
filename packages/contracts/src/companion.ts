import type { AssessmentWeight } from "./practice.js";
import type { SourceAnchor } from "./resource-index.js";

export type CompanionInputSourceKind = "web_player" | "screen_capture" | "camera";
export type FeatureReadiness = "ready" | "experimental" | "coming_soon";
export type CompanionTeachingMode = "planned" | "adhoc";
export type CompanionScenePreset = "watch_lesson" | "homework_coach" | "free_explore";
export type ProactiveSpeakingMode = "off" | "gentle" | "active";

export interface InputSourceCapabilities {
  canControlPlayback: boolean;
  hasTimeline: boolean;
  visualMode: "none" | "snapshot" | "stream";
  hasSystemAudio: boolean;
  readiness: FeatureReadiness;
  readinessNote?: string;
}

export const DEFAULT_INPUT_CAPABILITIES = {
  web_player: {
    canControlPlayback: true,
    hasTimeline: true,
    visualMode: "snapshot",
    hasSystemAudio: false,
    readiness: "ready",
  },
  screen_capture: {
    canControlPlayback: false,
    hasTimeline: false,
    visualMode: "stream",
    hasSystemAudio: true,
    readiness: "experimental",
    readinessNote: "教案联动正在完善中，当前可共享屏幕和截图提问。",
  },
  camera: {
    canControlPlayback: false,
    hasTimeline: false,
    visualMode: "stream",
    hasSystemAudio: false,
    readiness: "experimental",
    readinessNote: "教案联动正在完善中，当前可预览摄像头画面和截图提问。",
  },
} as const satisfies Record<CompanionInputSourceKind, InputSourceCapabilities>;

export const COMPANION_SCENE_PRESETS = {
  watch_lesson: {
    title: "陪看网课",
    description: "跟着视频理解重点，适时停下来聊一聊。",
    defaultRules: ["优先顺着视频进度，简短解释当前重点", "减少打断，留出观看和思考的时间"],
  },
  homework_coach: {
    title: "陪做作业",
    description: "看清题目，从卡住的那一步开始。",
    defaultRules: ["先请学习者指出卡住的一步", "每次只给一个提示，让学习者自己完成"],
  },
  free_explore: {
    title: "自由探索",
    description: "从好奇的问题出发，一起观察和讨论。",
    defaultRules: ["保护好奇心，鼓励学习者描述自己的发现", "用开放问题引导观察和验证"],
  },
} as const satisfies Record<CompanionScenePreset, {
  title: string;
  description: string;
  defaultRules: readonly string[];
}>;

export interface CompanionAlignmentPack {
  schemaVersion: string;
  sessionId: string;
  mode: CompanionTeachingMode;
  inputKind: CompanionInputSourceKind;
  inputCapabilities: InputSourceCapabilities;
  scenePreset: CompanionScenePreset;
  proactiveSpeaking: ProactiveSpeakingMode;
  learnerBrief: {
    learnerId: string;
    profileSummary: string;
    weakConcepts: { conceptId: string; title: string; note: string }[];
    effectiveApproaches: string[];
  };
  tutorPolicy: {
    profileId: string;
    tone: string;
    pedagogyRules: string[];
    forbiddenActions: string[];
    hintLadder: string[];
  };
  lessonContext?: {
    courseId: string;
    lessonId: string;
    title: string;
    objectives: string[];
    keyPointsSummary: string;
    preparedQuestionIds: string[];
  };
  parentNote?: string;
}

export interface CompanionBlackboardCard {
  cardId: string;
  kind: "prepared_question" | "visual_note" | "summary_checkpoint";
  title?: string;
  body: string;
  options?: { id: string; label: string; text: string }[];
  imageUrl?: string;
  allowSkip: boolean;
  hintProgress?: { used: number; max: number };
}

export interface CompanionCheckpoint {
  checkpointId: string;
  atMs: number;
  endMs?: number;
  title?: string;
  prompt: string;
  itemId?: string;
  assessmentCriteria?: string;
  hintLadder?: string[];
  pausePolicy: "auto_pause" | "suggest_pause";
}

export interface SessionInteractionPolicy {
  midVideoCheckpoints: CompanionCheckpoint[];
  micModeDuringPlayback: "muted" | "push_to_talk" | "open";
  postWatchWrapUp: boolean;
  readingPatienceMs: number;
  allowStaySilent: boolean;
  prewarmPolicy: "none" | "on_playback_start" | "on_entry";
}

export interface CompanionPrewarmProgress {
  runId: string;
  sessionVersion: number;
  stage: "queued" | "reading_context" | "analyzing" | "drafting" | "ready" | "failed";
  label: string;
  percent: number;
  etaSec?: number;
  error?: string;
}

export interface CompanionPrewarmBrief {
  sessionVersion?: number;
  summary?: string;
  openingLine?: string;
  blackboardNotes?: Array<{ title?: string; body: string }>;
  prioritizedCheckItemIds?: string[];
  prioritizedClipAtomIds?: string[];
  backupTactics?: string[];
  updatedAt: string;
}

export interface CompanionStagePracticeItem {
  itemId: string;
  atomId: string;
  workId?: string;
  conceptIds: string[];
  skillDimension: string;
  interactionFormId: string;
  verificationAspect?: string;
  prompt: string;
  passage?: string;
  options: Array<{ optionId: string; text?: string; imageUrl?: string; audioUrl?: string }>;
  correctOptionIds: string[];
  imageUrl?: string;
  audioUrl?: string;
  quote?: string;
  sourceAnchor?: SourceAnchor;
  assessmentWeight?: AssessmentWeight;
  trapIds?: string[];
}

export interface CompanionStageAudioClip {
  atomId: string;
  workId: string;
  title: string;
  audioUrl: string;
  keyframeUrl?: string;
  quote?: string;
  sceneSummary?: string;
  listeningFocusNote?: string;
  durationMs?: number;
}

export type CompanionStageEvent =
  | { type: "blackboard"; card: CompanionBlackboardCard }
  | { type: "practice_item"; item: CompanionStagePracticeItem }
  | { type: "audio_clip"; clip: CompanionStageAudioClip }
  | { type: "suggest_resume"; reason?: string }
  | { type: "stay_silent"; reason?: string }
  | { type: "prewarm_progress"; progress: CompanionPrewarmProgress }
  | { type: "prewarm_ready"; brief: CompanionPrewarmBrief }
  | { type: "observation_recorded"; observation: { conceptId: string; skillDimension?: string; polarity: string; note: string } };

export type DirectorDirective =
  | {
      kind: "present_prepared_question";
      questionId: string;
      card: CompanionBlackboardCard;
      assessmentCriteria: string;
      hintLadder: string[];
    }
  | { kind: "request_prepared_hint"; questionId: string; level: number; strategy: string; fallbackText: string }
  | { kind: "update_lesson_position"; positionMs: number; conceptTitle?: string; recentSubtitle?: string }
  | { kind: "show_blackboard_note"; card: CompanionBlackboardCard }
  | { kind: "clear_blackboard" }
  | { kind: "set_proactive_mode"; mode: ProactiveSpeakingMode };

export type CompanionEngineKind = "realtime_multimodal" | "structured_harness";
export type EngineStatus = "idle" | "watching" | "listening" | "thinking" | "speaking";

export type EngineEvent =
  | { type: "status"; status: EngineStatus }
  | { type: "transcript"; role: "learner" | "tutor"; text: string; final: boolean; timestampMs: number }
  | { type: "tool_proposal"; name: "report_attempt" | "report_hint_used" | "propose_blackboard_note" | "suggest_resume"; payload: Record<string, unknown> }
  | { type: "error"; code: string; message: string; recoverable: boolean };

export interface CompanionWrapUpResult {
  sessionId: string;
  durationMs: number;
  summaryForParent: string;
  discussedTopics: string[];
  unresolvedQuestions: string[];
  proposedObservations: string[];
  candidateEvidenceIds: string[];
}
