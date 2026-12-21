import { validateContract, type BankData } from "@education-software/contracts";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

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

const MAX_IMAGE_BYTES = 300 * 1024;

function bankMediaKind(path: string): "image" | "audio" | undefined {
  if (path.includes("..") || path.split("/").includes(".")) return undefined;
  if (/^images\/(?:[a-z0-9._-]+\/)*[a-z0-9._-]+\.(?:webp|png|jpe?g)$/iu.test(path)) return "image";
  if (/^audio\/(?:[a-z0-9._-]+\/)*[a-z0-9._-]+\.(?:mp3|wav|m4a|ogg)$/iu.test(path)) return "audio";
  return undefined;
}

function evaluatePracticeBankQuality(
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

export interface PracticeBankManifest {
  formatVersion: 1;
  bankId: string;
  version: string;
  name: string;
  description?: string;
  questionCount: number;
  resources?: string[];
}

export const bankIdPattern = /^[a-z0-9][a-z0-9-]*$/u;
export const bankVersionPattern = /^[A-Za-z0-9._-]+$/u;

export function packPracticeBankZip({
  bankData, mediaFiles, description = "",
}: {
  bankData: BankData;
  mediaFiles: ReadonlyMap<string, Uint8Array>;
  description?: string;
}): { zipBytes: Uint8Array; qa: PracticeBankQuality } {
  const qa = evaluatePracticeBankQuality(bankData, mediaFiles);
  if (!qa.ok) throw new Error(`Practice bank failed QA:\n${qa.errors.join("\n")}`);
  const { bankId, version } = bankData;
  if (!bankIdPattern.test(bankId) || !bankVersionPattern.test(version)) throw new Error("Invalid bank ID or version");

  const mediaPaths = [...mediaFiles.keys()].sort();
  const manifest: PracticeBankManifest = {
    formatVersion: 1, bankId, version, name: bankData.title?.trim() || bankId, description,
    questionCount: bankData.questions.length, resources: ["questions.json", ...mediaPaths],
  };
  const entries = Object.fromEntries([
    ["bank-manifest.json", strToU8(JSON.stringify(manifest))],
    ["questions.json", strToU8(JSON.stringify(bankData))],
    ...mediaPaths.map((path) => [path, mediaFiles.get(path)!] as const),
  ]);
  return { zipBytes: zipSync(entries, { mtime: new Date(1980, 0, 1) }), qa };
}

function isManifest(value: unknown): value is PracticeBankManifest {
  if (!value || typeof value !== "object") return false;
  const manifest = value as Partial<PracticeBankManifest>;
  return manifest.formatVersion === 1 &&
    typeof manifest.bankId === "string" && bankIdPattern.test(manifest.bankId) &&
    typeof manifest.version === "string" && bankVersionPattern.test(manifest.version) &&
    typeof manifest.name === "string" &&
    (manifest.description === undefined || typeof manifest.description === "string") &&
    typeof manifest.questionCount === "number" && Number.isInteger(manifest.questionCount) && manifest.questionCount > 0 &&
    (manifest.resources === undefined || Array.isArray(manifest.resources));
}

export function verifyPracticeBankZip(zipBytes: Uint8Array): {
  ok: boolean;
  manifest: PracticeBankManifest | null;
  bankData: BankData | null;
  qa: PracticeBankQuality | null;
  errors: string[];
} {
  const errors: string[] = [];
  let manifest: PracticeBankManifest | null = null;
  let bankData: BankData | null = null;
  let qa: PracticeBankQuality | null = null;
  try {
    const seen = new Set<string>();
    const files = unzipSync(zipBytes, { filter: ({ name }) => {
      if (name !== "bank-manifest.json" && name !== "questions.json" && !bankMediaKind(name)) {
        errors.push(`Disallowed ZIP entry: ${name}`);
        return false;
      }
      if (seen.has(name)) {
        errors.push(`Duplicate ZIP entry: ${name}`);
        return false;
      }
      seen.add(name);
      return true;
    } });
    const { "bank-manifest.json": manifestBytes, "questions.json": questionBytes, ...media } = files;
    if (manifestBytes && questionBytes) {
      const rawManifest: unknown = JSON.parse(strFromU8(manifestBytes));
      if (isManifest(rawManifest)) manifest = rawManifest;
      else errors.push("Invalid bank-manifest.json");

      bankData = JSON.parse(strFromU8(questionBytes)) as BankData;
      const mediaFiles = new Map(Object.entries(media));
      qa = evaluatePracticeBankQuality(bankData, mediaFiles);
      errors.push(...qa.errors);
      if (manifest && (manifest.bankId !== bankData?.bankId || manifest.version !== bankData?.version ||
          manifest.questionCount !== bankData?.questions?.length)) {
        errors.push("Manifest bank ID, version, or question count does not match questions.json");
      }
      if (manifest?.resources) {
        const resources = new Set(manifest.resources);
        if (resources.size !== manifest.resources.length || resources.size !== mediaFiles.size + 1 ||
            !resources.has("questions.json") || [...mediaFiles.keys()].some((path) => !resources.has(path))) {
          errors.push("Manifest resources do not match ZIP entries");
        }
      }
    } else {
      errors.push("ZIP must contain bank-manifest.json and questions.json");
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return { ok: errors.length === 0, manifest, bankData, qa, errors };
}
