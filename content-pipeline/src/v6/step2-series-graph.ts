import { join } from "node:path";
import { CONTRACT_SCHEMA_VERSION } from "@education-software/contracts";
import type { GraphConcept, GraphEdge, GraphSeries, GraphTaxonomies, GraphWork } from "@education-software/contracts/graph-protocol";
import type { SeriesGraph, WorkProfile } from "@education-software/contracts/pipeline-protocols";
import { assertAcyclicExtends, assertAcyclicRequires, DEFAULT_ENGLISH_TAXONOMIES, mergeSyllabus } from "@education-software/knowledge-graph";
import { checkContract } from "../contract.js";
import { baseLexeme, grammarRuleId, normalizePrototype, taxonomyFields } from "./canonical-key.js";
import { unique, wordsIn } from "./profile.js";
import { scanText } from "./step2-text-scan.js";
import { artifactIdOf, computeDigest, evaluateArtifact, writeArtifact } from "../pipeline/artifacts.js";
import { syncArtifact } from "./step1-pipeline.js";
import { mergeWithLlm, relationsWithLlm, replayAliases, storyWithLlm, storyWorks, type AsyncSeriesGraphOptions } from "./step2-llm.js";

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
    || previous.prototype !== current.prototype) {
    throw new Error(`Inconsistent concept definitions: ${current.conceptId}`);
  }
  const preferred = grammarRuleId(current.prototype, current.displayText);
  const rule = current.taxonomyRuleId === preferred && preferred ? preferred : previous.taxonomyRuleId ?? current.taxonomyRuleId;
  return { ...previous, displayText: previous.displayText ?? current.displayText,
    meaningBrief: previous.meaningBrief ?? current.meaningBrief,
    ...taxonomyFields(rule), ...mergeSyllabus(previous, current),
    examples: previous.examples || current.examples ? unique([...(previous.examples ?? []), ...(current.examples ?? [])]) : undefined };
}

function continuationNote(previous: GraphWork, next: GraphWork): string {
  const cast = previous.characters?.filter(name => next.characters?.includes(name)) ?? [];
  const recap = previous.synopsis?.trim().replace(/\s+/g, " ").match(/^.{1,140}?[.!?](?=\s|$)/)?.[0] ?? previous.title;
  return `${cast.length ? cast.join(", ") : previous.storyUniverse}: ${recap}`;
}

