import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCompanionSystemPrompt, buildPracticeExplainerMessages as buildMessagesFromRoot,
  ENGLISH_EARLY_NATIVE_LANGUAGE_POLICY, ENGLISH_IMMERSION_LANGUAGE_POLICY, EnglishSubjectAdapter,
  formatAlignmentInstructions,
} from "@education-software/ai-core";
import {
  buildPracticeExplainerMessages, explainWrongPracticeQuestion, type PracticeExplanationInput,
} from "@education-software/ai-core/practice-explainer";
import { SubjectAdapterRegistry, type SubjectAdapter } from "@education-software/contracts";
import { DEFAULT_INPUT_CAPABILITIES, type CompanionAlignmentPack } from "@education-software/contracts/companion";

const pack: CompanionAlignmentPack = {
  schemaVersion: "1.0.0", sessionId: "session-test", mode: "planned", inputKind: "web_player",
  inputCapabilities: DEFAULT_INPUT_CAPABILITIES.web_player, scenePreset: "watch_lesson", proactiveSpeaking: "gentle",
  tutorPolicy: {
    profileId: "tutor-test", tone: "patient", pedagogyRules: ["Ask for a full sentence"],
    forbiddenActions: ["Reveal the answer"], hintLadder: ["Point to the picture", "Model a short phrase"],
  },
  lessonContext: {
    courseId: "english-test", lessonId: "lesson-test", title: "A rainy day", objectives: ["Describe the weather"],
    keyPointsSummary: "Weather phrases", preparedQuestionIds: ["question-test"],
  },
  learnerBrief: {
    learnerId: "learner-test", profileSummary: "Learns best with short turns",
    weakConcepts: [{ conceptId: "weather-chunk", title: "rainy", note: "Needs another re-check" }],
    effectiveApproaches: ["Compare two pictures"],
  },
  parentNote: "Leave extra thinking time",
};

const input: PracticeExplanationInput = {
  question: {
    id: "question-test", displayNumber: "1", revision: 1, type: "single", stem: "What do you wear in the rain?",
    options: [{ id: "boots", label: "A", text: "boots" }, { id: "sandals", label: "B", text: "sandals" }],
    correctOptionIds: ["boots"], explanation: "Boots keep your feet dry.",
  },
  selectedOptionIds: ["sandals"], correctOptionIds: ["boots"],
};

const subjectAdapter = new EnglishSubjectAdapter();
const subjectRegistry = new SubjectAdapterRegistry();
subjectRegistry.register(subjectAdapter);

for (const [languagePolicy, alignmentRule, explainerRule] of [
  [ENGLISH_EARLY_NATIVE_LANGUAGE_POLICY, "Start in en-GB.", "Explain briefly in zh-CN."],
  [ENGLISH_IMMERSION_LANGUAGE_POLICY, "Use only en-GB for instruction, hints, and re-checks.", "Explain only in en-GB."],
] as const) {
  test(`companion keeps a stable cache prefix in ${languagePolicy.bilingualMode}`, () => {
    const options = {
      subjectAdapter, languagePolicy, activeFocusTerms: ["put on your boots"], knownTraps: ["rain vs rainy"],
      weakUnitAnchors: [{ unitKey: "weather.oral", label: "Describe rain", status: "unstable", sourceRef: "video@12s" }],
    };
    const { staticPrefix, dynamicSuffix, fullInstructions } = buildCompanionSystemPrompt(pack, options);
    assert.equal(formatAlignmentInstructions(pack, options), fullInstructions);
    assert.equal(fullInstructions, `${staticPrefix}\n${dynamicSuffix}`);
    assert.doesNotMatch(fullInstructions, /用简短清楚的中文交流/);
    for (const phrase of [alignmentRule, "A rainy day", "put on your boots", "rain vs rainy"]) {
      assert.ok(staticPrefix.includes(phrase), phrase);
      assert.ok(!dynamicSuffix.includes(phrase), phrase);
    }
    for (const phrase of [pack.learnerBrief.profileSummary, "Needs another re-check", "Compare two pictures",
      "weather.oral: Describe rain (unstable) [video@12s]", pack.parentNote!]) {
      assert.ok(dynamicSuffix.includes(phrase), phrase);
      assert.ok(!staticPrefix.includes(phrase), phrase);
    }

    const changedParent = buildCompanionSystemPrompt({ ...pack, parentNote: "Review tomorrow" }, options);
    const changedAnchors = buildCompanionSystemPrompt(pack, {
      ...options, weakUnitAnchors: [{ unitKey: "weather.decoding", label: "Read rain", status: "review_due" }],
    });
    assert.equal(changedParent.staticPrefix, staticPrefix);
    assert.equal(changedAnchors.staticPrefix, staticPrefix);
    assert.match(changedParent.dynamicSuffix, /Review tomorrow/);
    assert.match(changedAnchors.dynamicSuffix, /weather\.decoding: Read rain \(review_due\)/);
  });

  test(`practice uses ${languagePolicy.bilingualMode} with direct and proxy requests`, async () => {
    const scoped = { ...input, subjectId: "english", languagePolicy, subjectAdapter, subjectRegistry };
    const messages = buildPracticeExplainerMessages(scoped);
    assert.equal(buildMessagesFromRoot, buildPracticeExplainerMessages);
    assert.deepEqual(messages.map(({ role }) => role), ["system", "user"]);
    assert.ok(messages[0].content.startsWith(explainerRule));
    assert.equal(messages[1].content, [
      `Question: ${input.question.stem}`, "Options: A: boots, B: sandals", "Selected: B", "Correct: A",
      `Bank explanation: ${input.question.explanation}`,
    ].join("\n"));
    assert.deepEqual(buildPracticeExplainerMessages({ ...input, languagePolicy }), messages);

    const explanation = "Boots keep your feet dry.";
    assert.deepEqual(await explainWrongPracticeQuestion(scoped, {
      mode: "direct", baseUrl: "https://practice.test/v1/", apiKey: "test-key", model: "test-model",
      fetchImpl: async (url, init) => {
        assert.equal(url, "https://practice.test/v1/chat/completions");
        assert.equal(init?.body, JSON.stringify({ model: "test-model", messages }));
        return Response.json({ choices: [{ message: { content: explanation } }] });
      },
    }), { explanation, mode: "live" });

    assert.deepEqual(await explainWrongPracticeQuestion(scoped, {
      mode: "proxy", endpoint: "/api/practice/explain",
      fetchImpl: async (url, init) => {
        assert.equal(url, "/api/practice/explain");
        assert.equal(init?.body, JSON.stringify({ ...input, subjectId: "english", languagePolicy }));
        return Response.json({ explanation, mode: "demo" });
      },
    }), { explanation, mode: "demo" });
  });
}

