import path from "node:path";

import {
  ASR_EVALUATION_SCHEMA_VERSION,
  type ASREvaluationDataset,
  type ASREvaluationMode,
  type ASRProviderSampleResult,
  type ExternalCommandProviderConfig,
  type ImportedASRResultSet,
} from "./types.js";

const identifierPattern = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const logicalReferencePattern = /^(?!file:)(?![A-Za-z]:[\\/])(?!\/)[a-z][a-z0-9+.-]*:\/\/\S+$/;
const localePattern = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  location: string,
  errors: string[],
): void {
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) errors.push(`${location}/${key} is not allowed`);
  }
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function stringArray(
  value: unknown,
  location: string,
  errors: string[],
): value is string[] {
  if (!Array.isArray(value) || !value.every(nonEmptyString)) {
    errors.push(`${location} must be an array of non-empty strings`);
    return false;
  }
  if (new Set(value).size !== value.length) {
    errors.push(`${location} must contain unique values`);
    return false;
  }
  return true;
}

function validateSchemaVersion(value: unknown, errors: string[]): void {
  if (value !== ASR_EVALUATION_SCHEMA_VERSION) {
    errors.push(`/schemaVersion must be ${ASR_EVALUATION_SCHEMA_VERSION}`);
  }
}

function validateProviderResult(
  value: unknown,
  location: string,
  errors: string[],
): value is ASRProviderSampleResult {
  if (!isRecord(value)) {
    errors.push(`${location} must be an object`);
    return false;
  }
  if (value.status === "failed") {
    expectOnlyKeys(value, ["sampleId", "status", "errorCode"], location, errors);
    if (!nonEmptyString(value.errorCode)) {
      errors.push(`${location}/errorCode must be a non-empty string`);
    }
    return true;
  }
  if (value.status !== "success") {
    errors.push(`${location}/status must be success or failed`);
    return false;
  }
  expectOnlyKeys(
    value,
    [
      "sampleId",
      "status",
      "text",
      "confidence",
      "requiresConfirmation",
      "recoveredText",
      "recoveryMethod",
      "firstResultLatencyMs",
      "finalResultLatencyMs",
      "startMs",
      "endMs",
    ],
    location,
    errors,
  );
  if (!nonEmptyString(value.text)) {
    errors.push(`${location}/text must be a non-empty string`);
  }
  if (
    value.confidence !== undefined &&
    (typeof value.confidence !== "number" ||
      value.confidence < 0 ||
      value.confidence > 1)
  ) {
    errors.push(`${location}/confidence must be between 0 and 1`);
  }
  if (
    value.requiresConfirmation !== undefined &&
    typeof value.requiresConfirmation !== "boolean"
  ) {
    errors.push(`${location}/requiresConfirmation must be a boolean`);
  }
  if (value.recoveredText !== undefined && !nonEmptyString(value.recoveredText)) {
    errors.push(`${location}/recoveredText must be a non-empty string`);
  }
  if (
    value.recoveryMethod !== undefined &&
    !["confirmation", "repeat", "text_correction"].includes(
      String(value.recoveryMethod),
    )
  ) {
    errors.push(`${location}/recoveryMethod is invalid`);
  }
  if ((value.recoveredText === undefined) !== (value.recoveryMethod === undefined)) {
    errors.push(`${location} must provide recoveredText and recoveryMethod together`);
  }
  for (const key of ["firstResultLatencyMs", "finalResultLatencyMs"] as const) {
    const latency = value[key];
    if (
      latency !== undefined &&
      (typeof latency !== "number" || !Number.isInteger(latency) || latency < 0)
    ) {
      errors.push(`${location}/${key} must be a non-negative integer`);
    }
  }
  for (const key of ["startMs", "endMs"] as const) {
    const timestamp = value[key];
    if (
      timestamp !== undefined &&
      (typeof timestamp !== "number" || !Number.isInteger(timestamp) || timestamp < 0)
    ) {
      errors.push(`${location}/${key} must be a non-negative integer`);
    }
  }
  if (
    typeof value.firstResultLatencyMs === "number" &&
    typeof value.finalResultLatencyMs === "number" &&
    value.firstResultLatencyMs > value.finalResultLatencyMs
  ) {
    errors.push(`${location}/firstResultLatencyMs must not exceed finalResultLatencyMs`);
  }
  if ((value.startMs === undefined) !== (value.endMs === undefined)) {
    errors.push(`${location} must provide startMs and endMs together`);
  }
  if (
    typeof value.startMs === "number" &&
    typeof value.endMs === "number" &&
    value.startMs >= value.endMs
  ) {
    errors.push(`${location}/startMs must be less than endMs`);
  }
  return true;
}

