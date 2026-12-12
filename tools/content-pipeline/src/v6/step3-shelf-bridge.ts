import type { ConceptAlias, GraphConcept } from "@education-software/contracts/graph-protocol";
import type { SeriesGraph, ShelfBridge } from "@education-software/contracts/pipeline-protocols";
import { checkContract } from "../contract.js";
import { baseLexeme, POLYSEMY, taxonomyIds } from "./canonical-key.js";
import { reachable } from "./graph-reachability.js";

const chunkAliases: Record<string, string> = {
  watch_television: "watch_tv",
  ride_a_bicycle: "ride_a_bike",
  play_soccer: "play_football",
};

const lexemeAliases: Record<string, string> = {
  bicycle: "bike", mummy: "mum", mother: "mum", mom: "mum", mommy: "mum",
  father: "dad", grandfather: "grandpa", grandmother: "grandma", television: "tv", soccer: "football",
  color: "colour", favorite: "favourite", gray: "grey", math: "maths",
};
const grammarAliases: Record<string, string> = {
  there_affirmative: "there_is_are",
  like_likes_and_dont_like_doesnt_like: "like_statements",
  want_wants_questions_and_answers: "want_questions",
  have_got_plural: "have_got_affirmative",
};

export type BucketConcepts = ReadonlyMap<string, readonly GraphConcept[]>;
type BucketAliasResolver<T> = (buckets: BucketConcepts) => T;
type ShelfBridgeOptions<T = readonly ConceptAlias[]> = {
  customAliases?: readonly ConceptAlias[];
  resolveBucketAliases?: BucketAliasResolver<T>;
  modelBucketAliases?: boolean;
};

type UnifiedEdge = ShelfBridge["unifiedConceptEdges"][number];

function canAlias(a: GraphConcept, b: GraphConcept): boolean {
  if (a.language !== b.language || a.subtype !== b.subtype || a.sense !== b.sense) return false;
  const bucket = a.grammarPragmaticsBucketId ?? b.grammarPragmaticsBucketId;
  if (bucket && a.grammarPragmaticsBucketId !== b.grammarPragmaticsBucketId) return false;
  if (a.subtype === "pragmatics" || a.subtype === "grammar") return Boolean(bucket);
  // Ambiguous bare lexemes must first be disambiguated by work-local evidence.
  if (a.subtype === "lexeme" && !a.sense && (POLYSEMY[baseLexeme(a.prototype)] || POLYSEMY[baseLexeme(b.prototype)])) return false;
  return true;
}

export function buildShelfBridge(seriesGraphs: readonly SeriesGraph[], options?: ShelfBridgeOptions): ShelfBridge;
export function buildShelfBridge(seriesGraphs: readonly SeriesGraph[],
  options: ShelfBridgeOptions<Promise<readonly ConceptAlias[]>>): Promise<ShelfBridge>;
export function buildShelfBridge(seriesGraphs: readonly SeriesGraph[],
  options: ShelfBridgeOptions<readonly ConceptAlias[] | Promise<readonly ConceptAlias[]>>): ShelfBridge | Promise<ShelfBridge>;
