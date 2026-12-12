import { CONTRACT_SCHEMA_VERSION } from "@education-software/contracts";
import type { GraphConcept, GraphEdge, GraphSeries, GraphTaxonomies, GraphWork } from "@education-software/contracts/graph-protocol";
import type { SeriesGraph, WorkProfile } from "@education-software/contracts/pipeline-protocols";
import { assertAcyclicRequires, DEFAULT_ENGLISH_TAXONOMIES } from "@education-software/knowledge-graph";
import { checkContract } from "../contract.js";
import { baseLexeme, normalizePrototype } from "./canonical-key.js";
import { unique, wordsIn } from "./profile.js";
import { refineWithLlm, type AsyncSeriesGraphOptions } from "./step2-llm.js";

export interface SeriesGraphOptions {
  refineSeriesGraph?: (graph: SeriesGraph) => SeriesGraph;
  generatedAt?: string;
}

export function conceptPairKey(edge: GraphEdge): string {
  return JSON.stringify([edge.type, edge.fromId, edge.toId]);
}

function byPrototype(concepts: readonly GraphConcept[]): Map<string, GraphConcept[]> {
  const groups = new Map<string, GraphConcept[]>();
  for (const concept of concepts) {
    const list = groups.get(concept.prototype) ?? [];
    list.push(concept);
    groups.set(concept.prototype, list);
  }
  return groups;
}

function mergeConcept(previous: GraphConcept, current: GraphConcept): GraphConcept {
  if (previous.sense !== current.sense || previous.language !== current.language || previous.subtype !== current.subtype
    || previous.prototype !== current.prototype || (previous.grammarPragmaticsBucketId && current.grammarPragmaticsBucketId
      && previous.grammarPragmaticsBucketId !== current.grammarPragmaticsBucketId)) {
    throw new Error(`Inconsistent concept definitions: ${current.conceptId}`);
  }
  return { ...previous, displayText: previous.displayText ?? current.displayText,
    meaningBrief: previous.meaningBrief ?? current.meaningBrief,
    grammarPragmaticsBucketId: previous.grammarPragmaticsBucketId ?? current.grammarPragmaticsBucketId,
    examples: previous.examples || current.examples ? unique([...(previous.examples ?? []), ...(current.examples ?? [])]) : undefined };
}

function continuationNote(previous: GraphWork, next: GraphWork): string {
  const cast = previous.characters?.filter(name => next.characters?.includes(name)) ?? [];
  const recap = previous.synopsis?.trim().replace(/\s+/g, " ").match(/^.{1,140}?[.!?](?=\s|$)/)?.[0] ?? previous.title;
  return `${cast.length ? cast.join(", ") : previous.storyUniverse}: ${recap}`;
}

function addStoryEdges(works: readonly GraphWork[], add: (edge: GraphEdge) => void): void {
  const previousByThread = new Map<string, GraphWork>();
  for (const work of works) {
    const threads = [
      ...(work.storyUniverse ? [`universe:${work.storyUniverse}`] : []),
      ...(work.characters ?? []).map(character => `character:${character}`),
    ];
    // An established universe provides the nearest prior work. Character-only threads may skip unrelated works.
    const universe = work.storyUniverse && previousByThread.get(`universe:${work.storyUniverse}`);
    const previous = universe ? [universe] : unique(threads.flatMap(thread => previousByThread.get(thread) ?? []));
    for (const from of previous) add({
      type: "continues_story", fromId: from.workId, toId: work.workId, note: continuationNote(from, work),
    });
    for (const thread of threads) previousByThread.set(thread, work);
  }
}

const prerequisites: ReadonlyArray<readonly [string, string]> = [
  ["be_verb", "be_description"], ["have_got_affirmative", "have_got_question"],
  ["like_statements", "do_you_like"], ["like_statements", "does_like"], ["there_affirmative", "there_question"],
  ["want_statements", "want_questions"], ["can_ability", "can_short_answer"],
  ["plurals_determiners", "demonstratives"], ["plurals_determiners", "there_is_are"],
  ["be_verb", "present_continuous_statement"], ["verb_ing_form", "present_continuous_statement"],
  ["present_continuous_statement", "present_continuous_wh"], ["present_continuous_statement", "present_continuous_yes_no"],
];
const confusable: ReadonlyArray<readonly [string, string]> = [
  ["pencil", "pen"], ["he", "she"], ["is", "are"], ["this", "that"], ["these", "those"], ["do", "does"],
  ["has_got", "have_got"], ["some", "any"], ["in", "on"], ["on", "under"], ["big", "small"], ["long", "short"],
  ["old", "young"], ["happy", "sad"], ["here", "there"], ["watch", "clock"],
  ["bath", "bathroom"], ["bed", "bedroom"], ["in_front_of", "behind"], ["can_ability", "can_permission"],
];

