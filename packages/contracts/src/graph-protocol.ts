import { Type, type Static } from "@sinclair/typebox";

import {
  RelativePosixPathSchema,
  ResourceAssetSchema,
  SourceAnchorSchema,
  VerificationStatusSchema,
} from "./resource-index.js";
import { CONTRACT_SCHEMA_VERSION } from "./version.js";

const Text = Type.String({ minLength: 1 });
const Ids = Type.Array(Text, { uniqueItems: true });
const Count = Type.Integer({ minimum: 0 });
const Limit = Type.Integer({ minimum: 1 });
const Clarity = Type.Number({ minimum: 0, maximum: 1 });
const Closed = { additionalProperties: false } as const;
const Anchor = Type.Object(SourceAnchorSchema.properties, Closed);
const Asset = Type.Object(ResourceAssetSchema.properties, Closed);
const TaxonomyEntry = Type.Object({ id: Text, label: Text }, Closed);

export const GraphTaxonomiesSchema = Type.Object({
  themes: Type.Array(TaxonomyEntry),
  skillDimensions: Type.Array(TaxonomyEntry),
  strategies: Type.Array(TaxonomyEntry),
  interactionForms: Type.Array(TaxonomyEntry),
  grammarPragmaticsBuckets: Type.Array(TaxonomyEntry),
}, Closed);
export type GraphTaxonomies = Static<typeof GraphTaxonomiesSchema>;

export const ContentGenreSchema = Type.Union([
  Type.Literal("structured_textbook"),
  Type.Literal("authentic_video"),
  Type.Literal("graded_reader"),
  Type.Literal("chapter_book"),
]);
export type ContentGenre = Static<typeof ContentGenreSchema>;

export const AtomOriginSchema = Type.Union([
  Type.Literal("native"),
  Type.Literal("ai_derived"),
]);
export type AtomOrigin = Static<typeof AtomOriginSchema>;

export const MediaStatusSchema = Type.Union([
  Type.Literal("ready"),
  Type.Literal("unverified"),
  Type.Literal("missing"),
]);
export type MediaStatus = Static<typeof MediaStatusSchema>;

export const PedagogicalRoleSchema = Type.Union([
  Type.Literal("systematic_teach"),
  Type.Literal("deliberate_practice"),
  Type.Literal("clear_authentic_context"),
  Type.Literal("incidental"),
  Type.Literal("unit_assessment"),
]);
export type PedagogicalRole = Static<typeof PedagogicalRoleSchema>;

export const ENGLISH_KNOWLEDGE_SUBTYPES = [
  "phonics", "sight_word", "lexeme", "chunk", "grammar", "pragmatics",
] as const;
export const KnowledgeSubtypeSchema = Text;
export type KnowledgeSubtype = Static<typeof KnowledgeSubtypeSchema>;

export const PreparedMediaSliceSchema = Type.Object({
  sourceAnchor: Anchor,
  audioRelPath: RelativePosixPathSchema,
  keyframeRelPath: Type.Optional(RelativePosixPathSchema),
  keyframeSha256: Type.Optional(Type.String({ pattern: "^[0-9a-fA-F]{64}$" })),
  startMs: Type.Optional(Count),
  endMs: Type.Optional(Count),
  sha256: Type.Optional(Type.String({ pattern: "^[0-9a-fA-F]{64}$" })),
  audioSyncStatus: Type.Optional(Type.Union([
    Type.Literal("aligned"),
    Type.Literal("unverified"),
    Type.Literal("offset_corrected"),
  ])),
}, Closed);
export type PreparedMediaSlice = Static<typeof PreparedMediaSliceSchema>;

export const PreparedAdaptationDraftSchema = Type.Object({
  interactionFormId: Text,
  prompt: Text,
  passage: Type.Optional(Text),
  distractorRationale: Type.Optional(Text),
  sourceAnchor: Anchor,
  audioRelPath: Type.Optional(RelativePosixPathSchema),
  imageRelPath: Type.Optional(RelativePosixPathSchema),
  options: Type.Array(Type.Object({
    optionId: Text,
    text: Type.Optional(Text),
    audioRelPath: Type.Optional(RelativePosixPathSchema),
    imageRelPath: Type.Optional(RelativePosixPathSchema),
  }, Closed), { minItems: 1 }),
  correctOptionIds: Type.Array(Text, { minItems: 1, uniqueItems: true }),
}, Closed);
export type PreparedAdaptationDraft = Static<typeof PreparedAdaptationDraftSchema>;

export const GraphSeriesSchema = Type.Object({
  seriesId: Text,
  subjectId: Text,
  title: Text,
  genre: ContentGenreSchema,
}, Closed);
export type GraphSeries = Static<typeof GraphSeriesSchema>;

