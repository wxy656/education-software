import { isTeacherOnlyAsset } from "@education-software/knowledge-graph";
import type { PdfTextPage } from "./pdf-text-extract.js";
import type { SourceAnchor, VerificationStatus } from "@education-software/contracts/resource-index";

export type SourceRef = Pick<SourceAnchor, "assetId" | "localRelPath">;
export type RawAnchor = { [K in keyof SourceAnchor]?: SourceAnchor[K] | null } & { assetId: string };
export type SourceOption = string | { id?: string; optionId?: string; text: string };

export function lockAnchor(raw: RawAnchor, workId: string, evidence: Partial<SourceAnchor> = {}): SourceAnchor {
  const { assetId, localRelPath, pdfPage, endPdfPage, printedPage, startMs, endMs, originalItemNo, quote, trustStatus } = raw;
  return {
    assetId, unitOrBookId: workId, localRelPath: localRelPath ?? undefined, pdfPage: pdfPage ?? undefined,
    endPdfPage: endPdfPage ?? undefined, printedPage: printedPage ?? undefined, startMs: startMs ?? undefined,
    endMs: endMs ?? undefined, originalItemNo: originalItemNo ?? undefined, quote: quote ?? undefined,
    trustStatus: trustStatus ?? undefined, ...evidence,
  };
}

export interface Cue {
  index: number;
  isIntro: boolean;
  startMs: number;
  endMs: number;
  text: string;
}
export interface EpisodeSource {
  video: SourceRef;
  transcript: SourceRef;
  cleanedCues: Cue[];
  wordsPerMinute?: number;
  pausesMs: number[];
  wordCount?: number;
  fullText?: string;
  synopsis?: string;
  audioSyncStatus: "aligned" | "unverified";
  extractedTier2Chunks?: Array<{ displayText: string; meaningZh: string; sourceAnchor: RawAnchor }>;
  goldenAudioClips?: Array<{ startMs: number; endMs: number; verbatimQuote: string; listeningComprehensionFocusZh: string }>;
}

export interface LessonPlan {
  bookId: string;
  sourceAnchor: RawAnchor;
  wordCount: number;
  aboutTheBook?: string;
  readingStrategy?: string;
  comprehensionSkill?: string;
  phonicsOrWordWork: string[];
  vocabulary: {
    highFrequencyWords: string[];
    storyWords?: string[];
    contentWords?: string[];
    contentVocabulary?: string[];
    storyWordsStructured?: Array<{ word: string; pos?: string }>;
    contentVocabularyStructured?: Array<{ word: string; pos?: string }>;
  };
  rawSectionsSummary?: Array<{ heading: string; pdfPage: number }>;
  objectives?: string[];
}
export interface ReaderQuiz {
  bookId: string;
  sourceAnchor: RawAnchor;
  objectiveQuestions: Array<{
    itemNo: number; stem: string; options: SourceOption[]; correctOptionId: string;
    skillTag?: string; sourceAnchor: RawAnchor;
  }>;
  extendedResponse?: { prompt: string; referenceAnswer?: string; sourceAnchor: RawAnchor };
}
export interface ReaderSource {
  uniqueStoryPages: PdfTextPage[];
  book: SourceRef;
  audio?: SourceRef;
  paperItems?: TextbookItem[];
  conflicts?: Record<string, string>;
  lessonPlan: LessonPlan;
  quiz?: ReaderQuiz;
  quizFlags: Record<number, string[]>;
  worksheet?: { bookId: string; sourceAnchor: RawAnchor; instructions?: string };
}

export interface ChapterSource {
  book: SourceRef;
  audio?: SourceRef;
  synopsis?: string;
  wordCount?: number;
  difficultyBand?: string;
  chapters: Array<{
    chapterNo: number; title: string; startPdfPage: number; endPdfPage: number; cleanText: string; wordCount: number;
  }>;
  pageText: Array<{ pdfPage: number; text: string }>;
  checkpoints: Array<{
    chapterNo: number; startPdfPage: number; endPdfPage: number; detailCheckQuestionEn: string;
    causeEffectOrInferenceQuestionEn: string; expectedKeyPointsZh: Record<string, string[]>;
    oralRetellPromptEn: string; targetSentenceFrames: string[];
  }>;
  chunks: Array<{ unitKey: string; displayText: string; meaningZh: string; chapterNo: number; sourceAnchor: RawAnchor }>;
}

