import { posix } from "node:path";
import type {
  ConceptAtomAppearance, ExerciseItem, ExerciseMatchingPair, ExercisePaperTag, ExerciseSet, GraphWork,
  KnowledgeGraphPackage, LearningAtom, LessonNode, LessonRole,
} from "@education-software/contracts/graph-protocol";
import type { ResourceAsset } from "@education-software/contracts/resource-index";
import { isTeacherOnlyAsset } from "./sanitize.js";
import { mapItem } from "./worksheets.js";

type Catalog = Pick<KnowledgeGraphPackage, "series" | "works" | "atoms" | "concepts" | "appearances" | "resourceAssets">;
const unique = (values: string[]) => [...new Set(values)];
const normalize = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");
const questionTypes = new Set(["objective_item", "controlled_adaptation", "paper_or_oral_item"]);

function groupBy<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(row);
  }
  return groups;
}

function paperTag(title: string): ExercisePaperTag {
  if (/Pre[ -]?A1[ _-]*Starters/i.test(title)) return "starters_mock";
  if (/-ST-|CEP/i.test(title)) return "official_st";
  if (/U\d+B/i.test(title)) return "basic";
  if (/U\d+S/i.test(title)) return "standard";
  if (/U\d+E/i.test(title)) return "extension";
  return "comprehensive";
}

