import { baseLexeme, concept, normalizePrototype, strategiesFor, taxonomyIds, themesFor } from "./canonical-key.js";
import { detectNames, normalizeOptions, type ProfileBuilder, unique, wordsIn } from "./profile.js";
import { lockAnchor, type ChapterSource, type ReaderSource } from "./source-data.js";

const readerCharacters = ["Jupe", "Zog", "Monster", "Bonk", "Lurk", "Uzzle", "Hopper", "Cub", "Maria", "Carlos"];
const flyCharacters = ["Buzz", "Fly Guy", "Fly Girl", "Liz", "Mom", "Dad", "Grandma", "Grandpa"];

export function planVocabulary(vocab: ReaderSource["lessonPlan"]["vocabulary"]) {
  const normalize = (words: string[]) => unique(words.map(word => word
    .replace(/^(?:story\s+critical|enrichment)\s*:\s*/i, "")
    .replace(/\s*\((?:n|v|adj|adv|prep|pron|conj|interj)\.?\)\s*$/i, "").trim()).filter(Boolean));
  const contentWords = normalize([...(vocab.storyWords ?? []), ...(vocab.contentWords ?? []), ...(vocab.contentVocabulary ?? []),
    ...(vocab.storyWordsStructured ?? []).map(word => word.word), ...(vocab.contentVocabularyStructured ?? []).map(word => word.word)]);
  return [[normalize(vocab.highFrequencyWords ?? []), "sight_word"], [contentWords, "lexeme"]] as const;
}

