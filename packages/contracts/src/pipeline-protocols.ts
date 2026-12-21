import { Type, type Static } from "@sinclair/typebox";

import {
  ConceptAliasSchema,
  ContentGenreSchema,
  GraphConceptSchema,
  GraphEdgeSchema,
  GraphSeriesSchema,
  GraphWorkSchema,
  KnowledgeGraphPackageSchema,
} from "./graph-protocol.js";
import { SourceAnchorSchema } from "./resource-index.js";

const Text = Type.String({ minLength: 1 });
const Closed = { additionalProperties: false } as const;
const Pack = KnowledgeGraphPackageSchema.properties;
const Count = Type.Integer({ minimum: 0 });
const Strings = Type.Array(Text);
const SlotStatus = Type.Union([Type.Literal("present"), Type.Literal("partial"), Type.Literal("missing")]);
const SeriesIdentity = { seriesId: Text, seriesKey: Text, subjectId: Text, title: Text, genre: ContentGenreSchema };

export const RawInventoryAssetSchema = Type.Object({
  assetId: Text, localRelPath: Text,
  mediaKind: Type.Union([
    Type.Literal("video"), Type.Literal("audio"), Type.Literal("pdf"), Type.Literal("docx"),
    Type.Literal("subtitle"), Type.Literal("image"), Type.Literal("archive"), Type.Literal("other"),
  ]),
  sizeBytes: Count, sha256: Type.Optional(Text), hashScope: Type.Optional(Text), duplicateOfAssetId: Type.Optional(Text),
  pageCount: Type.Optional(Count),
  pdfTextLayer: Type.Optional(Type.Union([
    Type.Literal("text"), Type.Literal("scanned"), Type.Literal("mixed"), Type.Literal("empty"),
  ])),
  pdfTextChars: Type.Optional(Count), rotationDegrees: Type.Optional(Type.Number()), durationMs: Type.Optional(Count),
  videoCompatible: Type.Optional(Type.Boolean()), hasEmbeddedSubtitles: Type.Optional(Type.Boolean()),
  siblingSubtitleRelPath: Type.Optional(Text), warning: Type.Optional(Text),
}, Closed);
export type RawInventoryAsset = Static<typeof RawInventoryAssetSchema>;

export const RawInventorySchema = Type.Object({
  schemaVersion: Type.Literal("1.0.0"), scannedAt: Text, mediaRoot: Text,
  sourceRoots: Type.Array(Text, { minItems: 1 }), assets: Type.Array(RawInventoryAssetSchema),
}, Closed);
export type RawInventory = Static<typeof RawInventorySchema>;

