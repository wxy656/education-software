import type { LearningAtom } from "@education-software/contracts/graph-protocol";
import type { SourceAnchor } from "@education-software/contracts/resource-index";
import { concept, grammarBucket, grammarSubtype, normalizePrototype, taxonomyIds, themesFor } from "./canonical-key.js";
import { detectNames, type ProfileBuilder, unique, wordsIn } from "./profile.js";
import { lockAnchor, type RawAnchor, type TextbookItem, type TextbookSource } from "./source-data.js";
import { adaptationDraft, answerKeyText, intrinsicForm, itemPassage, itemPrompt, objectiveOptions } from "./textbook-items.js";

const farmNames = ["Jenny", "Jim", "Mr Friendly", "Mrs Friendly", "Harry", "Gracie", "Shelly", "Tom", "Eva", "Ben",
  "Sophie", "Jack", "Sue", "Rob", "Oliver", "Amelia", "Alfie"];
const placePhrases = /^(in front of|next to|on the wall)$/i;
const placePrepositions = /^(behind|between|under|above)$/i;
const placeBucket = (text: string) => placePhrases.test(text) || placePrepositions.test(text) ? "prepositions_of_place" : undefined;
const syllabusThemes: readonly string[][] = [
  ["numbers_time", "colors_shapes", "family_friends"], ["school_classroom"], ["body_health", "family_friends"],
  ["farm_animals"], ["food_drinks"], ["birthday_celebrations"], ["outings_transport", "pets_animals"],
  ["sports_hobbies"], ["home_rooms"], ["holidays_weather"], ["school_classroom"],
];

const vocabularyParts = (text: string) => text.split(/\s*[/／→]\s*/).map(part => part.trim()).filter(Boolean);
const vocabularyTypes = new Set(["vocab", "word", "lexical_set"]);
const sentencePattern = /\bha(?:ve|s)\s+[^?—]+?\bgot\b[^?—]*\?|(?:^|\s)verb[- ]ing\b/i;
const sentenceCategory = /(?:sentence|question|request|offer|suggestion|response|^has got$|there is\/are)/i;

function vocabularyConcepts(text: string, meaning?: string, evidence?: string, examples?: string[], category?: string, makeConcept = concept) {
  if (/story (?:title|character)|poem title/i.test(category ?? "")) return [];
  const bucket = grammarBucket(text, category);
  if (sentencePattern.test(text) || wordsIn(text).length > 2 && (/[.!?]$/.test(text) || sentenceCategory.test(category ?? ""))) {
    const prototype = normalizePrototype(text);
    const pragmatic = grammarSubtype(prototype) === "pragmatics";
    if (!bucket && !pragmatic) return [];
    const key = /^ha(?:ve|s)_.*_got/.test(prototype) ? "have_got_question" : prototype;
    return [makeConcept(pragmatic ? "pragmatics" : "grammar", text, { prototype: key, meaningBrief: meaning, bucket, examples })];
  }
  const parts = vocabularyParts(text);
  const meanings = meaning && vocabularyParts(meaning);
  return parts.flatMap((part, index) => {
    if (!normalizePrototype(part)) return [];
    const match = part.match(/^([\w’'-]+)\s*\(([\w’'-]+)\)$/);
    const display = match?.[1] ?? part;
    const subtype = placePhrases.test(display) || wordsIn(display).length > 1
      && (/phrase|collocation|action|habit|sports\/hobbies|expression/i.test(category ?? "") || wordsIn(display).length > 2)
      ? "chunk" : "lexeme";
    return [makeConcept(subtype, display, { prototype: match?.[2], meaningBrief: meanings && meanings.length === parts.length ? meanings[index] : meaning, evidence,
      examples, bucket: placeBucket(display) })];
  });
}

