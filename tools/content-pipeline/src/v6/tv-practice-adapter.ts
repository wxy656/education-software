import { existsSync, readFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";

import type { AssessmentSet, BankData, NeutralAssessmentItem, Question, QuestionPresentationMode } from "@education-software/contracts";

import { packPracticeBankZip, verifyPracticeBankZip } from "../atoms/bank-packer.js";
import type { PracticeBankQuality } from "../engines/quality-gate.js";

const TV_COMPATIBLE_FORMS = new Set([
  "single_choice",
  "true_false",
  "audio_picture_match",
  "audio_scene_choice",
]);

const LABELS = ["A", "B", "C", "D", "E", "F"] as const;
const MAX_WEBP_BYTES = 300 * 1024;

export interface AdaptTvBankOptions {
  assessmentSet: AssessmentSet;
  preparedMediaDir?: string;
  mediaRoot?: string;
  bankId: string;
  version: string;
  title?: string;
  curriculumId?: string;
  subjectId?: string;
  language?: string;
  maxOptions?: number;
}

export interface AdaptedTvBankResult {
  bankData: BankData;
  mediaFiles: Map<string, Uint8Array>;
  zipBytes: Uint8Array;
  qa: PracticeBankQuality;
  skippedItemIds: string[];
}

function readOptionalMedia(relPath: string | undefined, roots: readonly (string | undefined)[]): Uint8Array | undefined {
  if (!relPath) return undefined;
  for (const root of roots) {
    if (!root) continue;
    const candidate = resolve(root, relPath);
    if (existsSync(candidate)) return readFileSync(candidate);
  }
  return undefined;
}

function normalizeZipPath(kind: "audio" | "images", relPath: string, itemId: string, suffix = ""): string {
  const ext = extname(relPath).toLowerCase() || (kind === "audio" ? ".mp3" : ".webp");
  const cleanId = itemId.replace(/[^a-zA-Z0-9_-]+/g, "_");
  const base = basename(relPath, ext).replace(/[^a-zA-Z0-9_-]+/g, "_");
  return `${kind}/${cleanId}_${base}${suffix}${ext}`;
}

function resolvePresentationMode(
  item: NeutralAssessmentItem,
  hasAudio: boolean,
  hasStemImage: boolean,
  hasOptionImages: boolean,
): QuestionPresentationMode {
  if (hasAudio && hasOptionImages) return "audio_to_image_choice";
  if (item.interactionFormId === "audio_scene_choice" && (hasAudio || hasStemImage)) return "scene_context_choice";
  if (item.interactionFormId === "audio_picture_match" && hasAudio && hasStemImage) return "scene_context_choice";
  return "text_default";
}

/**
 * Thin Protocol C -> Living-room TV 12-key practice-app adapter.
 * Filters neutral AssessmentSet items to TV-compatible forms, reuses offline-prepared standard
 * media clips/keyframes (never re-cuts raw video), adds TV-only metadata, and packs a verified ZIP.
 */
export function adaptAssessmentSetToTvBank({
  assessmentSet,
  preparedMediaDir,
  mediaRoot,
  bankId,
  version,
  title,
  curriculumId,
  subjectId = "english",
  language = "en-GB",
  maxOptions = 6,
}: AdaptTvBankOptions): AdaptedTvBankResult {
  const roots = [preparedMediaDir, preparedMediaDir ? join(preparedMediaDir, "prep-media") : undefined, mediaRoot];
  const mediaFiles = new Map<string, Uint8Array>();
  const questions: Question[] = [];
  const skippedItemIds: string[] = [];

  for (const item of assessmentSet.items) {
    const rawOptions = item.options ?? [];
    const correctIds = item.correctOptionIds ?? [];
    if (
      item.conflictFlag
      || !TV_COMPATIBLE_FORMS.has(item.interactionFormId)
      || rawOptions.length < 2
      || rawOptions.length > Math.min(maxOptions, LABELS.length)
      || !correctIds.length
    ) {
      skippedItemIds.push(item.itemId);
      continue;
    }

    const slice = item.preparedMediaSlices?.[0];
    const audioSource = item.audioRelPath ?? slice?.audioRelPath;
    const stemImageSource = item.imageRelPath ?? slice?.keyframeRelPath;

    let questionAudioPath: string | undefined;
    const audioBytes = readOptionalMedia(audioSource, roots);
    if (audioBytes?.byteLength && audioSource) {
      questionAudioPath = normalizeZipPath("audio", audioSource, item.itemId);
      mediaFiles.set(questionAudioPath, audioBytes);
    }

    let stemImagePath: string | undefined;
    const stemImageBytes = readOptionalMedia(stemImageSource, roots);
    if (stemImageBytes?.byteLength && stemImageBytes.byteLength <= MAX_WEBP_BYTES && stemImageSource) {
      stemImagePath = normalizeZipPath("images", stemImageSource, item.itemId);
      mediaFiles.set(stemImagePath, stemImageBytes);
    }

    let allOptionsHaveImages = true;
    const options = rawOptions.map((opt, idx) => {
      let optImagePath: string | undefined;
      const optImgBytes = readOptionalMedia(opt.imageRelPath, roots);
      if (optImgBytes?.byteLength && optImgBytes.byteLength <= MAX_WEBP_BYTES && opt.imageRelPath) {
        optImagePath = normalizeZipPath("images", opt.imageRelPath, item.itemId, `_opt${idx}`);
        mediaFiles.set(optImagePath, optImgBytes);
      } else {
        allOptionsHaveImages = false;
      }

      let optAudioPath: string | undefined;
      const optAudioBytes = readOptionalMedia(opt.audioRelPath, roots);
      if (optAudioBytes?.byteLength && opt.audioRelPath) {
        optAudioPath = normalizeZipPath("audio", opt.audioRelPath, item.itemId, `_opt${idx}`);
        mediaFiles.set(optAudioPath, optAudioBytes);
      }

      return {
        id: opt.optionId,
        label: LABELS[idx],
        text: opt.text ?? opt.optionId,
        ...(optImagePath && { image: optImagePath }),
        ...(optAudioPath && { audio: optAudioPath }),
      };
    });

    const optionIds = new Set(options.map(opt => opt.id));
    if (correctIds.some(id => !optionIds.has(id))) {
      skippedItemIds.push(item.itemId);
      continue;
    }

    const presentationMode = resolvePresentationMode(
      item,
      Boolean(questionAudioPath),
      Boolean(stemImagePath),
      allOptionsHaveImages && options.length > 0,
    );
    const stem = [item.passage?.trim(), item.prompt.trim()].filter(Boolean).join("\n\n");

    questions.push({
      id: item.itemId,
      revision: 1,
      displayNumber: String(questions.length + 1),
      type: correctIds.length > 1 ? "multiple" : "single",
      stem,
      options,
      correctOptionIds: correctIds,
      ...(questionAudioPath && { audio: { question: questionAudioPath }, autoPlayCount: 2 }),
      ...(stemImagePath && { stemImage: stemImagePath }),
      presentationMode,
      readOptionsOnFocus: subjectId === "english",
      audioLocale: language,
      canonicalUnitKeys: [...item.conceptIds],
      conceptIds: [...item.conceptIds],
      atomId: item.atomId,
      ...(item.trapIds?.length && { trapIds: [...item.trapIds] }),
      skillDimension: item.skillDimension,
      skillTags: [item.skillDimension],
      sourceAnchor: item.sourceAnchor,
      assessmentWeight: item.assessmentWeight ?? "daily_practice",
    });
  }

  if (!questions.length) {
    throw new Error("No living-room TV compatible questions found in AssessmentSet");
  }

  const bankData: BankData = {
    bankId,
    version,
    title: title ?? `${bankId} (${version})`,
    questions,
    meta: {
      subjectId,
      ...(curriculumId && { curriculumId }),
      language,
      recommendedSessionSize: Math.min(12, questions.length),
    },
  };

  const { zipBytes, qa } = packPracticeBankZip({ bankData, mediaFiles });
  const verified = verifyPracticeBankZip(zipBytes);
  if (!verified.ok) {
    throw new Error(`TV bank ZIP verification failed:\n${verified.errors.join("\n")}`);
  }
  return { bankData, mediaFiles, zipBytes, qa, skippedItemIds };
}