function storyCandidates(works: readonly GraphWork[]): GraphEdge[] {
  const edges: GraphEdge[] = [];
  for (const [i, work] of works.entries()) {
    const prior = works.slice(0, i).reverse().filter(from => from.order < work.order);
    const universe = (from: GraphWork) => Boolean(work.storyUniverse && work.storyUniverse === from.storyUniverse);
    const cast = (from: GraphWork) => work.characters?.some(name => from.characters?.includes(name));
    const arc = work.storyArcNote?.trim() ? prior.filter(from => universe(from) || cast(from)).slice(0, 2) : [];
    for (const from of unique([prior.find(universe), prior.find(cast), ...arc])) {
      if (from) edges.push({ type: "continues_story", fromId: from.workId, toId: work.workId, note: continuationNote(from, work) });
    }
  }
  return edges;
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

function knowledgeEdges(graph: SeriesGraph) {
  const grouped = byPrototype(graph.concepts);
  for (const matches of grouped.values()) {
    for (const [i, from] of matches.entries()) {
      for (const to of matches.slice(i + 1)) {
        if (from.language === to.language && from.subtype === to.subtype && from.sense && to.sense && from.sense !== to.sense) {
          const [fromId, toId] = [from.conceptId, to.conceptId].sort();
          graph.edges.push({ type: "polysemy_link", fromId, toId });
        }
      }
    }
  }
  return grouped;
}

function ruleRelations(graph: SeriesGraph, grouped: Map<string, GraphConcept[]>): GraphEdge[] {
  const edges = new Map<string, GraphEdge>();
  const edge = (type: GraphEdge["type"], fromId: string, toId: string) => {
    if (fromId === toId) return;
    if (type === "confusable_with" && fromId > toId) [fromId, toId] = [toId, fromId];
    const item = { type, fromId, toId };
    edges.set(conceptPairKey(item), item);
  };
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
        && (from.taxonomyRuleId && from.taxonomyRuleId === to.taxonomyRuleId
          || changedSide(from) * changedSide(to) === -1)) edge("confusable_with", from.conceptId, to.conceptId);
    }
  }

  const textbook = graph.series.genre === "structured_textbook";
  if (textbook) for (const [first, second] of prerequisites) {
    for (const from of grouped.get(first) ?? []) for (const to of grouped.get(second) ?? []) {
      if (from.subtype === "grammar" && to.subtype === "grammar") edge("requires", from.conceptId, to.conceptId);
    }
  }

  if (!textbook && graph.series.genre !== "graded_reader") return [...edges.values()];
  const { grammarRules, pragmaticsFunctions, phonicsRules } = graph.taxonomies;
  const parents = new Map([...grammarRules, ...pragmaticsFunctions, ...phonicsRules].map(rule => [rule.id, rule.parentId]));
  const progression = graph.concepts.filter(c => c.taxonomyRuleId && ["grammar", "pragmatics", "phonics", "chunk"].includes(c.subtype));
  for (const to of progression) {
    const id = to.taxonomyRuleId!;
    const parent = parents.get(id) ?? (/^[aeiou]_e$/.test(id) ? "short_" + id[0] : undefined);
    if (parent) for (const from of progression) {
      if (from.taxonomyRuleId === parent) edge("extends", from.conceptId, to.conceptId);
    }
  }
  const chunksByRule = new Map<string, GraphConcept[]>();
  for (const concept of graph.concepts.filter(item => item.subtype === "chunk" && item.taxonomyRuleId)) {
    const id = concept.taxonomyRuleId!;
    const group = chunksByRule.get(id) ?? [];
    group.push(concept);
    chunksByRule.set(id, group);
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
    if ((rule.subtype === "grammar" || rule.subtype === "pragmatics") && rule.taxonomyRuleId) {
      const examples = (rule.examples ?? []).map(normalizePrototype);
      for (const chunk of chunksByRule.get(rule.taxonomyRuleId) ?? []) {
        if (examples.some(example => `_${example}_`.includes(`_${chunk.prototype}_`))) {
          edge("combines_with", rule.conceptId, chunk.conceptId);
        }
      }
    }
  }
  return [...edges.values()];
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
  for (const { aliasKey, canonicalKey } of graph.conceptAliases ?? []) {
    expect(!concepts.has(aliasKey) && concepts.has(canonicalKey) && aliasKey !== canonicalKey, aliasKey);
  }
  assertAcyclicRequires(graph.edges);
  assertAcyclicExtends(graph.edges);
  const assets = new Set(graph.resourceAssets.map(asset => asset.assetId));
  const inputAssets = new Set(profiles.flatMap(profile => profile.resourceAssets.map(asset => asset.assetId)));
  expect(inputWorks.size === profiles.length && works.size === inputWorks.size && works.size === graph.works.length, "works");
  expect(atoms.size === graph.atoms.length && concepts.size === graph.concepts.length, "atoms or concepts");
  expect(assets.size === graph.resourceAssets.length && graph.resourceAssets.every(asset => inputAssets.has(asset.assetId)), "assets");
  const { versions, ...tables } = graph.taxonomies;
  const taxonomy = Object.fromEntries(Object.entries(tables).map(([kind, entries]) =>
    [kind, new Set(entries.map(({ id }: { id: string }) => id))])) as Record<keyof typeof tables, Set<string>>;
  const controlled = (kind: keyof typeof tables, ids: string[]) =>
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
  for (const concept of graph.concepts) if (concept.taxonomyRuleId) {
    const id = concept.taxonomyRuleId;
    expect(taxonomy.grammarRules.has(id) || taxonomy.pragmaticsFunctions.has(id) || taxonomy.phonicsRules.has(id), id);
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
  generatedAt = new Date().toISOString(),
): SeriesGraph {
  if (!profiles.length || profiles.some(profile => profile.work.seriesId !== series.seriesId)) {
    throw new Error(`Step 2 requires work profiles from exactly ${series.seriesId}`);
  }
  const ordered = [...profiles].sort((a, b) => a.work.order - b.work.order || a.work.workId.localeCompare(b.work.workId, "en"));
  const graph: SeriesGraph = {
    schemaVersion: CONTRACT_SCHEMA_VERSION, generatedAt, taxonomies, series,
    textChunks: ordered.flatMap(profile => profile.textChunks ?? []),
    works: ordered.map(profile => profile.work), atoms: [], concepts: [], appearances: [], traps: [], edges: [], resourceAssets: [],
  };
  const assets = new Map<string, WorkProfile["resourceAssets"][number]>();
  const concepts = new Map<string, GraphConcept>();
  const edges = new Map<string, GraphEdge>();
  const add = (edge: GraphEdge) => edges.set(conceptPairKey(edge), edge);
  const precedes = (ids: string[]) => ids.slice(1).forEach((id, index) => add({ type: "precedes", fromId: ids[index], toId: id }));
  precedes(graph.works.map(work => work.workId));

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
  graph.edges = [...edges.values()];
  return graph;
}