export const SeriesPlanSchema = Type.Object({
  schemaVersion: Type.Literal("1.0.0"), ...SeriesIdentity,
  collections: Type.Array(Text, { minItems: 1, uniqueItems: true }), sourceRoots: Strings,
  referenceTrackBinding: Type.Optional(Type.Object({
    domain: Type.Optional(Text), nodeId: Type.Optional(Text), series: Type.Optional(Text), level: Type.Optional(Text),
    source: Type.Optional(Type.Union([Type.Literal("manual"), Type.Literal("rule"), Type.Literal("llm")])),
    confidence: Type.Optional(Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")])),
    reason: Type.Optional(Text), suggestedTrack: Type.Optional(Type.Union([Type.Literal("A"), Type.Literal("B")])),
    suggestedAnchorId: Type.Optional(Text),
  }, Closed)),
  pedagogyMeta: Type.Optional(Type.Object({
    storyUniverse: Type.Optional(Text), recurringCharacters: Type.Optional(Strings), defaultSkillDimensions: Type.Optional(Strings),
  }, Closed)),
  legacyAdapter: Type.Optional(Type.Object({
    kind: Type.Union([
      Type.Literal("pu1_prepared"), Type.Literal("peppa_prepared"), Type.Literal("raz_prepared"), Type.Literal("flyguy_prepared"),
    ]),
    preparedRelDir: Text, requiredFiles: Strings, season: Type.Optional(Type.Number()),
  }, Closed)),
  materialSlots: Type.Record(Text, Type.Object({ status: SlotStatus, assetIds: Strings, note: Type.Optional(Text) }, Closed)),
  works: Type.Array(Type.Object({
    workId: Text, title: Text, order: Type.Number(), themeHints: Type.Optional(Strings),
    assets: Type.Array(Type.Object({
      role: Text, assetIds: Strings,
      pageRange: Type.Optional(Type.Unsafe<[number, number]>(Type.Array(Type.Number(), { minItems: 2, maxItems: 2 }))),
      options: Type.Optional(Type.Record(Text, Type.Unknown())),
    }, Closed)),
  }, Closed)),
  errata: Type.Optional(Type.Array(Type.Object({
    action: Type.Union([Type.Literal("quarantine_asset"), Type.Literal("reassign_work"), Type.Literal("disable_auto_scoring")]),
    targetRef: Text, resolvedWorkId: Type.Optional(Text), reason: Text,
  }, Closed))),
  fallbackSelections: Type.Optional(Type.Record(Text, Type.Union([Type.Literal("accept"), Type.Literal("skip")]))),
  reviewFlags: Type.Array(Type.Object({
    severity: Type.Union([Type.Literal("info"), Type.Literal("warn"), Type.Literal("block")]),
    assetId: Type.Optional(Text), workId: Type.Optional(Text), message: Text,
  }, Closed)),
  publish: Type.Optional(Type.Object({
    coverSourceRelPath: Type.Optional(Text), videoTranscode: Type.Optional(Type.Boolean()),
  }, Closed)),
}, Closed);
export type SeriesPlan = Static<typeof SeriesPlanSchema>;

export const TargetTaskItemSchema = Type.Object({
  taskId: Text, title: Text, layer: Count, required: Type.Boolean(),
  status: Type.Union([
    Type.Literal("ready"), Type.Literal("fallback_available"), Type.Literal("missing_required"), Type.Literal("blocked_by_dep"),
    Type.Literal("running"), Type.Literal("completed"), Type.Literal("failed"), Type.Literal("skipped"),
  ]),
  dependsOn: Strings,
  missingMaterials: Type.Array(Type.Object({
    slot: Text, label: Text, severity: Type.Union([Type.Literal("required"), Type.Literal("optional")]),
  }, Closed)),
  fallbackOption: Type.Optional(Type.Object({
    id: Text, label: Text, decision: Type.Union([Type.Literal("pending"), Type.Literal("accepted"), Type.Literal("skipped")]),
  }, Closed)),
  plannedSteps: Type.Array(Type.Object({
    capabilityId: Text, executor: Text, scopeCount: Count, cachedCount: Count, reason: Text,
  }, Closed)),
  lastRun: Type.Optional(Type.Object({
    jobId: Text, finishedAt: Type.Optional(Text), summary: Type.Optional(Type.Record(Text, Type.Unknown())), error: Type.Optional(Text),
  }, Closed)),
}, Closed);
export type TargetTaskItem = Static<typeof TargetTaskItemSchema>;

export const SeriesTaskBoardSchema = Type.Object({
  ...SeriesIdentity, generatedAt: Text,
  materialSlots: Type.Array(Type.Object({
    slot: Text, label: Text, required: Type.Boolean(), status: SlotStatus, assetCount: Count, note: Type.Optional(Text),
  }, Closed)),
  tasks: Type.Array(TargetTaskItemSchema), publishReady: Type.Boolean(), blockingReason: Type.Optional(Text),
}, Closed);
export type SeriesTaskBoard = Static<typeof SeriesTaskBoardSchema>;

export const CleanSourceBundleSchema = Type.Object({
  work: Type.Pick(GraphWorkSchema, ["workId", "seriesId", "title", "order", "errata"]),
  genre: ContentGenreSchema,
  resourceAssets: Pack.resourceAssets,
  sourceAnchors: Type.Array(Type.Object(SourceAnchorSchema.properties, Closed), { minItems: 1 }),
  metadata: Type.Optional(Type.Record(Text, Type.Unknown())),
  misfiledResolutions: Type.Optional(Type.Array(Type.Object({
    originalRef: Text,
    resolvedWorkId: Text,
    reason: Text,
  }, Closed))),
}, Closed);
export type CleanSourceBundle = Static<typeof CleanSourceBundleSchema>;

export const WorkProfileSchema = Type.Object({
  work: GraphWorkSchema,
  resourceAssets: Pack.resourceAssets,
  atoms: Pack.atoms,
  textChunks: Pack.textChunks,
  concepts: Pack.concepts,
  appearances: Pack.appearances,
  traps: Pack.traps,
}, Closed);
export type WorkProfile = Static<typeof WorkProfileSchema>;

export const SeriesGraphSchema = Type.Object({
  ...Type.Omit(KnowledgeGraphPackageSchema, ["series", "conceptStats", "crossSubtypeLemmaLinks"]).properties,
  conceptAliases: Type.Optional(Pack.conceptAliases),
  series: GraphSeriesSchema,
}, Closed);
export type SeriesGraph = Static<typeof SeriesGraphSchema>;

const UnifiedConceptEdge = Type.Object({
  ...GraphEdgeSchema.properties,
  sourceSeriesIds: Type.Array(Text, { minItems: 1, uniqueItems: true }),
}, Closed);

export const ShelfBridgeSchema = Type.Object({
  seriesIds: Type.Array(Text, { uniqueItems: true }),
  canonicalConcepts: Type.Array(GraphConceptSchema),
  conceptAliases: Type.Array(ConceptAliasSchema),
  crossSeriesThemeIndex: Type.Record(Text, Type.Array(Text, { uniqueItems: true })),
  unifiedConceptEdges: Type.Array(UnifiedConceptEdge),
  cycleReviewQueue: Type.Array(Type.Object({
    ...UnifiedConceptEdge.properties,
    type: Type.Literal("related_to"),
    conflictType: Type.Literal("cross_series_cycle"),
  }, Closed)),
}, Closed);
export type ShelfBridge = Static<typeof ShelfBridgeSchema>;

const QualityEntries = Type.Array(Type.Record(Text, Type.Unknown()));
export const PipelineQualityReportSchema = Type.Object({
  generatedAt: Pack.generatedAt,
  unmappedTaxonomyQueue: QualityEntries,
  stage2Retries: QualityEntries,
  reviewQueue: QualityEntries,
  cycleDowngrades: ShelfBridgeSchema.properties.cycleReviewQueue,
}, Closed);
export type PipelineQualityReport = Static<typeof PipelineQualityReportSchema>;