function knowledgeFrom(row: TextbookSource["knowledge"][number], makeConcept: typeof concept) {
  const rawKey = row.unitKey.split(".").at(-1)!;
  const evidence = [row.canonicalExamples?.join(" "), row.unitKey.replaceAll(/[._]/g, " ")].filter(Boolean).join(" ");
  const options = { meaningBrief: row.meaningZh, examples: row.canonicalExamples, evidence };
  if (sentencePattern.test(row.displayText) || /^(?:grammar|grammar_pattern|pragmatics)$/.test(row.unitType)) {
    const prototype = ({ have_statement: "have_got_affirmative", have_question: "have_got_question",
      has_got_description: "have_got_affirmative", has_got_question: "have_got_question",
      number_agreement: "plurals_determiners" } as Record<string, string>)[rawKey] ?? rawKey;
    return [makeConcept(row.unitType === "pragmatics" ? row.unitType : grammarSubtype(prototype), row.displayText,
      { ...options, prototype })];
  }
  if (vocabularyTypes.has(row.unitType) || rawKey === "camera_photos" || placeBucket(row.displayText)) {
    const text = row.unitType === "lexical_set" ? row.displayText.replaceAll(",", "/") : row.displayText;
    return vocabularyConcepts(text, row.meaningZh, evidence, row.canonicalExamples, undefined, makeConcept);
  }
  const subtype = row.unitType === "cross_curricular" ? "chunk" : row.unitType;
  const prototype = subtype === "phonics" && (/^i_e\b|^i_e_/.test(rawKey) || /^i_e\s*→/.test(row.displayText))
    ? "i_e" : rawKey;
  const phonicsExamples = subtype === "phonics" ? (row.displayText.match(/\(([^()]+)\)$/)?.[1].split(/,\s*/) ?? []) : [];
  const concepts = [makeConcept(subtype, row.displayText, { ...options, prototype,
    examples: unique([...(row.canonicalExamples ?? []), ...phonicsExamples]) })];
  if (subtype === "phonics" && /\ba_e\b/.test(row.displayText) && prototype !== "a_e") {
    const examples = row.canonicalExamples?.flatMap(wordsIn).filter(word => /a[^aeiou_]+e$/i.test(word));
    concepts.push(makeConcept("phonics", "a_e", { examples }));
  }
  return concepts;
}

function textbookItem(
  builder: ProfileBuilder, item: TextbookItem, vocabulary: string[], keepOpenDraft: boolean, conflictNote?: string,
): LearningAtom {
  const workId = builder.profile.work.workId;
  const sourceAnchor = lockAnchor(item.sourceAnchor, workId);
  const form = intrinsicForm(item);
  const prompt = itemPrompt(item);
  const passage = itemPassage(item);
  const base = { prompt, passage, answerKey: answerKeyText(item.answerKey), trustStatus: item.trustStatus ?? "ai_extracted" as const,
    ...(conflictNote && { conflictFlag: true, conflictNote }) };
  if (item.category === "adaptation") {
    const draft = adaptationDraft(item, sourceAnchor, vocabulary);
    if (draft.options.length < 2) {
      return builder.atom(item.itemRef, "paper_or_oral_item", draft.interactionFormId, sourceAnchor,
        { ...base, passage: draft.passage, ...(keepOpenDraft && { preparedAdaptationDraft: draft, mediaStatus: "unverified" }) });
    }
    return builder.atom(item.itemRef, "controlled_adaptation", draft.interactionFormId, sourceAnchor, {
      ...base, origin: "ai_derived", preparedAdaptationDraft: draft, mediaStatus: "unverified",
    });
  }
  const objective = objectiveOptions(item, form);
  const direct = item.category === "objective" || item.category === "source"
    && !item.hasVisualRequired && !item.audioAsset && (form === "true_false" || form === "single_choice")
    && objective.correctOptionIds?.length;
  return builder.atom(item.itemRef, direct ? "objective_item" : "paper_or_oral_item", form, sourceAnchor, { ...base, ...objective });
}

