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
