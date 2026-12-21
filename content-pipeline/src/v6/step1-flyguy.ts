import { extractChapters } from "./extract-readers.js";
import type { ProfileBuilder } from "./profile.js";
import { lockAnchor, type ChapterSource } from "./source-data.js";
import { chapterStory, chapterLanguage, chapterScaffolds } from "./pipeline/capabilities/pedagogy.js";
import { node, occurrence, setStory, type Pipeline } from "./step1-pipeline.js";
import { checkIds, checkPage, checkTerms, checkThemes, requireValid } from "./step1-validator.js";

export async function flyGuy(builder: ProfileBuilder, source: ChapterSource, { bundle, pdf, genre, runArtifactNode }: Pipeline) {
  const { chapters, pageText, book } = source;
  const { work } = builder.profile;
  const pages = chapters.flatMap(ch => pdf(book, pageText.filter(p => p.pdfPage >= ch.startPdfPage &&
    p.pdfPage <= ch.endPdfPage).map(p => p.pdfPage)));
  const input = { chapters, pageText };
  const result = await runArtifactNode("chapter_visual_analysis",
    { story: chapterStory, context: chapterLanguage, scaffolds: chapterScaffolds }, input,
    quality => bundle([chapterStory, chapterLanguage, chapterScaffolds], input, (row, finalAttempt) => {
      checkThemes(genre, row, finalAttempt);
      checkIds("strategies", row.strategyIds);
      requireValid(row.strategyIds.length <= 2, "Keep at most two strategies");
      checkTerms(genre, row.concepts, false, finalAttempt);
      for (const use of row.concepts) {
        checkPage(pageText, use);
        requireValid(chapters.some(c => c.startPdfPage <= use.pdfPage && use.pdfPage <= c.endPdfPage),
          "Outside chapter: " + use.pdfPage);
      }
      for (const point of row.checkpoints) {
        const ch = chapters.find(c => c.chapterNo === point.chapterNo);
        requireValid(ch && ch.startPdfPage <= point.startPdfPage && point.startPdfPage <= point.endPdfPage &&
          point.endPdfPage <= ch.endPdfPage, "Invalid checkpoint page range for chapter " + point.chapterNo);
      }
      requireValid(row.checkpoints.length === chapters.length && new Set(row.checkpoints.map(c => c.chapterNo)).size === chapters.length,
        "Provide one checkpoint per chapter");
    }, pages, undefined, input, undefined, quality), [], pages);
  const { concepts, checkpoints } = result;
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
