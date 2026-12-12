import { Type } from "@sinclair/typebox";
import type { GraphEdge } from "@education-software/contracts/graph-protocol";
import type { SeriesGraph } from "@education-software/contracts/pipeline-protocols";
import { reachable } from "./graph-reachability.js";
import { cachedSemantic, stageRequest, validateSemanticJson, type SemanticStageOptions } from "./semantic-cache.js";

export interface AsyncSeriesGraphOptions extends SemanticStageOptions {
  refineSeriesGraph?: (graph: SeriesGraph) => SeriesGraph | Promise<SeriesGraph>;
  generatedAt?: string;
}

const closed = { additionalProperties: false } as const;
const text = Type.String({ minLength: 1 });
const edgeFields = { fromId: text, toId: text };
const edge = Type.Object(edgeFields, closed);
const schema = Type.Object({
  storyContinuations: Type.Array(Type.Object({ ...edgeFields, note: text }, closed)),
  requiresEdges: Type.Array(edge),
  confusableEdges: Type.Array(edge),
  combinesWithEdges: Type.Array(edge),
  polysemyLinks: Type.Array(edge),
}, closed);

const systemPrompt = [
  "Refine one English content series from the supplied summaries only. Use only the provided work and concept IDs.",
  "Use storyContinuations for genuine forward story or recurring-character links, with a short recap.",
  "Use requiresEdges only for structured_textbook and only for necessary logical prerequisites (prerequisite → dependent).",
  "Use combinesWithEdges for rules with their instances, confusableEdges for easily confused concepts, and polysemyLinks for the same prototype with distinct coarse senses.",
  "Omit speculative relationships. Work order is already computed.",
].join("\n");

export async function refineWithLlm(graph: SeriesGraph, options: AsyncSeriesGraphOptions): Promise<GraphEdge[]> {
  const ask = stageRequest(options);
  const userPrompt = JSON.stringify({
    series: graph.series,
    works: graph.works.map(({ workId, title, order, storyUniverse, synopsis, characters }) =>
      ({ workId, title, order, storyUniverse, synopsis: synopsis?.slice(0, 280), characters })),
    conceptColumns: ["conceptId", "displayText", "meaningBrief", "grammarPragmaticsBucketId"],
    concepts: graph.concepts.map(({ conceptId, displayText, meaningBrief, grammarPragmaticsBucketId }) =>
      [conceptId, displayText, meaningBrief, grammarPragmaticsBucketId]),
  });
  const request = { systemPrompt, userPrompt, schemaName: "series_relationships", schema };
  const response = await cachedSemantic(options, "step2", "", request,
    value => validateSemanticJson(schema, value, graph.series.seriesId), () => ask(request));
  const works = new Map(graph.works.map((work, index) => [work.workId, index]));
  const concepts = new Map(graph.concepts.map(concept => [concept.conceptId, concept]));
  const edges = new Map<string, GraphEdge>();
  const add = (type: GraphEdge["type"], fromId: string, toId: string, note?: string) => {
    const key = JSON.stringify([type, fromId, toId]);
    if (!edges.has(key)) edges.set(key, { type, fromId, toId, note });
  };

  for (const { fromId, toId, note } of response.storyContinuations) {
    const before = works.get(fromId);
    const after = works.get(toId);
    if (before !== undefined && after !== undefined && before < after) add("continues_story", fromId, toId, note);
  }

  const dependencies = new Map<string, Set<string>>();
  if (graph.series.genre === "structured_textbook") for (const { fromId, toId } of response.requiresEdges) {
    if (!concepts.has(fromId) || !concepts.has(toId) || reachable(dependencies, toId, fromId)) continue;
    add("requires", fromId, toId);
    const neighbors = dependencies.get(fromId) ?? new Set<string>();
    neighbors.add(toId);
    dependencies.set(fromId, neighbors);
  }
  for (const { fromId, toId } of response.combinesWithEdges) {
    if (fromId !== toId && concepts.has(fromId) && concepts.has(toId)) add("combines_with", fromId, toId);
  }
  for (const pair of response.confusableEdges) {
    const [fromId, toId] = [pair.fromId, pair.toId].sort();
    if (fromId !== toId && concepts.has(fromId) && concepts.has(toId)) add("confusable_with", fromId, toId);
  }
  for (const pair of response.polysemyLinks) {
    const [fromId, toId] = [pair.fromId, pair.toId].sort();
    const from = concepts.get(fromId);
    const to = concepts.get(toId);
    if (from && to && from.language === to.language && from.subtype === to.subtype && from.prototype === to.prototype
      && from.sense && to.sense && from.sense !== to.sense) add("polysemy_link", fromId, toId);
  }
  return [...edges.values()];
}
