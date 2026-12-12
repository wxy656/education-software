import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";

import type { AssessmentSet, BankData, NeutralAssessmentItem, Question, QuestionPresentationMode } from "@education-software/contracts";

import { compressWebp, isWebp, MAX_WEBP_BYTES, resolveFfmpegBinary } from "../atoms/media-ffmpeg.js";
import { packPracticeBankZip, verifyPracticeBankZip } from "../atoms/bank-packer.js";
import type { PracticeBankQuality } from "../engines/quality-gate.js";

const TV_COMPATIBLE_FORMS = new Set([
  "single_choice",
  "true_false",
  "audio_picture_match",
  "audio_scene_choice",
  "audio_to_image_choice",
]);

const LABELS = ["A", "B", "C", "D", "E", "F"] as const;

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
  const mediaPaths = new Map<string, string | undefined>();
  const pathsByContent = new Map<string, string>();
  let ffmpeg: string | undefined;
  const addMedia = (kind: "audio" | "images", relPath?: string): string | undefined => {
    if (!relPath) return;
    const normalized = relPath.replaceAll("\\", "/");
    const source = roots.filter(root => root !== undefined).map(root => resolve(root, normalized)).find(existsSync);
    if (!source) return;
    const key = `${kind}:${source}`;
    if (mediaPaths.has(key)) return mediaPaths.get(key);
    let bytes: Buffer = readFileSync(source);
    if (!bytes.length) {
      mediaPaths.set(key, undefined);
      return;
    }
    let ext = extname(source).toLowerCase();
    if (kind === "images") {
      if (!isWebp(bytes) || bytes.length > MAX_WEBP_BYTES) {
        ffmpeg ??= resolveFfmpegBinary();
        if (!ffmpeg) throw new Error("ffmpeg is required to convert practice bank images to WebP");
        bytes = compressWebp(ffmpeg, source);
      }
      ext = ".webp";
    }
    const stem = basename(source, extname(source)).replace(/[^a-zA-Z0-9_-]+/g, "_") || "media";
    const digest = createHash("sha256").update(bytes).digest("hex");
    const contentKey = `${kind}/${digest}${ext}`;
    const shared = pathsByContent.get(contentKey);
    if (shared) {
      mediaPaths.set(key, shared);
      return shared;
    }
    const zipPath = `${kind}/${stem}-${digest.slice(0, 16)}${ext}`;
    pathsByContent.set(contentKey, zipPath);
    mediaFiles.set(zipPath, bytes);
    mediaPaths.set(key, zipPath);
    return zipPath;
  };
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
      || correctIds.some(id => !rawOptions.some(option => option.optionId === id))
    ) {
      skippedItemIds.push(item.itemId);
      continue;
    }

    const slice = item.preparedMediaSlices?.[0];
    const questionAudioPath = addMedia("audio", item.audioRelPath ?? slice?.audioRelPath);
    const hasSceneOptions = ["audio_scene_choice", "audio_to_image_choice"].includes(item.interactionFormId)
      && rawOptions.some(option => option.imageRelPath);
    const options = rawOptions.map((opt, idx) => {
      const image = addMedia("images", opt.imageRelPath);
      const audio = addMedia("audio", opt.audioRelPath);
      return { id: opt.optionId, label: LABELS[idx], text: opt.text ?? opt.optionId,
        ...(image && { image }), ...(audio && { audio }) };
    });
    const allOptionsHaveImages = options.every(option => option.image);
    if (hasSceneOptions && (!questionAudioPath || rawOptions.some((option, index) => option.imageRelPath && !options[index].image))) {
      skippedItemIds.push(item.itemId);
      continue;
    }
    const stemImagePath = addMedia("images", item.imageRelPath ?? (hasSceneOptions ? undefined : slice?.keyframeRelPath));

    const presentationMode = resolvePresentationMode(
      item,
      Boolean(questionAudioPath),
      Boolean(stemImagePath),
      allOptionsHaveImages,
    );
    const stem = [item.passage?.trim(), item.prompt.trim()].filter(Boolean).join("\n\n");
    const quote = item.sourceAnchor.quote;

    questions.push({
      id: item.itemId,
      revision: 1,
      displayNumber: String(questions.length + 1),
      type: correctIds.length > 1 ? "multiple" : "single",
      stem,
      options,
      correctOptionIds: correctIds,
      ...(quote && (presentationMode === "audio_to_image_choice" || presentationMode === "scene_context_choice")
        && { explanation: quote }),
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

  const referenced = new Set(questions.flatMap(question => [question.stemImage, question.audio?.question,
    ...question.options.flatMap(option => [option.image, option.audio])]));
  for (const path of mediaFiles.keys()) if (!referenced.has(path)) mediaFiles.delete(path);
  const { zipBytes, qa } = packPracticeBankZip({ bankData, mediaFiles });
  const verified = verifyPracticeBankZip(zipBytes);
  if (!verified.ok) {
    throw new Error(`TV bank ZIP verification failed:\n${verified.errors.join("\n")}`);
  }
  return { bankData, mediaFiles, zipBytes, qa, skippedItemIds };
}
