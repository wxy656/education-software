import { readFile } from "node:fs/promises";
import path from "node:path";

import type {
  ASREvaluationDataset,
  ExternalCommandProviderConfig,
  ImportedASRResultSet,
} from "./types.js";
import {
  validateCommandConfig,
  validateDataset,
  validateImportedResults,
} from "./validation.js";

async function readJson(filePath: string): Promise<unknown> {
  return JSON.parse(await readFile(filePath, "utf8"));
}

export async function loadASREvaluationDataset(
  filePath: string,
): Promise<ASREvaluationDataset> {
  return validateDataset(await readJson(path.resolve(filePath)));
}

export async function loadImportedASRResults(
  filePath: string,
): Promise<ImportedASRResultSet> {
  return validateImportedResults(await readJson(path.resolve(filePath)));
}

export async function loadExternalCommandProviderConfig(
  filePath: string,
): Promise<ExternalCommandProviderConfig> {
  return validateCommandConfig(await readJson(path.resolve(filePath)));
}