function knowledgeEdges(graph: SeriesGraph, add: (edge: GraphEdge) => void): void {
  const grouped = byPrototype(graph.concepts);
  const edge = (type: GraphEdge["type"], fromId: string, toId: string) => {
    if (fromId === toId) return;
    const ordered = type === "confusable_with" || type === "polysemy_link" ? [fromId, toId].sort() : [fromId, toId];
    add({ type, fromId: ordered[0], toId: ordered[1] });
  };
  for (const matches of grouped.values()) {
    for (const [i, from] of matches.entries()) {
      for (const to of matches.slice(i + 1)) {
        if (from.language === to.language && from.subtype === to.subtype && from.sense && to.sense && from.sense !== to.sense) {
          edge("polysemy_link", from.conceptId, to.conceptId);
        }
      }
    }
  }
  for (const [first, second] of confusable) {
    for (const from of grouped.get(first) ?? []) for (const to of grouped.get(second) ?? []) {
      if (first !== "watch" || from.sense === "noun") edge("confusable_with", from.conceptId, to.conceptId);
    }
  }
  const byId = new Map(graph.concepts.map(concept => [concept.conceptId, concept]));
  for (const trap of graph.traps) {
    const examples = [trap.exampleWrong, trap.exampleRight].map(text => `_${normalizePrototype(text ?? "")}_`);
    const explicit = (concept: GraphConcept, example: string) => [concept.prototype, normalizePrototype(concept.displayText ?? "")]
      .some(term => term && example.includes(`_${term}_`));
    const changedSide = (concept: GraphConcept) => Number(explicit(concept, examples[0])) - Number(explicit(concept, examples[1]));
    const concepts = trap.conceptIds.map(id => byId.get(id)!);
    for (const [index, from] of concepts.entries()) for (const to of concepts.slice(index + 1)) {
      if (from.subtype === to.subtype && (from.prototype !== to.prototype || from.sense === to.sense)
        && (from.grammarPragmaticsBucketId && from.grammarPragmaticsBucketId === to.grammarPragmaticsBucketId
          || changedSide(from) * changedSide(to) === -1)) edge("confusable_with", from.conceptId, to.conceptId);
    }
  }

  const textbook = graph.series.genre === "structured_textbook";
  if (textbook) for (const [first, second] of prerequisites) {
    for (const from of grouped.get(first) ?? []) for (const to of grouped.get(second) ?? []) {
      if (from.subtype === "grammar" && to.subtype === "grammar") edge("requires", from.conceptId, to.conceptId);
    }
  }

  const chunksByBucket = new Map<string, GraphConcept[]>();
  for (const concept of graph.concepts.filter(item => item.subtype === "chunk" && item.grammarPragmaticsBucketId)) {
    const id = concept.grammarPragmaticsBucketId!;
    const group = chunksByBucket.get(id) ?? [];
    group.push(concept);
    chunksByBucket.set(id, group);
  }
  for (const rule of graph.concepts) {
    if (rule.subtype === "phonics") {
      const exampleKeys = unique((rule.examples ?? []).flatMap(wordsIn).map(word => baseLexeme(normalizePrototype(word))))
        .filter(key => !/^[aeiou]_e$/.test(rule.prototype) || new RegExp(`${rule.prototype[0]}[^aeiou]+e$`).test(key));
      for (const key of exampleKeys) for (const word of grouped.get(key) ?? []) {
        if (word.subtype !== "lexeme" && word.subtype !== "sight_word") continue;
        edge("combines_with", rule.conceptId, word.conceptId);

      }
    }
    if ((rule.subtype === "grammar" || rule.subtype === "pragmatics") && rule.grammarPragmaticsBucketId) {
      const examples = (rule.examples ?? []).map(normalizePrototype);
      for (const chunk of chunksByBucket.get(rule.grammarPragmaticsBucketId) ?? []) {
        if (examples.some(example => `_${example}_`.includes(`_${chunk.prototype}_`))) {
          edge("combines_with", rule.conceptId, chunk.conceptId);
        }
      }
    }
  }
}

