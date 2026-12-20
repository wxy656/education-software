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
const TaxonomyEntry = Type.Object({
  id: Text, label: Text, groupId: Type.Optional(Text), parentId: Type.Optional(Text), description: Type.Optional(Text),
}, Closed);
export type TaxonomyEntry = Static<typeof TaxonomyEntry>;

export const GraphTaxonomiesSchema = Type.Object({
  themes: Type.Array(TaxonomyEntry),
  skillDimensions: Type.Array(TaxonomyEntry),
  strategies: Type.Array(TaxonomyEntry),
  interactionForms: Type.Array(TaxonomyEntry),
  phonicsRules: Type.Array(TaxonomyEntry),
  grammarRules: Type.Array(TaxonomyEntry),
  pragmaticsFunctions: Type.Array(TaxonomyEntry),
  listeningSkills: Type.Array(TaxonomyEntry),
  versions: Type.Record(Text, Text),
}, Closed);
export type GraphTaxonomies = Static<typeof GraphTaxonomiesSchema>;

export const ContentGenreSchema = Type.Union([
  Type.Literal("structured_textbook"),
  Type.Literal("authentic_video"),
  Type.Literal("graded_reader"),
  Type.Literal("chapter_book"),
]);
export type ContentGenre = Static<typeof ContentGenreSchema>;

export const StructuredReaderTokenSchema = Type.Object({
  tokenIndex: Count, text: Text, normalized: Type.Optional(Text), isWord: Type.Boolean(),
  sentenceIndex: Count, conceptId: Type.Optional(Text),
}, Closed);
export type StructuredReaderToken = Static<typeof StructuredReaderTokenSchema>;

export const StructuredReaderSentenceSchema = Type.Object({
  translationZh: Type.Optional(Text),
  sentenceIndex: Count, text: Text, startMs: Type.Optional(Count), endMs: Type.Optional(Count),
}, Closed);
export type StructuredReaderSentence = Static<typeof StructuredReaderSentenceSchema>;

export const StructuredReaderPageSchema = Type.Object({
  wordGlosses: Type.Optional(Type.Record(Text, Text)), phraseGlosses: Type.Optional(Type.Record(Text, Text)),
  pageNumber: Count, isCover: Type.Optional(Type.Boolean()), pdfPage: Limit, half: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right")])),
  imageRelPath: Type.Optional(RelativePosixPathSchema), text: Type.String(),
  audioStartMs: Type.Optional(Count), audioEndMs: Type.Optional(Count),
  sentences: Type.Array(StructuredReaderSentenceSchema), tokens: Type.Array(StructuredReaderTokenSchema),
}, Closed);
export type StructuredReaderPage = Static<typeof StructuredReaderPageSchema>;

export const StructuredReaderPackSchema = Type.Object({
  workId: Text, seriesId: Text, title: Text, audioAssetId: Type.Optional(Text),
  audioRelPath: Type.Optional(RelativePosixPathSchema), durationMs: Type.Optional(Count),
  pageCount: Count, pages: Type.Array(StructuredReaderPageSchema), generatedAt: Text,
}, Closed);
export type StructuredReaderPack = Static<typeof StructuredReaderPackSchema>;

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

export const LessonRoleSchema = Type.Union([Type.Literal("main_lecture"),
  Type.Literal("ab_walkthrough"),
  Type.Literal("reader_book"),
  Type.Literal("video_episode"),
  Type.Literal("paper_chapter")]);
export type LessonRole = Static<typeof LessonRoleSchema>;

export const LessonNodeSchema = Type.Object({
  lessonId: Text, workId: Text, unitId: Text, unitTitle: Type.Optional(Text), seriesId: Text, title: Text,
  order: Count, lessonRole: LessonRoleSchema, sectionGroupId: Text, primaryAtomId: Text,
  mediaAssetId: Type.Optional(Text), durationMs: Type.Optional(Count), conceptIds: Ids,
  practiceSetId: Type.Optional(Text),
}, Closed);
export type LessonNode = Static<typeof LessonNodeSchema>;

export const ExerciseModalitySchema = Type.Union([Type.Literal("listening"),
  Type.Literal("objective"),
  Type.Literal("matching"),
  Type.Literal("asr_speech"),
  Type.Literal("ai_oral_retell"),
  Type.Literal("structured_writing")]);
export type ExerciseModality = Static<typeof ExerciseModalitySchema>;

export const ExerciseAudioSourceSchema = Type.Union([Type.Literal("local_original"),
  Type.Literal("synthesized_tts")]);
export type ExerciseAudioSource = Static<typeof ExerciseAudioSourceSchema>;

