import type { GraphConcept, KnowledgeGraphPackage } from "@education-software/contracts/graph-protocol";
import { normalizeLemma } from "./schema.js";

export function computeStats({ works, atoms, appearances, concepts }: Pick<KnowledgeGraphPackage,
  "works" | "atoms" | "appearances" | "concepts">) {
  const workByAtom = new Map(atoms.map(atom => [atom.atomId, atom.workId]));
  const seriesByWork = new Map(works.map(work => [work.workId, work.seriesId]));
  const counts = new Map(concepts.map(({ conceptId }) => [conceptId, {
    corpus: new Set<string>(), focus: new Set<string>(), contextCount: 0,
  }]));
  for (const { conceptId, atomId, pedagogicalRole } of appearances) {
    const count = counts.get(conceptId)!;
    const workId = workByAtom.get(atomId)!;
    count.contextCount++;
    count.corpus.add(workId);
    if (pedagogicalRole !== "incidental") count.focus.add(workId);
  }
  const idf = (df: number) => Math.round((Math.log((works.length + 1) / (df + 1)) + 1) * 10000) / 10000;
  return [...counts].map(([conceptId, { corpus, focus, contextCount }]) => {
    const series = new Map<string, number>();
    for (const workId of corpus) {
      const id = seriesByWork.get(workId)!;
      series.set(id, (series.get(id) ?? 0) + 1);
    }
    return {
      conceptId, corpusWorkDf: corpus.size, focusWorkDf: focus.size, seriesCount: series.size,
      perSeriesWorkCount: Object.fromEntries(series), contextCount, corpusIdf: idf(corpus.size), focusIdf: idf(focus.size),
    };
  });
}

export function lemmaLinks(concepts: GraphConcept[]) {
  const lexemes = new Map<string, string[]>();
  for (const concept of concepts) {
    if (concept.subtype !== "lexeme") continue;
    const lemma = normalizeLemma(concept.lemma ?? concept.prototype);
    const ids = lexemes.get(lemma) ?? [];
    ids.push(concept.conceptId);
    lexemes.set(lemma, ids);
  }
  return concepts.filter(c => c.subtype === "sight_word").flatMap(concept => {
    const lemma = normalizeLemma(concept.lemma ?? concept.prototype);
    return (lexemes.get(lemma) ?? []).map(lexemeConceptId => ({
      lemma, sightWordConceptId: concept.conceptId, lexemeConceptId,
    }));
  });
}