export function validateDataset(value: unknown): ASREvaluationDataset {
  const errors: string[] = [];
  if (!isRecord(value)) throw new Error("ASR evaluation dataset must be an object");
  expectOnlyKeys(value, ["schemaVersion", "datasetId", "title", "samples"], "", errors);
  validateSchemaVersion(value.schemaVersion, errors);
  if (!nonEmptyString(value.datasetId) || !identifierPattern.test(value.datasetId)) {
    errors.push("/datasetId must be a stable lowercase identifier");
  }
  if (!nonEmptyString(value.title)) errors.push("/title must be a non-empty string");
  if (!Array.isArray(value.samples) || value.samples.length === 0) {
    errors.push("/samples must be a non-empty array");
  } else {
    const sampleIds = new Set<string>();
    value.samples.forEach((sample, index) => {
      const location = `/samples/${index}`;
      if (!isRecord(sample)) {
        errors.push(`${location} must be an object`);
        return;
      }
      expectOnlyKeys(
        sample,
        [
          "sampleId",
          "mode",
          "audioRef",
          "audioPath",
          "language",
          "referenceText",
          "keywords",
          "criticalNumbers",
          "tags",
          "referenceTiming",
          "expectRecovery",
        ],
        location,
        errors,
      );
      if (!nonEmptyString(sample.sampleId) || !identifierPattern.test(sample.sampleId)) {
        errors.push(`${location}/sampleId must be a stable lowercase identifier`);
      } else if (sampleIds.has(sample.sampleId)) {
        errors.push(`${location}/sampleId must be unique`);
      } else {
        sampleIds.add(sample.sampleId);
      }
      if (!(new Set<unknown>(["course_batch", "live_learner"])).has(sample.mode)) {
        errors.push(`${location}/mode is invalid`);
      }
      if (!nonEmptyString(sample.audioRef) || !logicalReferencePattern.test(sample.audioRef)) {
        errors.push(`${location}/audioRef must be a logical reference`);
      }
      if (
        !nonEmptyString(sample.audioPath) ||
        path.isAbsolute(sample.audioPath) ||
        sample.audioPath.split(/[\\/]/u).includes("..")
      ) {
        errors.push(`${location}/audioPath must be a safe relative path`);
      }
      if (!nonEmptyString(sample.language) || !localePattern.test(sample.language)) {
        errors.push(`${location}/language is invalid`);
      }
      if (!nonEmptyString(sample.referenceText)) {
        errors.push(`${location}/referenceText must be human-confirmed text`);
      }
      stringArray(sample.keywords, `${location}/keywords`, errors);
      if (stringArray(sample.criticalNumbers, `${location}/criticalNumbers`, errors)) {
        for (const number of sample.criticalNumbers) {
          if (!/^\d+(?:\.\d+)?$/u.test(number)) {
            errors.push(`${location}/criticalNumbers contains invalid number ${number}`);
          }
        }
      }
      stringArray(sample.tags, `${location}/tags`, errors);
      if (Array.isArray(sample.tags) && sample.tags.length === 0) {
        errors.push(`${location}/tags must contain at least one scenario tag`);
      }
      if (sample.referenceTiming !== undefined) {
        if (!isRecord(sample.referenceTiming)) {
          errors.push(`${location}/referenceTiming must be an object`);
        } else {
          expectOnlyKeys(
            sample.referenceTiming,
            ["startMs", "endMs"],
            `${location}/referenceTiming`,
            errors,
          );
          const startMs = sample.referenceTiming.startMs;
          const endMs = sample.referenceTiming.endMs;
          if (typeof startMs !== "number" || !Number.isInteger(startMs) || startMs < 0) {
            errors.push(`${location}/referenceTiming/startMs must be a non-negative integer`);
          }
          if (typeof endMs !== "number" || !Number.isInteger(endMs) || endMs < 1) {
            errors.push(`${location}/referenceTiming/endMs must be a positive integer`);
          }
          if (typeof startMs === "number" && typeof endMs === "number" && startMs >= endMs) {
            errors.push(`${location}/referenceTiming/startMs must be less than endMs`);
          }
        }
      }
      if (sample.expectRecovery !== undefined && typeof sample.expectRecovery !== "boolean") {
        errors.push(`${location}/expectRecovery must be a boolean`);
      }
    });
  }
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return value as unknown as ASREvaluationDataset;
}