export const ExerciseMatchingPairSchema = Type.Object({
  leftId: Text, leftText: Type.Optional(Text), leftImageRelPath: Type.Optional(RelativePosixPathSchema),
  rightId: Text, rightText: Type.Optional(Text), rightImageRelPath: Type.Optional(RelativePosixPathSchema),
}, Closed);
export type ExerciseMatchingPair = Static<typeof ExerciseMatchingPairSchema>;

export const ExerciseOralRubricSchema = Type.Object({
  targetKeywords: Type.Array(Text), targetPatterns: Type.Array(Text),
  referencePoints: Type.Array(Text, { minItems: 1 }), sampleResponse: Type.Optional(Text),
}, Closed);
export type ExerciseOralRubric = Static<typeof ExerciseOralRubricSchema>;

export const ExerciseItemSchema = Type.Object({
  itemId: Text, atomId: Text, itemKey: Text, sectionNo: Text, sectionTitle: Type.Optional(Text), itemNo: Text,
  order: Count, modality: ExerciseModalitySchema, interactionFormId: Text, prompt: Text,
  passage: Type.Optional(Text), instruction: Type.Optional(Text),
  imageRelPath: Type.Optional(RelativePosixPathSchema), audioRelPath: Type.Optional(RelativePosixPathSchema),
  audioAssetId: Type.Optional(Text), audioSource: Type.Optional(ExerciseAudioSourceSchema),
  audioScript: Type.Optional(Text), options: Type.Optional(PreparedAdaptationDraftSchema.properties.options),
  correctOptionIds: Type.Optional(PreparedAdaptationDraftSchema.properties.correctOptionIds),
  matchingPairs: Type.Optional(Type.Array(ExerciseMatchingPairSchema, { minItems: 2 })),
  wordCards: Type.Optional(Type.Array(Text, { minItems: 2 })),
  expectedSpeechTexts: Type.Optional(Type.Array(Text, { minItems: 1 })),
  oralRubric: Type.Optional(ExerciseOralRubricSchema),
  acceptedAnswers: Type.Optional(Type.Array(Text, { minItems: 1 })), answerKey: Type.Optional(Text),
  conceptIds: Ids, skillDimensionIds: Ids, sourceAnchor: Anchor,
}, Closed);
export type ExerciseItem = Static<typeof ExerciseItemSchema>;

export const ExerciseSectionSchema = Type.Object({
  sectionNo: Text, title: Text, instruction: Type.Optional(Text),
  audioRelPath: Type.Optional(RelativePosixPathSchema), audioAssetId: Type.Optional(Text),
  items: Type.Array(ExerciseItemSchema, { minItems: 1 }),
}, Closed);
export type ExerciseSection = Static<typeof ExerciseSectionSchema>;

export const ExerciseSetKindSchema = Type.Union([Type.Literal("lesson_practice"),
  Type.Literal("unit_paper"),
  Type.Literal("dynamic_practice")]);
export type ExerciseSetKind = Static<typeof ExerciseSetKindSchema>;

export const ExercisePaperTagSchema = Type.Union([Type.Literal("basic"),
  Type.Literal("standard"),
  Type.Literal("extension"),
  Type.Literal("official_st"),
  Type.Literal("comprehensive"),
  Type.Literal("starters_mock"),
  Type.Literal("lesson_quiz"),
  Type.Literal("reader_quiz")]);
export type ExercisePaperTag = Static<typeof ExercisePaperTagSchema>;

export const ExerciseSetSchema = Type.Object({
  setId: Text, setKind: ExerciseSetKindSchema, seriesId: Text, subjectId: Text, workId: Text, unitId: Text,
  unitTitle: Text, sectionGroupId: Type.Optional(Text), lessonIds: Type.Optional(Ids), title: Text,
  paperTag: Type.Optional(ExercisePaperTagSchema), printableAssetId: Type.Optional(Text),
  printableRelPath: Type.Optional(RelativePosixPathSchema), modalityCounts: Type.Record(Text, Count),
  itemCount: Count, conceptIds: Ids, skillDimensionIds: Ids,
  sections: Type.Array(ExerciseSectionSchema, { minItems: 1 }),
}, Closed);
export type ExerciseSet = Static<typeof ExerciseSetSchema>;

export const ListLessonsQuerySchema = Type.Object({
  seriesId: Type.Optional(Text), workId: Type.Optional(Text), sectionGroupId: Type.Optional(Text),
}, Closed);
export type ListLessonsQuery = Static<typeof ListLessonsQuerySchema>;

export const ListExerciseSetsQuerySchema = Type.Object({
  seriesId: Type.Optional(Text), workId: Type.Optional(Text), unitId: Type.Optional(Text),
  setKind: Type.Optional(ExerciseSetKindSchema), sectionGroupId: Type.Optional(Text),
}, Closed);
export type ListExerciseSetsQuery = Static<typeof ListExerciseSetsQuerySchema>;

