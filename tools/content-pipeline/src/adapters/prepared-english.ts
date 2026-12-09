import { readFileSync } from "node:fs";
import { join } from "node:path";

import type {
  CanonicalKnowledgeUnit, KnownTrap, MaterialCard, ResourceAsset, SourceAnchor, WeeklyPlan,
} from "@education-software/contracts";

import { checkContract } from "../contract.js";
import type { SchedulableMaterialCard } from "../engines/curriculum-scheduler.js";
import type { AudioSceneClipCandidate, PaperTaskItem, ScreenCandidateItem } from "../engines/exercise-generator.js";
import { profileMaterial } from "../engines/material-profiler.js";
import { countMatches, matchingTokens, textTokens } from "../text-matching.js";

const curriculumId = "power_up_l1";
const extracted = "ai_extracted";

type NullableFields<T> = { [K in keyof T]: T[K] | null };
type PreparedAnchor = NullableFields<SourceAnchor>;
type AssetLink = Pick<SourceAnchor, "assetId" | "localRelPath">;
type Hit = { unitKey: string; anchor: SourceAnchor };
type Chunk = { unitKey: string; displayText: string; sourceAnchor: PreparedAnchor };

interface CuratedItem {
  itemRef: string;
  unitId: string;
  testId?: string;
  documentId?: string;
  sectionNo: string | number;
  itemId?: string;
  itemNo?: string;
  linkedUnitKeys: string[];
  linkedTrapIds: string[];
  originalInteractionType: string;
  sourceAnchor: PreparedAnchor;
  promptText?: string;
  options?: (string | { id: string; text: string; key?: string })[];
  answerKey?: unknown;
  passageOrStimulus?: unknown;
  requiresSectionPassage?: boolean;
  verificationGuidanceZh?: string;
}

type PreparedCuratedItem = Omit<CuratedItem, "sourceAnchor"> & { sourceAnchor: SourceAnchor };
interface CuratedPool<Item = PreparedCuratedItem> {
  readyForTvPractice: Item[];
  recommendedControlledAdaptations: Item[];
  paperAndOralChecklist: Item[];
}

interface PreparedTrap {
  trapId: string;
  linkedUnitKeys: string[];
  descriptionZh: string;
  exampleWrong: string;
  exampleRight: string;
  remediationGuidanceZh: string;
}
interface PreparedUnit {
  unitId: string;
  unitTitle: string;
  tier1KnowledgeUnits: (Omit<CanonicalKnowledgeUnit, "knownTraps" | "sourceAnchors"> & {
    meaningZh: string;
    sourceAnchors: PreparedAnchor[];
  })[];
  knownTraps: PreparedTrap[];
  curatedQuestionPool: CuratedPool<CuratedItem>;
}
interface BridgeLesson {
  ajVideos: (AssetLink & { role: string; title?: string })[];
  studentBookPages: { printed: number[]; pdf: number[] };
  curatedItemRefs: string[];
}
interface Pedagogy {
  units: PreparedUnit[];
  ajAndTextbookBridge: { books: { studentBook: AssetLink } } & Record<string, BridgeLesson[]>;
}
interface PreparedTest {
  testId: string;
  sections: { sectionNo: string; passageOrStimulus: string | null }[];
}

interface AudioClip {
  clipId: string;
  episodeId: string;
  targetUnitId?: string;
  targetUnitKeys: string[];
  recommendedQuestionMode: string;
  cueRange: [number, number];
  startMs: number;
  endMs: number;
  durationMs: number;
  verbatimQuote: string;
  listeningComprehensionFocusZh: string;
  distractorDesignIdeaZh: string;
  audioSyncCaveat?: string;
  audioSyncStatus?: string;
  sourceAnchor: SourceAnchor;
}