export interface TextbookItem {
  itemRef: string;
  itemNo?: string | number;
  itemId?: string;
  sectionNo?: string | number;
  promptText?: string;
  displayPrompt?: string;
  originalInteractionType: string;
  sourceAnchor: RawAnchor;
  trustStatus?: VerificationStatus;
  options?: SourceOption[] | null;
  answerKey?: unknown;
  linkedUnitKeys?: string[];
  linkedTrapIds?: string[];
  originalItemNo?: string;
  sectionInstruction?: string;
  originalSectionInstruction?: string;
  passageOrStimulus?: string | Record<string, string>;
  stimulusText?: string;
  listeningTranscript?: string;
  wordBank?: string[];
  letterTiles?: string[];
  tokens?: string[];
  sourceTokens?: string[];
  responseSteps?: Array<{ options: SourceOption[]; answerKey: unknown }>;
  adaptationDesign?: { verificationZh: string };
  audioAsset?: SourceRef;
  originalVisualSource?: RawAnchor;
  stimulusAsset?: RawAnchor;
  sourceFigure?: string | object;
  visualContextNote?: string;
  numericCues?: number[];
  subparts?: unknown[];
  verificationGuidanceZh?: string;
  hasVisualRequired?: boolean;
  answerStatus?: string;
  // Set by L0 after matching the curated row to its source section.
  category?: "objective" | "adaptation" | "paper" | "source";
  assessment?: boolean;
}

export interface TextbookSource {
  pedagogyMeta?: { storyUniverse?: string; recurringCharacters?: string[]; themeHints?: string[] };
  videos: Array<SourceRef & { ajIndex: number; title: string; lessonRole: string; pageMarker?: number | null }>;
  books: Array<{ role: string; sourceAnchor: SourceAnchor }>;
  homePages?: PdfTextPage[];
  documents: Array<{
    learningObjectives?: string[];
    homeworkTasks?: string[];
    commonTrapsAndNotes?: string[];
    assetId: string; title: string; kind: "guide" | "feedback" | "worksheet" | "unit_assessment";
    sourceAnchor: SourceAnchor;
    vocabulary?: Array<{ term?: string; displayText?: string; meaning?: string; category?: string }>;
    grammar?: Array<{ pattern: string; examples?: string[]; note?: string }>;
    phonics?: Array<{ spelling?: string; sound?: string; examples?: string[] }>;
    context?: string[];
  }>;
  items: TextbookItem[];
  syllabusPrototypes?: string[];
  legacyKnowledge?: Array<{
    unitKey: string; unitType: string; displayText: string; meaningZh: string; canonicalExamples?: string[];
    sourceAnchors: RawAnchor[];
  }>;
  legacyTraps?: Array<{
    trapId: string; linkedUnitKeys: string[]; descriptionZh: string; exampleWrong: string; exampleRight: string;
    remediationGuidanceZh: string; evidenceItemIds?: string[]; evidenceItemRefs?: string[]; itemRefs?: string[];
    evidenceTestItemRefs?: Array<{ testId: string; sectionNo: string; itemId: string }>;
    evidenceWorksheetRefs?: Array<{ documentId: string; sectionNo: number; itemNo: string }>;
  }>;
  conflicts: Record<string, string>;
}

export function textbookGuideIds({ books, documents, legacyKnowledge = [] }:
  Pick<TextbookSource, "books" | "documents" | "legacyKnowledge">) {
  return new Set([
    ...books.filter(b => b.role === "teacher_book").map(b => b.sourceAnchor.assetId),
    ...documents.filter(d => d.kind === "guide").map(d => d.assetId),
    // Curated knowledge may cite another unit's guide.
    ...legacyKnowledge.flatMap(row => row.sourceAnchors.filter(isTeacherOnlyAsset).map(a => a.assetId)),
  ]);
}
