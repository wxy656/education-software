import { Type, type Static } from "@sinclair/typebox";
import { ExerciseSetSchema } from "./graph-protocol.js";

const text = Type.String({ pattern: "\\S" });
const optional = Type.Optional(text);
const count = Type.Integer({ minimum: 0 });
const ratio = Type.Number({ minimum: 0, maximum: 1 });
const ids = Type.Array(text, { uniqueItems: true });

export const AtlasModuleKindSchema = Type.Union([Type.Literal("path_track"), Type.Literal("medallion_grid"), Type.Literal("capsule_stream")]);
export type AtlasModuleKind = Static<typeof AtlasModuleKindSchema>;

export const AtlasReviewStatusSchema = Type.Union([Type.Literal("unreviewed"), Type.Literal("needs_work"), Type.Literal("reviewed")]);
export type AtlasReviewStatus = Static<typeof AtlasReviewStatusSchema>;

export const AtlasMarkSourceSchema = Type.Union([Type.Literal("manual"), Type.Literal("quick_scan"), Type.Literal("atlas_quiz"), Type.Literal("ai_oral")]);
export type AtlasMarkSource = Static<typeof AtlasMarkSourceSchema>;

export const AtlasProgressCountsSchema = Type.Object({
  totalCount: count, reviewedCount: count, needsWorkCount: count, unreviewedCount: count,
  reviewedRatio: ratio, needsWorkRatio: ratio,
});
export type AtlasProgressCounts = Static<typeof AtlasProgressCountsSchema>;

const moduleFields = { moduleId: text, title: text, subtitle: text, kind: AtlasModuleKindSchema };

export const AtlasModuleConfigSchema = Type.Object({
  ...moduleFields, sourceKind: text, l0Quota: count, relaxedGenres: Type.Optional(ids),
});
export type AtlasModuleConfig = Static<typeof AtlasModuleConfigSchema>;

export const SubjectKnowledgeAtlasConfigSchema = Type.Object({
  modules: Type.Array(AtlasModuleConfigSchema),
});
export type SubjectKnowledgeAtlasConfig = Static<typeof SubjectKnowledgeAtlasConfigSchema>;

export const AtlasScopeOptionSchema = Type.Object({
  scopeKey: text, seriesId: optional, label: text, genre: optional, totalConceptCount: count,
});
export type AtlasScopeOption = Static<typeof AtlasScopeOptionSchema>;

export const AtlasRoundStateSchema = Type.Object({
  scopeKey: text, roundNumber: count, lastResetAt: Type.Union([text, Type.Null()]), lastRoundLitCount: count,
});
export type AtlasRoundState = Static<typeof AtlasRoundStateSchema>;

export const AtlasTrackLaneSchema = Type.Object({
  laneId: text, label: text, colorToken: optional, nodeIds: ids,
});
export type AtlasTrackLane = Static<typeof AtlasTrackLaneSchema>;

export const AtlasTrackEdgeSchema = Type.Object({
  fromNodeId: text, toNodeId: text, label: optional,
  kind: Type.Union([Type.Literal("progression"), Type.Literal("interchange"), Type.Literal("extends"), Type.Literal("requires")]),
});
export type AtlasTrackEdge = Static<typeof AtlasTrackEdgeSchema>;

export const AtlasNodeSummarySchema = Type.Object({
  nodeId: text, moduleId: text, title: text, shortSymbol: optional, subtitle: optional, laneId: optional,
  laneLabel: optional, hasChildren: Type.Optional(Type.Boolean()), childGroupId: optional,
  conceptIds: ids, progress: AtlasProgressCountsSchema, status: AtlasReviewStatusSchema,
});
export type AtlasNodeSummary = Static<typeof AtlasNodeSummarySchema>;

const moduleView = {
  ...moduleFields, emptyHint: optional, progress: AtlasProgressCountsSchema, nodes: Type.Array(AtlasNodeSummarySchema),
  lanes: Type.Optional(Type.Array(AtlasTrackLaneSchema)), edges: Type.Optional(Type.Array(AtlasTrackEdgeSchema)),
};
const subjectView = {
  subjectId: text, subjectLabel: text, activeScope: AtlasScopeOptionSchema, round: AtlasRoundStateSchema,
};

export const AtlasModuleOverviewSchema = Type.Object({
  ...moduleView, hiddenByGenre: Type.Optional(Type.Boolean()), totalNodeCount: count,
  displayedNodeCount: count, overflowCount: count, hasFullPage: Type.Boolean(),
});
export type AtlasModuleOverview = Static<typeof AtlasModuleOverviewSchema>;

