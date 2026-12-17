import type { GraphConcept, KnowledgeGraphPackage, LearningAtom } from "@education-software/contracts/graph-protocol";
import type { SourceAnchor } from "@education-software/contracts/resource-index";
import { computeStats, lemmaLinks } from "./derived.js";

export function isTeacherOnlyAsset({ localRelPath }: { localRelPath?: string | null }): boolean {
  return /教案|指引单|lesson[ _-]*plan|teacher(?:['’]?s)?[ _-]*book|pu[ _-]*1[ _-]*tb\b/i.test(localRelPath ?? "");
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
  const candidates = pkg.concepts.filter(c => !isTeacherMetaConcept(c));
  const allowed = new Set(candidates.map(c => c.conceptId));
  const evidence = new Map<string, SourceAnchor>();
  const appearances: KnowledgeGraphPackage["appearances"] = [];
  for (const item of pkg.appearances) {
    const atom = byId.get(item.atomId);
    if (!atom || !allowed.has(item.conceptId)) continue;
    let appearance = item;
    if (!atomIds.has(item.atomId) || teacherAnchor(item.sourceAnchor)) {
      const target = primary.get(atom.workId);
      if (!target) continue;
      appearance = { ...item, atomId: target.atomId, sourceAnchor: reanchor(item.sourceAnchor, target.sourceAnchor) };
    }
    appearances.push(appearance);
    evidence.set(item.conceptId, appearance.sourceAnchor);
  }
  const concepts = candidates.filter(c => evidence.has(c.conceptId)).map(cleanDisplay);
  const traps = pkg.traps.flatMap(trap => {
    const conceptIds = trap.conceptIds.filter(id => evidence.has(id));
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
    conceptAliases: pkg.conceptAliases.filter(a => evidence.has(a.canonicalKey)),
    edges: pkg.edges.filter(e => e.type === "precedes" || e.type === "continues_story"
      || evidence.has(e.fromId) && evidence.has(e.toId)),
    textChunks: pkg.textChunks?.filter(chunk => atomIds.has(chunk.atomId)),
    conceptStats: computeStats({ works: pkg.works, atoms, appearances, concepts }),
    crossSubtypeLemmaLinks: lemmaLinks(concepts),
  };
}
