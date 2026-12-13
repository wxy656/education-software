import { Type } from "@sinclair/typebox";
import type { ConceptAlias } from "@education-software/contracts/graph-protocol";
import type { SeriesGraph, ShelfBridge } from "@education-software/contracts/pipeline-protocols";
import { cachedTask, stageRequest, validateSemanticJson, type SemanticStageOptions } from "./semantic-cache.js";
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
  "Alias only concepts of the same subtype, dictionary sense, taxonomy rule, and pragmatic function.",
  "Never collapse ride_a_bike/ride_a_bicycle, play_football/play_soccer, watch_tv/watch_television or differences in register.",
  "Keep variants with different syntax, meaning, pronunciation, or communicative purpose distinct.",
  "Use only the exact concept IDs supplied in each cluster. Choose one canonical form and give a short reason.",
].join("\n");

export async function buildShelfBridgeWithMode(
  seriesGraphs: readonly SeriesGraph[], options: ShelfBridgeModeOptions,
): Promise<ShelfBridge> {
  const { semanticMode, customAliases } = options;
  if (semanticMode === "rule") return buildShelfBridge(seriesGraphs, { customAliases });
  const ask = stageRequest(options);
  return buildShelfBridge(seriesGraphs, {
    customAliases,
    resolveRuleAliases: async rules => {
      const chunks = [...rules.values()].filter(group => group[0].subtype === "chunk");
      const unique = new Map(chunks.map(group => [JSON.stringify(group.map(c => c.conceptId)), group]));
      const groups = [...unique.values()].map(group =>
        group.map(({ conceptId, displayText, meaningBrief, examples, taxonomyRuleId }) =>
          ({ conceptId, displayText, meaningBrief, example: examples?.[0], taxonomyRuleId })));
      if (!groups.length) return [];
      const request = { systemPrompt, userPrompt: JSON.stringify(groups), schemaName: "shelf_aliases", schema };
      const result = await cachedTask(options, "step3", "shelf", request.schemaName, "1", {}, request,
        value => validateSemanticJson(schema, value, "Shelf alias cache"), () => options.runLimited ? options.runLimited(() => ask(request)) : ask(request));
      return result.aliases;
    },
  });
}
