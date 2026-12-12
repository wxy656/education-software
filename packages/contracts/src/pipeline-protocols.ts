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