export function extractReader({ profile, atom, asset, learn }: ProfileBuilder, source: ReaderSource, rule = true): void {
  const { work } = profile;
  const plan = source.lessonPlan;
  const text = plan.aboutTheBook;
  const audio = asset(source.audio.assetId);
  work.synopsis = text || undefined;
  work.wordCount = plan.wordCount ?? undefined;
  work.durationMs = audio.durationMs;
  work.mediaStatus = audio.durationMs ? "ready" : "missing";
  work.strategyIds = strategiesFor(plan.readingStrategy, plan.comprehensionSkill, ...(plan.objectives ?? []));
  if (rule) {
    work.characters = detectNames(`${work.title} ${text ?? ""}`, readerCharacters);
    if (work.characters.some(name => ["Jupe", "Zog", "Monster", "Bonk", "Lurk", "Uzzle"].includes(name))) {
      work.storyUniverse = "RAZ Monsters";
    }
    work.discourseProfile = /nonfiction|informational|explains|learn about/i.test(text ?? "")
      ? { kind: "nonfiction", topic: work.title, mainIdea: work.synopsis }
      : { kind: "story", characters: work.characters, events: text ? [text] : [] };
    const themes = themesFor(work.title, text, ...(plan.vocabulary.storyWords ?? []), ...(plan.vocabulary.contentWords ?? []));
    work.themeIds = themes.length ? themes : [work.strategyIds.includes("problem_and_solution") ? "problem_solving" : "daily_routines"];
  }
  work.skillDimensionIds = taxonomyIds("skillDimensions", ["decoding_reading", "listening_comprehension", "oral_expression"]);
  const reading = atom("reader_text", "reader_text", "story_read_aloud", lockAnchor(source.book, work.workId, { pdfPage: source.uniqueStoryPages?.[0]?.pdfPage ?? 1 }), {
    title: work.title, wordCount: work.wordCount, durationMs: audio.durationMs, mediaStatus: work.mediaStatus, strategyIds: work.strategyIds,
  });
  if (rule) {
    const sections = plan.rawSectionsSummary ?? [];
    const planAnchor = (heading: string, quote: string, item?: string) => lockAnchor(plan.sourceAnchor, work.workId, {
      quote, pdfPage: sections.find(section => section.heading === heading)?.pdfPage ?? plan.sourceAnchor.pdfPage ?? undefined,
      originalItemNo: item ?? heading,
    });
    for (const raw of plan.phonicsOrWordWork ?? []) {
      if (!raw.trim()) continue;
      const [heading, ...rest] = raw.split(":");
      const form = rest.length ? rest.join(":").trim() : raw;
      const subtype = /grammar|mechanics/.test(heading.toLowerCase()) ? "grammar" : "phonics";
      if (!normalizePrototype(form)) continue;
      learn(concept(subtype, form),
        reading, planAnchor("Build Skills", raw, heading), "systematic_teach");
    }
    const vocab = plan.vocabulary;
    const partsOfSpeech = new Map([...(vocab.storyWordsStructured ?? []), ...(vocab.contentVocabularyStructured ?? [])]
      .map(({ word, pos }) => [word, pos]));
    for (const [list, subtype] of planVocabulary(vocab)) {
      for (const raw of list) {
        const word = raw.trim();
        if (!normalizePrototype(word)) continue;
        learn(concept(subtype, word, { prototype: baseLexeme(normalizePrototype(word)),
          evidence: `${partsOfSpeech.get(raw) ?? ""} ${text ?? ""}` }), reading, planAnchor("Vocabulary", word), "systematic_teach");
      }
    }
  }
  const quizConcepts = profile.concepts.filter(({ subtype }) => ["lexeme", "sight_word", "grammar", "phonics"].includes(subtype));
  const primaryConcepts = ["lexeme", "grammar", "phonics", "sight_word"]
    .flatMap(subtype => quizConcepts.filter(knowledge => knowledge.subtype === subtype)).slice(0, 3);
  const lemmas = (text: string) => wordsIn(text).map(word => baseLexeme(normalizePrototype(word))).join(" ");
  for (const item of source.quiz?.objectiveQuestions ?? []) {
    const flags = source.quizFlags[item.itemNo] ?? [];
    const conflicts = flags.filter(flag => ["ambiguous_wording", "answer_key_suspect", "key_conflict"].includes(flag));
    const options = normalizeOptions(item.options);
    const quiz = atom(`quiz_${item.itemNo}`, "reader_quiz_item", "single_choice", lockAnchor(item.sourceAnchor, work.workId, {
      originalItemNo: String(item.itemNo), quote: item.sourceAnchor.quote ?? item.stem,
    }), { prompt: item.stem, options, correctOptionIds: [item.correctOptionId],
      strategyIds: strategiesFor(item.skillTag), ...(conflicts.length && { conflictFlag: true, conflictNote: conflicts.join(", ") }) });
    if (!rule) continue;
    const evidence = [item.stem, options.find(option => option.optionId === item.correctOptionId)?.text ?? ""]
      .map(text => ` ${lemmas(text)} `);
    const matches = quizConcepts.filter(knowledge => {
      const prototype = lemmas(knowledge.prototype.replaceAll("_", " "));
      return evidence.some(text => text.includes(` ${prototype} `));
    });
    for (const knowledge of matches.length ? matches : primaryConcepts) {
      learn(knowledge, quiz, quiz.sourceAnchor, "unit_assessment");
    }
  }
  const response = source.quiz?.extendedResponse;
  if (response) atom("quiz_6", "reader_extended_response", "oral_retell",
    lockAnchor(response.sourceAnchor, work.workId, { originalItemNo: "6", quote: response.sourceAnchor.quote ?? response.prompt }),
    { prompt: response.prompt, answerKey: response.referenceAnswer || undefined });
  if (source.worksheet) atom("worksheet", "worksheet", "fill_in_blank",
    lockAnchor(source.worksheet.sourceAnchor, work.workId), { prompt: source.worksheet.instructions || undefined });
  work.conflictFlag = profile.atoms.some(atom => atom.conflictFlag) || undefined;
}