export const GraphSeriesSchema = Type.Object({
  seriesId: Text,
  subjectId: Text,
  title: Text,
  familyKey: Type.Optional(Text),
  familyTitle: Type.Optional(Text),
  levelLabel: Type.Optional(Text),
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
  primaryThemeId: Type.Optional(Text),
  secondaryThemeIds: Type.Optional(Ids),
  storyArcNote: Type.Optional(Text),
  discourseProfile: Type.Optional(Type.Union([
    Type.Object({
      kind: Type.Literal("story"), setting: Type.Optional(Text), characters: Type.Optional(Ids),
      problem: Type.Optional(Text), events: Type.Optional(Type.Array(Text)), resolution: Type.Optional(Text),
    }, Closed),
    Type.Object({
      kind: Type.Literal("nonfiction"), topic: Type.Optional(Text), mainIdea: Type.Optional(Text),
      supportingDetails: Type.Optional(Type.Array(Text)), structure: Type.Optional(Text),
    }, Closed),
    Type.Object({
      kind: Type.Literal("video_episode"), scenes: Type.Optional(Type.Array(Text)),
      coreEvent: Type.Optional(Text), punchline: Type.Optional(Text),
    }, Closed),
    Type.Object({
      kind: Type.Literal("textbook_unit"), topic: Type.Optional(Text), objectives: Type.Optional(Type.Array(Text)),
    }, Closed),
  ])),
  themeIds: Ids,
  skillDimensionIds: Ids,
  strategyIds: Ids,
  errata: Type.Optional(Type.Array(Type.Object({
    note: Text,
    sourceAnchor: Type.Optional(Anchor),
  }, Closed))),
}, Closed);
export type GraphWork = Static<typeof GraphWorkSchema>;

export const WorksheetKindSchema = Type.Union([
  Type.Literal("worksheet"), Type.Literal("homework_feedback"), Type.Literal("unit_test"), Type.Literal("dictation"),
]);
export type WorksheetKind = Static<typeof WorksheetKindSchema>;

export const WorksheetItemMappingSchema = Type.Object({
  itemKey: Text,
  atomId: Text,
  sectionNo: Type.Optional(Text),
  itemNo: Type.Optional(Text),
  pdfPage: Type.Optional(Limit),
  printedPage: Type.Optional(Text),
  prompt: Type.Optional(Text),
  skillDimensionIds: Ids,
  conceptIds: Ids,
}, Closed);
export type WorksheetItemMapping = Static<typeof WorksheetItemMappingSchema>;

export const WorksheetBundleSchema = Type.Object({
  worksheetId: Text,
  workId: Text,
  seriesId: Text,
  assetId: Text,
  title: Text,
  worksheetKind: WorksheetKindSchema,
  lessonLabel: Type.Optional(Text),
  lessonAtomId: Type.Optional(Text),
  localRelPath: Type.Optional(RelativePosixPathSchema),
  thumbnailRelPath: Type.Optional(RelativePosixPathSchema),
  itemCount: Count,
  conceptIds: Ids,
  skillDimensionIds: Ids,
  items: Type.Array(WorksheetItemMappingSchema),
}, Closed);
export type WorksheetBundle = Static<typeof WorksheetBundleSchema>;

export const ListWorksheetsQuerySchema = Type.Object({
  workId: Type.Optional(Text),
  seriesId: Type.Optional(Text),
  worksheetKind: Type.Optional(WorksheetKindSchema),
}, Closed);
export type ListWorksheetsQuery = Static<typeof ListWorksheetsQuerySchema>;

