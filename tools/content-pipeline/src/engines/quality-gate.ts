import { validateContract, type BankData } from "@education-software/contracts";

export interface PracticeBankQuality {
  ok: boolean;
  errors: string[];
  warnings: string[];
  stats: {
    questionCount: number;
    byMode: Record<string, number>;
    imageCount: number;
    audioCount: number;
    totalMediaBytes: number;
  };
}

export const MAX_IMAGE_BYTES = 300 * 1024;

export function bankMediaKind(path: string): "image" | "audio" | undefined {
  if (path.includes("..") || path.split("/").includes(".")) return undefined;
  if (/^images\/(?:[a-z0-9._-]+\/)*[a-z0-9._-]+\.(?:webp|png|jpe?g)$/iu.test(path)) return "image";
  if (/^audio\/(?:[a-z0-9._-]+\/)*[a-z0-9._-]+\.(?:mp3|wav|m4a|ogg)$/iu.test(path)) return "audio";
  return undefined;
}

export function evaluatePracticeBankQuality(
  bankData: BankData, mediaFiles?: ReadonlyMap<string, Uint8Array>,
): PracticeBankQuality {
  const contract = validateContract("bankData", bankData);
  const errors = [...contract.errors];
  const warnings: string[] = [];
  const stats: PracticeBankQuality["stats"] = {
    questionCount: 0, byMode: {}, imageCount: 0, audioCount: 0, totalMediaBytes: 0,
  };
  const referenced = new Set<string>();

  function reference(path: string | undefined, expected: "image" | "audio", questionId: string) {
    if (path === undefined) return;
    if (bankMediaKind(path) !== expected) {
      errors.push(`Question ${questionId} has an invalid ${expected} path: ${path}`);
      return;
    }
    referenced.add(path);
  }

  if (contract.ok) {
    const { questions } = bankData;
    stats.questionCount = questions.length;
    if (!questions.length) errors.push("Bank must contain at least one question");
    if (questions.length > 25) warnings.push("Bank contains more than 25 questions");

    const questionIds = new Set<string>();
    const stems = new Set<string>();
    for (const question of questions) {
      const { id, options, correctOptionIds, presentationMode = "text_default" } = question;
      stats.byMode[presentationMode] = (stats.byMode[presentationMode] ?? 0) + 1;
      if (questionIds.has(id)) errors.push(`Duplicate question ID: ${id}`);
      questionIds.add(id);
      const stem = question.stem.trim();
      if (!stem) errors.push(`Question ${id} has an empty stem`);
      if (stems.has(stem)) warnings.push(`Question ${id} has a duplicate stem`);
      stems.add(stem);
      if (!question.explanation?.trim()) warnings.push(`Question ${id} is missing an explanation`);

      const optionIds = new Set(options.map((option) => option.id));
      if (options.length < 2) errors.push(`Question ${id} must have at least two options`);
      if (optionIds.size !== options.length) errors.push(`Question ${id} has duplicate option IDs`);
      if (!correctOptionIds.length || correctOptionIds.some((optionId) => !optionIds.has(optionId))) {
        errors.push(`Question ${id} has invalid correctOptionIds`);
      }
      if (presentationMode === "phonics_listening_choice" && question.readOptionsOnFocus === true) {
        errors.push(`Question ${id} must disable readOptionsOnFocus for phonics`);
      }

      reference(question.stemImage, "image", id);
      reference(question.audio?.question, "audio", id);
      reference(question.audio?.explanation, "audio", id);
      for (const option of options) {
        reference(option.image, "image", id);
        reference(option.audio, "audio", id);
        let previousEnd = 0;
        for (const { start, end } of [...option.highlightSpans ?? []].sort((a, b) => a.start - b.start)) {
          if (!Number.isInteger(start) || !Number.isInteger(end) || start < previousEnd ||
              end <= start || end > option.text.length) {
            errors.push(`Question ${id}, option ${option.id} has invalid or overlapping highlightSpans`);
            break;
          }
          previousEnd = end;
        }
      }
    }
  }

  if (mediaFiles) {
    for (const path of referenced) {
      if (!mediaFiles.get(path)?.byteLength) errors.push(`Missing or empty media: ${path}`);
    }
    for (const [path, bytes] of mediaFiles) {
      if (!bankMediaKind(path)) errors.push(`Invalid media entry: ${path}`);
      if (/^images\//iu.test(path) && bytes.byteLength > MAX_IMAGE_BYTES) errors.push(`Image exceeds 300 KB: ${path}`);
      stats.totalMediaBytes += bytes.byteLength;
    }
  }
  for (const path of mediaFiles?.keys() ?? referenced) {
    const kind = bankMediaKind(path);
    if (kind === "image") stats.imageCount++;
    if (kind === "audio") stats.audioCount++;
  }

  return { ok: errors.length === 0, errors, warnings, stats };
}
