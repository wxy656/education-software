import { Type, type TSchema } from "@sinclair/typebox";
import type { ConceptAlias, GraphConcept, GraphEdge } from "@education-software/contracts/graph-protocol";
import type { SeriesGraph } from "@education-software/contracts/pipeline-protocols";
import { combinations, confusions, mergeClusters } from "./step2-candidates.js";
import { scanText } from "./step2-text-scan.js";
import { unique } from "./profile.js";
import { reachable } from "./graph-reachability.js";
import { cachedTask, stageRequest, validateSemanticJson, type SemanticStageOptions } from "./semantic-cache.js";

export interface AsyncSeriesGraphOptions extends SemanticStageOptions {
  refineSeriesGraph?: (graph: SeriesGraph) => SeriesGraph | Promise<SeriesGraph>;
  generatedAt?: string;
}

const closed = { additionalProperties: false } as const;
const text = Type.String({ minLength: 1 });
const edgeFields = { fromId: text, toId: text };
const edge = Type.Object(edgeFields, closed);
const edges = Type.Object({ edges: Type.Array(edge) }, closed);
const aliases = Type.Object({ aliases: Type.Array(Type.Object({ aliasKey: text, canonicalKey: text, reason: text }, closed)) }, closed);
const confirmations = Type.Object({ confirmedHitIds: Type.Array(text) }, closed);
const stories = Type.Object({ edges: Type.Array(Type.Object({ ...edgeFields, note: text }, closed)) }, closed);

function task<S extends TSchema>(graph: SeriesGraph, options: AsyncSeriesGraphOptions, schemaName: string,
  schema: S, prompt: string, input: unknown) {
  const { seriesId, genre } = graph.series;
  const systemPrompt = genre + ". " + prompt + " Use only supplied IDs. Empty arrays are allowed.";
  const request = { systemPrompt, userPrompt: JSON.stringify(input), schemaName, schema };
  const { grammarRules, phonicsRules, pragmaticsFunctions } = graph.taxonomies.versions;
  const versions: Record<string, string> = schemaName.startsWith("b1_") || schemaName === "b3_story" ? {} : { grammarRules, phonicsRules, pragmaticsFunctions };
  return cachedTask(options, "step2", seriesId, schemaName, "1", versions, request,
    value => validateSemanticJson(schema, value, schemaName), () => {
      const ask = () => stageRequest(options)(request);
      return options.runLimited ? options.runLimited(ask) : ask();
    });
}

const protectedPairs = ["saw was", "were where", "no on", "form from", "quiet quite", "than then", "of off", "to too"];
function compatible(a: GraphConcept, b: GraphConcept) {
  return a.language === b.language && a.subtype === b.subtype && !(a.sense && b.sense && a.sense !== b.sense)
    && !protectedPairs.includes([a.prototype, b.prototype].sort().join(" "))
    && !(["grammar", "pragmatics", "phonics"].includes(a.subtype) && a.taxonomyRuleId && b.taxonomyRuleId
      && a.taxonomyRuleId !== b.taxonomyRuleId);
}