export function buildShelfBridge(
  seriesGraphs: readonly SeriesGraph[],
  { customAliases = [], resolveBucketAliases, modelBucketAliases = false }: ShelfBridgeOptions<readonly ConceptAlias[] | Promise<readonly ConceptAlias[]>> = {},
): ShelfBridge | Promise<ShelfBridge> {
  const graphs = [...seriesGraphs].sort((a, b) => a.series.seriesId.localeCompare(b.series.seriesId, "en"));
  const concepts = new Map<string, GraphConcept>();
  const seriesByConcept = new Map<string, string>();
  const byPrototype = new Map<string, GraphConcept[]>();
  const themes: Record<string, string[]> = {};
  for (const graph of graphs) {
    for (const concept of graph.concepts) {
      if (concepts.has(concept.conceptId)) continue;
      concepts.set(concept.conceptId, concept);
      seriesByConcept.set(concept.conceptId, graph.series.seriesId);
      const key = JSON.stringify([concept.language, concept.subtype, concept.prototype]);
      const variants = byPrototype.get(key) ?? [];
      variants.push(concept);
      byPrototype.set(key, variants);
    }
    for (const work of graph.works) for (const theme of taxonomyIds("themes", work.themeIds)) {
      (themes[theme] ??= []).push(work.workId);
    }
  }

  const direct = new Map<string, ConceptAlias>();
  function canonical(id: string): string {
    let next = direct.get(id);
    while (next) {
      id = next.canonicalKey;
      next = direct.get(id);
    }
    return id;
  }
  const addAlias = (alias: ConceptAlias) => {
    const from = concepts.get(alias.aliasKey);
    const to = concepts.get(alias.canonicalKey);
    if (!from || !to || from.conceptId === to.conceptId || !canAlias(from, to)
      || canonical(to.conceptId) === from.conceptId) return;
    direct.set(from.conceptId, { ...alias, sourceSeriesId: alias.sourceSeriesId ?? seriesByConcept.get(from.conceptId) });
  };
  for (const concept of [...concepts.values()].sort((a, b) => a.conceptId.localeCompare(b.conceptId, "en"))) {
    const base = baseLexeme(concept.prototype);
    const lexical = concept.subtype === "lexeme" || concept.subtype === "sight_word";
    const prototype = lexical ? lexemeAliases[base] ?? base
      : modelBucketAliases ? undefined
      : concept.subtype === "chunk" ? chunkAliases[concept.prototype]
      : concept.subtype === "grammar" ? grammarAliases[concept.prototype] : undefined;
    if (!prototype || prototype === concept.prototype) continue;
    const prototypes = [prototype, ...(lexical && prototype !== base ? [base] : []),
      ...(lexical && concept.prototype === "mother" ? ["mummy"] : [])].filter(key => key !== concept.prototype);
    const variants = prototypes.flatMap(key => byPrototype.get(JSON.stringify([concept.language, concept.subtype, key])) ?? []);
    const target = variants.find(target => canAlias(concept, target));
    if (target) addAlias({ aliasKey: concept.conceptId, canonicalKey: target.conceptId,
      reason: lexical && target.prototype === base ? "Inflection of the same word" : "Equivalent expression" });
  }
  const controlledBuckets = new Set(graphs.flatMap(graph => graph.taxonomies.grammarPragmaticsBuckets.map(({ id }) => id)));
  const isBucketCandidate = (concept: GraphConcept) => Boolean(concept.grammarPragmaticsBucketId)
    && (!modelBucketAliases || controlledBuckets.has(concept.grammarPragmaticsBucketId!))
    && (["grammar", "pragmatics"].includes(concept.subtype) ||
      (modelBucketAliases && concept.subtype === "chunk" && /[_\s]/.test(concept.prototype)));
  const finish = (suggestions: readonly ConceptAlias[]): ShelfBridge => {
    const orderedAliases = (aliases: readonly ConceptAlias[]) => [...aliases].sort((a, b) =>
      a.aliasKey.localeCompare(b.aliasKey, "en") || a.canonicalKey.localeCompare(b.canonicalKey, "en"));
    const resolvedAliases = orderedAliases(suggestions).filter(({ aliasKey, canonicalKey }) => {
      const from = concepts.get(aliasKey);
      const to = concepts.get(canonicalKey);
      return from && to && isBucketCandidate(from) && isBucketCandidate(to) && canAlias(from, to);
    });
    for (const alias of resolvedAliases) if (!direct.has(alias.aliasKey)) addAlias(alias);
    for (const alias of orderedAliases(customAliases)) addAlias(alias);

    const edgeMap = new Map<string, UnifiedEdge>();
    for (const graph of graphs) for (const edge of graph.edges) {
      if (edge.type === "precedes" || edge.type === "continues_story") continue;
      const targets = [canonical(edge.fromId), canonical(edge.toId)];
      if (edge.type === "confusable_with" || edge.type === "polysemy_link") targets.sort();
      const [fromId, toId] = targets;
      if (fromId === toId && edge.type !== "requires") continue;
      const key = JSON.stringify([edge.type, fromId, toId, edge.conflictType]);
      const origins = [...(edgeMap.get(key)?.sourceSeriesIds ?? []), graph.series.seriesId, ...(edge.sourceSeriesIds ?? [])];
      if (origins.some(id => !graphs.some(graph => graph.series.seriesId === id))) throw new Error(`Unrecognized edge origin: ${origins.join(", ")}`);
      if (!concepts.has(fromId) || !concepts.has(toId)) throw new Error(`Unrecognized concept edge: ${fromId} → ${toId}`);
      edgeMap.set(key, { ...edge, fromId, toId, note: edgeMap.get(key)?.note ?? edge.note, sourceSeriesIds: [...new Set(origins)].sort() });
    }

    const unifiedConceptEdges: ShelfBridge["unifiedConceptEdges"] = [];
    const cycleReviewQueue: ShelfBridge["cycleReviewQueue"] = [];
    const adjacency = new Map<string, Set<string>>();
    for (const edge of [...edgeMap.values()].sort((a, b) =>
      a.fromId.localeCompare(b.fromId, "en") || a.toId.localeCompare(b.toId, "en") || a.type.localeCompare(b.type, "en"))) {
      if (edge.type === "requires") {
        if (reachable(adjacency, edge.toId, edge.fromId)) {
          const downgrade = { ...edge, type: "related_to", conflictType: "cross_series_cycle" } as const;
          cycleReviewQueue.push(downgrade);
          unifiedConceptEdges.push(downgrade);
          continue;
        }
        const neighbors = adjacency.get(edge.fromId) ?? new Set<string>();
        neighbors.add(edge.toId);
        adjacency.set(edge.fromId, neighbors);
      }
      unifiedConceptEdges.push(edge);
    }
    const bridge: ShelfBridge = {
      seriesIds: graphs.map(graph => graph.series.seriesId),
      canonicalConcepts: [...concepts.values()].filter(concept => !direct.has(concept.conceptId)).map(concept => structuredClone(concept)),
      conceptAliases: [...direct.values()].map(alias => ({ ...alias, canonicalKey: canonical(alias.canonicalKey) })),
      crossSeriesThemeIndex: Object.fromEntries(Object.entries(themes).sort(([a], [b]) => a.localeCompare(b, "en"))
        .map(([theme, ids]) => [theme, [...new Set(ids)]])),
      unifiedConceptEdges, cycleReviewQueue,
    };
    checkContract("shelfBridge", bridge, "Shelf bridge");
    return bridge;
  };

  if (!resolveBucketAliases) return finish([]);
  const buckets = new Map<string, GraphConcept[]>();
  for (const concept of concepts.values()) {
    if (!isBucketCandidate(concept)) continue;
    const bucket = concept.grammarPragmaticsBucketId!;
    const group = buckets.get(bucket) ?? [];
    group.push(concept);
    buckets.set(bucket, group);
  }
  const resolved = resolveBucketAliases(buckets);
  return resolved instanceof Promise ? resolved.then(finish) : finish(resolved);
}