interface Episode {
  episodeId: string;
  title: string;
  videoAssetId: string;
  topicTags: string[];
  difficultyBand: string;
  extractedTier2Chunks: Chunk[];
}
type TimedQuote = Pick<SourceAnchor, "startMs" | "endMs" | "quote">;
interface SeasonOne {
  selectionMetadata: { backboneTargetLabelsByKey: Record<string, string> };
  allEpisodeProfiles: (Episode & {
    srtAssetId: string;
    u7Alignment: { genuineContextHits: (TimedQuote & { target: string })[] };
    u8Alignment: { genuineContextHits: (TimedQuote & { target: string })[] };
  })[];
  goldenAudioClips: AudioClip[];
}
interface SeasonTwo {
  allEpisodeProfiles: (Episode & {
    durationMs: number;
    transcriptSceneTitle?: string;
    unitAlignments: { unitId: string; genuineContextHits: (TimedQuote & { targetUnitKey: string })[] }[];
  })[];
  goldenAudioClips: AudioClip[];
}

interface ReadingQuiz {
  bookId: string;
  title: string;
  assetId: string;
  sourceAnchor: SourceAnchor;
  objectiveQuestions: {
    itemNo: number; stem: string; options: { id: string; text: string }[];
    correctOptionId: string; skillTag: string; sourceAnchor: SourceAnchor;
  }[];
  extendedResponse: {
    prompt: string; referenceAnswer: string; skillTag: string | null; sourceAnchor: SourceAnchor;
  };
  trustStatus: ResourceAsset["trustStatus"];
}
interface RazSelection {
  allBookProfiles: {
    bookId: string; title: string; assetId: string; topicTags: string[];
    lessonPlanSourceAnchor: SourceAnchor; matchedBackboneTargets: string[]; curatedTier2Units: Chunk[];
    rationaleZh: string;
  }[];
}
interface FlyGuySelection {
  allMainSeriesBooks: {
    bookId: string; title: string; pdfAssetId: string; totalStoryWordCount: number;
    readingDifficultyBand: string; themes: string[]; extractedTier2Chunks: Chunk[];
    genuinePowerUpCrossLinks: {
      targetUnitId: string; targetTermOrGrammar: string; pdfPage: number; verbatimQuote: string;
    }[];
  }[];
  readingSequencePlan: { recommendedBookOrder: string[] };
}

export interface PreparedEnglishMaterialCard extends SchedulableMaterialCard {
  unitId?: string;
  sourceAnchor?: SourceAnchor;
  curatedItemRefs?: string[];
  transcriptSceneTitle?: string;
  goldenAudioClips?: (AudioClip & { canonicalUnitKeys: string[] })[];
  quiz?: ReadingQuiz;
}

export interface PreparedEnglishData {
  resourceAssets: ResourceAsset[];
  backboneUnits: CanonicalKnowledgeUnit[];
  materialCards: PreparedEnglishMaterialCard[];
  curatedQuestionPools: (CuratedPool & { unitId: string })[];
}

function withoutNulls<T>(value: NullableFields<T>): T {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== null)) as T;
}

function normalizeLabel(value: string): string {
  return textTokens(value).join(" ");
}

// The S1 and chapter-book selections use guide labels rather than canonical keys.
const presentContinuous = "en.grammar.present_continuous_statement";
const canPermission = "en.grammar.can_permission";
const canAbility = "en.grammar.can_ability";
const legacyTargets: Record<string, string> = {
  "can for permission": canPermission,
  "can for ability": canAbility,
  "present continuous": presentContinuous,
  "a good friend": "en.chunk.help_your_friends",
  "lets play tennis": "en.chunk.play_tennis",
  "would you like to ride a bike": "en.chunk.ride_a_bike",
  "catching": "en.vocab.u7.catch",
  "throwing": "en.vocab.u7.throw",
  "running": "en.vocab.u7.run",
  "run fast": "en.vocab.u7.run",
  "kicking": "en.chunk.kick_a_ball",
  "in the mirror": "en.vocab.u8.mirror",
  "in the bedroom": "en.vocab.u8.bedroom",
  "in the living room": "en.vocab.u8.living_room",
  "the clock on the wall": "en.chunk.on_the_wall",
  "hit the clock": "en.vocab.u8.clock",
  "next to the door": "en.vocab.u8.next_to",
};

