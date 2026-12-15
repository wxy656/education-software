import { isTeacherMetaConcept } from "@education-software/knowledge-graph";
import { Type } from "@sinclair/typebox";
import { extractReader, planVocabulary, storyAnchor } from "./extract-readers.js";
import { quoteKey, type ProfileBuilder } from "./profile.js";
import { lockAnchor, type ReaderSource } from "./source-data.js";
import { closed, narrative, node, occurrence, pageInstance, setStory, story, term, text, texts, type Pipeline } from "./step1-pipeline.js";
import { checkIds, checkPage, checkTerms, checkThemes, requireValid } from "./step1-validator.js";

const planSchema = Type.Object({
  targets: Type.Array(Type.Object({ ...term, sourceText: text }, closed)), strategyIds: texts, unmappedStrategies: texts,
}, closed);
const context = Type.Object({
  ...story, discourseProfile: Type.Union([narrative, Type.Object({ kind: Type.Literal("nonfiction"),
    topic: text, mainIdea: text, supportingDetails: texts, structure: text }, closed)]),
  instances: Type.Array(Type.Object({ conceptId: text, ...pageInstance }, closed)),
  chunks: Type.Array(Type.Object({ ...term, subtype: Type.Literal("chunk"), ...pageInstance }, closed)),
  attributions: Type.Array(Type.Object({ atomId: text, conceptIds: texts, strategyIds: texts }, closed)),
}, closed);

function stringValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(stringValues) : [];
}

export async function raz(builder: ProfileBuilder, source: ReaderSource, { task, quality, pdf, genre }: Pipeline) {
  extractReader(builder, source, false);
  const { work, atoms, concepts } = builder.profile;
  const [reading, ...items] = atoms;
  const { lessonPlan, uniqueStoryPages: pageText = [], book } = source;
  const planInput = { ...lessonPlan, readingStrategy: lessonPlan.readingStrategy?.split(/\s+Explain that\b/)[0] };
  const vocabulary = planVocabulary(lessonPlan.vocabulary);
  const plan = await task("raz_t1_plan",
    "清除策略字段混入的 PDF 残段。规范官方高频词(sight_word)、故事词/内容词(lexeme)、拼读、构词、语法标点。"
    + "每个词保留完整原词 sourceText，规则引用原文。阅读及理解策略映射到 strategies，缺项放 unmappedStrategies。",
    planSchema, ["phonicsRules", "grammarRules", "strategies"], planInput, row => {
      checkIds("strategies", row.strategyIds);
      checkTerms(genre, row.targets, true);
      for (const [words, subtype] of vocabulary) for (const word of words) {
        const phrase = subtype === "lexeme" && /\s/.test(word);
        requireValid(row.targets.some(t => quoteKey(t.sourceText) === quoteKey(word) &&
          (phrase ? ["lexeme", "chunk", "pragmatics"].includes(t.subtype) : t.subtype === subtype)),
          "Missing official " + subtype + ": " + word);
      }
      const original = quoteKey(stringValues(planInput).join(" "));
      for (const target of row.targets) requireValid(original.includes(quoteKey(target.sourceText)),
        "Unknown plan quotation: " + target.sourceText);
    });
  for (const displayText of plan.unmappedStrategies) quality.unmappedTaxonomyQueue.push({
    workId: work.workId, subtype: "strategy", displayText,
  });
  reading.strategyIds = work.strategyIds = [...new Set(plan.strategyIds)];
  const vocabWords = new Set(vocabulary.flatMap(([words]) => words.map(quoteKey)));
  for (const target of plan.targets) {
    const heading = vocabWords.has(quoteKey(target.sourceText)) || ["lexeme", "sight_word"].includes(target.subtype)
      ? "Vocabulary" : "Build Skills";
    const concept = node(target);
    if (isTeacherMetaConcept(concept)) continue;
    builder.learn(concept, reading, storyAnchor(source, work.workId, target.sourceText, target.sourceText, heading),
      "systematic_teach", 1, { surfaceForm: target.sourceText, evidenceOrigin: "official_syllabus" });
  }
  const byId = new Map(concepts.map(c => [c.conceptId, c]));
  const result = await task("raz_t2_context",
    "结合去重跨页及插画，区分故事与科普，找隐形角色延续线，1 主至多 1 次主题。逐页引用目标词真实搭配及跨页重复句型 chunks。"
    + "对每个 Quiz、Q6、Worksheet 按 atomId 归因到给定目标 conceptId 与策略。surfaceForm 必须是 quote 中连续逐字的原文子串。无正文则不编引文。",
    context, ["themes", "strategies", "grammarRules"], { pageText, targets: concepts, items, worksheet: source.worksheet,
      quizFlags: source.quizFlags }, (row, finalAttempt) => {
      checkThemes(genre, row, finalAttempt);
      checkTerms(genre, row.chunks, false, finalAttempt);
      for (const use of [...row.instances, ...row.chunks]) checkPage(pageText, use);
      for (const use of row.instances) requireValid(byId.has(use.conceptId), "Unknown target " + use.conceptId);
      for (const link of row.attributions) {
        checkIds("strategies", link.strategyIds);
        requireValid(items.some(a => a.atomId === link.atomId), "Unknown item " + link.atomId);
        for (const id of link.conceptIds) requireValid(byId.has(id), "Unknown target " + id);
      }
      for (const item of items) requireValid(row.attributions.some(a => a.atomId === item.atomId), "Missing " + item.atomId);
    }, pdf(book, pageText.map(p => p.pdfPage), Object.fromEntries(pageText.map(p => [p.pdfPage, p.rotationDegrees]))));
  setStory(work, result);
  const d = result.discourseProfile;
  work.discourseProfile = d.kind === "story" ? { ...d, problem: d.problem ?? undefined, resolution: d.resolution ?? undefined } : d;
  for (const use of [...result.instances, ...result.chunks]) {
    const concept = "conceptId" in use ? byId.get(use.conceptId)! : node(use, use.quote);
    if (isTeacherMetaConcept(concept)) continue;
    builder.learn(concept, reading, lockAnchor(book, work.workId, { pdfPage: use.pdfPage, quote: use.quote }),
      "clear_authentic_context", 0.9, occurrence(use));
  }
  for (const link of result.attributions) {
    const item = items.find(a => a.atomId === link.atomId)!;
    item.strategyIds = [...new Set(link.strategyIds)];
    for (const id of link.conceptIds) builder.learn(byId.get(id)!, item, item.sourceAnchor,
      item.atomType === "worksheet" ? "deliberate_practice" : "unit_assessment", 0.9, { evidenceOrigin: "llm_inferred" });
  }
}