export function validateImportedResults(value: unknown): ImportedASRResultSet {
  const errors: string[] = [];
  if (!isRecord(value)) throw new Error("Imported ASR results must be an object");
  expectOnlyKeys(
    value,
    ["schemaVersion", "datasetId", "providerId", "modelRef", "results"],
    "",
    errors,
  );
  validateSchemaVersion(value.schemaVersion, errors);
  for (const key of ["datasetId", "providerId", "modelRef"] as const) {
    if (!nonEmptyString(value[key])) errors.push(`/${key} must be a non-empty string`);
  }
  if (!Array.isArray(value.results)) {
    errors.push("/results must be an array");
  } else {
    const sampleIds = new Set<string>();
    value.results.forEach((result, index) => {
      const location = `/results/${index}`;
      validateProviderResult(result, location, errors);
      if (!isRecord(result) || !nonEmptyString(result.sampleId)) {
        errors.push(`${location}/sampleId must be a non-empty string`);
      } else if (sampleIds.has(result.sampleId)) {
        errors.push(`${location}/sampleId must be unique`);
      } else {
        sampleIds.add(result.sampleId);
      }
    });
  }
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return value as unknown as ImportedASRResultSet;
}

export function validateCommandConfig(value: unknown): ExternalCommandProviderConfig {
  const errors: string[] = [];
  if (!isRecord(value)) throw new Error("ASR command Provider config must be an object");
  expectOnlyKeys(
    value,
    ["schemaVersion", "providerId", "modelRef", "command", "args", "timeoutMs"],
    "",
    errors,
  );
  validateSchemaVersion(value.schemaVersion, errors);
  for (const key of ["providerId", "modelRef", "command"] as const) {
    if (!nonEmptyString(value[key])) errors.push(`/${key} must be a non-empty string`);
  }
  if (!Array.isArray(value.args) || !value.args.every((item) => typeof item === "string")) {
    errors.push("/args must be an array of strings");
  }
  if (
    value.timeoutMs !== undefined &&
    (typeof value.timeoutMs !== "number" ||
      !Number.isInteger(value.timeoutMs) ||
      value.timeoutMs < 1)
  ) {
    errors.push("/timeoutMs must be a positive integer");
  }
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return value as unknown as ExternalCommandProviderConfig;
}

export function validateProviderOutput(value: unknown): ASRProviderSampleResult {
  const errors: string[] = [];
  validateProviderResult(value, "", errors);
  if (isRecord(value) && "sampleId" in value) {
    errors.push("/sampleId is not allowed in command Provider output");
  }
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return value as ASRProviderSampleResult;
}

export function isASREvaluationMode(value: string): value is ASREvaluationMode {
  return value === "course_batch" || value === "live_learner";
}