export function extractChapters({ profile, atom, asset, learn }: ProfileBuilder, source: ChapterSource, rule = true): void {
  const { work } = profile;
  work.durationMs = asset(source.audio.assetId).durationMs;
  work.wordCount = source.wordCount ?? source.chapters.reduce((total, chapter) => total + chapter.wordCount, 0);
  work.synopsis = source.synopsis || undefined;
  work.difficultyBand = source.difficultyBand;
  work.storyUniverse = "Buzz & Fly Guy";
  work.characters = detectNames(`${work.title} ${source.chapters.map(ch => ch.cleanText).join(" ")}`, flyCharacters);
  work.themeIds = themesFor(work.title.replace(/fly guy/ig, ""), work.synopsis?.replace(/fly guy/ig, ""));
  if (!work.themeIds.length) work.themeIds = ["story_humor"];
  work.skillDimensionIds = taxonomyIds("skillDimensions", ["decoding_reading", "listening_comprehension", "oral_expression"]);
  work.strategyIds = strategiesFor("Retell", "Sequence", "Cause and effect", "Analyze characters");
  work.mediaStatus = work.durationMs ? "ready" : "missing";
  const chapters = new Map<number, ReturnType<typeof atom>>();
  const pageText = (page: number) => source.pageText.find(row => row.pdfPage === page)?.text || undefined;
  for (const chapter of source.chapters) {
    const { chapterNo, startPdfPage, endPdfPage } = chapter;
    const anchor = lockAnchor(source.book, work.workId, { pdfPage: startPdfPage, endPdfPage, quote: pageText(startPdfPage) });
    chapters.set(chapterNo, atom(`chapter_${chapterNo}`, "chapter_reading", "story_read_aloud", anchor,
      { title: chapter.title, passage: chapter.cleanText || undefined, wordCount: chapter.wordCount, strategyIds: work.strategyIds }));
    for (const checkpoint of source.checkpoints.filter(checkpoint => checkpoint.chapterNo === chapterNo)) {
      const anchor = lockAnchor(source.book, work.workId, { pdfPage: checkpoint.startPdfPage, endPdfPage: checkpoint.endPdfPage,
        quote: pageText(checkpoint.startPdfPage) });
      const ref = `chapter_${chapterNo}_p${checkpoint.startPdfPage}`;
      atom(`${ref}_qa`, "chapter_qa", "reading_comprehension_qa", anchor, {
        origin: "ai_derived", prompt: [checkpoint.detailCheckQuestionEn, checkpoint.causeEffectOrInferenceQuestionEn].join("\n"),
        answerKey: JSON.stringify(checkpoint.expectedKeyPointsZh), strategyIds: strategiesFor("Cause and effect", "Make inferences"),
      });
      atom(`${ref}_retell`, "retell_scaffold", "oral_retell", anchor, {
        origin: "ai_derived", prompt: checkpoint.oralRetellPromptEn, passage: checkpoint.targetSentenceFrames.join("\n") || undefined,
        strategyIds: strategiesFor("Retell", "Sequence"),
      });
    }
  }
  if (!rule) return;
  work.discourseProfile = { kind: "story", characters: work.characters, events: source.chapters.map(c => c.title).filter(Boolean) };
  for (const chunk of source.chunks) {
    const anchor = lockAnchor(chunk.sourceAnchor, work.workId);
    const chapter = chapters.get(chunk.chapterNo) ?? [...chapters.values()].find(atom =>
      anchor.pdfPage && anchor.pdfPage >= (atom.sourceAnchor.pdfPage ?? 0) &&
      anchor.pdfPage <= (atom.sourceAnchor.endPdfPage ?? 0));
    if (!chapter) throw new Error(`Chapter unavailable for ${chunk.unitKey} in ${work.workId}`);
    const prototype = chunk.unitKey.split(".").at(-1);
    const displayText = chunk.displayText.trim().replace(/\s+/g, " ");
    learn(concept(/\s/.test(displayText) ? "chunk" : "lexeme", displayText, {
      prototype, meaningBrief: chunk.meaningZh, evidence: anchor.quote ?? work.storyUniverse, examples: anchor.quote ? [anchor.quote] : undefined,
    }), chapter, anchor, "clear_authentic_context", 0.9, { evidenceOrigin: "legacy_curated" });
  }
  const narrative = [
    ["chunk", "because", "connectors_cause_sequence", /\bbecause\b/i],
    ["chunk", "then", "connectors_cause_sequence", /\bthen\b/i],
    ["chunk", "so", "connectors_cause_sequence", /\bso\b(?=\s+(?:he|she|they|we|buzz|fly|i|the)\b)/i],
  ] as const;
  for (const [subtype, prototype, ruleId, rule] of narrative) {
    if (profile.concepts.length >= 10) break;
    const page = source.pageText.find(page => rule.test(page.text));
    const display = page?.text.match(rule)?.[0];
    const chapter = page && [...chapters.values()].find(atom => page.pdfPage >= (atom.sourceAnchor.pdfPage ?? 0)
      && page.pdfPage <= (atom.sourceAnchor.endPdfPage ?? 0));
    if (!page || !display || !chapter) continue;
    learn(concept(subtype, display, { prototype, ruleId, examples: [page.text] }), chapter,
      lockAnchor(source.book, work.workId, { pdfPage: page.pdfPage, quote: page.text }), "clear_authentic_context");
  }
}