export const GraphWorkSchema = Type.Object({
  workId: Text,
  seriesId: Text,
  title: Text,
  order: Count,
  wordCount: Type.Optional(Count),
  durationMs: Type.Optional(Count),
  difficultyBand: Type.Optional(Text),
  mediaStatus: Type.Optional(MediaStatusSchema),
  conflictFlag: Type.Optional(Type.Boolean()),
  storyUniverse: Type.Optional(Text),
  characters: Type.Optional(Ids),
  synopsis: Type.Optional(Text),
  themeIds: Ids,
  skillDimensionIds: Ids,
  strategyIds: Ids,
  errata: Type.Optional(Type.Array(Type.Object({
    note: Text,
    sourceAnchor: Type.Optional(Anchor),
  }, Closed))),
}, Closed);
export type GraphWork = Static<typeof GraphWorkSchema>;

export const LearningAtomSchema = Type.Object({
  atomId: Text,
  workId: Text,
  order: Count,
  atomType: Text,
  title: Type.Optional(Text),
  origin: AtomOriginSchema,
  interactionFormId: Type.Optional(Text),
  skillDimensionIds: Type.Optional(Ids),
  strategyIds: Type.Optional(Ids),
  prompt: Type.Optional(Text),
  passage: Type.Optional(Text),
  options: Type.Optional(PreparedAdaptationDraftSchema.properties.options),
  correctOptionIds: Type.Optional(PreparedAdaptationDraftSchema.properties.correctOptionIds),
  answerKey: Type.Optional(Text),
  sourceAnchor: Anchor,
  trustStatus: VerificationStatusSchema,
  durationMs: Type.Optional(Count),
  wordCount: Type.Optional(Count),
  mediaStatus: Type.Optional(MediaStatusSchema),
  conflictFlag: Type.Optional(Type.Boolean()),
  conflictNote: Type.Optional(Text),
  preparedMediaSlices: Type.Optional(Type.Array(PreparedMediaSliceSchema)),
  preparedAdaptationDraft: Type.Optional(PreparedAdaptationDraftSchema),
}, Closed);
export type LearningAtom = Static<typeof LearningAtomSchema>;

export const GraphConceptSchema = Type.Object({
  conceptId: Text,
  language: Text,
  subtype: KnowledgeSubtypeSchema,
  prototype: Text,
  sense: Type.Optional(Text),
  displayText: Type.Optional(Text),
  meaningBrief: Type.Optional(Text),
  examples: Type.Optional(Type.Array(Text)),
  grammarPragmaticsBucketId: Type.Optional(Text),
}, Closed);
export type GraphConcept = Static<typeof GraphConceptSchema>;

export const ConceptAliasSchema = Type.Object({
  aliasKey: Text,
  canonicalKey: Text,
  sourceSeriesId: Type.Optional(Text),
  reason: Type.Optional(Text),
}, Closed);
export type ConceptAlias = Static<typeof ConceptAliasSchema>;

export const ConceptAtomAppearanceSchema = Type.Object({
  conceptId: Text,
  atomId: Text,
  pedagogicalRole: PedagogicalRoleSchema,
  clarity: Clarity,
  surfaceForm: Type.Optional(Text),
  sourceAnchor: Anchor,
}, Closed);
export type ConceptAtomAppearance = Static<typeof ConceptAtomAppearanceSchema>;

export const GraphTrapSchema = Type.Object({
  trapId: Text,
  conceptIds: Type.Array(Text, { minItems: 1, uniqueItems: true }),
  description: Text,
  exampleWrong: Type.Optional(Text),
  exampleRight: Type.Optional(Text),
  remediationGuidance: Type.Optional(Text),
  evidenceAnchors: Type.Array(Anchor, { minItems: 1 }),
}, Closed);
export type GraphTrap = Static<typeof GraphTrapSchema>;

export const GraphEdgeTypeSchema = Type.Union([
  Type.Literal("precedes"),
  Type.Literal("continues_story"),
  Type.Literal("requires"),
  Type.Literal("combines_with"),
  Type.Literal("confusable_with"),
  Type.Literal("polysemy_link"),
  Type.Literal("related_to"),
]);
export type GraphEdgeType = Static<typeof GraphEdgeTypeSchema>;

export const GraphEdgeSchema = Type.Object({
  fromId: Text,
  toId: Text,
  type: GraphEdgeTypeSchema,
  note: Type.Optional(Text),
  sourceSeriesIds: Type.Optional(Ids),
  conflictType: Type.Optional(Type.Literal("cross_series_cycle")),
}, Closed);
export type GraphEdge = Static<typeof GraphEdgeSchema>;

export const KnowledgeGraphPackageSchema = Type.Object({
  schemaVersion: Type.Literal(CONTRACT_SCHEMA_VERSION),
  generatedAt: Type.String({ format: "date-time" }),
  taxonomies: GraphTaxonomiesSchema,
  resourceAssets: Type.Array(Asset),
  series: Type.Array(GraphSeriesSchema),
  works: Type.Array(GraphWorkSchema),
  atoms: Type.Array(LearningAtomSchema),
  concepts: Type.Array(GraphConceptSchema),
  conceptAliases: Type.Array(ConceptAliasSchema),
  appearances: Type.Array(ConceptAtomAppearanceSchema),
  traps: Type.Array(GraphTrapSchema),
  edges: Type.Array(GraphEdgeSchema),
}, Closed);
export type KnowledgeGraphPackage = Static<typeof KnowledgeGraphPackageSchema>;

