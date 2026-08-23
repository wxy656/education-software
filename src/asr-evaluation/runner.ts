import path from "node:path";

import { calculateSampleMetrics, normalizeASRText } from "./metrics.js";
import type {
  ASREvaluationCoverage,
  ASREvaluationDataset,
  ASREvaluationProvider,
  ASREvaluationReport,
  ASREvaluationSummary,
  ASRSampleReport,
  OptionalRate,
} from "./types.js";
import { ASR_EVALUATION_SCHEMA_VERSION } from "./types.js";

export interface RunASREvaluationOptions {
  datasetDirectory: string;
  signal?: AbortSignal;
  now?: () => Date;
  lowConfidenceThreshold?: number;
}

function rate(numerator: number, denominator: number): OptionalRate {
  return {
    numerator,
    denominator,
    rate: denominator === 0 ? null : numerator / denominator,
  };
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function coverage(dataset: ASREvaluationDataset): ASREvaluationCoverage {
  const result: ASREvaluationCoverage = {
    modes: { course_batch: 0, live_learner: 0 },
    tags: {},
  };
  for (const sample of dataset.samples) {
    result.modes[sample.mode] += 1;
    for (const tag of sample.tags) result.tags[tag] = (result.tags[tag] ?? 0) + 1;
  }
  result.tags = Object.fromEntries(
    Object.entries(result.tags).sort(([left], [right]) => left.localeCompare(right)),
  );
  return result;
}

function summarize(
  reports: readonly ASRSampleReport[],
  dataset: ASREvaluationDataset,
  lowConfidenceThreshold: number,
): ASREvaluationSummary {
  let referenceCharacters = 0;
  let characterEdits = 0;
  let keywordMatches = 0;
  let keywordTotal = 0;
  let criticalNumberMatches = 0;
  let criticalNumberTotal = 0;
  let recognitionErrors = 0;
  let detectedErrors = 0;
  let expectedRecoveries = 0;
  let successfulRecoveries = 0;
  const firstLatencies: number[] = [];
  const finalLatencies: number[] = [];
  const absoluteTimestampErrors: number[] = [];
  const samplesById = new Map(dataset.samples.map((sample) => [sample.sampleId, sample]));

  for (const report of reports) {
    if (report.status !== "success" || !report.metrics) continue;
    referenceCharacters += report.metrics.referenceCharacters;
    characterEdits += report.metrics.characterEdits;
    keywordMatches += report.metrics.keywordMatches;
    keywordTotal += report.metrics.keywordTotal;
    criticalNumberMatches += report.metrics.criticalNumberMatches;
    criticalNumberTotal += report.metrics.criticalNumberTotal;
    if (report.metrics.characterEdits > 0) {
      recognitionErrors += 1;
      if (
        report.requiresConfirmation === true ||
        (report.confidence !== undefined && report.confidence < lowConfidenceThreshold)
      ) {
        detectedErrors += 1;
      }
    }
    const sample = samplesById.get(report.sampleId)!;
    if (sample.expectRecovery === true) {
      expectedRecoveries += 1;
      if (
        report.recoveredText !== undefined &&
        normalizeASRText(report.recoveredText) === normalizeASRText(report.referenceText)
      ) {
        successfulRecoveries += 1;
      }
    }
    if (report.firstResultLatencyMs !== undefined) {
      firstLatencies.push(report.firstResultLatencyMs);
    }
    if (report.finalResultLatencyMs !== undefined) {
      finalLatencies.push(report.finalResultLatencyMs);
    }
    if (report.metrics.startTimestampErrorMs !== undefined) {
      absoluteTimestampErrors.push(Math.abs(report.metrics.startTimestampErrorMs));
    }
    if (report.metrics.endTimestampErrorMs !== undefined) {
      absoluteTimestampErrors.push(Math.abs(report.metrics.endTimestampErrorMs));
    }
  }

  const evaluatedSamples = reports.filter(({ status }) => status === "success").length;
  return {
    totalSamples: reports.length,
    evaluatedSamples,
    failedSamples: reports.length - evaluatedSamples,
    characterErrorRate: rate(characterEdits, referenceCharacters),
    keywordRecall: rate(keywordMatches, keywordTotal),
    criticalNumberAccuracy: rate(criticalNumberMatches, criticalNumberTotal),
    lowConfidenceErrorDetection: rate(detectedErrors, recognitionErrors),
    recoverySuccess: rate(successfulRecoveries, expectedRecoveries),
    meanFirstResultLatencyMs: mean(firstLatencies),
    meanFinalResultLatencyMs: mean(finalLatencies),
    meanAbsoluteTimestampErrorMs: mean(absoluteTimestampErrors),
  };
}

export async function runASREvaluation(
  dataset: ASREvaluationDataset,
  provider: ASREvaluationProvider,
  options: RunASREvaluationOptions,
): Promise<ASREvaluationReport> {
  if (provider.datasetId !== undefined && provider.datasetId !== dataset.datasetId) {
    throw new Error(
      `Imported Provider results target dataset ${provider.datasetId}, not ${dataset.datasetId}`,
    );
  }
  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", forwardAbort, { once: true });
  if (options.signal?.aborted) forwardAbort();
  const reports: ASRSampleReport[] = [];
  try {
    for (const sample of [...dataset.samples].sort((left, right) =>
      left.sampleId.localeCompare(right.sampleId),
    )) {
      if (controller.signal.aborted) {
        reports.push({
          sampleId: sample.sampleId,
          mode: sample.mode,
          tags: [...sample.tags].sort(),
          status: "failed",
          referenceText: sample.referenceText,
          errorCode: "cancelled",
        });
        continue;
      }
      let result;
      try {
        result = await provider.transcribe(
          {
            sampleId: sample.sampleId,
            mode: sample.mode,
            audioRef: sample.audioRef,
            audioPath: path.resolve(options.datasetDirectory, sample.audioPath),
            language: sample.language,
            keywords: [...sample.keywords],
          },
          { signal: controller.signal },
        );
      } catch {
        result = { status: "failed" as const, errorCode: "provider_exception" };
      }
      if (result.status === "failed") {
        reports.push({
          sampleId: sample.sampleId,
          mode: sample.mode,
          tags: [...sample.tags].sort(),
          status: "failed",
          referenceText: sample.referenceText,
          errorCode: result.errorCode,
        });
        continue;
      }
      reports.push({
        sampleId: sample.sampleId,
        mode: sample.mode,
        tags: [...sample.tags].sort(),
        status: "success",
        referenceText: sample.referenceText,
        recognizedText: result.text,
        ...(result.confidence !== undefined ? { confidence: result.confidence } : {}),
        ...(result.requiresConfirmation !== undefined
          ? { requiresConfirmation: result.requiresConfirmation }
          : {}),
        ...(result.recoveredText !== undefined
          ? { recoveredText: result.recoveredText }
          : {}),
        ...(result.recoveryMethod !== undefined
          ? { recoveryMethod: result.recoveryMethod }
          : {}),
        ...(result.firstResultLatencyMs !== undefined
          ? { firstResultLatencyMs: result.firstResultLatencyMs }
          : {}),
        ...(result.finalResultLatencyMs !== undefined
          ? { finalResultLatencyMs: result.finalResultLatencyMs }
          : {}),
        metrics: calculateSampleMetrics(
          sample.referenceText,
          result.text,
          sample.keywords,
          sample.criticalNumbers,
          sample.referenceTiming !== undefined &&
            result.startMs !== undefined &&
            result.endMs !== undefined
            ? {
                referenceStartMs: sample.referenceTiming.startMs,
                referenceEndMs: sample.referenceTiming.endMs,
                observedStartMs: result.startMs,
                observedEndMs: result.endMs,
              }
            : undefined,
        ),
      });
    }
  } finally {
    options.signal?.removeEventListener("abort", forwardAbort);
  }
  const lowConfidenceThreshold = options.lowConfidenceThreshold ?? 0.7;
  return {
    schemaVersion: ASR_EVALUATION_SCHEMA_VERSION,
    datasetId: dataset.datasetId,
    providerId: provider.providerId,
    modelRef: provider.modelRef,
    createdAt: (options.now ?? (() => new Date()))().toISOString(),
    coverage: coverage(dataset),
    summary: summarize(reports, dataset, lowConfidenceThreshold),
    samples: reports,
  };
}
