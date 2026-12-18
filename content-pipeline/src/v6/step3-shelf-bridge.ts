import type { ConceptAlias, GraphConcept } from "@education-software/contracts/graph-protocol";
import type { SeriesGraph, ShelfBridge } from "@education-software/contracts/pipeline-protocols";
import { checkContract } from "../contract.js";
import { baseLexeme, chunkContent, POLYSEMY, taxonomyIds } from "./canonical-key.js";
import { reachable } from "./graph-reachability.js";

const spellingVariants: Record<string, string> = {
  color: "colour", favorite: "favourite", gray: "grey", center: "centre", theater: "theatre",
  neighbor: "neighbour", flavor: "flavour", humor: "humour",
};

export type RuleConcepts = ReadonlyMap<string, readonly GraphConcept[]>;
type RuleAliasResolver<T> = (rules: RuleConcepts) => T;
type ShelfBridgeOptions<T = readonly ConceptAlias[]> = {
  customAliases?: readonly ConceptAlias[];
  resolveRuleAliases?: RuleAliasResolver<T>;
};

type UnifiedEdge = ShelfBridge["unifiedConceptEdges"][number];

function canAlias(a: GraphConcept, b: GraphConcept): boolean {
  if (a.language !== b.language || a.subtype !== b.subtype || a.sense !== b.sense) return false;
  const ruleId = a.taxonomyRuleId ?? b.taxonomyRuleId;
  if (ruleId && a.taxonomyRuleId !== b.taxonomyRuleId) return false;
  if (a.subtype === "pragmatics" || a.subtype === "grammar") return Boolean(ruleId);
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
  { customAliases = [], resolveRuleAliases }: ShelfBridgeOptions<readonly ConceptAlias[] | Promise<readonly ConceptAlias[]>> = {},
): ShelfBridge | Promise<ShelfBridge> {
  const graphs = [...seriesGraphs].sort((a, b) => a.series.seriesId.localeCompare(b.series.seriesId, "en"));
  const concepts = new Map<string, GraphConcept>();
  const seriesByConcept = new Map<string, string>();
  const origins = new Map<string, Set<string>>();
  const byPrototype = new Map<string, GraphConcept[]>();
  const themes: Record<string, string[]> = {};
  for (const graph of graphs) {
    for (const concept of graph.concepts) {
      const sources = origins.get(concept.conceptId) ?? new Set<string>();
      sources.add(graph.series.seriesId);
      origins.set(concept.conceptId, sources);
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
  for (const graph of graphs) for (const alias of graph.conceptAliases ?? []) {
    if (!direct.has(alias.aliasKey) && canonical(alias.canonicalKey) !== alias.aliasKey) direct.set(alias.aliasKey, alias);
  }
  const addAlias = (alias: ConceptAlias) => {
    const from = concepts.get(alias.aliasKey);
    const to = concepts.get(alias.canonicalKey);
    if (!from || !to || direct.has(alias.aliasKey) || from.conceptId === to.conceptId || !canAlias(from, to)
      || canonical(to.conceptId) === from.conceptId) return;
    direct.set(from.conceptId, { ...alias, sourceSeriesId: alias.sourceSeriesId ?? seriesByConcept.get(from.conceptId) });
  };
  for (const concept of [...concepts.values()].sort((a, b) => a.conceptId.localeCompare(b.conceptId, "en"))) {
    if (direct.has(concept.conceptId)) continue;
    const base = baseLexeme(concept.prototype);
    const lexical = concept.subtype === "lexeme" || concept.subtype === "sight_word";
    if (!lexical) continue;
    const prototype = spellingVariants[base] ?? base;
    if (prototype === concept.prototype) continue;
    const variants = byPrototype.get(JSON.stringify([concept.language, concept.subtype, prototype])) ?? [];
    const target = variants.find(target => canAlias(concept, target));
    if (target) addAlias({ aliasKey: concept.conceptId, canonicalKey: target.conceptId,
      reason: target.prototype === base ? "Inflection of the same word" : "Equivalent expression" });
  }
  const controlled = new Map(["grammarRules", "phonicsRules", "pragmaticsFunctions"].map(kind =>
    [kind, new Set(graphs.flatMap(g => g.taxonomies[kind as "grammarRules" | "phonicsRules" | "pragmaticsFunctions"].map(r => r.id)))]));
  const groups = new Map<string, GraphConcept[]>();
  const rules = new Map<string, GraphConcept[]>();
  const chunks = new Map<string, GraphConcept[]>();
  const collect = (map: Map<string, GraphConcept[]>, key: string, c: GraphConcept) => {
    const list = map.get(key) ?? [];
    list.push(c);
    map.set(key, list);
  };
  for (const c of concepts.values()) {
    if (direct.has(c.conceptId)) continue;
    const id = c.taxonomyRuleId;
    if (c.subtype === "chunk") {
      if (!id) for (const token of chunkContent(c.prototype)) collect(chunks, "word:" + token, c);
      else if (controlled.get("grammarRules")!.has(id) || controlled.get("pragmaticsFunctions")!.has(id)) collect(chunks, id, c);
    } else if (id && ["grammar", "phonics", "pragmatics"].includes(c.subtype)) {
      collect(rules, id, c);
      const table = c.subtype === "pragmatics" ? "pragmaticsFunctions" : c.subtype + "Rules";
      if (controlled.get(table)!.has(id)) collect(groups, JSON.stringify([c.language, c.subtype, id, c.sense]), c);
    }
  }
  for (const group of groups.values()) {
    const [target, ...others] = group.sort((a, b) => Number(b.prototype === b.taxonomyRuleId) - Number(a.prototype === a.taxonomyRuleId)
      || a.conceptId.localeCompare(b.conceptId, "en"));
    for (const c of others) addAlias({ aliasKey: c.conceptId, canonicalKey: target.conceptId, reason: "Same controlled taxonomy rule" });
  }
  for (const [key, group] of chunks) {
    if (group.length < 2 || new Set(group.flatMap(c => [...origins.get(c.conceptId)!])).size < 2) continue;
    const sorted = group.sort((a, b) => a.conceptId.localeCompare(b.conceptId, "en"));
    for (let i = 0; i + 1 < sorted.length; i += 4) {
      const cluster = sorted.slice(i, i + 5);
      if (new Set(cluster.flatMap(c => [...origins.get(c.conceptId)!])).size > 1) rules.set("chunk:" + key + ":" + i, cluster);
    }
  }
  const finish = (suggestions: readonly ConceptAlias[]): ShelfBridge => {
    const orderedAliases = (aliases: readonly ConceptAlias[]) => [...aliases].sort((a, b) =>
      a.aliasKey.localeCompare(b.aliasKey, "en") || a.canonicalKey.localeCompare(b.canonicalKey, "en"));
    const resolvedAliases = orderedAliases(suggestions).filter(({ aliasKey, canonicalKey }) => {
      const from = concepts.get(aliasKey);
      const to = concepts.get(canonicalKey);
      return from && to && canAlias(from, to) && [...rules.values()].some(group => group.includes(from) && group.includes(to));
    });
    for (const alias of resolvedAliases) if (!direct.has(alias.aliasKey)) addAlias(alias);
    for (const alias of orderedAliases(customAliases)) addAlias(alias);

    const edgeMap = new Map<string, UnifiedEdge>();
    const canonicalConcepts = [...concepts.values()].filter(c => !direct.has(c.conceptId));
    for (const [id, sources] of origins) {
      if (direct.has(id)) for (const source of sources) origins.get(canonical(id))!.add(source);
    }
    for (const group of byPrototype.values()) {
      const senses = group.filter(c => c.sense && !direct.has(c.conceptId));
      for (const [i, a] of senses.entries()) for (const b of senses.slice(i + 1)) {
        if (a.sense === b.sense) continue;
        const [fromId, toId] = [a.conceptId, b.conceptId].sort();
        const sourceSeriesIds = [...new Set([...origins.get(fromId)!, ...origins.get(toId)!])].sort();
        edgeMap.set(JSON.stringify(["polysemy_link", fromId, toId, undefined]), { type: "polysemy_link", fromId, toId, sourceSeriesIds });
      }
    }
    for (const graph of graphs) for (const edge of graph.edges) {
      if (edge.type === "precedes" || edge.type === "continues_story") continue;
      const targets = [canonical(edge.fromId), canonical(edge.toId)];
      if (edge.type === "confusable_with" || edge.type === "polysemy_link") targets.sort();
      const [fromId, toId] = targets;
      if (fromId === toId && edge.type !== "requires" && edge.type !== "extends") continue;
      const key = JSON.stringify([edge.type, fromId, toId, edge.conflictType]);
      const origins = [...(edgeMap.get(key)?.sourceSeriesIds ?? []), graph.series.seriesId, ...(edge.sourceSeriesIds ?? [])];
      if (origins.some(id => !graphs.some(graph => graph.series.seriesId === id))) throw new Error(`Unrecognized edge origin: ${origins.join(", ")}`);
      if (!concepts.has(fromId) || !concepts.has(toId)) throw new Error(`Unrecognized concept edge: ${fromId} → ${toId}`);
      edgeMap.set(key, { ...edge, fromId, toId, note: edgeMap.get(key)?.note ?? edge.note, sourceSeriesIds: [...new Set(origins)].sort() });
    }

    const unifiedConceptEdges: ShelfBridge["unifiedConceptEdges"] = [];
    const cycleReviewQueue: ShelfBridge["cycleReviewQueue"] = [];
    const dependencies = { requires: new Map<string, Set<string>>(), extends: new Map<string, Set<string>>() };
    for (const edge of [...edgeMap.values()].sort((a, b) =>
      a.fromId.localeCompare(b.fromId, "en") || a.toId.localeCompare(b.toId, "en") || a.type.localeCompare(b.type, "en"))) {
      if (edge.type === "requires" || edge.type === "extends") {
        const adjacency = dependencies[edge.type];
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
      canonicalConcepts: structuredClone(canonicalConcepts),
      conceptAliases: [...direct.values()].map(alias => ({ ...alias, canonicalKey: canonical(alias.canonicalKey) })),
      crossSeriesThemeIndex: Object.fromEntries(Object.entries(themes).sort(([a], [b]) => a.localeCompare(b, "en"))
        .map(([theme, ids]) => [theme, [...new Set(ids)]])),
      unifiedConceptEdges, cycleReviewQueue,
    };
    checkContract("shelfBridge", bridge, "Shelf bridge");
    return bridge;
  };

  if (!resolveRuleAliases) return finish([]);
  const resolved = resolveRuleAliases(rules);
  return resolved instanceof Promise ? resolved.then(finish) : finish(resolved);
}