export const LearningAtomSchema = Type.Object({
  atomId: Text,
  workId: Text,
  order: Count,
  atomType: Text,
  listeningSkillId: Type.Optional(Text),
  listeningFocusNote: Type.Optional(Text),
  sceneSummary: Type.Optional(Text),
  audioFeatureStatus: Type.Optional(Type.Union([Type.Literal("text_inferred"), Type.Literal("audio_verified")])),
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
  taxonomyRuleId: Type.Optional(Text),
  taxonomyGroupId: Type.Optional(Text),
  syllabusTier: Type.Optional(Type.Union([Type.Literal("core"), Type.Literal("supporting"), Type.Literal("story_fragment")])),
  themeIds: Type.Optional(Ids),
  lemma: Type.Optional(Text),
  lexicalFeature: Type.Optional(Type.Union([
    Type.Literal("function_word"), Type.Literal("spatial_preposition"), Type.Literal("logical_connector"),
    Type.Literal("modal_frequency"), Type.Literal("content_word"),
  ])),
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
  collocationTarget: Type.Optional(Text),
  contextBrief: Type.Optional(Text),
  evidenceOrigin: Type.Optional(Type.Union([
    Type.Literal("official_syllabus"), Type.Literal("institution_guide"), Type.Literal("source_text"),
    Type.Literal("llm_inferred"), Type.Literal("legacy_curated"),
  ])),
  targetSkills: Type.Optional(Ids),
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
  Type.Literal("extends"),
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

export const AtomTextChunkSchema = Type.Object({
  chunkId: Text, atomId: Text, workId: Text, seriesId: Text, locator: Text,
  startMs: Type.Optional(Count), endMs: Type.Optional(Count), pdfPage: Type.Optional(Count),
  text: Text, isIntro: Type.Optional(Type.Boolean()),
}, Closed);
export type AtomTextChunk = Static<typeof AtomTextChunkSchema>;

export const ConceptStatsSchema = Type.Object({
  conceptId: Text, corpusWorkDf: Count, focusWorkDf: Count, seriesCount: Count,
  perSeriesWorkCount: Type.Record(Text, Count), contextCount: Count,
  corpusIdf: Type.Number(), focusIdf: Type.Number(),
}, Closed);
export type ConceptStats = Static<typeof ConceptStatsSchema>;

export const CrossSubtypeLemmaLinkSchema = Type.Object({
  lemma: Text, sightWordConceptId: Text, lexemeConceptId: Text,
}, Closed);
export type CrossSubtypeLemmaLink = Static<typeof CrossSubtypeLemmaLinkSchema>;

export const AtomTextHitSchema = Type.Object({
  ...AtomTextChunkSchema.properties,
  rank: Type.Optional(Type.Number()),
}, Closed);
export type AtomTextHit = Static<typeof AtomTextHitSchema>;

export const SearchAtomTextQuerySchema = Type.Object({
  text: Text, workIds: Type.Optional(Ids), seriesIds: Type.Optional(Ids),
  excludeIntro: Type.Optional(Type.Boolean()), limit: Type.Optional(Limit),
}, Closed);
export type SearchAtomTextQuery = Static<typeof SearchAtomTextQuerySchema>;

export const CrossSubtypeLemmaLinksQuerySchema = Type.Object({
  conceptIds: Type.Optional(Ids), lemmas: Type.Optional(Ids),
}, Closed);
export type CrossSubtypeLemmaLinksQuery = Static<typeof CrossSubtypeLemmaLinksQuerySchema>;

export const KnowledgeGraphPackageSchema = Type.Object({
  lessons: Type.Optional(Type.Array(LessonNodeSchema)),
  exerciseSets: Type.Optional(Type.Array(ExerciseSetSchema)),
  schemaVersion: Type.Literal(CONTRACT_SCHEMA_VERSION),
  generatedAt: Type.String({ format: "date-time" }),
  taxonomies: GraphTaxonomiesSchema,
  textChunks: Type.Optional(Type.Array(AtomTextChunkSchema)),
  conceptStats: Type.Optional(Type.Array(ConceptStatsSchema)),
  crossSubtypeLemmaLinks: Type.Optional(Type.Array(CrossSubtypeLemmaLinkSchema)),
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

const ThemeTier = Type.Optional(Type.Union([Type.Literal("primary"), Type.Literal("all")]));
export const CrossSeriesMatchesQuerySchema = Type.Union([
  Type.Object({ workId: Text, themeTier: ThemeTier }, Closed),
  Type.Object({
    conceptIds: Type.Array(Text, { minItems: 1, uniqueItems: true }),
    themeTier: ThemeTier,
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
  themeTier: ThemeTier,
  listeningSkillIds: Type.Optional(Ids),
  taxonomyRuleIds: Type.Optional(Ids),
  taxonomyGroupIds: Type.Optional(Ids),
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
  listLessons?(query?: ListLessonsQuery): Promise<LessonNode[]>;
  listExerciseSets?(query?: ListExerciseSetsQuery): Promise<ExerciseSet[]>;
  getExerciseSet?(setId: string): Promise<ExerciseSet | null>;
  getConceptStats(conceptIds?: string[]): Promise<ConceptStats[]>;
  getCrossSubtypeLemmaLinks(query: CrossSubtypeLemmaLinksQuery): Promise<CrossSubtypeLemmaLink[]>;
  searchAtomText(query: SearchAtomTextQuery): Promise<AtomTextHit[]>;
  getTaxonomies(): Promise<GraphTaxonomies>;
  listSeries(): Promise<GraphSeries[]>;
  getProgression(query: GraphProgressionQuery): Promise<GraphWork[]>;
  listWorksheets?(query?: ListWorksheetsQuery): Promise<WorksheetBundle[]>;
  getWorksheet?(worksheetId: string): Promise<WorksheetBundle | null>;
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
