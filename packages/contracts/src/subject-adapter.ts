import { Type, type Static } from "@sinclair/typebox";

export const BilingualModeSchema = Type.Union([
  Type.Literal("monolingual_primary"),
  Type.Literal("target_immersion"),
  Type.Literal("target_first_l1_scaffold"),
  Type.Literal("bilingual_diagnostic"),
]);
export type BilingualMode = Static<typeof BilingualModeSchema>;

const Text = Type.String({ minLength: 1 });

export const LanguagePolicySchema = Type.Object({
  policyId: Text,
  primaryUiLanguage: Text,
  instructionLanguage: Text,
  scaffoldLanguage: Type.Optional(Text),
  bilingualMode: BilingualModeSchema,
  asrLanguage: Text,
  ttsQuestionLocale: Text,
  ttsExplanationLocale: Text,
});
export type LanguagePolicy = Static<typeof LanguagePolicySchema>;

export interface PracticeExplainerContext {
  questionStem: string;
  optionsSummary: string;
  selectedLabels: string[];
  correctLabels: string[];
  explanation?: string;
  policy: LanguagePolicy;
}

export interface PracticeExplainerPrompt {
  systemPrompt: string;
  userPrompt: string;
}

export interface SubjectAdapter {
  readonly subjectId: string;
  readonly conceptTypes: readonly string[];
  readonly skillDimensions: readonly string[];
  buildAlignmentLanguageRules(policy: LanguagePolicy): string[];
  buildPracticeExplainerPrompt(ctx: PracticeExplainerContext): PracticeExplainerPrompt;
}

export class SubjectAdapterRegistry {
  readonly #adapters = new Map<string, SubjectAdapter>();

  register(adapter: SubjectAdapter): void {
    if (this.has(adapter.subjectId)) {
      throw new Error(`Subject adapter already registered: ${adapter.subjectId}`);
    }
    this.#adapters.set(adapter.subjectId, adapter);
  }

  get(subjectId: string): SubjectAdapter | undefined {
    return this.#adapters.get(subjectId);
  }

  require(subjectId: string): SubjectAdapter {
    const adapter = this.get(subjectId);
    if (!adapter) throw new Error(`Unknown subject adapter: ${subjectId}`);
    return adapter;
  }

  has(subjectId: string): boolean {
    return this.#adapters.has(subjectId);
  }

