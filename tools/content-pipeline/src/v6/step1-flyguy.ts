import { Type } from "@sinclair/typebox";
import { extractChapters } from "./extract-readers.js";
import type { ProfileBuilder } from "./profile.js";
import { lockAnchor, type ChapterSource } from "./source-data.js";
import { closed, narrative, node, occurrence, pageInstance, setStory, story, term, text, texts, type Pipeline } from "./step1-pipeline.js";
import { checkIds, checkPage, checkTerms, checkThemes, requireValid } from "./step1-validator.js";

const discourse = Type.Object({ ...story, discourseProfile: narrative, strategyIds: texts }, closed);
const language = Type.Object({ concepts: Type.Array(Type.Object({ ...term, ...pageInstance }, closed)) }, closed);
const scaffolds = Type.Object({ checkpoints: Type.Array(Type.Object({
  chapterNo: Type.Integer(), startPdfPage: Type.Integer(), endPdfPage: Type.Integer(),
  detailCheckQuestionEn: text, causeEffectOrInferenceQuestionEn: text, expectedKeyPointsZh: texts,
  oralRetellPromptEn: text, targetSentenceFrames: texts,
}, closed)) }, closed);

export async function flyGuy(builder: ProfileBuilder, source: ChapterSource, { task, pdf, genre }: Pipeline) {
  const { chapters, pageText, book } = source;
  const { work } = builder.profile;
  const pages = chapters.flatMap(ch => pdf(book, pageText.filter(p => p.pdfPage >= ch.startPdfPage &&
    p.pdfPage <= ch.endPdfPage).map(p => p.pdfPage)));
  const result = await task("flyguy_t1_discourse",
    "结合分章插画和逐页正文梳理人物动机、问题与解决，在 events 中明确跨章因果、伏笔、反转与图文反差。"
    + "注明故事延续，1 主至多 1 次主题，勿机械贴 bugs_creatures，选 1–2 个突出阅读策略。",
    discourse, ["themes", "strategies"], { chapters, pageText }, (row, finalAttempt) => {
      checkThemes(genre, row, finalAttempt);
      checkIds("strategies", row.strategyIds);
      requireValid(row.strategyIds.length <= 2, "Keep at most two strategies");
    }, pages);
  const { concepts } = await task("flyguy_t2_language",
    "抽取高迁移叙事词块、短语动词和核心扫障词，建议 6–10 个，可少于 6 或为空。禁泛标 past_simple_narrative。"
    + "quote 为指定原页完整引文，surfaceForm 必须是quote中连续逐字的原文子串。可分短语动词如 put your boots on，prototype 为 put_on，surfaceForm 为 put your boots on，collocationTarget 为 boots。",
    language, ["grammarRules", "pragmaticsFunctions"], { pageText, discourse: result.discourseProfile }, (row, finalAttempt) => {
      checkTerms(genre, row.concepts, false, finalAttempt);
      for (const use of row.concepts) {
        checkPage(pageText, use);
        requireValid(chapters.some(c => c.startPdfPage <= use.pdfPage && use.pdfPage <= c.endPdfPage),
          "Outside chapter: " + use.pdfPage);
      }
    });
  const { checkpoints } = await task("flyguy_t3_scaffolds",
    "每章基于原文设计细节确认和因果、伏笔、反转或预测推理问答，给答案要点和口头复述句架，页码限定在本章。",
    scaffolds, [], { chapters, discourse: result.discourseProfile }, row => {
      for (const point of row.checkpoints) {
        const ch = chapters.find(c => c.chapterNo === point.chapterNo);
        requireValid(ch && ch.startPdfPage <= point.startPdfPage && point.startPdfPage <= point.endPdfPage &&
          point.endPdfPage <= ch.endPdfPage, "Invalid checkpoint page range for chapter " + point.chapterNo);
      }
      requireValid(row.checkpoints.length === chapters.length && new Set(row.checkpoints.map(c => c.chapterNo)).size === chapters.length,
        "Provide one checkpoint per chapter");
    });
  extractChapters(builder, { ...source, difficultyBand: undefined, checkpoints: checkpoints.map(c => ({
    ...c, expectedKeyPointsZh: { answers: c.expectedKeyPointsZh },
  })) }, false);
  setStory(work, result);
  const { problem, resolution, ...rest } = result.discourseProfile;
  work.discourseProfile = { ...rest, problem: problem ?? undefined, resolution: resolution ?? undefined };
  work.strategyIds = [...new Set(result.strategyIds)];
  const readings = builder.profile.atoms.filter(a => a.atomType === "chapter_reading");
  for (const atom of readings) atom.strategyIds = work.strategyIds;
  for (const use of concepts) {
    const { pdfPage } = use;
    const chapter = readings.find(({ sourceAnchor: a }) => a.pdfPage! <= pdfPage && pdfPage <= a.endPdfPage!)!;
    const quote = pageText.find(p => p.pdfPage === pdfPage)!.text;
    builder.learn(node(use, quote), chapter, lockAnchor(book, work.workId, { pdfPage, quote }),
      "clear_authentic_context", 0.9, occurrence(use));
  }
}