export function extractTextbook(builder: ProfileBuilder, source: TextbookSource, makeConcept = concept): void {
  const { profile, atom, asset, learn } = builder;
  const { work } = profile;
  const anchorFor = (anchor: RawAnchor, override?: Partial<SourceAnchor>) => lockAnchor(anchor, work.workId, override);
  const byAsset = new Map<string, LearningAtom>();
  const byItem = new Map<string, LearningAtom>();
  const conceptsByKey = new Map<string, string[]>();
  const anchorForConcept = new Map<string, SourceAnchor>();
  const role = "systematic_teach";

  let durationMs = 0;
  for (const video of source.videos) {
    const media = asset(video.assetId);
    durationMs += media.durationMs ?? 0;
    byAsset.set(video.assetId, atom(`aj_${video.ajIndex}`, video.lessonRole === "teaching" ? "lecture_segment" : "workbook_walkthrough",
      "video_lesson_watch", anchorFor(video, { printedPage: video.pageMarker?.toString() }), {
        title: video.title, durationMs: media.durationMs, mediaStatus: media.durationMs ? "ready" : "missing",
      }));
  }
  if (durationMs > 0) work.durationMs = durationMs;
  for (const book of source.books.filter(book => book.role !== "teacher_book").slice(0, 2)) {
    const anchor = book.sourceAnchor;
    byAsset.set(anchor.assetId, atom(book.role, "textbook_pages", "story_read_aloud", anchor));
  }
  const addDocuments = (assessment: boolean) => {
    for (const doc of source.documents) {
      if ((doc.kind === "unit_assessment") !== assessment || byAsset.has(doc.assetId)) continue;
      byAsset.set(doc.assetId, atom(`${doc.kind}:${doc.assetId}`, doc.kind, undefined, doc.sourceAnchor,
        { title: doc.title, passage: doc.context?.filter(Boolean).join("\n") || undefined }));
    }
  };
  const vocabulary = unique([
    ...source.knowledge.filter(row => vocabularyTypes.has(row.unitType)).flatMap(row => vocabularyParts(row.displayText)),
    ...source.documents.flatMap(doc => (doc.vocabulary ?? []).flatMap(row => vocabularyParts(row.term ?? row.displayText ?? ""))),
  ]);
  const addItems = (assessment: boolean) => {
    for (const item of source.items.filter(item => Boolean(item.assessment) === assessment)) {
      const itemAtom = textbookItem(builder, item, vocabulary, makeConcept !== concept, source.conflicts[item.itemRef]);
      byItem.set(item.itemRef, itemAtom);
      if (item.itemId) byItem.set(item.itemId, itemAtom);
      if (assessment) byItem.set(item.itemRef.replace(/:[^:]+:([^:]+)$/, ":$1"), itemAtom);
      if (!assessment) byItem.set(item.itemRef.replace(/:asset_[^:]+:/, ":"), itemAtom);
      if (!byAsset.has(itemAtom.sourceAnchor.assetId)) byAsset.set(itemAtom.sourceAnchor.assetId, itemAtom);
    }
  };
  addDocuments(false);
  addItems(false);
  addDocuments(true);
  addItems(true);

  for (const row of source.knowledge) {
    const concepts = knowledgeFrom(row, makeConcept);
    conceptsByKey.set(row.unitKey, unique(concepts.map(knowledge => knowledge.conceptId)));
    for (const raw of row.sourceAnchors) {
      const anchor = anchorFor(raw);
      let sourceAtom = byAsset.get(anchor.assetId);
      if (!sourceAtom) {
        sourceAtom = atom(`reference:${anchor.assetId}`, "source_reference", undefined, anchor);
        byAsset.set(anchor.assetId, sourceAtom);
      }
      for (const knowledge of concepts) {
        const id = learn(knowledge, sourceAtom, anchor, role);
        if (!anchorForConcept.has(id)) anchorForConcept.set(id, anchor);
      }
    }
  }

  const addBeEvidence = (example: string, sourceAtom: LearningAtom, anchor: SourceAnchor) => {
    if (/(?:\b(?:am|is|are)\s+|['’](?:m|s|re)\s+)(?:\w+\s+)?\w+ing\b/i.test(example) ||
      /\b(?:i am|he is|she is|we are|they are)\b/i.test(example)) {
      learn(makeConcept("grammar", "be verb", { prototype: "be_verb", bucket: "be_verb_identity", examples: [example] }),
        sourceAtom, anchor, role);
    }
  };
  for (const doc of source.documents) {
    const sourceAtom = byAsset.get(doc.assetId);
    if (!sourceAtom) continue;
    for (const { term, displayText, meaning, category } of doc.vocabulary ?? []) {
      const display = (term ?? displayText)?.trim();
      if (!display) continue;
      const concepts = vocabularyConcepts(display, meaning, [category, work.title, ...(syllabusThemes[work.order] ?? [])]
        .join(" ").replaceAll("_", " "), undefined, category, makeConcept);
      for (const knowledge of concepts) learn(knowledge, sourceAtom, doc.sourceAnchor, role);
    }
    for (const { pattern, examples, note } of doc.grammar ?? []) {
      if (!pattern || !normalizePrototype(pattern)) continue;
      const bucket = grammarBucket(pattern, note);
      const prototype = bucket === "can_permission" || bucket === "can_ability" ? bucket
        : /requests?.*can i have/i.test(pattern) ? "can_i_have"
        : /^let['’]s/i.test(pattern) ? "lets_suggestion" : pattern;
      learn(makeConcept(grammarSubtype(prototype), pattern,
        { prototype, bucket, examples, meaningBrief: note }), sourceAtom, doc.sourceAnchor, role);
      for (const example of examples ?? []) {
        addBeEvidence(example, sourceAtom, doc.sourceAnchor);
        if (bucket === "present_continuous") {
          const rules = [
            [/\b(?:what|where|who)\b.+\b(?:am|is|are|doing)\b.*\?/i, "present_continuous_wh"],
            [/^(?:am|is|are)\b.+\w+ing\b.*\?/i, "present_continuous_yes_no"],
            [/(?:am|is|are|['’]m|['’]s|['’]re)\s+\w+ing\b/i, "present_continuous_statement"],
          ] as const;
          const match = rules.find(([regex]) => regex.test(example));
          if (match) learn(makeConcept("grammar", match[1].replaceAll("_", " "), { prototype: match[1], bucket,
            examples: [example] }), sourceAtom, doc.sourceAnchor, role);
        }
      }
    }
    for (const { spelling, sound, examples } of doc.phonics ?? []) {
      const form = spelling || sound;
      if (form && normalizePrototype(form)) learn(makeConcept("phonics", form, { meaningBrief: sound, examples }), sourceAtom, doc.sourceAnchor, role);
      for (const word of examples ?? []) {
        if (normalizePrototype(word)) learn(makeConcept("lexeme", word), sourceAtom, doc.sourceAnchor, "deliberate_practice");
      }
    }

  }

  for (const item of source.items) {
    const sourceAtom = byItem.get(item.itemRef)!;
    const itemRole = item.assessment ? "unit_assessment" : "deliberate_practice";
    for (const id of unique((item.linkedUnitKeys ?? []).flatMap(key => conceptsByKey.get(key) ?? []))) {
      const knowledge = profile.concepts.find(concept => concept.conceptId === id);
      if (knowledge) learn(knowledge, sourceAtom, sourceAtom.sourceAnchor, itemRole);
    }
    const type = item.originalInteractionType ?? "";
    const terms = [...(item.wordBank ?? []), ...(/vocab|word|anagram|picture.*writ|match/.test(type)
      ? [typeof item.answerKey === "string" && item.answerKey] : [])];
    for (const term of unique(terms)) {
      if (!term || !/^[a-z][a-z '’-]*$/i.test(term) || !wordsIn(term).length || wordsIn(term).length > 4
        || /^(?:[a-f]|yes|no|true|false)$/i.test(term)) continue;
      const subtype = placePhrases.test(term) || wordsIn(term).length > 1 && /^(play|ride|watch|go|look|listen|take)\b/i.test(term)
        ? "chunk" : "lexeme";
      learn(makeConcept(subtype, term, { evidence: [sourceAtom.sourceAnchor.quote, work.title, ...(syllabusThemes[work.order] ?? [])].join(" ").replaceAll("_", " "),
        bucket: placeBucket(term) }), sourceAtom, sourceAtom.sourceAnchor, itemRole, 0.85);
    }
  }

  for (const trap of makeConcept === concept ? source.traps : []) {
    const conceptIds = unique(trap.linkedUnitKeys.flatMap(key => conceptsByKey.get(key) ?? []));
    const evidenceRefs = [
      ...(trap.evidenceItemIds ?? []), ...(trap.evidenceItemRefs ?? []), ...(trap.itemRefs ?? []),
      ...(trap.evidenceTestItemRefs ?? []).map(ref => `t:${ref.testId}:${ref.itemId}`),
      ...(trap.evidenceWorksheetRefs ?? []).map(ref => `w:${ref.documentId}:${ref.sectionNo}:${ref.itemNo}`),
    ];
    const anchors = [
      ...evidenceRefs.flatMap(ref => byItem.get(ref)?.sourceAnchor ?? []),
      ...source.items.filter(item => item.linkedTrapIds?.includes(trap.trapId)).map(item => byItem.get(item.itemRef)!.sourceAnchor),
    ];
    if (!conceptIds.length && anchors.length) {
      const sourceAtom = profile.atoms.find(atom => atom.sourceAnchor === anchors[0])!;
      const label = trap.exampleRight.trim();
      if (normalizePrototype(label)) conceptIds.push(learn(makeConcept("chunk", label), sourceAtom, anchors[0], "deliberate_practice", 0.75));
    }
    const evidenceAnchors = anchors.length ? anchors : conceptIds.flatMap(id => anchorForConcept.get(id) ?? []);
    if (!conceptIds.length || !evidenceAnchors.length) throw new Error(`Trap lacks locked evidence: ${trap.trapId}`);
    profile.traps.push({
      trapId: trap.trapId, conceptIds, description: trap.descriptionZh, exampleWrong: trap.exampleWrong,
      exampleRight: trap.exampleRight, remediationGuidance: trap.remediationGuidanceZh,
      evidenceAnchors: [...new Map(evidenceAnchors.map(anchor => [JSON.stringify(anchor), anchor])).values()],
    });
  }

  if (makeConcept === concept) {
    const context = source.documents.flatMap(doc => doc.context ?? []).join(" ");
    work.storyUniverse = work.workId === "pu1_prea1" ? undefined : "Friendly Farm";
    work.characters = detectNames(source.knowledge.flatMap(row => row.canonicalExamples ?? []).join(" "), farmNames);
    work.synopsis = source.documents.flatMap(doc => doc.context ?? []).find(Boolean);
    work.themeIds = taxonomyIds("themes", [...(syllabusThemes[work.order] ?? []), ...themesFor(work.title, context)]);
  }
  work.skillDimensionIds = taxonomyIds("skillDimensions", ["listening_comprehension", "decoding_reading", "oral_expression", "written_spelling"]);
  work.conflictFlag = profile.atoms.some(atom => atom.conflictFlag) || undefined;
  work.mediaStatus = source.videos.length ? source.videos.every(video => Boolean(asset(video.assetId).durationMs)) ? "ready" : "missing" : undefined;
}