export const GraphProgressionQuerySchema = Type.Object({
  seriesId: Text,
  fromWorkId: Type.Optional(Text),
  limit: Type.Optional(Limit),
}, Closed);
export type GraphProgressionQuery = Static<typeof GraphProgressionQuerySchema>;

export const GraphWorkDetailSchema = Type.Object({
  work: GraphWorkSchema,
  atoms: Type.Array(LearningAtomSchema),
  appearances: Type.Array(ConceptAtomAppearanceSchema),
  storyContinuations: Type.Array(GraphEdgeSchema),
  themePredecessors: Type.Array(GraphWorkSchema),
  themeSuccessors: Type.Array(GraphWorkSchema),
}, Closed);
export type GraphWorkDetail = Static<typeof GraphWorkDetailSchema>;

export const GraphConceptNeighborhoodSchema = Type.Object({
  concept: GraphConceptSchema,
  aliases: Type.Array(ConceptAliasSchema),
  edges: Type.Array(GraphEdgeSchema),
  appearances: Type.Array(ConceptAtomAppearanceSchema),
  traps: Type.Array(GraphTrapSchema),
}, Closed);
export type GraphConceptNeighborhood = Static<typeof GraphConceptNeighborhoodSchema>;

export const CrossSeriesMatchesQuerySchema = Type.Union([
  Type.Object({ workId: Text }, Closed),
  Type.Object({
    conceptIds: Type.Array(Text, { minItems: 1, uniqueItems: true }),
    excludeSeriesId: Type.Optional(Text),
  }, Closed),
]);
export type CrossSeriesMatchesQuery = Static<typeof CrossSeriesMatchesQuerySchema>;

export const CrossSeriesMatchesSchema = Type.Object({
  conceptMatches: Type.Array(Type.Object({
    work: GraphWorkSchema,
    appearances: Type.Array(ConceptAtomAppearanceSchema),
  }, Closed)),
  themeMatches: Type.Array(GraphWorkSchema),
}, Closed);
export type CrossSeriesMatches = Static<typeof CrossSeriesMatchesSchema>;

export const FindAtomsQuerySchema = Type.Object({
  conceptIds: Type.Optional(Ids),
  themeIds: Type.Optional(Ids),
  strategyIds: Type.Optional(Ids),
  pedagogicalRoles: Type.Optional(Type.Array(PedagogicalRoleSchema, { uniqueItems: true })),
  origins: Type.Optional(Type.Array(AtomOriginSchema, { uniqueItems: true })),
  interactionFormIds: Type.Optional(Ids),
  seriesIds: Type.Optional(Ids),
  maxDurationMs: Type.Optional(Count),
  minClarity: Type.Optional(Clarity),
  trustStatuses: Type.Optional(Type.Array(VerificationStatusSchema, { uniqueItems: true })),
  includeConflicts: Type.Optional(Type.Boolean()),
  includeUnreadyMedia: Type.Optional(Type.Boolean()),
  limit: Type.Optional(Limit),
}, Closed);
export type FindAtomsQuery = Static<typeof FindAtomsQuerySchema>;

export const FindAtomsResponseSchema = Type.Array(Type.Object({
  atom: LearningAtomSchema,
  appearances: Type.Array(ConceptAtomAppearanceSchema),
}, Closed));
export type FindAtomsResponse = Static<typeof FindAtomsResponseSchema>;

export const SearchConceptsQuerySchema = Type.Object({
  text: Text,
  subtypes: Type.Optional(Ids),
  limit: Type.Optional(Limit),
}, Closed);
export type SearchConceptsQuery = Static<typeof SearchConceptsQuerySchema>;

export interface GraphProtocolClient {
  getTaxonomies(): Promise<GraphTaxonomies>;
  listSeries(): Promise<GraphSeries[]>;
  getProgression(query: GraphProgressionQuery): Promise<GraphWork[]>;
  getWorkDetail(workId: string): Promise<GraphWorkDetail | null>;
  // Concept inputs accept canonical IDs and aliases. Results use canonical IDs.
  getConceptNeighborhood(conceptId: string): Promise<GraphConceptNeighborhood | null>;
  getCrossSeriesMatches(query: CrossSeriesMatchesQuery): Promise<CrossSeriesMatches>;
  // Excludes conflicted atoms and unready media unless explicitly requested.
  findAtoms(query: FindAtomsQuery): Promise<FindAtomsResponse>;
  searchConcepts(query: SearchConceptsQuery): Promise<GraphConcept[]>;
  getResourceAsset(assetId: string): Promise<Static<typeof Asset> | null>;
  listResourceAssets?(filter?: Partial<Pick<Static<typeof Asset>, "collection" | "mediaKind">>): Promise<Static<typeof Asset>[]>;
  resolveConceptId(conceptId: string): Promise<string | null>;
}
