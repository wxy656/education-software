import { createHash } from "node:crypto";

import type { BankData, CanonicalKnowledgeUnit, HighlightSpan, Question, QuestionOption, SourceAnchor, WeeklyPlan } from "@education-software/contracts";

export interface ScreenCandidateItem {
  id: string;
  promptText: string;
  options: Omit<QuestionOption, "label">[];
  correctOptionIds: string[];
  canonicalUnitKeys: string[];
  cardId?: string;
  unitId?: string;
  explanation?: string;
  presentationMode?: Question["presentationMode"];
  audioLocale?: string;
  autoPlayCount?: number;
  readOptionsOnFocus?: boolean;
  skillTags?: string[];
  trapIds?: string[];
  assessmentWeight?: Question["assessmentWeight"];
  sourceAnchor?: SourceAnchor;
}

export interface AudioSceneClipCandidate {
  clipId: string;
  episodeOrCardId: string;
  targetUnitKeys: string[];
  recommendedMode: "audio_to_image_choice" | "scene_context_choice";
  verbatimQuote: string;
  comprehensionFocus?: string;
  startMs: number;
  endMs: number;
  sourceRelPath?: string;
  sourceAnchor: SourceAnchor;
}

export interface PaperTaskItem {
  id: string;
  unitId?: string;
  cardId?: string;
  interactionType: string;
  promptText: string;
  canonicalUnitKeys: string[];
  sourceAnchor?: SourceAnchor;
}

export type MediaExtractionTask =
  | { kind: "audio_clip"; outputRelPath: string; startMs: number; endMs: number; sourceRelPath?: string }
  | { kind: "image_frame"; outputRelPath: string; timestampMs: number; cropBottomRatio: number; sourceRelPath?: string }
  | { kind: "tts"; outputRelPath: string; text: string; audioLocale?: string };

export interface GenerateExercisesInput {
  bankId: string;
  version: string;
  title: string;
  meta: NonNullable<BankData["meta"]>;
  plan: WeeklyPlan;
  knowledgeUnits: readonly CanonicalKnowledgeUnit[];
  screenItems: readonly ScreenCandidateItem[];
  audioSceneClips?: readonly AudioSceneClipCandidate[];
  paperAndOralItems?: readonly PaperTaskItem[];
  maxQuestions?: number;
  maxClipQuestions?: number;
  maxPhonicsQuestions?: number;
  audioLocale?: string;
}

export interface GenerateExercisesResult {
  bankData: BankData;
  mediaTasks: MediaExtractionTask[];
  paperAndOralTasks: PaperTaskItem[];
}

type QuestionDraft = Omit<Question, "displayNumber" | "revision" | "type">;
type GeneratedItem = { question: QuestionDraft; mediaTasks: MediaExtractionTask[] };

const optionLabel = (index: number) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[index] ?? String(index + 1);
const cleanQuote = (text: string) => text.replace(/\s+/gu, " ").trim();
const textKey = (text: string) => cleanQuote(text).toLowerCase();
const audioPath = (clip: AudioSceneClipCandidate) => `audio/${clip.clipId}.mp3`;
const imagePath = (clip: AudioSceneClipCandidate) => `images/${clip.clipId}.webp`;
const midpoint = ({ startMs, endMs }: AudioSceneClipCandidate) => (startMs + endMs) / 2;

function arrangeChoices<T>(correct: T, distractors: T[], index: number): T[] {
  const choices = distractors.slice(0, 3);
  choices.splice(index % (choices.length + 1), 0, correct);
  return choices;
}

function graphemeSpans(word: string, pattern: string): HighlightSpan[] | undefined {
  const [first, second] = pattern.split(/[_-]/u);
  const match = new RegExp(second ? `(${first})[^\\s](${second})` : first, "diu").exec(word);
  return match?.indices?.slice(second ? 1 : 0).map(([start, end]) => ({ start, end }));
}