function validateSeriesGraph(result: SeriesGraph, series: GraphSeries, profiles: readonly WorkProfile[]): SeriesGraph {
  checkContract("seriesGraph", result, series.seriesId);
  validateClosure(result, series, profiles);
  return result;
}

export function buildSeriesGraph(
  series: GraphSeries, profiles: readonly WorkProfile[], taxonomies = DEFAULT_ENGLISH_TAXONOMIES,
  options: SeriesGraphOptions = {},
): SeriesGraph {
  const graph = buildSkeleton(series, profiles, taxonomies, options.generatedAt);
  scanText(graph, false).apply();
  const grouped = knowledgeEdges(graph);
  graph.edges.push(...ruleRelations(graph, grouped));
  graph.edges.push(...storyCandidates(graph.works));
  const result = options.refineSeriesGraph ? options.refineSeriesGraph(structuredClone(graph)) : graph;
  return validateSeriesGraph(result, series, profiles);
}

export async function buildSeriesGraphAsync(
  series: GraphSeries, profiles: readonly WorkProfile[], taxonomies = DEFAULT_ENGLISH_TAXONOMIES,
  options: AsyncSeriesGraphOptions = { semanticMode: "rule" },
): Promise<SeriesGraph> {
  const graph = buildSkeleton(series, profiles, taxonomies, options.generatedAt);
  const llm = options.semanticMode === "llm";
  const seriesKey = series.seriesId.replace(/^series:/, "");
  const stage = options.force ? { ...options, cacheDir: undefined } : options;
  const digests: Record<string, string> = {};
  async function artifact<T>(artifactType: string, producerNode: string, input: () => unknown,
    build: () => Promise<T>, dependencies: Record<string, string> = {}, replay?: (data: T) => void): Promise<T> {
    if (!options.artifactsDir) return build();
    const path = join(options.artifactsDir, artifactType, encodeURIComponent(seriesKey) + ".json");
    const inputDigest = computeDigest([series.genre, llm, input(), dependencies]);
    const { status, envelope } = evaluateArtifact<T>(path, inputDigest, options);
    const artifactId = artifactIdOf("step2", artifactType, seriesKey);
    const hit = status === "ready" || status === "locked";
    const saved = hit ? envelope! : writeArtifact(path, {
      artifactId, artifactType, stage: "step2", seriesKey, producerNode, producerVersion: "1",
      inputDigest, dependencies, diagnostics: [], data: await build(),
    }, options.readonlyRoots);
    syncArtifact(options.stateDb, path, saved);
    digests[artifactType] = saved.contentDigest;
    if (hit) replay?.(saved.data);
    return saved.data;
  }

  async function concepts() {
    await artifact("merged", "step2_merge", () => [graph.concepts, graph.appearances, graph.textChunks, taxonomies.versions],
      async () => {
        if (llm) return mergeWithLlm(graph, stage);
        scanText(graph, false).apply();
        return { conceptAliases: [], confirmedHitIds: [] };
      }, {}, ({ conceptAliases, confirmedHitIds }) => {
        if (llm || conceptAliases.length) replayAliases(graph, conceptAliases);
        scanText(graph, llm).apply(new Set(confirmedHitIds));
      });
    const grouped = knowledgeEdges(graph);
    return artifact("relations", "step2_relations", () => [
      graph.concepts, graph.traps, graph.appearances.map(a => [a.atomId, a.conceptId]),
      graph.works.map(w => [w.workId, w.order]), graph.atoms.map(a => [a.atomId, a.workId]), taxonomies.versions,
    ], async () => llm ? relationsWithLlm(graph, stage) : ruleRelations(graph, grouped), { merged: digests.merged });
  }

  const [relations, storyEdges] = await Promise.all([
    concepts(),
    artifact("story-arcs", "b3_story", () => storyWorks(graph), async () => {
      const candidates = storyCandidates(graph.works);
      return llm ? storyWithLlm(graph, candidates, stage) : candidates;
    }),
  ]);
  graph.edges.push(...relations, ...storyEdges);
  const result = options.refineSeriesGraph ? await options.refineSeriesGraph(structuredClone(graph)) : graph;
  return validateSeriesGraph(result, series, profiles);
}