  listSubjectIds(): string[] {
    return [...this.#adapters.keys()];
  }
}

export const MaterialCategorySchema = Type.Union([
  Type.Literal("structured_textbook"), Type.Literal("graded_reader"), Type.Literal("chapter_book"),
  Type.Literal("authentic_video"), Type.Literal("math_curriculum"),
]);
export type MaterialCategory = Static<typeof MaterialCategorySchema>;

export const SubjectTrackSchema = Type.Object({
  trackId: Text, label: Text, genres: Type.Array(Text), order: Type.Integer({ minimum: 0 }),
});
export type SubjectTrack = Static<typeof SubjectTrackSchema>;

export const SubjectSkillDimensionSchema = Type.Object({
  id: Text, label: Text, shortLabel: Type.Optional(Text),
});
export type SubjectSkillDimension = Static<typeof SubjectSkillDimensionSchema>;

export const OfflineCheckinTagSchema = Type.Object({
  id: Text, label: Text,
  category: Type.Optional(Type.Union([Type.Literal("stuck"), Type.Literal("error_cause"), Type.Literal("note")])),
});
export type OfflineCheckinTag = Static<typeof OfflineCheckinTagSchema>;

export const SourceRoutingRuleSchema = Type.Object({
  materialCategory: MaterialCategorySchema,
  trackCoreObjectives: Type.Boolean(),
  trackFormalErrors: Type.Boolean(),
  trackExplicitStuckMarks: Type.Boolean(),
  trackListeningErrors: Type.Boolean(),
  trackOralCheckIssues: Type.Boolean(),
  trackMethodModelingErrors: Type.Optional(Type.Boolean()),
});
export type SourceRoutingRule = Static<typeof SourceRoutingRuleSchema>;

export const SubjectMemoryDeckConfigSchema = Type.Object({
  enabled: Type.Boolean(), subtitle: Text, itemLabel: Text,
  normalizeLemma: Type.Boolean(), enableAudio: Type.Boolean(), linkedSkillDimension: Text,
}, { additionalProperties: false });
export type SubjectMemoryDeckConfig = Static<typeof SubjectMemoryDeckConfigSchema>;

export const SubjectProfileSchema = Type.Object({
  memoryDeck: Type.Optional(SubjectMemoryDeckConfigSchema),
  subjectId: Text, label: Text,
  tracks: Type.Array(SubjectTrackSchema),
  skillDimensions: Type.Array(SubjectSkillDimensionSchema),
  offlineCheckinTags: Type.Array(OfflineCheckinTagSchema),
  defaultSourceRouting: Type.Array(SourceRoutingRuleSchema),
  stagePluginId: Type.Optional(Text),
  defaultLanguagePolicyId: Type.Optional(Text),
});
export type SubjectProfile = Static<typeof SubjectProfileSchema>;

function tracks(labels: Record<string, string>): SubjectTrack[] {
  return Object.entries(labels).map(([trackId, label], order) => ({ trackId, label, order, genres: [trackId] }));
}

function routing(materialCategory: MaterialCategory, enabled: Partial<SourceRoutingRule>): SourceRoutingRule {
  return {
    materialCategory, trackCoreObjectives: false, trackFormalErrors: false,
    trackExplicitStuckMarks: true, trackListeningErrors: false, trackOralCheckIssues: false, ...enabled,
  };
}

export const DEFAULT_SUBJECT_PROFILES: Readonly<Record<string, SubjectProfile>> = {
  english: {
    subjectId: "english", label: "英语",
    memoryDeck: { enabled: true, subtitle: "生词本", itemLabel: "生词", normalizeLemma: true,
      enableAudio: true, linkedSkillDimension: "decoding_reading" },
    tracks: tracks({
      structured_textbook: "体系主课", graded_reader: "分级读物", chapter_book: "章节纸书",
      authentic_video: "视听动画", question_bank: "专项题库",
    }),
    skillDimensions: [
      { id: "listening_comprehension", label: "听辨" }, { id: "decoding_reading", label: "认读" },
      { id: "oral_expression", label: "口语" }, { id: "written_spelling", label: "拼写" },
    ],
    offlineCheckinTags: [
      { id: "unfamiliar_word", label: "生词", category: "stuck" },
      { id: "reading_stuck", label: "没读顺", category: "stuck" },
      { id: "listening_stuck", label: "没听懂", category: "stuck" },
    ],
    defaultSourceRouting: [
      routing("structured_textbook", { trackCoreObjectives: true, trackFormalErrors: true }),
      routing("graded_reader", { trackFormalErrors: true }),
      routing("chapter_book", { trackOralCheckIssues: true }),
      routing("authentic_video", { trackListeningErrors: true }),
    ],
  },
  math: {
    subjectId: "math", label: "数学", stagePluginId: "primary_math_board",
    memoryDeck: { enabled: true, subtitle: "公式概念本", itemLabel: "公式概念", normalizeLemma: false,
      enableAudio: false, linkedSkillDimension: "concept_understanding" },
    tracks: tracks({ math_curriculum: "教材精讲", practice: "习题演练", variants: "错题变式" }),
    skillDimensions: [
      { id: "concept_understanding", label: "概念" }, { id: "calculation", label: "运算" },
      { id: "modeling", label: "建模" }, { id: "reasoning", label: "推理" },
    ],
    offlineCheckinTags: [
      { id: "concept_or_modeling", label: "概念/建模错误", category: "error_cause" },
      { id: "careless_calculation", label: "纯计算粗心偶错", category: "error_cause" },
      { id: "missed_condition", label: "审题遗漏", category: "error_cause" },
    ],
    defaultSourceRouting: [routing("math_curriculum", {
      trackCoreObjectives: true, trackFormalErrors: true, trackMethodModelingErrors: true,
    })],
  },
  classical_poetry: {
    subjectId: "classical_poetry", label: "古诗文",
    memoryDeck: { enabled: true, subtitle: "名句实词本", itemLabel: "名句实词", normalizeLemma: false,
      enableAudio: true, linkedSkillDimension: "recitation" },
    tracks: tracks({ recitation: "篇目精背", question_bank: "专项刷题" }),
    skillDimensions: [
      { id: "recitation", label: "背诵" }, { id: "meaning", label: "释义" },
      { id: "appreciation", label: "鉴赏" }, { id: "dictation", label: "默写" },
    ],
    offlineCheckinTags: [
      { id: "recitation_stuck", label: "背诵卡顿", category: "stuck" },
      { id: "meaning_stuck", label: "释义不清", category: "stuck" },
      { id: "dictation_error", label: "默写错误", category: "error_cause" },
    ],
    defaultSourceRouting: [routing("structured_textbook", { trackCoreObjectives: true, trackFormalErrors: true })],
  },
};

export function getSubjectProfile(subjectId: string): SubjectProfile | undefined {
  return Object.hasOwn(DEFAULT_SUBJECT_PROFILES, subjectId) ? DEFAULT_SUBJECT_PROFILES[subjectId] : undefined;
}
