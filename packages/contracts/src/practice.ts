import { Type, type Static } from '@sinclair/typebox';

import { VerificationFields, type Independence } from './learner-ssot.js';
import { SourceAnchorSchema, type SourceAnchor } from './resource-index.js';

export type AudioKind = 'question' | 'explanation';

const QuestionPresentationModeSchema = Type.Union([
  Type.Literal('text_default'),
  Type.Literal('audio_to_image_choice'),
  Type.Literal('scene_context_choice'),
  Type.Literal('phonics_listening_choice'),
  Type.Literal('image_to_word_sentence'),
]);
export type QuestionPresentationMode = Static<typeof QuestionPresentationModeSchema>;

export const AssessmentWeightSchema = Type.Union([
  Type.Literal('daily_practice'),
  Type.Literal('reading_quiz'),
  Type.Literal('unit_test'),
]);
export type AssessmentWeight = Static<typeof AssessmentWeightSchema>;

export type HighlightSpan = { start: number; end: number };

export interface QuestionOption {
  id: string;
  label: string;
  text: string;
  image?: string;
  audio?: string;
  highlightSpans?: HighlightSpan[];
}

export const TaskTierSchema = Type.Union([
  Type.Literal("primary"),
  Type.Literal("conditional"),
  Type.Literal("reserve"),
]);
export type TaskTier = Static<typeof TaskTierSchema>;

export interface Question {
  taskTier?: TaskTier;
  id: string;
  revision: number;
  displayNumber: string;
  type: 'single' | 'multiple';
  stem: string;
  options: QuestionOption[];
  correctOptionIds: string[];
  explanation?: string;
  audio?: Partial<Record<AudioKind, string>>;
  presentationMode?: QuestionPresentationMode;
  stemImage?: string;
  autoPlayCount?: number;
  readOptionsOnFocus?: boolean;
  audioLocale?: string;
  canonicalUnitKeys?: string[];
  conceptIds?: string[];
  atomId?: string;
  trapIds?: string[];
  skillDimension?: string;
  skillTags?: string[];
  sourceAnchor?: SourceAnchor;
  interactionFormId?: string;
  independence?: Independence;
  verificationAspect?: string;
  assessmentWeight?: AssessmentWeight;
}

export interface BankMetadata {
  bankId: string;
  version: string;
  name: string;
  description: string;
  questionCount: number;
  dataPath: string;
}

export interface LocalBankEntry extends BankMetadata {
  local: true;
  installId: string;
  cacheName: string;
}

export type BankEntry = (BankMetadata & { local?: false }) | LocalBankEntry;

export type BankDataMeta = {
  subjectId?: string;
  curriculumId?: string;
  planId?: string;
  unitId?: string;
  isUnitTest?: boolean;
  language?: string;
  recommendedSessionSize?: number;
};

export interface BankData {
  bankId: string;
  version: string;
  title?: string;
  questions: Question[];
  meta?: BankDataMeta;
}

const Text = Type.String();
const Offset = Type.Integer({ minimum: 0 });
const QuestionOptionSchema = Type.Object({
  id: Text,
  label: Text,
  text: Text,
  image: Type.Optional(Text),
  audio: Type.Optional(Text),
  highlightSpans: Type.Optional(Type.Array(Type.Object({ start: Offset, end: Offset }))),
});

const QuestionSchema = Type.Object({
  taskTier: Type.Optional(TaskTierSchema),
  id: Text,
  revision: Type.Number(),
  displayNumber: Text,
  type: Type.Union([Type.Literal('single'), Type.Literal('multiple')]),
  stem: Text,
  options: Type.Array(QuestionOptionSchema),
  correctOptionIds: Type.Array(Text),
  explanation: Type.Optional(Text),
  audio: Type.Optional(Type.Object({
    question: Type.Optional(Text),
    explanation: Type.Optional(Text),
  })),
  presentationMode: Type.Optional(QuestionPresentationModeSchema),
  stemImage: Type.Optional(Text),
  autoPlayCount: Type.Optional(Offset),
  readOptionsOnFocus: Type.Optional(Type.Boolean()),
  audioLocale: Type.Optional(Text),
  canonicalUnitKeys: Type.Optional(Type.Array(Text)),
  conceptIds: Type.Optional(Type.Array(Text)),
  atomId: Type.Optional(Text),
  trapIds: Type.Optional(Type.Array(Text)),
  skillDimension: Type.Optional(Text),
  skillTags: Type.Optional(Type.Array(Text)),
  sourceAnchor: Type.Optional(SourceAnchorSchema),
  ...VerificationFields,
  assessmentWeight: Type.Optional(AssessmentWeightSchema),
});

export const BankDataSchema = Type.Object({
  bankId: Text,
  version: Text,
  title: Type.Optional(Text),
  questions: Type.Array(QuestionSchema),
  meta: Type.Optional(Type.Object({
    subjectId: Type.Optional(Text),
    curriculumId: Type.Optional(Text),
    planId: Type.Optional(Text),
    unitId: Type.Optional(Text),
    isUnitTest: Type.Optional(Type.Boolean()),
    language: Type.Optional(Text),
    recommendedSessionSize: Type.Optional(Type.Integer({ minimum: 1 })),
  })),
});

export interface GradeResult {
  selectedOptionIds: string[];
  correctOptionIds: string[];
  isCorrect: boolean;
}

export type KeyAction = 'optionA' | 'optionB' | 'optionC' | 'optionD' | 'optionE' | 'optionF'
  | 'previous' | 'next' | 'replay' | 'submit' | 'scrollUp' | 'scrollDown'
  | 'optionPrevious' | 'optionNext' | 'optionToggle' | 'back' | 'redo';

export interface Settings {
  fontSize: number;
  autoQuestion: boolean;
  autoExplanation: boolean;
  rate: number;
  lastBankId: string | null;
  keyMap: Partial<Record<KeyAction, string | null>>;
}

type SavedSettings = Partial<Omit<Settings, 'keyMap'>> & {
  keyMap?: Settings['keyMap'] & { cancel?: string | null };
};

export interface QuestionRecord {
  bankId: string;
  questionId: string;
  revision: Question['revision'];
}

export interface QuestionState extends QuestionRecord {
  isCorrect: boolean;
  submittedAt: string;
}

export interface Attempt extends QuestionState {
  selectedOptionIds: string[];
  conceptIds?: string[];
  atomId?: string;
  trapIds?: string[];
  skillDimension?: string;
  interactionFormId?: string;
  independence?: Independence;
  verificationAspect?: string;
  assessmentWeight?: AssessmentWeight;
  sourceAnchor?: SourceAnchor;
}

export interface Progress {
  bankId: string;
  questionId: string | null;
}

export interface WrongItem extends QuestionRecord {
  active: boolean;
  updatedAt: string;
}

export interface PracticeBackupSnapshot {
  schemaVersion: 2;
  attempts: (Attempt & { attemptId: string })[];
  questionStates: QuestionState[];
  progress: Progress[];
  settings: { key: 'app'; value: SavedSettings }[];
  bankCatalog: LocalBankEntry[];
  wrongBook: WrongItem[];
}