const razConceptTargets: Record<string, string> = {
  u7_present_continuous: presentContinuous,
  u7_good_friend: "en.chunk.help_your_friends",
  u7_body_care: "en.chunk.look_after_your_body",
  u7_play_permission: canPermission,
  u8_homes_types: "en.chunk.live_in",
  u8_ability: canAbility,
};

function matchedRefs(hits: readonly Hit[]): MaterialCard["matchedUnitRefs"] {
  const groups = new Map<string, SourceAnchor[]>();
  for (const { unitKey, anchor } of hits) {
    const anchors = groups.get(unitKey) ?? [];
    anchors.push(anchor);
    groups.set(unitKey, anchors);
  }
  return [...groups].map(([unitKey, sampleAnchors]) => ({ unitKey, hitCount: sampleAnchors.length, sampleAnchors }));
}

function preparedCard(
  card: Omit<MaterialCard, "matchedUnitRefs" | "extractedTier2Units">,
  hits: Hit[],
  chunks: Chunk[] = [],
): MaterialCard {
  return profileMaterial({
    ...card, segments: [], backboneUnits: [], preMatchedRefs: matchedRefs(hits),
    tier2Candidates: chunks.map(({ unitKey, displayText, sourceAnchor }) => ({
      unitKey, displayText, anchor: withoutNulls<SourceAnchor>(sourceAnchor),
    })),
  });
}

