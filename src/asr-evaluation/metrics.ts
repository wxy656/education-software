import type {
  ASRSampleMetrics,
  CharacterError,
  CriticalNumberError,
} from "./types.js";

export function normalizeASRText(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("und")
    .replace(/[^\p{Letter}\p{Number}]/gu, "");
}

function chooseOperation(
  substitution: number,
  deletion: number,
  insertion: number,
): "substitution" | "deletion" | "insertion" {
  const minimum = Math.min(substitution, deletion, insertion);
  if (substitution === minimum) return "substitution";
  if (deletion === minimum) return "deletion";
  return "insertion";
}

export function alignCharacters(
  referenceText: string,
  hypothesisText: string,
): { distance: number; errors: CharacterError[] } {
  const reference = Array.from(normalizeASRText(referenceText));
  const hypothesis = Array.from(normalizeASRText(hypothesisText));
  const matrix = Array.from({ length: reference.length + 1 }, () =>
    Array<number>(hypothesis.length + 1).fill(0),
  );
  for (let row = 0; row <= reference.length; row += 1) matrix[row]![0] = row;
  for (let column = 0; column <= hypothesis.length; column += 1) {
    matrix[0]![column] = column;
  }
  for (let row = 1; row <= reference.length; row += 1) {
    for (let column = 1; column <= hypothesis.length; column += 1) {
      const substitutionCost = reference[row - 1] === hypothesis[column - 1] ? 0 : 1;
      matrix[row]![column] = Math.min(
        matrix[row - 1]![column - 1]! + substitutionCost,
        matrix[row - 1]![column]! + 1,
        matrix[row]![column - 1]! + 1,
      );
    }
  }

  const errors: CharacterError[] = [];
  let row = reference.length;
  let column = hypothesis.length;
  while (row > 0 || column > 0) {
    if (
      row > 0 &&
      column > 0 &&
      reference[row - 1] === hypothesis[column - 1]
    ) {
      row -= 1;
      column -= 1;
      continue;
    }
    if (row === 0) {
      errors.push({
        operation: "insertion",
        referenceIndex: row,
        hypothesisIndex: column - 1,
        hypothesisCharacter: hypothesis[column - 1]!,
      });
      column -= 1;
      continue;
    }
    if (column === 0) {
      errors.push({
        operation: "deletion",
        referenceIndex: row - 1,
        hypothesisIndex: column,
        referenceCharacter: reference[row - 1]!,
      });
      row -= 1;
      continue;
    }
    const operation = chooseOperation(
      matrix[row - 1]![column - 1]!,
      matrix[row - 1]![column]!,
      matrix[row]![column - 1]!,
    );
    if (operation === "substitution") {
      errors.push({
        operation,
        referenceIndex: row - 1,
        hypothesisIndex: column - 1,
        referenceCharacter: reference[row - 1]!,
        hypothesisCharacter: hypothesis[column - 1]!,
      });
      row -= 1;
      column -= 1;
    } else if (operation === "deletion") {
      errors.push({
        operation,
        referenceIndex: row - 1,
        hypothesisIndex: column,
        referenceCharacter: reference[row - 1]!,
      });
      row -= 1;
    } else {
      errors.push({
        operation,
        referenceIndex: row,
        hypothesisIndex: column - 1,
        hypothesisCharacter: hypothesis[column - 1]!,
      });
      column -= 1;
    }
  }
  errors.reverse();
  return { distance: matrix[reference.length]![hypothesis.length]!, errors };
}

function extractNumbers(value: string): string[] {
  return value.normalize("NFKC").match(/\d+(?:\.\d+)?/gu) ?? [];
}

function compareCriticalNumbers(
  expected: readonly string[],
  hypothesisText: string,
): { matches: number; errors: CriticalNumberError[] } {
  const observed = extractNumbers(hypothesisText);
  const length = Math.max(expected.length, observed.length);
  const errors: CriticalNumberError[] = [];
  let matches = 0;
  for (let index = 0; index < length; index += 1) {
    if (expected[index] !== undefined && expected[index] === observed[index]) {
      matches += 1;
      continue;
    }
    errors.push({
      position: index,
      ...(expected[index] !== undefined ? { expected: expected[index] } : {}),
      ...(observed[index] !== undefined ? { observed: observed[index] } : {}),
    });
  }
  return { matches, errors };
}

export function calculateSampleMetrics(
  referenceText: string,
  hypothesisText: string,
  keywords: readonly string[],
  criticalNumbers: readonly string[],
  timing?: {
    referenceStartMs: number;
    referenceEndMs: number;
    observedStartMs: number;
    observedEndMs: number;
  },
): ASRSampleMetrics {
  const normalizedReference = normalizeASRText(referenceText);
  const normalizedHypothesis = normalizeASRText(hypothesisText);
  const alignment = alignCharacters(referenceText, hypothesisText);
  const missingKeywords = keywords.filter(
    (keyword) => !normalizedHypothesis.includes(normalizeASRText(keyword)),
  );
  const numbers = compareCriticalNumbers(criticalNumbers, hypothesisText);
  const referenceCharacters = Array.from(normalizedReference).length;
  return {
    referenceCharacters,
    characterEdits: alignment.distance,
    characterErrorRate:
      referenceCharacters === 0 ? 0 : alignment.distance / referenceCharacters,
    characterErrors: alignment.errors,
    keywordMatches: keywords.length - missingKeywords.length,
    keywordTotal: keywords.length,
    missingKeywords,
    criticalNumberMatches: numbers.matches,
    criticalNumberTotal: criticalNumbers.length,
    criticalNumberErrors: numbers.errors,
    ...(timing !== undefined
      ? {
          startTimestampErrorMs: timing.observedStartMs - timing.referenceStartMs,
          endTimestampErrorMs: timing.observedEndMs - timing.referenceEndMs,
        }
      : {}),
  };
}