function phonicsItems(
  units: readonly CanonicalKnowledgeUnit[], limit: number, audioLocale?: string,
): GeneratedItem[] {
  const examplesByUnit = units.map(({ canonicalExamples }) =>
    canonicalExamples?.flatMap((example) => example.match(/[\p{L}\p{M}]+/gu) ?? []) ?? []);
  const items: GeneratedItem[] = [];
  for (const [index, unit] of units.entries()) {
    if (items.length >= limit) break;
    const explicit = unit.unitType === "phonics";
    const pattern = unit.displayText.trim().split(/\s|→/u, 1)[0];
    if (!explicit && !unit.expectedSkills.includes("decoding")) continue;
    if (!(explicit ? /^[\p{L}\p{M}]{1,5}(?:[_-][\p{L}\p{M}])?$/u : /^[\p{L}\p{M}]{1,3}$/u).test(pattern)) continue;
    if (!explicit && pattern !== unit.displayText.trim()) continue;

    const words = examplesByUnit[index];
    const correct = words.find((word) => graphemeSpans(word, pattern) &&
      (explicit || word.toLowerCase() !== pattern.toLowerCase()));
    if (!correct) continue;
    const seen = new Set([textKey(correct)]);
    const distractors = [...words, ...examplesByUnit.flat()].filter((word) => {
      const key = textKey(word);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((a, b) => Number(Boolean(graphemeSpans(b, pattern))) - Number(Boolean(graphemeSpans(a, pattern))));
    if (!distractors.length) continue;

    const options = arrangeChoices(correct, distractors, items.length).map((word, optionIndex): QuestionOption => ({
      id: optionLabel(optionIndex), label: optionLabel(optionIndex), text: word,
      highlightSpans: graphemeSpans(word, pattern),
    }));
    const outputRelPath = `audio/phonics-${createHash("sha256").update(unit.unitKey).digest("hex").slice(0, 16)}.mp3`;
    items.push({
      question: {
        id: `phonics:${unit.unitKey}`, stem: "听音，选出对应的单词。", options,
        correctOptionIds: [options.find(({ text }) => text === correct)!.id],
        presentationMode: "phonics_listening_choice", readOptionsOnFocus: false,
        audio: { question: outputRelPath }, audioLocale, canonicalUnitKeys: [unit.unitKey],
        skillTags: ["decoding"], sourceAnchor: unit.sourceAnchors?.[0], assessmentWeight: "daily_practice",
      },
      mediaTasks: [{ kind: "tts", outputRelPath, text: correct, audioLocale }],
    });
  }
  return items;
}

function sceneItems(
  clips: readonly AudioSceneClipCandidate[], units: readonly CanonicalKnowledgeUnit[], limit: number, audioLocale?: string,
): GeneratedItem[] {
  // A frame can only appear once in the same picture-choice question.
  const frameKey = (clip: AudioSceneClipCandidate) =>
    `${clip.sourceRelPath ?? clip.episodeOrCardId}:${midpoint(clip)}`;
  const frames = [...new Map(clips.map((clip) => [frameKey(clip), clip])).values()];
  const items: GeneratedItem[] = [];
  for (const clip of clips) {
    if (items.length >= limit) break;
    const pictureChoice = clip.recommendedMode === "audio_to_image_choice";
    const outputRelPath = audioPath(clip);
    const mediaTasks: MediaExtractionTask[] = [
      { kind: "audio_clip", outputRelPath, startMs: clip.startMs, endMs: clip.endMs, sourceRelPath: clip.sourceRelPath },
    ];
    function addFrame(frame: AudioSceneClipCandidate): string {
      const path = imagePath(frame);
      mediaTasks.push({
        kind: "image_frame", outputRelPath: path, timestampMs: midpoint(frame),
        sourceRelPath: frame.sourceRelPath, cropBottomRatio: 0.14,
      });
      return path;
    }

    let options: QuestionOption[];
    let correctIndex: number;
    let stemImage: string | undefined;
    if (pictureChoice) {
      if (frames.length < 3) continue;
      const distractors = frames.filter((frame) => frameKey(frame) !== frameKey(clip))
        .sort((a, b) => Number(a.episodeOrCardId === clip.episodeOrCardId) - Number(b.episodeOrCardId === clip.episodeOrCardId));
      const choices = arrangeChoices(clip, distractors, items.length);
      correctIndex = choices.indexOf(clip);
      options = choices.map((frame, index) => ({
        id: optionLabel(index), label: optionLabel(index), text: `画面 ${index + 1}`, image: addFrame(frame),
      }));
    } else {
      const correct = cleanQuote(clip.verbatimQuote);
      const relevantUnits = units.filter(({ unitKey }) => clip.targetUnitKeys.includes(unitKey));
      const seen = new Set(["", textKey(correct)]);
      const distractors = [
        ...clips.filter((other) => other !== clip).map(({ verbatimQuote }) => verbatimQuote),
        ...relevantUnits.flatMap(({ canonicalExamples }) => canonicalExamples ?? []),
      ].map(cleanQuote).filter((quote) => {
        const key = textKey(quote);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (!correct || !distractors.length) continue;
      const choices = arrangeChoices(correct, distractors, items.length);
      correctIndex = choices.indexOf(correct);
      options = choices.map((text, index) => ({ id: optionLabel(index), label: optionLabel(index), text }));
      stemImage = addFrame(clip);
    }
    items.push({
      question: {
        id: `clip:${clip.clipId}`, stem: pictureChoice ? "听音，选出对应的画面。" : "听音，选出听到的话。",
        options, correctOptionIds: [options[correctIndex].id], stemImage,
        presentationMode: clip.recommendedMode, audio: { question: outputRelPath }, autoPlayCount: 2, audioLocale,
        canonicalUnitKeys: clip.targetUnitKeys, skillTags: ["listening_comprehension"],
        ...(clip.comprehensionFocus ? { explanation: clip.comprehensionFocus } : {}),
        assessmentWeight: "daily_practice", sourceAnchor: clip.sourceAnchor,
      },
      mediaTasks,
    });
  }
  return items;
}

export function generatePlannedExercises({
  bankId, version, title, meta, plan, knowledgeUnits, screenItems, audioSceneClips = [],
  paperAndOralItems = [], maxQuestions = 20, maxClipQuestions = 6, maxPhonicsQuestions = 3, audioLocale,
}: GenerateExercisesInput): GenerateExercisesResult {
  const { tier1FocusKeys, tier2FreshKeys, rollingReviewKeys, referenceTrapIds } = plan.activeKnowledgeWindow;
  const priorityKeys = new Set([...tier1FocusKeys, ...rollingReviewKeys]);
  const activeKeys = new Set([...priorityKeys, ...tier2FreshKeys]);
  const activeUnits = knowledgeUnits.filter(({ unitKey }) => activeKeys.has(unitKey));
  const scheduledCards = new Set(plan.scheduledItems.map(({ cardId }) => cardId));
  const scheduledUnits = new Set([...scheduledCards, ...activeUnits.map(({ unitId }) => unitId)]);
  const traps = new Set(referenceTrapIds);
  const priority = (item: ScreenCandidateItem) =>
    item.canonicalUnitKeys.some((key) => priorityKeys.has(key)) || item.trapIds?.some((id) => traps.has(id));
  const inScope = ({ canonicalUnitKeys, unitId, cardId }: ScreenCandidateItem | PaperTaskItem) =>
    canonicalUnitKeys.some((key) => activeKeys.has(key)) ||
    (unitId !== undefined && scheduledUnits.has(unitId)) || (cardId !== undefined && scheduledCards.has(cardId));
  const screen = screenItems.filter((item) => priority(item) || inScope(item) ||
    (!item.cardId && !item.unitId && !item.canonicalUnitKeys.length));
  const objective = screen.filter(({ assessmentWeight }) => assessmentWeight !== "reading_quiz")
    .sort((a, b) => Number(Boolean(priority(b))) - Number(Boolean(priority(a))));
  const reading = screen.filter(({ assessmentWeight }) => assessmentWeight === "reading_quiz");
  const clips = audioSceneClips.filter(({ targetUnitKeys, episodeOrCardId }) =>
    scheduledCards.has(episodeOrCardId) || targetUnitKeys.some((key) => activeKeys.has(key)));

  // Reserve room for each available format before filling the remaining objective slots.
  const secondarySlots = Math.max(0, maxQuestions - Number(objective.length > 0));
  const phonics = phonicsItems(activeUnits, Math.min(maxPhonicsQuestions, secondarySlots), audioLocale);
  const scenes = sceneItems(clips, knowledgeUnits, Math.min(maxClipQuestions, secondarySlots - phonics.length), audioLocale);
  const readingSlots = Math.min(3, reading.length, secondarySlots - phonics.length - scenes.length);
  const objectiveCount = maxQuestions - phonics.length - scenes.length - readingSlots;
  const toQuestion = ({
    id, promptText, options, correctOptionIds, canonicalUnitKeys, explanation, presentationMode = "text_default",
    readOptionsOnFocus, autoPlayCount, audioLocale: itemLocale, skillTags, sourceAnchor, assessmentWeight,
  }: ScreenCandidateItem): QuestionDraft => ({
    id, stem: promptText.trim(), options: options.map((option, index) => ({ ...option, label: optionLabel(index) })),
    correctOptionIds, canonicalUnitKeys, explanation, presentationMode, readOptionsOnFocus, autoPlayCount,
    audioLocale: itemLocale ?? audioLocale, skillTags, sourceAnchor, assessmentWeight,
  });
  const selectedObjective = objective.slice(0, Math.max(0, objectiveCount));
  const questions = [
    ...selectedObjective.map(toQuestion),
    ...phonics.map(({ question }) => question),
    ...scenes.map(({ question }) => question),
    ...reading.slice(0, Math.max(0, maxQuestions - selectedObjective.length - phonics.length - scenes.length)).map(toQuestion),
  ].map((question, index): Question => ({
    ...question, revision: 1, displayNumber: String(index + 1),
    type: question.correctOptionIds.length > 1 ? "multiple" : "single",
  }));
  const mediaTasks = new Map([...phonics, ...scenes].flatMap((item) => item.mediaTasks)
    .map((task) => [task.outputRelPath, task]));
  return {
    bankData: { bankId, version, title, meta, questions },
    mediaTasks: [...mediaTasks.values()],
    paperAndOralTasks: paperAndOralItems.filter(inScope),
  };
}
