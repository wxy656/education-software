import type {
  LanguagePolicy,
  PracticeExplainerContext,
  PracticeExplainerPrompt,
  SubjectAdapter,
} from "@education-software/contracts";

export const ENGLISH_EARLY_NATIVE_LANGUAGE_POLICY: LanguagePolicy = {
  policyId: "english-early-native.v1",
  primaryUiLanguage: "zh-CN",
  instructionLanguage: "en-GB",
  scaffoldLanguage: "zh-CN",
  bilingualMode: "target_first_l1_scaffold",
  asrLanguage: "auto",
  ttsQuestionLocale: "en-GB",
  ttsExplanationLocale: "zh-CN",
};

export const ENGLISH_IMMERSION_LANGUAGE_POLICY: LanguagePolicy = {
  policyId: "english-immersion.v1",
  primaryUiLanguage: "zh-CN",
  instructionLanguage: "en-GB",
  bilingualMode: "target_immersion",
  asrLanguage: "en",
  ttsQuestionLocale: "en-GB",
  ttsExplanationLocale: "en-GB",
};

export class EnglishSubjectAdapter implements SubjectAdapter {
  readonly subjectId = "english";
  readonly conceptTypes = ["word", "chunk", "phonics", "grammar_pattern", "cross_curricular"] as const;
  readonly skillDimensions = ["listening", "decoding", "oral_production", "written_accuracy"] as const;

  buildAlignmentLanguageRules(policy: LanguagePolicy): string[] {
    const { instructionLanguage, primaryUiLanguage, scaffoldLanguage = primaryUiLanguage } = policy;
    switch (policy.bilingualMode) {
      case "target_first_l1_scaffold":
        return [
          `Start in ${instructionLanguage}.`,
          `On the first stall, rephrase in simpler ${instructionLanguage} and point to a visual or scene cue.`,
          `On the second stall, give one short clarification in ${scaffoldLanguage}.`,
          `Switch back to ${instructionLanguage} for an independent re-check.`,
        ];
      case "target_immersion":
        return [
          `Use only ${instructionLanguage} for instruction, hints, and re-checks.`,
          "Use a visual cue or simpler wording when the learner stalls.",
        ];
      case "bilingual_diagnostic":
        return [
          `Probe first in ${instructionLanguage}, then check understanding in ${scaffoldLanguage} if needed.`,
          `Distinguish understanding the meaning from producing the target phrase in ${instructionLanguage}.`,
          `Re-check independently in ${instructionLanguage}.`,
        ];
      case "monolingual_primary":
        return [`Use ${instructionLanguage} for questions, hints, explanations, and re-checks.`];
    }
  }

  buildPracticeExplainerPrompt(ctx: PracticeExplainerContext): PracticeExplainerPrompt {
    const { bilingualMode, instructionLanguage, primaryUiLanguage, scaffoldLanguage = primaryUiLanguage } = ctx.policy;
    const bilingual = bilingualMode === "target_first_l1_scaffold" || bilingualMode === "bilingual_diagnostic";
    return {
      systemPrompt: [
        bilingual
          ? `Explain briefly in ${scaffoldLanguage}. Quote English target phrases verbatim, then end with a brief re-check cue in ${instructionLanguage}.`
          : `Explain only in ${instructionLanguage}.`,
        "Use simple, encouraging language. Explain why the correct answer fits and address any mistake using the question and supplied explanation.",
      ].join(" "),
      userPrompt: [
        `Question: ${ctx.questionStem}`,
        `Options: ${ctx.optionsSummary}`,
        `Selected: ${ctx.selectedLabels.join(", ") || "None"}`,
        `Correct: ${ctx.correctLabels.join(", ")}`,
        ...(ctx.explanation ? [`Bank explanation: ${ctx.explanation}`] : []),
      ].join("\n"),
    };
  }
}
