import { Type } from "@sinclair/typebox";
import type { ConceptAlias } from "@education-software/contracts/graph-protocol";
import type { SeriesGraph, ShelfBridge } from "@education-software/contracts/pipeline-protocols";
import { cachedSemantic, stageRequest, validateSemanticJson, type SemanticStageOptions } from "./semantic-cache.js";
import { buildShelfBridge } from "./step3-shelf-bridge.js";

export interface ShelfBridgeModeOptions extends SemanticStageOptions {
  customAliases?: readonly ConceptAlias[];
}

const closed = { additionalProperties: false } as const;
const text = Type.String({ minLength: 1 });
const schema = Type.Object({
  aliases: Type.Array(Type.Object({ aliasKey: text, canonicalKey: text, reason: text }, closed)),
}, closed);

const systemPrompt = [
  "Find true surface variants inside the supplied English concept clusters.",
  "Alias only concepts of the same subtype, dictionary sense, grammar bucket, and pragmatic function.",
  "Keep variants with different syntax, meaning, or communicative purpose distinct even within a bucket.",
  "Use only the exact concept IDs supplied in each cluster. Choose one canonical form and give a short reason.",
].join("\n");

export async function buildShelfBridgeWithMode(
  seriesGraphs: readonly SeriesGraph[], options: ShelfBridgeModeOptions,
): Promise<ShelfBridge> {
  const { semanticMode, customAliases } = options;
  if (semanticMode === "rule") return buildShelfBridge(seriesGraphs, { customAliases });
  const ask = stageRequest(options);
  return buildShelfBridge(seriesGraphs, {
    customAliases, modelBucketAliases: true,
    resolveBucketAliases: async buckets => {
      const groups = [...buckets].sort(([a], [b]) => a.localeCompare(b, "en")).flatMap(([bucket, concepts]) => {
        return ["grammar", "pragmatics", "chunk"].flatMap(subtype => {
          const candidates = concepts.filter(concept => concept.subtype === subtype)
            .sort((a, b) => a.conceptId.localeCompare(b.conceptId, "en"));
          if (candidates.length < 2) return [];
          return [{ bucket, subtype, concepts: candidates.map(({ examples, ...concept }) =>
            ({ ...concept, example: examples?.[0]?.slice(0, 180) })) }];
        });
      });
      if (!groups.length) return [];
      const request = { systemPrompt, userPrompt: JSON.stringify(groups), schemaName: "shelf_aliases", schema };
      const result = await cachedSemantic(options, "step3", "", request,
        value => validateSemanticJson(schema, value, "Shelf alias cache"), () => ask(request));
      return result.aliases;
    },
  });
}