export const AtlasOverviewResponseSchema = Type.Object({
  ...subjectView, scopes: Type.Array(AtlasScopeOptionSchema), progress: AtlasProgressCountsSchema,
  modules: Type.Array(AtlasModuleOverviewSchema),
});
export type AtlasOverviewResponse = Static<typeof AtlasOverviewResponseSchema>;

export const AtlasModuleDetailResponseSchema = Type.Object({
  ...subjectView, ...moduleView, groupId: optional, groupTitle: optional,
  subgroups: Type.Optional(Type.Array(Type.Object({ groupId: text, title: text, progress: AtlasProgressCountsSchema }))),
});
export type AtlasModuleDetailResponse = Static<typeof AtlasModuleDetailResponseSchema>;

export const AtlasReplayAnchorSchema = Type.Object({
  kind: Type.Union([Type.Literal("video"), Type.Literal("reader_page"), Type.Literal("audio_clip")]),
  label: text, workId: text, seriesId: text, seriesTitle: text, atomId: optional, lessonId: optional,
  pageNumber: Type.Optional(count), mediaUrl: optional, audioUrl: optional, subtitleUrl: optional,
  startMs: Type.Optional(count), endMs: Type.Optional(count), quote: optional,
});
export type AtlasReplayAnchor = Static<typeof AtlasReplayAnchorSchema>;

export const AtlasConceptItemSchema = Type.Object({
  conceptId: text, subtype: text, displayText: text, meaningBrief: Type.String(), examples: Type.Array(text),
  status: AtlasReviewStatusSchema, markSource: Type.Optional(AtlasMarkSourceSchema), updatedAt: optional, ordinaryClue: optional,
});
export type AtlasConceptItem = Static<typeof AtlasConceptItemSchema>;

export const AtlasTrapItemSchema = Type.Object({
  trapId: text, description: text, exampleWrong: optional, exampleRight: optional, remediationGuidance: optional,
});
export type AtlasTrapItem = Static<typeof AtlasTrapItemSchema>;

export const AtlasNodeDetailResponseSchema = Type.Object({
  subjectId: text, moduleId: text, moduleTitle: text, nodeId: text, title: text, subtitle: optional,
  kind: AtlasModuleKindSchema, progress: AtlasProgressCountsSchema, status: AtlasReviewStatusSchema,
  items: Type.Array(AtlasConceptItemSchema), traps: Type.Array(AtlasTrapItemSchema), ordinarySummaryClue: optional,
  replayAnchors: Type.Array(AtlasReplayAnchorSchema, { maxItems: 3 }),
  paperBookHint: Type.Optional(text),
  quizAvailability: Type.Object({ electronicItemCount: count, canFallbackVocabQuiz: Type.Boolean(),
    totalAvailableCount: count, guidanceHint: optional }),
});
export type AtlasNodeDetailResponse = Static<typeof AtlasNodeDetailResponseSchema>;

export const AtlasReviewMarkRecordSchema = Type.Object({
  learnerId: text, subjectId: text, conceptId: text, status: AtlasReviewStatusSchema,
  markSource: AtlasMarkSourceSchema, roundNumber: count, updatedAt: text,
});
export type AtlasReviewMarkRecord = Static<typeof AtlasReviewMarkRecordSchema>;

export const AtlasMarksUpsertRequestSchema = Type.Object({
  scopeKey: optional, marks: Type.Array(Type.Object({
    conceptId: text, status: AtlasReviewStatusSchema, markSource: Type.Optional(AtlasMarkSourceSchema),
  }), { minItems: 1 }),
});
export type AtlasMarksUpsertRequest = Static<typeof AtlasMarksUpsertRequestSchema>;

export const AtlasResetRequestSchema = Type.Object({
  scope: Type.Union([Type.Literal("subject"), Type.Literal("series"), Type.Literal("module"), Type.Literal("node")]),
  seriesId: optional, moduleId: optional, nodeId: optional,
});
export type AtlasResetRequest = Static<typeof AtlasResetRequestSchema>;

export const AtlasQuizRequestSchema = Type.Object({
  conceptIds: Type.Optional(Type.Array(text, { minItems: 1, uniqueItems: true })),
  nodeId: optional, moduleId: optional, seriesId: optional, maxItems: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type AtlasQuizRequest = Static<typeof AtlasQuizRequestSchema>;

export const AtlasQuizResponseSchema = Type.Object({
  available: Type.Boolean(), set: Type.Union([ExerciseSetSchema, Type.Null()]), guidanceHint: optional,
});
export type AtlasQuizResponse = Static<typeof AtlasQuizResponseSchema>;
