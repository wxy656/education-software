import { classifyEnglishPhonics, isExcludedAtlasGrammar, resolveEnglishGrammarStation } from "@education-software/contracts";
import type { GraphConcept, KnowledgeGraphPackage, LearningAtom } from "@education-software/contracts/graph-protocol";
import type { SourceAnchor } from "@education-software/contracts/resource-index";
import { computeStats, lemmaLinks } from "./derived.js";

export function isTeacherOnlyAsset({ localRelPath, mediaKind }: { localRelPath?: string | null; mediaKind?: string | null }): boolean {
  if (mediaKind && ["audio", "video", "subtitle", "image"].includes(mediaKind)) return false;
  const normalized = (localRelPath ?? "").replace(/(?:^|\/)RAZ配套教案(?=\/)/gi, "");
  return /教案|指引单|lesson[ _-]*plan|teacher(?:['’]?s)?[ _-]*book|pu[ _-]*1[ _-]*tb\b/i.test(normalized);
}

const metaTargets = new Set([
  "blend_phonemes", "segment_phonemes", "phoneme_blending", "phoneme_segmentation", "blend_and_segment_phonemes", "alphabetical_order",
  "meaning_of_chinese_characters", "reading_strategy", "comprehension_skill", "phonemic_awareness",
  "phonological_awareness", "content_vocabulary", "word_awareness", "alphabetizing", "sound_discrimination",
  "segment_syllables", "segment_onset_and_rime", "blend_onset_and_rime", "categorize_words",
]);

export function isTeacherMetaConcept({ prototype, displayText }: Pick<GraphConcept, "prototype" | "displayText">): boolean {
  return [prototype, displayText].some(value => {
    if (!value) return false;
    const text = value.toLowerCase().replace(/[_-]+/g, " ").replace(/^[•\s]+|[.\s]+$/g, "");
    return metaTargets.has(text.replace(/\s+/g, "_"))
      || /^(?:ask|have|tell|help|encourage|remind|invite|instruct|show) (?:the )?(?:students|children|class|volunteers)\b/.test(text)
      || /^(?:ask them to|students (?:will|should|can)|explain (?:that|to students)|discuss with students|write the words)\b/.test(text)
      || /\b(?:call on students|periodically stop and explain)\b/.test(text);
  });
}

export function mergeSyllabus(previous: GraphConcept, current: GraphConcept) {
  const tiers = [previous.syllabusTier, current.syllabusTier];
  const syllabusTier = tiers.includes("core") ? "core" : tiers.includes("supporting") ? "supporting" : tiers.find(Boolean);
  const themeIds = [...new Set([...(previous.themeIds ?? []), ...(current.themeIds ?? [])])];
  return { ...(syllabusTier && { syllabusTier }), ...(themeIds.length && { themeIds }) };
}

function cleanDisplay(concept: GraphConcept): GraphConcept {
  const text = concept.displayText;
  const label = text?.split(/\s*[｜|：:]\s*(?=\p{Script=Han})/u, 1)[0].trim();
  return label && label !== text ? { ...concept, displayText: label } : concept;
}

function priority(atom: LearningAtom): number {
  if (atom.atomId.endsWith(":student_book")) return 0;
  const rank = ["student_book", "textbook_pages", "home_booklet", "reader_text"].indexOf(atom.atomType);
  return rank < 0 ? 4 : rank;
}

export function normalizeVocabularyTier(c: GraphConcept, textbook: boolean): GraphConcept {
  if (c.language !== "en" || !["lexeme", "chunk", "sight_word"].includes(c.subtype)) return c;
  if (!c.syllabusTier || (c.syllabusTier === "core" && !textbook)) return { ...c, syllabusTier: "supporting" };
  return c;
}

function atlasConcept(c: GraphConcept) {
  const single = { key: c.conceptId, concept: c, canonical: c.prototype };
  if (c.language !== "en") return single;
  if (c.subtype === "grammar" && c.prototype === "homophones") c = { ...c, subtype: "phonics", taxonomyRuleId: "homophones" };
  if (c.subtype === "grammar") {
    const match = resolveEnglishGrammarStation(c);
    if (!match) return single;
    const { station, platform } = match;
    const concept: GraphConcept = {
      ...c, displayText: platform.title + " · " + platform.formula, meaningBrief: platform.title,
      syllabusTier: station.tier === "core" ? "core" : "supporting",
    };
    return { key: platform.platformId, concept, canonical: platform.canonicalPrototype };
  }
  if (c.subtype === "phonics") {
    const sound = classifyEnglishPhonics(c);
    return { key: "phonics:" + sound.ruleId, canonical: sound.ruleId, concept: {
      ...c, taxonomyRuleId: sound.ruleId, taxonomyGroupId: sound.groupId, displayText: sound.displayText, meaningBrief: sound.title,
    } };
  }
  if (c.subtype === "pragmatics" && c.taxonomyRuleId) {
    return { key: "pragmatics:" + c.taxonomyRuleId, canonical: c.taxonomyRuleId, concept: c };
  }
  return single;
}

function mergeConcepts(candidates: GraphConcept[], textbook: Set<string>) {
  const groups = new Map<string, ReturnType<typeof atlasConcept>[]>();
  for (const c of candidates) {
    const entry = atlasConcept(normalizeVocabularyTier(c, textbook.has(c.conceptId)));
    const group = groups.get(entry.key);
    if (group) group.push(entry);
    else groups.set(entry.key, [entry]);
  }
  const redirects = new Map<string, string>();
  const concepts: GraphConcept[] = [];
  const rank = ({ concept, canonical }: ReturnType<typeof atlasConcept>) =>
    Number(concept.prototype === canonical) * 2 + Number(textbook.has(concept.conceptId) && concept.syllabusTier === "core");
  for (const group of groups.values()) {
    if (group.length === 1) {
      concepts.push(group[0].concept);
      continue;
    }
    group.sort((a, b) => rank(b) - rank(a) || a.concept.conceptId.localeCompare(b.concept.conceptId));
    let { concept } = group[0];
    for (const { concept: other } of group.slice(1)) {
      redirects.set(other.conceptId, concept.conceptId);
      concept = { ...concept, ...mergeSyllabus(concept, other) };
    }
    const examples = [...new Set(group.flatMap(entry => entry.concept.examples ?? []))];
    concepts.push(examples.length ? { ...concept, examples } : concept);
  }
  return { concepts, redirects };
}

export function sanitizeKnowledgeGraphPackage(pkg: KnowledgeGraphPackage): KnowledgeGraphPackage {
  const teacherIds = new Set(pkg.resourceAssets.filter(isTeacherOnlyAsset).map(a => a.assetId));
  const retained = new Set<string>();
  const primary = new Map<string, LearningAtom>();
  const byId = new Map(pkg.atoms.map(atom => [atom.atomId, atom]));
  const atoms = pkg.atoms.filter(atom => atom.atomType !== "guide"
    && !(atom.atomType === "source_reference" && teacherIds.has(atom.sourceAnchor.assetId)));
  for (const atom of atoms) {
    retained.add(atom.sourceAnchor.assetId);
    if (atom.preparedAdaptationDraft) retained.add(atom.preparedAdaptationDraft.sourceAnchor.assetId);
    for (const slice of atom.preparedMediaSlices ?? []) retained.add(slice.sourceAnchor.assetId);
    const current = primary.get(atom.workId);
    if (!current || priority(atom) < priority(current)) primary.set(atom.workId, atom);
  }
  const atomIds = new Set(atoms.map(a => a.atomId));
  const guideWorks = new Map<string, string>();
  for (const atom of pkg.atoms) {
    if (atom.atomType !== "guide") continue;
    const id = atom.sourceAnchor.assetId;
    guideWorks.set(id, atom.workId);
    if (!retained.has(id)) teacherIds.add(id);
  }
  const teacherAnchor = (anchor: SourceAnchor) => teacherIds.has(anchor.assetId) || isTeacherOnlyAsset(anchor);
  const reanchor = (anchor: SourceAnchor, target: SourceAnchor): SourceAnchor => ({
    ...target, ...(anchor.quote && { quote: anchor.quote }), ...(anchor.originalItemNo && { originalItemNo: anchor.originalItemNo }),
  });
  const candidates = pkg.concepts.filter(c => !isTeacherMetaConcept(c)
    && !(c.language === "en" && (c.subtype === "grammar" || c.subtype === "pragmatics") && isExcludedAtlasGrammar(c)));
  const allowed = new Set(candidates.map(c => c.conceptId));
  const evidence = new Map<string, SourceAnchor>();
  const textbooks = new Set(pkg.series.filter(s => s.genre === "structured_textbook").map(s => s.seriesId));
  const textbookWorks = new Set(pkg.works.filter(w => textbooks.has(w.seriesId)).map(w => w.workId));
  const textbook = new Set<string>();
  const retainedAppearances: KnowledgeGraphPackage["appearances"] = [];
  for (const item of pkg.appearances) {
    const atom = byId.get(item.atomId);
    if (!atom || !allowed.has(item.conceptId)) continue;
    let appearance = item;
    if (!atomIds.has(item.atomId) || teacherAnchor(item.sourceAnchor)) {
      const target = primary.get(atom.workId);
      if (!target) continue;
      appearance = { ...item, atomId: target.atomId, sourceAnchor: reanchor(item.sourceAnchor, target.sourceAnchor) };
    }
    if (textbookWorks.has(atom.workId)) textbook.add(item.conceptId);
    retainedAppearances.push(appearance);
    evidence.set(item.conceptId, appearance.sourceAnchor);
  }
  const { concepts, redirects } = mergeConcepts(candidates.filter(c => evidence.has(c.conceptId)).map(cleanDisplay), textbook);
  const canonical = (id: string) => redirects.get(id) ?? id;
  const remap = (ids: string[]) => [...new Set(ids.filter(id => evidence.has(id)).map(canonical))];
  const conceptAliases = pkg.conceptAliases.filter(a => evidence.has(a.canonicalKey))
    .map(a => ({ ...a, canonicalKey: canonical(a.canonicalKey) }));
  for (const [aliasKey, canonicalKey] of redirects) conceptAliases.push({ aliasKey, canonicalKey });
  const appearances = [...new Map(retainedAppearances.map(item => {
    const appearance = { ...item, conceptId: canonical(item.conceptId) };
    return [JSON.stringify(appearance), appearance];
  })).values()];
  const stations = new Map(concepts.filter(c => c.language === "en" && c.subtype === "grammar")
    .map(c => [c.conceptId, resolveEnglishGrammarStation(c)]));
  const extensions = new Set(pkg.edges.filter(e => e.type === "extends")
    .map(e => JSON.stringify([canonical(e.fromId), canonical(e.toId)])));
  const edges = new Map<string, KnowledgeGraphPackage["edges"][number]>();
  for (const edge of pkg.edges) {
    const progression = edge.type === "precedes" || edge.type === "continues_story";
    if (!progression && (!evidence.has(edge.fromId) || !evidence.has(edge.toId))) continue;
    const fromId = canonical(edge.fromId), toId = canonical(edge.toId);
    if (fromId === toId) continue;
    const from = stations.get(fromId), to = stations.get(toId);
    const reverse = edge.type === "extends" && from && to && from.station === to.station
      && from.platform.code > to.platform.code && extensions.has(JSON.stringify([toId, fromId]));
    const type = reverse ? "related_to" : edge.type;
    const key = JSON.stringify([type, fromId, toId, edge.conflictType]);
    const previous = edges.get(key);
    const sources = [...new Set([...(previous?.sourceSeriesIds ?? []), ...(edge.sourceSeriesIds ?? [])])];
    const notes = [...new Set([previous?.note, edge.note].filter(Boolean))];
    edges.set(key, { ...edge, type, fromId, toId, ...(sources.length && { sourceSeriesIds: sources }),
      ...(notes.length && { note: notes.join("\n") }) });
  }
  const traps = pkg.traps.flatMap(trap => {
    const conceptIds = remap(trap.conceptIds);
    if (!conceptIds.length) return [];
    const evidenceAnchors = trap.evidenceAnchors.map(anchor => {
      if (!teacherAnchor(anchor)) return anchor;
      const workId = anchor.unitOrBookId ?? guideWorks.get(anchor.assetId);
      return reanchor(anchor, primary.get(workId ?? "")?.sourceAnchor ?? evidence.get(conceptIds[0])!);
    });
    return [{ ...trap, conceptIds, evidenceAnchors }];
  });
  const works = pkg.works.map(work => work.errata ? {
    ...work, errata: work.errata.map(entry => entry.sourceAnchor && teacherAnchor(entry.sourceAnchor)
      ? { note: entry.note } : entry),
  } : work);
  return {
    ...pkg, works, atoms, concepts, appearances, traps,
    resourceAssets: pkg.resourceAssets.filter(a => !teacherIds.has(a.assetId) || retained.has(a.assetId)),
    conceptAliases, edges: [...edges.values()],
    ...(pkg.lessons && { lessons: pkg.lessons.map(lesson => ({ ...lesson, conceptIds: remap(lesson.conceptIds) })) }),
    ...(pkg.exerciseSets && { exerciseSets: pkg.exerciseSets.map(set => ({
      ...set, conceptIds: remap(set.conceptIds), sections: set.sections.map(section => ({
        ...section, items: section.items.map(item => ({ ...item, conceptIds: remap(item.conceptIds) })),
      })),
    })) }),
    textChunks: pkg.textChunks?.filter(chunk => atomIds.has(chunk.atomId)),
    conceptStats: computeStats({ works: pkg.works, atoms, appearances, concepts }),
    crossSubtypeLemmaLinks: lemmaLinks(concepts),
  };
}