test("legacy formatting keeps its original order while the cache builder groups static instructions first", () => {
  const { staticPrefix, dynamicSuffix, fullInstructions } = buildCompanionSystemPrompt(pack);
  const [role, ...rules] = staticPrefix.split("\n");
  const [background, concepts, approaches, note] = dynamicSuffix.split("\n");
  assert.match(role, /陪看网课.*用简短清楚的中文交流/);
  assert.match(background, /Learns best with short turns/);
  assert.match(concepts, /Needs another re-check/);
  assert.match(approaches, /Compare two pictures/);
  assert.match(note, /Leave extra thinking time/);
  assert.equal(fullInstructions, `${staticPrefix}\n${dynamicSuffix}`);
  assert.equal(formatAlignmentInstructions(pack, {}), [role, background, concepts, approaches, ...rules, note].join("\n"));
  assert.equal(buildCompanionSystemPrompt({ ...pack, learnerBrief: { ...pack.learnerBrief, profileSummary: "New profile" },
    parentNote: undefined }).staticPrefix, staticPrefix);
});

test("prompt builders resolve a third-party subject adapter from the registry", () => {
  const adapter: SubjectAdapter = {
    subjectId: "art", conceptTypes: ["color"], skillDimensions: ["observation"],
    buildAlignmentLanguageRules: ({ instructionLanguage }) => [`Discuss the artwork in ${instructionLanguage}.`],
    buildPracticeExplainerPrompt: ({ policy, questionStem, optionsSummary, selectedLabels, correctLabels }) => ({
      systemPrompt: `Explain the artwork in ${policy.instructionLanguage}.`,
      userPrompt: `${questionStem} ${optionsSummary}. Compare ${selectedLabels.join(", ")} with ${correctLabels.join(", ")}.`,
    }),
  };
  subjectRegistry.register(adapter);
  const options = {
    subjectId: "art", subjectRegistry,
    languagePolicy: { ...ENGLISH_IMMERSION_LANGUAGE_POLICY, instructionLanguage: "fr-FR" },
  };
  assert.match(formatAlignmentInstructions(pack, options), /Discuss the artwork in fr-FR\./);
  assert.deepEqual(buildPracticeExplainerMessages({ ...input, ...options }), [
    { role: "system", content: "Explain the artwork in fr-FR." },
    { role: "user", content: `${input.question.stem} A: boots, B: sandals. Compare B with A.` },
  ]);
  assert.match(formatAlignmentInstructions(pack, { ...options, subjectId: "unregistered" }), /Use fr-FR for instruction\./);
  assert.match(buildPracticeExplainerMessages({ ...input, subjectAdapter })[0].content, /^Explain briefly in zh-CN\./);
});
