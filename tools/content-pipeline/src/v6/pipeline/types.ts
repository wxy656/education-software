import type { TSchema } from "@sinclair/typebox";
import type { Table } from "../step1-validator.js";
import type { ContentGenre } from "@education-software/contracts/graph-protocol";

export type ExecutorKind = "local_media" | "local_align" | "remote_asr" | "remote_tts" | "llm_text" | "llm_vision";
export type Granularity = "media_file" | "audio_stream" | "page_batch" | "item_batch" | "work" | "series";
export type PipelineGoal = "media_compat" | "reader_pack" | "assessment_pack" | "pedagogy" | "knowledge_graph";

export interface RuntimeCapabilities {
  hasFfmpeg: boolean; hasLocalWhisper: boolean; hasLlmText: boolean;
  hasLlmVision: boolean; hasRemoteAsr: boolean; hasRemoteTts: boolean;
}

export interface MaterialInspection {
  workId: string; seriesId: string; genre: ContentGenre;
  hasVideo: boolean; videoNeedsTranscode: boolean; videoCacheReady: boolean;
  hasAudio: boolean; hasSubtitles: boolean; transcriptReady: boolean;
  hasPdfTextLayer: boolean; isScannedPdf: boolean; pageCount: number;
  readerPackReady: boolean; pageTextReady: boolean; audioTimingsReady: boolean; sentencesTranslated: boolean;
  wordGlossesReady: boolean; phraseGlossesReady: boolean;
  hasAssessments: boolean; assessmentItemCount: number; hasVisualItems: boolean;
  missingListeningAudioCount: number; assessmentsDigitized: boolean; assessmentConceptsTagged: boolean;
  storyReady: boolean; conceptsReady: boolean; scaffoldsReady: boolean; scenesReady: boolean;
  syllabusReady: boolean; videoMappingReady: boolean; seriesConceptCount: number; edgeTypes: readonly string[];
}

export interface AtomicCapability {
  id: string; goal: PipelineGoal; granularity: Granularity; inputKey: string;
  requires: readonly string[]; produces: readonly string[]; canCoGenerateWith?: readonly string[]; batchSize?: number;
  resolveExecutor(inspection: MaterialInspection, runtime: RuntimeCapabilities): ExecutorKind;
  additionalGoal?: (inspection: MaterialInspection) => PipelineGoal | undefined;
  applicable(inspection: MaterialInspection): boolean;
  isSatisfied(inspection: MaterialInspection): boolean;
  mergeMode?: "top_level" | "record_array"; arrayKey?: string; recordKey?: string;
  promptFragment?: string | ((ctx: Record<string, unknown>) => string);
  taxonomies?: readonly Table[];
  schemaFields?: Record<string, TSchema>;
}

export interface ExecutionStep {
  kind: "single" | "bundled_llm"; capabilityIds: string[]; executor: ExecutorKind;
  granularity: Granularity; inputKey: string; batchSize?: number; reason: string;
}

export interface ExecutionPlan {
  workId: string; seriesId: string; inspection: MaterialInspection; runtime: RuntimeCapabilities;
  goals: PipelineGoal[]; satisfiedCapabilities: string[];
  skippedCapabilities: { capabilityId: string; reason: string }[]; steps: ExecutionStep[];
}
