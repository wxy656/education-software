import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";

import type { AssessmentSet, BankData, NeutralAssessmentItem, Question, QuestionPresentationMode } from "@education-software/contracts";

export const CHOICE_INTERACTION_FORMS = new Set([
  "single_choice",
  "true_false",
  "audio_picture_match",
  "audio_scene_choice",
  "audio_to_image_choice",
]);

export function isChoiceInteractionForm(formId?: string): boolean {
  return formId !== undefined && CHOICE_INTERACTION_FORMS.has(formId);
}

const LABELS = ["A", "B", "C", "D", "E", "F"] as const;

export interface AdaptTvBankOptions {
  assessmentSet: AssessmentSet;
  preparedMediaDir?: string;
  mediaRoot?: string;
  bankId: string;
  version: string;
  title?: string;
  curriculumId?: string;
  planId?: string;
  subjectId?: string;
  language?: string;
  maxOptions?: number;
  transformImage?: (sourcePath: string, bytes: Buffer) => { bytes: Uint8Array; ext: string };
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

export function buildTvBankFromAssessmentSet({
  assessmentSet,
  preparedMediaDir,
  mediaRoot,
  bankId,
  version,
  title,
  curriculumId,
  planId,
  subjectId = "english",
  language = "en-GB",
  maxOptions = 6,
  transformImage,
}: AdaptTvBankOptions) {
  const roots = [preparedMediaDir, preparedMediaDir ? join(preparedMediaDir, "prep-media") : undefined, mediaRoot];
  const mediaFiles = new Map<string, Uint8Array>();
  const mediaPaths = new Map<string, string | undefined>();
  const pathsByContent = new Map<string, string>();
  const addMedia = (kind: "audio" | "images", relPath?: string): string | undefined => {
    if (!relPath) return;
    const normalized = relPath.replaceAll("\\", "/");
    if (normalized.startsWith("/") || normalized.split("/").includes("..")) return;
    const candidates = roots.filter(root => root !== undefined).map(root => resolve(root, normalized));
    if (preparedMediaDir && basename(preparedMediaDir) === "prepared-media" && normalized.startsWith("prepared-media/")) {
      candidates.unshift(join(preparedMediaDir, normalized.slice("prepared-media/".length)));
    }
    const source = candidates.find(existsSync);
    if (!source) return;
    const key = `${kind}:${source}`;
    if (mediaPaths.has(key)) return mediaPaths.get(key);
    const raw = readFileSync(source);
    if (!raw.length) {
      mediaPaths.set(key, undefined);
      return;
    }
    const { bytes, ext } = kind === "images" && transformImage
      ? transformImage(source, raw) : { bytes: raw, ext: extname(source).toLowerCase() };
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
      || !isChoiceInteractionForm(item.interactionFormId)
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
      ...(item.taskTier && { taskTier: item.taskTier }),
      interactionFormId: item.interactionFormId,
      ...(item.verificationAspect && { verificationAspect: item.verificationAspect }),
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
    mediaFiles.clear();
    return { bankData: undefined, mediaFiles, skippedItemIds };
  }

  const bankData: BankData = {
    bankId,
    version,
    title: title ?? `${bankId} (${version})`,
    questions,
    meta: {
      subjectId,
      ...(curriculumId && { curriculumId }),
      ...(planId && { planId }),
      language,
      recommendedSessionSize: Math.min(12, questions.length),
    },
  };

  const referenced = new Set(questions.flatMap(question => [question.stemImage, question.audio?.question,
    ...question.options.flatMap(option => [option.image, option.audio])]));
  for (const path of mediaFiles.keys()) if (!referenced.has(path)) mediaFiles.delete(path);
  return { bankData, mediaFiles, skippedItemIds };
}