export function loadPreparedEnglish({
  preparedDir, unitIds, validate = true,
}: {
  preparedDir: string; unitIds?: readonly string[]; validate?: boolean;
}): PreparedEnglishData {
  function read<T>(path: string): T {
    return JSON.parse(readFileSync(join(preparedDir, path), "utf8")) as T;
  }
  function selection<T>(name: string): T {
    return read<T>(`06-selection-and-extraction/${name}.json`);
  }
  const inventory = read<{ assets: NullableFields<ResourceAsset>[] }>("01-inventory/resource-assets.json");
  const resourceAssets = inventory.assets.map((asset) => ({ ...withoutNulls<ResourceAsset>(asset), sha256: asset.sha256 }));
  const assets = new Map(resourceAssets.map((asset) => [asset.assetId, asset]));
  const pedagogy = selection<Pedagogy>("pu1-full-pedagogy");
  const units = pedagogy.units.filter(({ unitId }) => !unitIds || unitIds.includes(unitId));

  let tests: PreparedTest[] = [];
  try {
    tests = read<{ tests: PreparedTest[] }>("02-powerup/u7-u8-tests-v2.json").tests;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const passages = new Map(tests.flatMap(({ testId, sections }) =>
    sections.map(({ sectionNo, passageOrStimulus }) => [`${testId}:${sectionNo}`, passageOrStimulus] as const)));
  function enrich(item: CuratedItem): PreparedCuratedItem {
    const passageOrStimulus = item.originalInteractionType === "true_false" && item.testId
      ? passages.get(`${item.testId}:${item.sectionNo}`) : undefined;
    return {
      ...item,
      sourceAnchor: withoutNulls<SourceAnchor>(item.sourceAnchor),
      ...(passageOrStimulus && !item.passageOrStimulus ? { passageOrStimulus } : {}),
    };
  }

  const curatedQuestionPools = units.map(({ unitId, curatedQuestionPool }) => ({
    unitId,
    readyForTvPractice: curatedQuestionPool.readyForTvPractice.map(enrich),
    recommendedControlledAdaptations: curatedQuestionPool.recommendedControlledAdaptations.map(enrich),
    paperAndOralChecklist: curatedQuestionPool.paperAndOralChecklist.map(enrich),
  }));

  const backboneUnits = units.flatMap(({ tier1KnowledgeUnits, knownTraps }) =>
    tier1KnowledgeUnits.map((unit): CanonicalKnowledgeUnit => ({
      unitKey: unit.unitKey, subjectId: unit.subjectId, curriculumId, unitId: unit.unitId,
      unitType: unit.unitType, displayText: unit.displayText, meaningBrief: unit.meaningZh, tier: unit.tier,
      expectedSkills: unit.expectedSkills, canonicalExamples: unit.canonicalExamples,
      sourceAnchors: unit.sourceAnchors.map((anchor) => withoutNulls<SourceAnchor>(anchor)),
      trustStatus: unit.trustStatus,
      knownTraps: knownTraps.filter(({ linkedUnitKeys }) => linkedUnitKeys.includes(unit.unitKey))
        .map((trap): KnownTrap => ({
          trapId: trap.trapId, description: trap.descriptionZh, exampleWrong: trap.exampleWrong,
          exampleRight: trap.exampleRight, remediationGuidance: trap.remediationGuidanceZh,
        })),
    })));

  const keys = new Set(backboneUnits.map(({ unitKey }) => unitKey));
  const labels = new Map(backboneUnits.map(({ unitId, displayText, unitKey }) =>
    [`${unitId}:${normalizeLabel(displayText)}`, unitKey]));
  function resolveTarget(target: string, unitId?: string, quote = ""): string[] {
    if (keys.has(target)) return [target];
    const [labelText, detail] = target.replace(/\([^)]*\)/gu, "").split(":");
    const label = normalizeLabel(detail ?? labelText);
    const short = normalizeLabel(labelText);
    const key = labels.get(`${unitId}:${label}`) ?? legacyTargets[short] ?? legacyTargets[label];
    if (key && keys.has(key)) return [key];
    // Compound targets name a set of forms. Only link the forms present in this quote.
    const terms = short === "prepositions of place" ? ["in front of", "between", "behind"]
      : short === "catch bounce kick throw it" ? ["catch", "kick a ball", "throw"] : [];
    if (!terms.length) return [];
    const candidates = backboneUnits.filter(({ displayText }) => terms.includes(displayText));
    const tokens = matchingTokens(quote);
    return candidates.filter(({ displayText }) => countMatches(tokens, [matchingTokens(displayText)]))
      .map(({ unitKey }) => unitKey);
  }

  const itemsByRef = new Map(curatedQuestionPools.flatMap((pool) =>
    [...pool.readyForTvPractice, ...pool.recommendedControlledAdaptations, ...pool.paperAndOralChecklist]
      .map((item) => [item.itemRef, item] as const)));
  const materialCards: PreparedEnglishMaterialCard[] = [];
  for (const { unitId, unitTitle } of units) {
    for (const [index, lesson] of pedagogy.ajAndTextbookBridge[unitId].entries()) {
      const video = lesson.ajVideos.find(({ role }) => role === "teaching") ?? lesson.ajVideos[0];
      const source = video ?? pedagogy.ajAndTextbookBridge.books.studentBook;
      const page = lesson.studentBookPages;
      const sourceAnchor = { assetId: source.assetId, localRelPath: source.localRelPath, unitOrBookId: unitId };
      const bookAnchor = {
        ...pedagogy.ajAndTextbookBridge.books.studentBook, unitOrBookId: unitId,
        printedPage: page.printed.join("–"), pdfPage: page.pdf[0],
      };
      const hits = lesson.curatedItemRefs.flatMap((ref) => {
        const item = itemsByRef.get(ref);
        return item?.linkedUnitKeys.filter((key) => keys.has(key))
          .map((unitKey) => ({ unitKey, anchor: item.sourceAnchor })) ?? [];
      });
      const estimatedMinutes = (assets.get(source.assetId)?.durationMs ?? 12 * 60_000) / 60_000;
      materialCards.push({
        ...preparedCard({
          cardId: `${unitId}:lesson:${index + 1}`, assetId: source.assetId, trackId: "backbone_pu1",
          trackStrategy: "sequential_backbone", title: video?.title ?? `${unitTitle} · pp. ${bookAnchor.printedPage}`,
          topics: [unitTitle], estimatedMinutes, trustStatus: extracted,
        }, hits),
        unitId, sourceAnchor: video ? sourceAnchor : bookAnchor, curatedItemRefs: lesson.curatedItemRefs,
        activityType: video?.role === "homework" ? "planned_practice" : video ? "watch_lesson" : "reading_session",
      });
    }
  }

  const s1 = selection<SeasonOne>("peppa-s1-selection");
  const s2 = selection<SeasonTwo>("peppa-s2-selection");
  const s1Labels = s1.selectionMetadata.backboneTargetLabelsByKey;
  const clipsByEpisode = new Map<string, NonNullable<PreparedEnglishMaterialCard["goldenAudioClips"]>>();
  for (const clip of [...s1.goldenAudioClips, ...s2.goldenAudioClips]) {
    const clips = clipsByEpisode.get(clip.episodeId) ?? [];
    clips.push({
      ...clip,
      canonicalUnitKeys: [...new Set(clip.targetUnitKeys.flatMap((key) =>
        resolveTarget(s1Labels[key] ?? key, clip.targetUnitId, clip.verbatimQuote)))],
    });
    clipsByEpisode.set(clip.episodeId, clips);
  }

  function addEpisode(episode: Episode & { durationMs?: number; transcriptSceneTitle?: string }, hits: Hit[]) {
    materialCards.push({
      ...preparedCard({
        cardId: episode.episodeId, assetId: episode.videoAssetId, trackId: "peppa_video",
        trackStrategy: "align_to_backbone", title: episode.title, topics: episode.topicTags,
        difficultyBand: episode.difficultyBand, trustStatus: extracted,
        estimatedMinutes: (episode.durationMs ?? assets.get(episode.videoAssetId)?.durationMs ?? 5 * 60_000) / 60_000,
      }, hits, episode.extractedTier2Chunks),
      activityType: "listening_drill", transcriptSceneTitle: episode.transcriptSceneTitle,
      goldenAudioClips: clipsByEpisode.get(episode.episodeId) ?? [],
    });
  }
  for (const episode of s1.allEpisodeProfiles) {
    const hits = ([["pu1_u7", episode.u7Alignment], ["pu1_u8", episode.u8Alignment]] as const)
      .flatMap(([unitId, { genuineContextHits }]) => genuineContextHits.flatMap(({ target, startMs, endMs, quote }) =>
        resolveTarget(target, unitId, quote).map((unitKey): Hit => ({
          unitKey, anchor: {
            assetId: episode.srtAssetId, localRelPath: assets.get(episode.srtAssetId)?.localRelPath,
            unitOrBookId: episode.episodeId, startMs, endMs, quote, trustStatus: extracted,
          },
        }))));
    addEpisode(episode, hits);
  }
  for (const episode of s2.allEpisodeProfiles) {
    const hits = episode.unitAlignments.flatMap(({ unitId, genuineContextHits }) =>
      genuineContextHits.flatMap(({ targetUnitKey, startMs, endMs, quote }) =>
        resolveTarget(targetUnitKey, unitId, quote).map((unitKey): Hit => ({
          unitKey, anchor: {
            assetId: episode.videoAssetId, localRelPath: assets.get(episode.videoAssetId)?.localRelPath,
            unitOrBookId: episode.episodeId, startMs, endMs, quote, trustStatus: extracted,
          },
        }))));
    addEpisode(episode, hits);
  }

  const { quizzes } = read<{ quizzes: ReadingQuiz[] }>("04-raz-f/quizzes.json");
  const quizzesByBook = new Map(quizzes.map((quiz) => [quiz.bookId, quiz]));
  for (const book of selection<RazSelection>("raz-f-selection").allBookProfiles) {
    const anchor = book.lessonPlanSourceAnchor;
    const directHits = book.matchedBackboneTargets.flatMap((target) =>
      resolveTarget(razConceptTargets[target] ?? target).map((unitKey) => ({ unitKey, anchor })));
    const lexicalCandidates = backboneUnits.filter(({ unitId, unitType }) =>
      (unitType === "word" || unitType === "chunk") &&
      book.matchedBackboneTargets.some((target) => target.startsWith(`${unitId?.replace("pu1_", "")}_`)));
    const excerpts = [book.title, ...book.curatedTier2Units.map((unit) => unit.displayText), book.rationaleZh]
      .map(matchingTokens);
    const directKeys = new Set(directHits.map(({ unitKey }) => unitKey));
    const lexicalHits = lexicalCandidates.filter(({ unitKey, displayText }) =>
      !directKeys.has(unitKey) && excerpts.some((tokens) => countMatches(tokens, [matchingTokens(displayText)])))
      .map(({ unitKey }) => ({ unitKey, anchor }));
    const hits = [...directHits, ...lexicalHits];
    materialCards.push({
      ...preparedCard({
        cardId: book.bookId, assetId: book.assetId, trackId: "raz_reading", trackStrategy: "align_to_backbone",
        title: book.title, estimatedMinutes: 8, topics: book.topicTags, trustStatus: extracted,
      }, hits, book.curatedTier2Units),
      activityType: "reading_session", quiz: quizzesByBook.get(book.bookId),
    });
  }

  const flyGuy = selection<FlyGuySelection>("flyguy-selection");
  const booksById = new Map(flyGuy.allMainSeriesBooks.map((book) => [book.bookId, book]));
  for (const bookId of flyGuy.readingSequencePlan.recommendedBookOrder) {
    const book = booksById.get(bookId);
    if (!book || !/^flyguy_(?:0[1-9]|1[0-9]|20)$/.test(bookId)) continue;
    const hits = book.genuinePowerUpCrossLinks.flatMap(({ targetUnitId, targetTermOrGrammar, pdfPage, verbatimQuote }) =>
      resolveTarget(targetTermOrGrammar, targetUnitId, verbatimQuote).map((unitKey): Hit => ({
        unitKey, anchor: {
          assetId: book.pdfAssetId, localRelPath: assets.get(book.pdfAssetId)?.localRelPath,
          unitOrBookId: bookId, pdfPage, quote: verbatimQuote, trustStatus: extracted,
        },
      })));
    materialCards.push({
      ...preparedCard({
        cardId: bookId, assetId: book.pdfAssetId, trackId: "flyguy_chapter", trackStrategy: "sequential_with_filter",
        title: book.title, topics: book.themes, difficultyBand: book.readingDifficultyBand, trustStatus: extracted,
        estimatedMinutes: Math.max(5, Math.ceil(book.totalStoryWordCount / 50)),
      }, hits, book.extractedTier2Chunks),
      activityType: "reading_session",
    });
  }

  if (validate) {
    for (const asset of resourceAssets) checkContract("resourceAsset", asset, asset.assetId);
    for (const unit of backboneUnits) checkContract("canonicalKnowledgeUnit", unit, unit.unitKey);
    for (const card of materialCards) checkContract("materialCard", card, card.cardId);
  }
  return { resourceAssets, backboneUnits, materialCards, curatedQuestionPools };
}

