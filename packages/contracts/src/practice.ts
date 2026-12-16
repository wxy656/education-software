export type AudioKind = 'question' | 'explanation';

export interface QuestionOption {
  id: string;
  label: string;
  text: string;
}

export interface Question {
  id: string;
  revision: number;
  displayNumber: string;
  type: 'single' | 'multiple';
  stem: string;
  options: QuestionOption[];
  correctOptionIds: string[];
  explanation?: string;
  audio?: Partial<Record<AudioKind, string>>;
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

export interface BankData {
  bankId: string;
  version: string;
  title?: string;
  questions: Question[];
}

export interface GradeResult {
  selectedOptionIds: string[];
  correctOptionIds: string[];
  isCorrect: boolean;
}

export type KeyAction =
  | 'optionPrevious'
  | 'optionNext'
  | 'optionToggle'
  | 'submit'
  | 'previous'
  | 'next'
  | 'replay'
  | 'aiAssist'
  | 'scrollUp'
  | 'scrollDown'
  | 'back'
  | 'redo';

type LegacyKeyAction =
  | 'cancel'
  | 'optionA'
  | 'optionB'
  | 'optionC'
  | 'optionD'
  | 'optionE'
  | 'optionF';

export type PracticeTheme = 'light' | 'warm' | 'dark';

export interface Settings {
  fontSize: number;
  theme: PracticeTheme;
  soundEnabled: boolean;
  sessionSize: number;
  autoQuestion: boolean;
  autoExplanation: boolean;
  rate: number;
  lastBankId: string | null;
  keyMap: Partial<Record<KeyAction, string | null>>;
}

type SavedSettings = Partial<Omit<Settings, 'keyMap'>> & {
  keyMap?: Partial<Record<KeyAction | LegacyKeyAction, string | null>>;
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