function validateClosure(graph: SeriesGraph, series: GraphSeries, profiles: readonly WorkProfile[]): void {
  const { seriesId, genre } = series;
  if (graph.series.seriesId !== seriesId || graph.series.genre !== genre) throw new Error("Refinement changed the series identity");
  const expect = (condition: boolean, id: string) => {
    if (!condition) throw new Error(`${seriesId}: graph reference is not closed: ${id}`);
  };
  const inputWorks = new Set(profiles.map(profile => profile.work.workId));
  const works = new Map(graph.works.map(work => [work.workId, work]));
  const atoms = new Map(graph.atoms.map(atom => [atom.atomId, atom]));
  const concepts = new Set(graph.concepts.map(concept => concept.conceptId));
  const assets = new Set(graph.resourceAssets.map(asset => asset.assetId));
  const inputAssets = new Set(profiles.flatMap(profile => profile.resourceAssets.map(asset => asset.assetId)));
  expect(inputWorks.size === profiles.length && works.size === inputWorks.size && works.size === graph.works.length, "works");
  expect(atoms.size === graph.atoms.length && concepts.size === graph.concepts.length, "atoms or concepts");
  expect(assets.size === graph.resourceAssets.length && graph.resourceAssets.every(asset => inputAssets.has(asset.assetId)), "assets");
  const taxonomy = Object.fromEntries(Object.entries(graph.taxonomies).map(([kind, entries]) =>
    [kind, new Set(entries.map(({ id }: { id: string }) => id))])) as Record<keyof GraphTaxonomies, Set<string>>;
  const controlled = (kind: keyof GraphTaxonomies, ids: string[]) =>
    ids.forEach(id => expect(taxonomy[kind].has(id), id));
  const anchor = (ref: { assetId: string; unitOrBookId?: string }) => {
    expect(assets.has(ref.assetId), ref.assetId);
    if (ref.unitOrBookId) expect(works.has(ref.unitOrBookId), ref.unitOrBookId);
  };
  for (const work of graph.works) {
    expect(work.seriesId === seriesId && inputWorks.has(work.workId), work.workId);
    controlled("themes", work.themeIds);
    controlled("skillDimensions", work.skillDimensionIds);
    controlled("strategies", work.strategyIds);
    for (const erratum of work.errata ?? []) if (erratum.sourceAnchor) anchor(erratum.sourceAnchor);
  }
  for (const atom of graph.atoms) {
    expect(works.has(atom.workId), atom.atomId);
    anchor(atom.sourceAnchor);
    if (atom.sourceAnchor.unitOrBookId) expect(atom.sourceAnchor.unitOrBookId === atom.workId, atom.atomId);
    controlled("interactionForms", [atom.interactionFormId, atom.preparedAdaptationDraft?.interactionFormId]
      .filter(id => id !== undefined));
    controlled("skillDimensions", atom.skillDimensionIds ?? []);
    controlled("strategies", atom.strategyIds ?? []);
    if (atom.preparedAdaptationDraft) anchor(atom.preparedAdaptationDraft.sourceAnchor);
    for (const slice of atom.preparedMediaSlices ?? []) anchor(slice.sourceAnchor);
  }
  for (const concept of graph.concepts) if (concept.grammarPragmaticsBucketId) {
    controlled("grammarPragmaticsBuckets", [concept.grammarPragmaticsBucketId]);
  }
  for (const appearance of graph.appearances) {
    expect(atoms.has(appearance.atomId) && concepts.has(appearance.conceptId), appearance.atomId);
    anchor(appearance.sourceAnchor);
  }
  for (const trap of graph.traps) {
    trap.conceptIds.forEach(id => expect(concepts.has(id), id));
    trap.evidenceAnchors.forEach(anchor);
  }
  for (const edge of graph.edges) {
    const { type, fromId, toId } = edge;
    expect((edge.sourceSeriesIds ?? []).every(id => id === seriesId), fromId);
    if (type === "continues_story") expect(works.has(fromId) && works.has(toId), fromId);
    else if (type === "precedes") expect((works.has(fromId) && works.has(toId)) ||
      (atoms.has(fromId) && atoms.has(toId) && atoms.get(fromId)!.workId === atoms.get(toId)!.workId), fromId);
    else expect(concepts.has(fromId) && concepts.has(toId) && (type !== "requires" || genre === "structured_textbook"), fromId);
  }
}