function applyAliases(graph: SeriesGraph, clusters: GraphConcept[][], suggestions: ConceptAlias[]) {
  const concepts = new Map(graph.concepts.map(c => [c.conceptId, c]));
  const direct = new Map<string, ConceptAlias>();
  const canonical = (id: string) => {
    while (direct.has(id)) id = direct.get(id)!.canonicalKey;
    return id;
  };
  const members = new Map(graph.concepts.map(c => [c.conceptId, [c]]));
  for (const alias of suggestions) {
    const { aliasKey, canonicalKey } = alias;
    if (direct.has(aliasKey) || !clusters.some(group => group.some(c => c.conceptId === aliasKey)
      && group.some(c => c.conceptId === canonicalKey))) continue;
    const target = canonical(canonicalKey);
    const from = members.get(aliasKey)!;
    const to = members.get(target)!;
    if (aliasKey === target || from.some(a => to.some(b => !compatible(a, b)))) continue;
    direct.set(aliasKey, { ...alias, sourceSeriesId: graph.series.seriesId });
    to.push(...from);
  }
  graph.conceptAliases = [...direct.values()].map(alias => ({ ...alias, canonicalKey: canonical(alias.canonicalKey) }));
  for (const { aliasKey, canonicalKey } of graph.conceptAliases) {
    const from = concepts.get(aliasKey)!;
    const to = concepts.get(canonicalKey)!;
    const meaningBrief = unique([to.meaningBrief, from.meaningBrief].filter(Boolean)).join(" / ") || undefined;
    concepts.set(canonicalKey, { ...to, meaningBrief, examples: unique([...(to.examples ?? []), ...(from.examples ?? [])]) });
    concepts.delete(aliasKey);
  }
  graph.concepts = [...concepts.values()];
  const seen = new Set<string>();
  graph.appearances = graph.appearances.map(row => ({ ...row, conceptId: canonical(row.conceptId) }))
    .filter(({ conceptId, atomId, sourceAnchor, pedagogicalRole, surfaceForm }) => {
      const key = JSON.stringify([conceptId, atomId, sourceAnchor, pedagogicalRole, surfaceForm]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  graph.traps = graph.traps.map(trap => ({ ...trap, conceptIds: unique(trap.conceptIds.map(canonical)) }));
}

export async function mergeWithLlm(graph: SeriesGraph, options: AsyncSeriesGraphOptions) {
  const clusters = mergeClusters(graph);
  if (clusters.length) {
    const result = await task(graph, options, "b0_merge", aliases,
      "Merge only true duplicates, inflections or equivalent phrasings within each cluster to one existing canonical ID. "
      + "Never merge distinct senses (chicken:food vs chicken:animal), decoding words (saw/was, where/were) "
      + "or structures (present_continuous_statement vs present_continuous_wh). Give a short reason.", clusters);
    applyAliases(graph, clusters, result.aliases);
  }
  const scan = scanText(graph, true);
  const batches = await Promise.all(Array.from({ length: Math.ceil(scan.pending.length / 30) }, async (_, i) => {
    const batch = scan.pending.slice(i * 30, (i + 1) * 30);
    const result = await task(graph, options, "b1_disambiguate_" + i, confirmations,
      "Confirm only hits whose context demonstrates the target sense or separable phrasal verb usage.", batch);
    return batch.filter(hit => result.confirmedHitIds.includes(hit.hitId)).map(hit => hit.hitId);
  }));
  scan.apply(new Set(batches.flat()));
}

export async function refineWithLlm(graph: SeriesGraph, candidates: GraphEdge[], options: AsyncSeriesGraphOptions) {
  const textbook = graph.series.genre === "structured_textbook";
  const workOrder = new Map(graph.works.map(w => [w.workId, w.order]));
  const atomOrder = new Map(graph.atoms.map(a => [a.atomId, workOrder.get(a.workId)!]));
  const earliest = new Map<string, number>();
  for (const row of graph.appearances) {
    earliest.set(row.conceptId, Math.min(earliest.get(row.conceptId) ?? Infinity, atomOrder.get(row.atomId)!));
  }
  const progression = async (type: "requires" | "extends", subtypes: string[], prompt: string) => {
    const input = graph.concepts.filter(c => subtypes.includes(c.subtype)).map(c => ({
      conceptId: c.conceptId, subtype: c.subtype, displayText: c.displayText, taxonomyRuleId: c.taxonomyRuleId,
      taxonomyGroupId: c.taxonomyGroupId, earliestWorkOrder: earliest.get(c.conceptId),
      ...(type === "requires" ? { example: c.examples?.[0] } : { meaningBrief: c.meaningBrief }),
    }));
    if (input.length < 2) return [];
    const accepted: GraphEdge[] = [];
    const ids = new Set(input.map(c => c.conceptId));
    const adjacency = new Map<string, Set<string>>();
    const result = await task(graph, options, "b2_" + type, edges, prompt, input);
    for (const { fromId, toId } of result.edges) {
      const neighbors = adjacency.get(fromId) ?? new Set<string>();
      if (!ids.has(fromId) || !ids.has(toId) || neighbors.has(toId) || reachable(adjacency, toId, fromId)) continue;
      neighbors.add(toId);
      adjacency.set(fromId, neighbors);
      accepted.push({ type, fromId, toId });
    }
    return accepted;
  };
  const confirm = async (type: "combines_with" | "confusable_with", pairs: { fromId: string; toId: string }[], prompt: string) => {
    if (!pairs.length) return [];
    const accepted: GraphEdge[] = [];
    const result = await task(graph, options, type === "combines_with" ? "b2_combines" : "b2_confusable", edges, prompt, pairs);
    const submitted = new Set(pairs.map(p => JSON.stringify([p.fromId, p.toId])));
    for (const pair of result.edges) {
      const ids = [pair.fromId, pair.toId];
      if (type === "confusable_with") ids.sort();
      if (submitted.delete(JSON.stringify(ids))) accepted.push({ type, fromId: ids[0], toId: ids[1] });
    }
    return accepted;
  };
  const story = async () => {
    if (!candidates.length) return [];
    const accepted: GraphEdge[] = [];
    const pairs = candidates.map(({ fromId, toId }) => ({ fromId, toId }));
    const ids = new Set(pairs.flatMap(p => [p.fromId, p.toId]));
    const works = graph.works.filter(w => ids.has(w.workId)).map(({ workId, order, title, storyUniverse, characters,
      storyArcNote, discourseProfile, synopsis }) => ({ workId, order, title, storyUniverse, characters, storyArcNote, discourseProfile, synopsis }));
    const result = await task(graph, options, "b3_story", stories,
      "Confirm only genuine forward plot callbacks or continuing arcs with a short recap. Shared topics or recurring characters "
      + "alone (especially Peppa, George, Mummy and Daddy in authentic video) never suffice. Return [] for independent stories.", { pairs, works });
    const valid = new Set(pairs.map(p => JSON.stringify([p.fromId, p.toId])));
    for (const edge of result.edges) {
      if (valid.delete(JSON.stringify([edge.fromId, edge.toId]))) accepted.push({ type: "continues_story", ...edge });
    }
    return accepted;
  };
  const academic = textbook || graph.series.genre === "graded_reader";
  const groups = await Promise.all([
    textbook ? progression("requires", ["grammar", "phonics"], "Only strictly necessary logical prerequisites, prerequisite → dependent.") : [],
    academic ? progression("extends", ["grammar", "pragmatics", "phonics", "chunk"],
      "Knowledge progression, base → extended, e.g. short_i → i_e, present_continuous_statement → present_continuous_wh, be_verb_identity → be_description.") : [],
    academic ? confirm("combines_with", combinations(graph.concepts),
      "Confirm only valid rule → instance pairs. Reject pronunciation exceptions like give or live /ɪ/ for i_e and bread for long-e ea.") : [],
    confirm("confusable_with", confusions(graph), "Keep only genuinely learner-confusable pairs from the supplied channels."),
    story(),
  ]);
  for (const group of groups) graph.edges.push(...group);
}