function pairsFrom(text: string): ExerciseMatchingPair[] {
  if (/^[{\[]/.test(text)) {
    try {
      const parsed = JSON.parse(text);
      const pairs = Array.isArray(parsed) ? parsed : Object.entries(parsed);
      return pairs.flatMap((pair, index) => {
        const [leftText, rightText] = Array.isArray(pair) ? pair : [pair.leftText ?? pair.left, pair.rightText ?? pair.right];
        return leftText && rightText ? [{ leftId: `L${index}`, leftText: String(leftText), rightId: `R${index}`, rightText: String(rightText) }] : [];
      });
    } catch { return []; }
  }
  return text.split(/[,;\n|]/).flatMap((line, index) => {
    const pair = /^\s*(.+?)\s*(?:→|->|:|=|–|-)\s*(.+?)\s*$/.exec(line);
    return pair ? [{ leftId: `L${index}`, leftText: pair[1], rightId: `R${index}`, rightText: pair[2] }] : [];
  });
}

function choices(answer: string, vocabulary: string[], seed: number) {
  const binary = /^(true|false)$/i.test(answer) ? ["True", "False"] : /^(yes|no)$/i.test(answer) ? ["Yes", "No"] : [];
  const pool = binary.length ? binary : /^[a-d]$/i.test(answer) ? ["a", "b", "c", "d"]
    : /^\d+$/.test(answer) ? ["1", "2", "3", "4", "5", "6"] : vocabulary;
  const texts = unique(pool.filter(text => normalize(text) !== normalize(answer))).slice(0, 3);
  if (!texts.length) texts.push("None of these");
  const position = seed % (texts.length + 1);
  texts.splice(position, 0, answer);
  const options = texts.map((text, index) => ({ optionId: String.fromCharCode(65 + index), text }));
  return { options, correctOptionIds: [options[position].optionId] };
}

function digitize(atom: LearningAtom, links: ConceptAtomAppearance[], vocabulary: string[], keywords: string[],
  audio: ResourceAsset[], keys: Set<string>): ExerciseItem {
  const { atomId, sourceAnchor, order, preparedAdaptationDraft: draft } = atom;
  const mapping = mapItem(atom, links);
  const sectionNo = mapping.sectionNo ?? "1";
  const itemNo = mapping.itemNo ?? String(order + 1);
  const itemKey = keys.has(mapping.itemKey) ? `${mapping.itemKey}:${atomId}` : mapping.itemKey;
  keys.add(itemKey);
  const form = atom.interactionFormId ?? draft?.interactionFormId ?? "single_choice";
  const prompt = draft?.prompt ?? atom.prompt ?? sourceAnchor.quote ?? atom.title ?? form;
  const passage = draft?.passage ?? atom.passage;
  const base = { atomId, itemId: atomId, itemKey, sectionNo, itemNo, order, interactionFormId: form, prompt, passage,
    conceptIds: mapping.conceptIds, skillDimensionIds: mapping.skillDimensionIds, sourceAnchor, answerKey: atom.answerKey,
    imageRelPath: draft?.imageRelPath ?? atom.preparedMediaSlices?.find(slice => slice.keyframeRelPath)?.keyframeRelPath };
  const options = draft?.options ?? atom.options ?? [];
  const ids = draft?.correctOptionIds ?? atom.correctOptionIds ?? [];
  const correct = ids.map(id => options.find(option => option.optionId === id)?.text).filter(Boolean) as string[];
  const texts = options.flatMap(option => option.text ?? []);
  const key = atom.answerKey?.trim();
  const answer = correct.join(" ") || key;
  if (form === "oral_retell") return { ...base, modality: "ai_oral_retell", oralRubric: {
    targetKeywords: keywords, targetPatterns: keywords.filter(text => text.includes(" ")),
    referencePoints: unique([prompt, ...keywords]), sampleResponse: key,
  } };
  if (form === "word_card_reorder") {
    const target = key && /^\d+$/.test(key) ? prompt : key && !key.startsWith("[") ? key : answer ?? prompt.replaceAll("/", " ").trim();
    const cards = texts.length >= 2 ? texts : prompt.includes("/") ? prompt.split("/").map(part => part.trim()).filter(Boolean)
      : target.split(/\s+/).reverse();
    return { ...base, modality: "asr_speech", expectedSpeechTexts: [target],
      wordCards: cards.length >= 2 ? cards : Array.from(target.length > 1 ? target : `${target}.`).reverse() };
  }
  if (form === "match_pairs") {
    const pairs = [key ?? "", texts.join(";"), prompt].map(pairsFrom).find(rows => rows.length >= 2);
    if (pairs) return { ...base, modality: "matching", matchingPairs: pairs };
  }
  const listening = /^(listen|audio_)/i.test(form) || /^listen\b/i.test(prompt);
  const short = ["picture_write_word", "fill_in_blank"].includes(form) && (answer?.split(/\s+/).length ?? 0) <= 3;
  const inferred = options.find(option => key && [option.optionId, option.text].some(text => text && normalize(text) === normalize(key)));
  const correctOptionIds = ids.length ? ids : inferred ? [inferred.optionId] : [];
  const ready = options.length >= 2 && correctOptionIds.length && correctOptionIds.every(id => options.some(opt => opt.optionId === id));
  const term = keywords.find(word => normalize(prompt).includes(normalize(word))) ?? prompt.match(/[a-z]{3,}/gi)?.at(-1);
  const target = answer || term || keywords[0] || prompt;
  if (!answer && !ready && term && !listening) {
    const start = prompt.toLowerCase().indexOf(term.toLowerCase());
    base.prompt = prompt.slice(0, start) + "____" + prompt.slice(start + term.length);
  }
  if (!listening && !ready && !short && !["single_choice", "true_false", "match_pairs"].includes(form)) {
    return { ...base, modality: "structured_writing", acceptedAnswers: [target],
      instruction: answer ? undefined : "Complete the missing expression." };
  }
  const payload = ready ? { options, correctOptionIds } : choices(target, vocabulary, order);
  if (!listening) return { ...base, ...payload, modality: "objective",
    instruction: answer || ready ? undefined : "Choose the missing expression." };
  const trackSection = (asset: ResourceAsset) => /(?:Ex|Listening)\s*0*(\d+)/i.exec(posix.basename(asset.localRelPath))?.[1];
  const track = audio.find(asset => asset.localRelPath === draft?.audioRelPath)
    ?? audio.find(asset => Number(trackSection(asset)) === Number(sectionNo))
    ?? audio.find(asset => !trackSection(asset));
  return { ...base, ...payload, modality: "listening", audioAssetId: track?.assetId,
    audioSource: track ? "local_original" : undefined, audioRelPath: track ? undefined : draft?.audioRelPath,
    audioScript: passage && passage !== prompt ? passage : answer || prompt };
}

function curate(classroom: ExerciseItem[], papers: ExerciseItem[], concepts: Set<string>) {
  const preferred = ["listening", "objective", "asr_speech", "ai_oral_retell"];
  const score = (item: ExerciseItem) => item.conceptIds.filter(id => concepts.has(id)).length * 10
    + Number(preferred.includes(item.modality)) * 2 + Number(Boolean(item.answerKey || !item.instruction));
  const selected: ExerciseItem[] = [];
  const seen = new Set<string>();
  for (const pool of [classroom, papers]) {
    const ranked = [...pool].sort((left, right) => score(right) - score(left));
    const candidates = ranked.filter(item => {
      const key = `${item.conceptIds.slice().sort().join(",")}:${normalize(item.prompt)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const diverse = preferred.map(mode => candidates.find(item => item.modality === mode));
    for (const item of new Set([...diverse, ...candidates])) {
      if (item) selected.push(item);
      if (selected.length === 6) break;
    }
    if (selected.length >= 3) break;
  }
  return selected;
}

function makeSet(work: GraphWork, subjectId: string, items: ExerciseItem[],
  fields: Pick<ExerciseSet, "setId" | "title" | "setKind" | "paperTag" | "lessonIds" | "sectionGroupId" | "printableAssetId" | "printableRelPath">): ExerciseSet {
  const sections = Array.from(groupBy(items, item => item.sectionNo), ([sectionNo, rows]) => {
    const track = rows.find(item => item.audioAssetId);
    return { sectionNo, title: rows[0].sectionTitle ?? `Section ${sectionNo}`, audioAssetId: track?.audioAssetId, items: rows };
  });
  return { ...fields, subjectId, seriesId: work.seriesId, workId: work.workId, unitId: work.workId, unitTitle: work.title,
    itemCount: items.length, sections, conceptIds: unique(items.flatMap(item => item.conceptIds)),
    skillDimensionIds: unique(items.flatMap(item => item.skillDimensionIds)),
    modalityCounts: Object.fromEntries(Array.from(groupBy(items, item => item.modality), ([mode, rows]) => [mode, rows.length])) };
}

export function buildDefaultLessonsAndExerciseSets(pkg: Catalog) {
  const lessons: LessonNode[] = [];
  const exerciseSets: ExerciseSet[] = [];
  const assets = new Map(pkg.resourceAssets.map(asset => [asset.assetId, asset]));
  const tracks = groupBy(pkg.resourceAssets.filter(asset => /\.mp3$/i.test(asset.localRelPath)), asset => posix.dirname(asset.localRelPath));
  const byWork = groupBy(pkg.atoms.filter(atom => !isTeacherOnlyAsset(assets.get(atom.sourceAnchor.assetId) ?? atom.sourceAnchor)), atom => atom.workId);
  const links = groupBy(pkg.appearances, link => link.atomId);
  const concepts = new Map(pkg.concepts.map(concept => [concept.conceptId, concept]));
  const ids = (atom: LearningAtom) => unique((links.get(atom.atomId) ?? []).map(link => link.conceptId));
  const words = (values: string[]) => unique(values.flatMap(id => concepts.get(id)?.displayText ?? concepts.get(id)?.prototype ?? []));
  for (const work of pkg.works) {
    const { workId, seriesId } = work;
    const series = pkg.series.find(row => row.seriesId === seriesId)!;
    const atoms = byWork.get(workId)?.sort((left, right) => left.order - right.order);
    if (!atoms?.length) continue;
    const unit: LessonNode[] = [];
    function lesson(atom: LearningAtom, lessonRole: LessonRole, sectionGroupId: string, whole = false) {
      const mediaAssetId = atom.sourceAnchor.assetId;
      unit.push({ workId, seriesId, unitId: workId, unitTitle: work.title, lessonRole, sectionGroupId, mediaAssetId,
        lessonId: whole ? workId : atom.atomId, primaryAtomId: atom.atomId, order: whole ? work.order : atom.order,
        title: whole ? work.title : atom.title ?? work.title, conceptIds: ids(atom),
        durationMs: atom.durationMs ?? assets.get(mediaAssetId)?.durationMs ?? (whole ? work.durationMs : undefined) });
    }
    const reader = series.genre === "graded_reader";
    if (reader || series.genre === "authentic_video") {
      lesson(atoms.find(atom => atom.atomType === (reader ? "reader_text" : "episode_full")) ?? atoms[0],
        reader ? "reader_book" : "video_episode", workId, true);
    } else if (series.genre === "chapter_book") {
      for (const atom of atoms) if (atom.atomType === "chapter_reading") lesson(atom, "paper_chapter", atom.atomId);
    } else {
      let previous: string | undefined;
      const page = (atom: LearningAtom) => atom.sourceAnchor.printedPage?.match(/\d+/)?.[0] ?? /(?:p|AB\s*)(\d+)/i.exec(atom.title ?? "")?.[1];
      const pages = new Set(atoms.filter(atom => atom.atomType === "lecture_segment").map(page));
      for (const atom of atoms) {
        const main = atom.atomType === "lecture_segment";
        if (!main && atom.atomType !== "workbook_walkthrough") continue;
        const marker = page(atom);
        const group = marker && (main || pages.has(marker)) ? `${workId}:p${marker}`
          : (!main && previous) || `${workId}:sec${unit.length + 1}`;
        lesson(atom, main ? "main_lecture" : "ab_walkthrough", group);
        if (main) previous = group;
      }
    }
    lessons.push(...unit);
    if (!reader && series.genre !== "structured_textbook") continue;
    const vocabulary = words(unique(atoms.flatMap(ids)).filter(id => concepts.get(id)?.subtype === "lexeme"));
    const classroom: ExerciseItem[] = [], papers: ExerciseItem[] = [];
    const practiceKeys = new Set<string>();
    for (const [assetId, rows] of groupBy(atoms, atom => atom.sourceAnchor.assetId)) {
      const questions = rows.filter(atom => !atom.conflictFlag &&
        (reader ? atom.atomType === "reader_quiz_item" : questionTypes.has(atom.atomType)));
      if (!questions.length) continue;
      const document = rows.find(atom => atom.atomType === "unit_assessment");
      const path = document?.sourceAnchor.localRelPath ?? questions[0].sourceAnchor.localRelPath ?? assets.get(assetId)?.localRelPath;
      const paper = !reader && (document || /测试卷|单元测试|(?:unit|starters)[ _-]*test/i.test(path ?? ""));
      const audio = path ? tracks.get(posix.dirname(path)) ?? [] : [];
      const keys = paper ? new Set<string>() : practiceKeys;
      const items = questions.map(atom => digitize(atom, links.get(atom.atomId) ?? [], vocabulary, words(ids(atom)), audio, keys));
      if (!paper) { classroom.push(...items); continue; }
      const title = (path ? posix.basename(path) : document?.title ?? work.title).replace(/(?:\.(?:docx|pdf))+$/i, "");
      exerciseSets.push(makeSet(work, series.subjectId, items, { setKind: "unit_paper", setId: `paper:${workId}:${assetId}`,
        title, paperTag: paperTag(title), printableAssetId: assetId, printableRelPath: path }));
      papers.push(...items);
    }
    for (const [sectionGroupId, peers] of groupBy(unit, row => row.sectionGroupId)) {
      const shared = unique(peers.flatMap(row => row.conceptIds));
      for (const peer of peers) if (!peer.conceptIds.length) peer.conceptIds = shared;
      const items = reader ? classroom : curate(classroom, papers, new Set(shared));
      if (!items.length) continue;
      const setId = `practice:${sectionGroupId}`;
      for (const peer of peers) peer.practiceSetId = setId;
      exerciseSets.push(makeSet(work, series.subjectId, items, { setId, sectionGroupId, setKind: "lesson_practice",
        title: peers[0].title, lessonIds: peers.map(row => row.lessonId), paperTag: reader ? "reader_quiz" : "lesson_quiz" }));
    }
  }
  return { lessons, exerciseSets };
}

export function isInteractiveExerciseItem(item: ExerciseItem) {
  switch (item.modality) {
    case "listening":
    case "objective":
      return (item.modality !== "listening" || item.audioAssetId || item.audioRelPath || item.audioScript)
        && (item.options?.length ?? 0) >= 2 && item.correctOptionIds?.length
        && item.correctOptionIds.every(id => item.options!.some(option => option.optionId === id));
    case "matching": return (item.matchingPairs?.length ?? 0) >= 2;
    case "asr_speech": return (item.wordCards?.length ?? 0) >= 2 && item.expectedSpeechTexts?.length;
    case "ai_oral_retell": return item.oralRubric?.referencePoints?.length;
    case "structured_writing": return item.acceptedAnswers?.length || item.answerKey;
  }
}

export function validateElectronicExerciseSets(sets: readonly ExerciseSet[]) {
  const errors: string[] = [];
  for (const set of sets) {
    const items = set.sections.flatMap(section => section.items);
    if (!items.length || items.length !== set.itemCount || set.sections.some(section => !section.items.length)) errors.push(`${set.setId}: invalid itemCount or empty section`);
    const counts = groupBy(items, item => item.modality);
    if (counts.size !== Object.keys(set.modalityCounts).length || [...counts].some(([mode, rows]) => set.modalityCounts[mode] !== rows.length)) {
      errors.push(`${set.setId}: invalid modalityCounts`);
    }
    for (const item of items) if (!isInteractiveExerciseItem(item)) errors.push(`${set.setId}/${item.itemKey}: incomplete ${item.modality}`);
  }
  return { ok: !errors.length, errors };
}
