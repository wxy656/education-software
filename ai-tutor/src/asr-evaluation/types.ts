export const ASR_EVALUATION_SCHEMA_VERSION = "1.0.0" as const;

export type ASREvaluationMode = "course_batch" | "live_learner";

export interface ASREvaluationSample {
  sampleId: string;
  mode: ASREvaluationMode;
  audioRef: string;
  audioPath: string;
  language: string;
  referenceText: string;
  keywords: string[];
  criticalNumbers: string[];
  tags: string[];
  referenceTiming?: {
    startMs: number;
    endMs: number;
  };
  expectRecovery?: boolean;
}

export interface ASREvaluationDataset {
  schemaVersion: typeof ASR_EVALUATION_SCHEMA_VERSION;
  datasetId: string;
  title: string;
  samples: ASREvaluationSample[];
}

export type ASRRecoveryMethod =
  | "confirmation"
  | "repeat"
  | "text_correction";

export interface ASRProviderSuccess {
  status: "success";
  text: string;
  confidence?: number;
  requiresConfirmation?: boolean;
  recoveredText?: string;
  recoveryMethod?: ASRRecoveryMethod;
  firstResultLatencyMs?: number;
  finalResultLatencyMs?: number;
  startMs?: number;
  endMs?: number;
}

export interface ASRProviderFailure {
  status: "failed";
  errorCode: string;
}

export type ASRProviderSampleResult = ASRProviderSuccess | ASRProviderFailure;

export type ImportedASRResult = ASRProviderSampleResult & { sampleId: string };

export interface ImportedASRResultSet {
  schemaVersion: typeof ASR_EVALUATION_SCHEMA_VERSION;
  datasetId: string;
  providerId: string;
  modelRef: string;
  results: ImportedASRResult[];
}

export interface ASREvaluationRequest {
  sampleId: string;
  mode: ASREvaluationMode;
  audioRef: string;
  audioPath: string;
  language: string;
  keywords: string[];
}

export interface ASREvaluationProvider {
  readonly providerId: string;
  readonly modelRef: string;
  readonly datasetId?: string;
  transcribe(
    request: ASREvaluationRequest,
    options: { signal: AbortSignal },
  ): Promise<ASRProviderSampleResult>;
}

export interface CharacterError {
  operation: "insertion" | "deletion" | "substitution";
  referenceIndex: number;
  hypothesisIndex: number;
  referenceCharacter?: string;
  hypothesisCharacter?: string;
}

export interface CriticalNumberError {
  position: number;
  expected?: string;
  observed?: string;
}

export interface ASRSampleMetrics {
  referenceCharacters: number;
  characterEdits: number;
  characterErrorRate: number;
  characterErrors: CharacterError[];
  keywordMatches: number;
  keywordTotal: number;
  missingKeywords: string[];
  criticalNumberMatches: number;
  criticalNumberTotal: number;
  criticalNumberErrors: CriticalNumberError[];
  startTimestampErrorMs?: number;
  endTimestampErrorMs?: number;
}

export interface ASRSampleReport {
  sampleId: string;
  mode: ASREvaluationMode;
  tags: string[];
  status: "success" | "failed";
  referenceText: string;
  recognizedText?: string;
  confidence?: number;
  requiresConfirmation?: boolean;
  recoveredText?: string;
  recoveryMethod?: ASRRecoveryMethod;
  firstResultLatencyMs?: number;
  finalResultLatencyMs?: number;
  metrics?: ASRSampleMetrics;
  errorCode?: string;
}

export interface OptionalRate {
  numerator: number;
  denominator: number;
  rate: number | null;
}

export interface ASREvaluationSummary {
  totalSamples: number;
  evaluatedSamples: number;
  failedSamples: number;
  characterErrorRate: OptionalRate;
  keywordRecall: OptionalRate;
  criticalNumberAccuracy: OptionalRate;
  lowConfidenceErrorDetection: OptionalRate;
  recoverySuccess: OptionalRate;
  meanFirstResultLatencyMs: number | null;
  meanFinalResultLatencyMs: number | null;
  meanAbsoluteTimestampErrorMs: number | null;
}

export interface ASREvaluationCoverage {
  modes: Record<ASREvaluationMode, number>;
  tags: Record<string, number>;
}

export interface ASREvaluationReport {
  schemaVersion: typeof ASR_EVALUATION_SCHEMA_VERSION;
  datasetId: string;
  providerId: string;
  modelRef: string;
  createdAt: string;
  coverage: ASREvaluationCoverage;
  summary: ASREvaluationSummary;
  samples: ASRSampleReport[];
}

export interface ExternalCommandProviderConfig {
  schemaVersion: typeof ASR_EVALUATION_SCHEMA_VERSION;
  providerId: string;
  modelRef: string;
  command: string;
  args: string[];
  timeoutMs?: number;
}