function buildSkeleton(
  series: GraphSeries, profiles: readonly WorkProfile[], taxonomies: GraphTaxonomies,
  useRules: boolean, generatedAt = new Date().toISOString(),
): SeriesGraph {
  if (!profiles.length || profiles.some(profile => profile.work.seriesId !== series.seriesId)) {
    throw new Error(`Step 2 requires work profiles from exactly ${series.seriesId}`);
  }
  const ordered = [...profiles].sort((a, b) => a.work.order - b.work.order || a.work.workId.localeCompare(b.work.workId, "en"));
  const graph: SeriesGraph = {
    schemaVersion: CONTRACT_SCHEMA_VERSION, generatedAt, taxonomies, series,
    works: ordered.map(profile => profile.work), atoms: [], concepts: [], appearances: [], traps: [], edges: [], resourceAssets: [],
  };
  const assets = new Map<string, WorkProfile["resourceAssets"][number]>();
  const concepts = new Map<string, GraphConcept>();
  const edges = new Map<string, GraphEdge>();
  const add = (edge: GraphEdge) => edges.set(conceptPairKey(edge), edge);
  const precedes = (ids: string[]) => ids.slice(1).forEach((id, index) => add({ type: "precedes", fromId: ids[index], toId: id }));
  precedes(graph.works.map(work => work.workId));
  if (useRules) addStoryEdges(graph.works, add);

  for (const profile of ordered) {
    const atoms = [...profile.atoms].sort((a, b) => a.order - b.order || a.atomId.localeCompare(b.atomId, "en"));
    const atomOrder = new Map(atoms.map((atom, i) => [atom.atomId, i]));
    graph.atoms.push(...atoms);
    precedes(atoms.map(atom => atom.atomId));
    graph.appearances.push(...[...profile.appearances].sort((a, b) =>
      (atomOrder.get(a.atomId) ?? Infinity) - (atomOrder.get(b.atomId) ?? Infinity)
      || (a.sourceAnchor.startMs ?? a.sourceAnchor.pdfPage ?? 0) - (b.sourceAnchor.startMs ?? b.sourceAnchor.pdfPage ?? 0)
      || a.conceptId.localeCompare(b.conceptId, "en")));
    graph.traps.push(...profile.traps);
    for (const asset of profile.resourceAssets) if (!assets.has(asset.assetId)) assets.set(asset.assetId, asset);
    for (const concept of profile.concepts) {
      const previous = concepts.get(concept.conceptId);
      concepts.set(concept.conceptId, previous ? mergeConcept(previous, concept) : concept);
    }
  }
  graph.resourceAssets = [...assets.values()];
  graph.concepts = [...concepts.values()];
  if (useRules) knowledgeEdges(graph, add);
  graph.edges = [...edges.values()];
  return graph;
}

function validateSeriesGraph(result: SeriesGraph, series: GraphSeries, profiles: readonly WorkProfile[]): SeriesGraph {
  checkContract("seriesGraph", result, series.seriesId);
  validateClosure(result, series, profiles);
  assertAcyclicRequires(result.edges);
  return result;
}

export function buildSeriesGraph(
  series: GraphSeries, profiles: readonly WorkProfile[], taxonomies = DEFAULT_ENGLISH_TAXONOMIES,
  options: SeriesGraphOptions = {},
): SeriesGraph {
  const graph = buildSkeleton(series, profiles, taxonomies, true, options.generatedAt);
  const result = options.refineSeriesGraph ? options.refineSeriesGraph(structuredClone(graph)) : graph;
  return validateSeriesGraph(result, series, profiles);
}

export async function buildSeriesGraphAsync(
  series: GraphSeries, profiles: readonly WorkProfile[], taxonomies = DEFAULT_ENGLISH_TAXONOMIES,
  options: AsyncSeriesGraphOptions = { semanticMode: "rule" },
): Promise<SeriesGraph> {
  const graph = buildSkeleton(series, profiles, taxonomies, options.semanticMode === "rule", options.generatedAt);
  if (options.semanticMode === "llm") graph.edges.push(...await refineWithLlm(graph, options));
  const result = options.refineSeriesGraph ? await options.refineSeriesGraph(structuredClone(graph)) : graph;
  return validateSeriesGraph(result, series, profiles);
}