export function buildPreparedExerciseInputs({
  prepared, plan, knowledgeUnits,
}: {
  prepared: PreparedEnglishData; plan: WeeklyPlan; knowledgeUnits: readonly CanonicalKnowledgeUnit[];
}): { screenItems: ScreenCandidateItem[]; audioSceneClips: AudioSceneClipCandidate[]; paperAndOralItems: PaperTaskItem[] } {
  const { tier1FocusKeys, tier2FreshKeys, rollingReviewKeys } = plan.activeKnowledgeWindow;
  const activeKeys = new Set([...tier1FocusKeys, ...tier2FreshKeys, ...rollingReviewKeys]);
  const scheduledUnits = new Set(knowledgeUnits.filter(({ unitKey }) => activeKeys.has(unitKey)).map(({ unitId }) => unitId));
  const cards = new Map(prepared.materialCards.map((card) => [card.cardId, card]));
  const scheduled = [...new Set(plan.scheduledItems.map(({ cardId }) => cardId))].flatMap((cardId) => {
    const card = cards.get(cardId);
    return card ? [card] : [];
  });
  const unitCards = new Map(scheduled.filter(({ unitId }) => unitId).map(({ unitId, cardId }) => [unitId, cardId]));
  const assets = new Map(prepared.resourceAssets.map(({ assetId, localRelPath }) => [assetId, localRelPath]));
  const screenItems: ScreenCandidateItem[] = [];
  const paperAndOralItems: PaperTaskItem[] = [];
  const audioSceneClips: AudioSceneClipCandidate[] = [];

  for (const pool of prepared.curatedQuestionPools) {
    const { unitId } = pool;
    const cardId = unitCards.get(unitId);
    if (!cardId && !scheduledUnits.has(unitId)) continue;
    for (const item of pool.readyForTvPractice) {
      const { answerKey, originalInteractionType, passageOrStimulus } = item;
      const prompt = item.promptText?.trim();
      const passage = typeof passageOrStimulus === "string" ? passageOrStimulus.trim() : "";
      if (!prompt || typeof answerKey !== "string" || (item.requiresSectionPassage && !passage)) continue;
      const preparedOptions = item.options?.flatMap((option) => {
        if (typeof option !== "string") return [{ ...option, text: option.text.trim() }];
        const labeled = /^([A-Z])[.)]\s+(.+)$/su.exec(option.trim());
        return labeled ? [{ id: labeled[1], text: labeled[2] }] : [];
      });
      const answer = preparedOptions?.find(({ id, key }) => id === answerKey || key === answerKey);
      let options: ScreenCandidateItem["options"];
      let correctOptionId: string | undefined;
      if (originalInteractionType === "true_false" || (originalInteractionType === "reading_true_false" && passage)) {
        options = [{ id: "A", text: "True" }, { id: "B", text: "False" }];
        const truth = (answer?.text ?? answerKey).trim().toLowerCase();
        correctOptionId = options.find(({ text }) => text.toLowerCase() === truth)?.id;
      } else if (originalInteractionType === "multiple_choice" && preparedOptions) {
        options = preparedOptions.map(({ id, text }) => ({ id, text }));
        correctOptionId = answer?.id;
      } else {
        continue;
      }
      if (!correctOptionId || options.length < 2) continue;
      screenItems.push({
        id: item.itemRef, unitId, cardId, promptText: [passage, prompt].filter(Boolean).join("\n\n"),
        options, correctOptionIds: [correctOptionId], canonicalUnitKeys: item.linkedUnitKeys,
        trapIds: item.linkedTrapIds, assessmentWeight: "daily_practice", sourceAnchor: item.sourceAnchor,
      });
    }
    for (const item of pool.paperAndOralChecklist) {
      paperAndOralItems.push({
        id: item.itemRef, unitId, cardId, interactionType: item.originalInteractionType,
        promptText: item.promptText?.trim() || item.verificationGuidanceZh || item.itemRef,
        canonicalUnitKeys: item.linkedUnitKeys, sourceAnchor: item.sourceAnchor,
      });
    }
  }

  const alignedClips: AudioSceneClipCandidate[] = [];
  for (const card of scheduled) {
    if (card.trackId === "raz_reading" && card.quiz) {
      for (const question of card.quiz.objectiveQuestions) {
        screenItems.push({
          id: `${card.cardId}:quiz:${question.itemNo}`, cardId: card.cardId,
          promptText: question.stem.trim(), options: question.options,
          correctOptionIds: [question.correctOptionId], skillTags: [question.skillTag],
          canonicalUnitKeys: card.matchedUnitRefs.map(({ unitKey }) => unitKey),
          assessmentWeight: "reading_quiz", sourceAnchor: question.sourceAnchor,
        });
      }
    }
    if (card.trackId !== "peppa_video") continue;
    for (const clip of card.goldenAudioClips ?? []) {
      const aligned = clip.audioSyncStatus === "asr_generated_aligned_to_video";
      if (!aligned && !clip.episodeId.startsWith("peppa_s01")) continue;
      const mode = clip.recommendedQuestionMode;
      if (mode !== "audio_to_image_choice" && mode !== "scene_context_choice") continue;
      (aligned ? alignedClips : audioSceneClips).push({
        clipId: clip.clipId, episodeOrCardId: card.cardId, targetUnitKeys: clip.canonicalUnitKeys, recommendedMode: mode,
        verbatimQuote: clip.verbatimQuote, comprehensionFocus: clip.listeningComprehensionFocusZh,
        startMs: clip.startMs, endMs: clip.endMs, sourceAnchor: clip.sourceAnchor, sourceRelPath: assets.get(card.assetId),
      });
    }
  }
  return { screenItems, audioSceneClips: [...alignedClips, ...audioSceneClips], paperAndOralItems };
}

