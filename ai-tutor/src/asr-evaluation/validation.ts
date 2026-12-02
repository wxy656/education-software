import path from "node:path";

import { asRecord } from "@education-software/contracts/primitives";
import {
  ASR_EVALUATION_SCHEMA_VERSION,
  type ASREvaluationDataset,
  type ASREvaluationMode,
  type ASRProviderSampleResult,
  type ExternalCommandProviderConfig,
  type ImportedASRResultSet,
} from "./types.js";

const identifierPattern = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const logicalReferencePattern = /^(?!file:)[a-z][a-z0-9+.-]*:\/\/\S+$/;
const localePattern = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function externalObject(input: unknown, label: string) {
  const value = asRecord(input);
  if (!value) throw new Error(`${label} must be an object`);
  if (value.schemaVersion !== ASR_EVALUATION_SCHEMA_VERSION) {
    throw new Error(`/schemaVersion must be ${ASR_EVALUATION_SCHEMA_VERSION}`);
  }
  return value;
}

export function validateDataset(input: unknown): ASREvaluationDataset {
  const value = externalObject(input, "ASR evaluation dataset");
  const errors: string[] = [];
  if (!nonEmptyString(value.datasetId) || !identifierPattern.test(value.datasetId)) {
    errors.push("/datasetId must be a stable lowercase identifier");
  }
  if (!nonEmptyString(value.title)) errors.push("/title must be a non-empty string");
  if (!Array.isArray(value.samples) || !value.samples.length) {
    errors.push("/samples must be a non-empty array");
  } else {
    const sampleIds = new Set<string>();
    for (const [index, inputSample] of value.samples.entries()) {
      const sample = asRecord(inputSample);
      const location = `/samples/${index}`;
      const issue = (message: string) => errors.push(`${location}${message}`);
      if (!sample) {
        issue(" must be an object");
        continue;
      }
      if (!nonEmptyString(sample.sampleId) || !identifierPattern.test(sample.sampleId)) {
        issue("/sampleId must be a stable lowercase identifier");
      } else if (sampleIds.has(sample.sampleId)) {
        issue("/sampleId must be unique");
      } else {
        sampleIds.add(sample.sampleId);
      }
      if (sample.mode !== "course_batch" && sample.mode !== "live_learner") issue("/mode is invalid");
      if (!nonEmptyString(sample.audioRef) || !logicalReferencePattern.test(sample.audioRef)) issue("/audioRef must be a logical reference");
      if (!nonEmptyString(sample.audioPath) || path.isAbsolute(sample.audioPath) ||
        path.win32.isAbsolute(sample.audioPath) || sample.audioPath.split(/[\\/]/u).includes("..")) {
        issue("/audioPath must be a safe relative path");
      }
      if (!nonEmptyString(sample.language) || !localePattern.test(sample.language)) issue("/language is invalid");
      if (!nonEmptyString(sample.referenceText)) issue("/referenceText must be human-confirmed text");
      for (const key of ["keywords", "criticalNumbers", "tags"] as const) {
        const items = sample[key];
        if (!Array.isArray(items) || !items.every(nonEmptyString) || new Set(items).size !== items.length) {
          issue(`/${key} must contain unique non-empty strings`);
        } else if (key === "criticalNumbers" && items.some(number => !/^\d+(?:\.\d+)?$/u.test(number))) {
          issue("/criticalNumbers contains an invalid number");
        } else if (key === "tags" && !items.length) {
          issue("/tags must contain at least one scenario tag");
        }
      }
      if (sample.referenceTiming !== undefined) {
        const timing = asRecord(sample.referenceTiming);
        if (!nonNegativeInteger(timing?.startMs) || !nonNegativeInteger(timing?.endMs) || timing.endMs <= timing.startMs) {
          issue("/referenceTiming requires an ordered pair of non-negative integers");
        }
      }
      if (sample.expectRecovery !== undefined && typeof sample.expectRecovery !== "boolean") {
        issue("/expectRecovery must be a boolean");
      }
    }
  }
  if (errors.length) throw new Error(errors.join("\n"));
  return value as unknown as ASREvaluationDataset;
}

export function validateImportedResults(input: unknown): ImportedASRResultSet {
  const value = externalObject(input, "Imported ASR results");
  const { datasetId, providerId, modelRef, results } = value;
  if (!nonEmptyString(datasetId) || !nonEmptyString(providerId) || !nonEmptyString(modelRef) || !Array.isArray(results)) {
    throw new Error("Imported ASR results require datasetId, providerId, modelRef and a results array");
  }
  const sampleIds = new Set<string>();
  return {
    schemaVersion: ASR_EVALUATION_SCHEMA_VERSION, datasetId, providerId, modelRef,
    results: results.map((result, index) => {
      const sampleId = asRecord(result)?.sampleId;
      if (!nonEmptyString(sampleId) || sampleIds.has(sampleId)) {
        throw new Error(`/results/${index}/sampleId must be a unique non-empty string`);
      }
      sampleIds.add(sampleId);
      return { ...validateProviderOutput(result), sampleId };
    }),
  };
}

export function validateCommandConfig(input: unknown): ExternalCommandProviderConfig {
  const value = externalObject(input, "ASR command Provider config");
  const { providerId, modelRef, command, args, timeoutMs } = value;
  if (!nonEmptyString(providerId) || !nonEmptyString(modelRef) || !nonEmptyString(command) ||
    !Array.isArray(args) || !args.every(item => typeof item === "string")) {
    throw new Error("ASR command Provider config requires providerId, modelRef, command and an array of string arguments");
  }
  if (timeoutMs !== undefined && (!nonNegativeInteger(timeoutMs) || timeoutMs === 0)) {
    throw new Error("/timeoutMs must be a positive integer");
  }
  return { schemaVersion: ASR_EVALUATION_SCHEMA_VERSION, providerId, modelRef, command, args, timeoutMs };
}

export function validateProviderOutput(input: unknown): ASRProviderSampleResult {
  const result = asRecord(input);
  if (result?.status === "failed") {
    return { status: "failed", errorCode: nonEmptyString(result.errorCode) ? result.errorCode : "provider_error" };
  }
  if (result?.status !== "success" || !nonEmptyString(result.text)) {
    throw new Error("ASR Provider output requires failed status or successful transcription text");
  }
  const { text, confidence, requiresConfirmation, recoveredText, recoveryMethod,
    firstResultLatencyMs, finalResultLatencyMs, startMs, endMs } = result;
  const first = nonNegativeInteger(firstResultLatencyMs) ? firstResultLatencyMs : undefined;
  const final = nonNegativeInteger(finalResultLatencyMs) ? finalResultLatencyMs : undefined;
  return {
    status: "success", text,
    ...(typeof confidence === "number" && confidence >= 0 && confidence <= 1 ? { confidence } : {}),
    ...(typeof requiresConfirmation === "boolean" ? { requiresConfirmation } : {}),
    ...(nonEmptyString(recoveredText) && (recoveryMethod === "confirmation" ||
      recoveryMethod === "repeat" || recoveryMethod === "text_correction") ? { recoveredText, recoveryMethod } : {}),
    ...(first !== undefined && (final === undefined || first <= final) ? { firstResultLatencyMs: first } : {}),
    ...(final !== undefined ? { finalResultLatencyMs: final } : {}),
    ...(nonNegativeInteger(startMs) && nonNegativeInteger(endMs) && startMs < endMs ? { startMs, endMs } : {}),
  };
}

export function isASREvaluationMode(value: string): value is ASREvaluationMode {
  return value === "course_batch" || value === "live_learner";
}
