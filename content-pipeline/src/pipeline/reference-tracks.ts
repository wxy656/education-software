import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import type { SeriesGraph, SeriesPlan } from "@education-software/contracts/pipeline-protocols";
import {
  ReferenceTrackRegistry, matchSeriesToReferenceTrack, listReferenceTrackNodes, summarizeReferenceSeriesCatalog,
  type AlignFilter, type DualTrackKG, type ReferenceTrackAlignmentRecord,
} from "@education-software/knowledge-graph";
import { stageRequest, type SemanticStageOptions } from "../v6/semantic-cache.js";
import { syncArtifact } from "../v6/step1-pipeline.js";
import { artifactIdOf, computeDigest, evaluateArtifact, readArtifact, writeArtifact, type ArtifactDiagnostic } from "./artifacts.js";
import type { PipelineStateDb } from "./state-db.js";

type Binding = NonNullable<SeriesPlan["referenceTrackBinding"]>;
export type ReferenceTrackBindingOverride = Binding & { filter?: AlignFilter };
type SeriesClues = {
  seriesId: string; subjectId: string; title: string; genre?: string; familyTitle?: string; levelLabel?: string;
  sourceRoots?: readonly string[]; sampleWorks?: readonly string[];
};

const reason = Type.String({ minLength: 1 });
const candidates = Type.Object({
  candidateSeries: Type.Array(Type.String(), { maxItems: 3 }), reason,
}, { additionalProperties: false });
const decision = Type.Object({
  matched: Type.Boolean(), nodeId: Type.Union([Type.String(), Type.Null()]),
  confidence: Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")]), reason,
  suggestedTrack: Type.Union([Type.Literal("A"), Type.Literal("B"), Type.Null()]),
  suggestedAnchorId: Type.Union([Type.String(), Type.Null()]),
}, { additionalProperties: false });

function planClues(plan?: SeriesPlan) {
  return { sourceRoots: plan?.sourceRoots, sampleWorks: plan?.works.slice(0, 3).map(work => work.title) };
}

function canAsk(options?: SemanticStageOptions): options is SemanticStageOptions & { semanticMode: "llm" } {
  return options?.semanticMode === "llm" && !!(options.llmConfig || options.requestJson);
}

export async function matchSeriesWithLlmFallback({ series, kg, override, llmOptions }: {
  series: SeriesClues; kg: DualTrackKG; override?: ReferenceTrackBindingOverride; llmOptions?: SemanticStageOptions;
}): Promise<{ record: ReferenceTrackAlignmentRecord | null; suggestion?: Pick<Binding, "reason" | "suggestedTrack" | "suggestedAnchorId"> }> {
  const explicit = override?.nodeId || (override?.series && override.level);
  const filter = override?.filter;
  const record = matchSeriesToReferenceTrack(series, kg, { override, filter });
  if (record) {
    record.confidence = explicit ? override?.confidence ?? "high" : "high";
    if (explicit && override?.reason) record.matchReason = override.reason;
    return { record };
  }
  if (explicit || kg.schemaMeta.subject && kg.schemaMeta.subject !== series.subjectId) return { record: null };
  if (override?.source === "llm" && override.reason) {
    const { reason, suggestedTrack, suggestedAnchorId } = override;
    return { record: null, suggestion: { reason, suggestedTrack, suggestedAnchorId } };
  }
  if (!canAsk(llmOptions)) return { record: null };

  const ask = stageRequest(llmOptions);
  const run = llmOptions.runLimited ?? (fn => fn());
  const catalog = summarizeReferenceSeriesCatalog(kg);
  const coarse = await run(() => ask({ schemaName: "reference_track_series", schema: candidates,
    systemPrompt: "根据标题、体裁、目录和样本识别任意语种译名和别名，忽略无关后缀。只选目录中的系列或按媒体类型划分的 Work 组，原样返回 series，最多三个。子作品选所属系列，独立作品选对应的媒体组。不能仅凭常见词、难度或主题匹配。无对应系列或作品组时必须返回空数组。",
    userPrompt: JSON.stringify({ series, catalog }) }));
  const validSeries = coarse.candidateSeries.filter(name => catalog.some(item => item.series === name));
  const nodes = validSeries.length ? listReferenceTrackNodes(kg, validSeries) : [];
  const trackAAnchors = [...kg.trackAById.keys()], trackBAnchors = [...kg.trackBById.keys()];
  const result = await run(() => ask({ schemaName: "reference_track_node", schema: decision,
    systemPrompt: "只在候选节点中选择体裁、系列和级别相符的节点，支持跨语言译名和别名。具体作品须命中对应的 Work，不能以同级、同类或父级节点替代。原版视频不能匹配书本。候选为空或无对应节点时必须 matched=false、nodeId=null，可按所列轨道和锚点 ID 建议定级。无法判断的建议填 null。",
    userPrompt: JSON.stringify({ series, nodes, trackAAnchors, trackBAnchors }) }));
  const { matched, nodeId, confidence, reason, suggestedTrack, suggestedAnchorId } = result;
  if (matched && nodeId && nodes.some(node => node.id === nodeId)) {
    const aligned = matchSeriesToReferenceTrack(series, kg, { override: { nodeId, source: "llm" }, filter });
    if (aligned) return { record: { ...aligned, confidence, matchReason: reason } };
  }
  const anchors = suggestedTrack === "A" ? trackAAnchors : trackBAnchors;
  return { record: null, suggestion: { reason, suggestedTrack: suggestedTrack ?? undefined,
    suggestedAnchorId: suggestedTrack && suggestedAnchorId && anchors.includes(suggestedAnchorId) ? suggestedAnchorId : undefined } };
}

export async function resolvePlanReferenceTrackBinding(plan: SeriesPlan, options: {
  extraTrackDirs?: string[]; llmOptions?: SemanticStageOptions;
} = {}): Promise<{ referenceTrackBinding?: Binding; reviewFlag?: SeriesPlan["reviewFlags"][number] }> {
  const { seriesId, subjectId, title, genre, referenceTrackBinding: override } = plan;
  const series = { seriesId, subjectId, title, genre, ...planClues(plan) };
  const tracks = new ReferenceTrackRegistry().discover(options.extraTrackDirs).listBySubject(subjectId)
    .filter(t => !override?.domain || t.domain === override.domain);
  let binding: Binding | undefined;
  const rule = tracks.length > 1 && tracks.find(t => matchSeriesToReferenceTrack(series, t.kg, { override }));
  for (const { domain, kg } of rule ? [rule] : tracks) {
    const { record, suggestion } = await matchSeriesWithLlmFallback({ series, kg, override, llmOptions: options.llmOptions });
    if (record) {
      binding = { domain, nodeId: record.referenceNodeId, series: record.matchedSeries,
        source: record.matchSource, confidence: record.confidence, ...(record.matchReason && { reason: record.matchReason }) };
      break;
    }
    if (suggestion && !binding?.suggestedAnchorId) binding = { domain, source: "llm", ...suggestion };
  }
  if (binding?.confidence === "high") return { referenceTrackBinding: binding };
  const status = binding?.nodeId ? "匹配置信度不足" : "未命中";
  return { referenceTrackBinding: binding, reviewFlag: { severity: "warn",
    message: "参考图谱：" + status + "，请人工复核。" + (binding?.reason ?? "") } };
}

export async function runReferenceTrackAlignments(options: {
  plans?: readonly SeriesPlan[];
  llmOptions?: SemanticStageOptions;
  seriesGraphs: readonly Pick<SeriesGraph, "series">[];
  step3Dir: string;
  extraTrackDirs?: string[];
  overrides?: Record<string, ReferenceTrackBindingOverride>;
  stateDb?: PipelineStateDb;
  force?: boolean;
  overrideLocked?: boolean;
  readonlyRoots?: readonly string[];
}) {
  const { seriesGraphs, step3Dir, overrides = {}, stateDb, readonlyRoots } = options;
  const registry = new ReferenceTrackRegistry().discover(options.extraTrackDirs);
  const plans = new Map(options.plans?.map(plan => [plan.seriesId, plan]));
  const bindingFor = (id: string) => overrides[id] ?? plans.get(id)?.referenceTrackBinding;
  const groups = new Map<string, SeriesGraph["series"][]>();
  for (const { series } of seriesGraphs) {
    const domain = bindingFor(series.seriesId)?.domain;
    const targets = domain ? [domain] : registry.listBySubject(series.subjectId).map(track => track.domain);
    for (const target of targets) {
      const group = groups.get(target) ?? [];
      group.push(series);
      groups.set(target, group);
    }
  }

  const domains = [...groups.keys()].sort();
  const alignments: ReferenceTrackAlignmentRecord[] = [];
  const diagnostics: ArtifactDiagnostic[] = [];
  for (const domain of domains) {
    const track = registry.getByDomain(domain);
    if (!track) throw new Error(`Unknown reference track: ${domain}`);
    const { kg, sourceFiles } = track;
    const errors = kg.validateData();
    if (errors.length) throw new Error(`${domain}: ${errors.join("\n")}`);
    const dir = join(step3Dir, "reference-tracks", encodeURIComponent(domain));
    function metadata(name: string) {
      const artifactType = `reference-tracks/${domain}/${name}`;
      return { artifactId: artifactIdOf("step3", artifactType, domain), stage: "step3" as const,
        artifactType, seriesKey: domain, producerNode: "reference_tracks", producerVersion: "1" };
    }
    const graphPath = join(dir, "graph.json");
    const graphInputDigest = computeDigest(await Promise.all(sourceFiles.map(path => readFile(path, "utf8"))));
    const existing = evaluateArtifact(graphPath, graphInputDigest, options);
    const graph = existing.status === "ready" || existing.status === "locked" ? existing.envelope! :
      writeArtifact(graphPath, { ...metadata("graph"), inputDigest: graphInputDigest,
        dependencies: {}, diagnostics: [], data: kg.exportGraph() }, readonlyRoots);
    syncArtifact(stateDb, graphPath, graph);

    const bindings = groups.get(domain)!.map(series =>
      ({ series: { ...series, ...planClues(plans.get(series.seriesId)) }, override: bindingFor(series.seriesId) }));
    const dependencies = { graph: graph.contentDigest };
    const inputDigest = computeDigest([graphInputDigest, dependencies, bindings, canAsk(options.llmOptions)]);
    const path = join(dir, "alignments.json");
    const prior = evaluateArtifact<ReferenceTrackAlignmentRecord[]>(path, inputDigest, options);
    let saved = prior.envelope!;
    if (prior.status !== "ready" && prior.status !== "locked") {
      const data: ReferenceTrackAlignmentRecord[] = [];
      const reviews: ArtifactDiagnostic[] = [];
      for (const { series, override } of bindings) {
        const { record, suggestion } = await matchSeriesWithLlmFallback({ series, kg, override, llmOptions: options.llmOptions });
        if (record) data.push(record);
        if (record?.confidence !== "high") reviews.push({ queue: "reviewQueue", entry: {
          domain, seriesId: series.seriesId, subjectId: series.subjectId,
          reason: record ? "reference_track_low_confidence" : "reference_track_unmatched",
          detail: record?.matchReason ?? suggestion?.reason ?? "未找到匹配的参考节点",
          ...(suggestion?.suggestedTrack && { suggestedTrack: suggestion.suggestedTrack }),
          ...(suggestion?.suggestedAnchorId && { suggestedAnchorId: suggestion.suggestedAnchorId }),
        } });
      }
      saved = writeArtifact(path, { ...metadata("alignments"), inputDigest, dependencies, diagnostics: reviews, data }, readonlyRoots);
    }
    syncArtifact(stateDb, path, saved);
    alignments.push(...saved.data);
    diagnostics.push(...saved.diagnostics);
  }
  const matched = new Set(alignments.map(record => record.seriesId));
  const review = diagnostics.filter(d => d.entry.reason === "reference_track_low_confidence");
  for (const { series: { seriesId, subjectId } } of seriesGraphs) {
    if (matched.has(seriesId)) continue;
    const misses = diagnostics.filter(d => d.entry.seriesId === seriesId);
    review.push(misses.find(d => d.entry.suggestedAnchorId) ?? misses[0] ?? { queue: "reviewQueue",
      entry: { seriesId, subjectId, reason: "reference_track_unmatched", detail: "未找到对应学科的参考图谱" } });
  }
  return { alignments, diagnostics: review, domains };
}

export function loadReferenceTrackAlignments(step3Dir: string, plans: readonly SeriesPlan[] = []): ReferenceTrackAlignmentRecord[] {
  const root = join(step3Dir, "reference-tracks");
  if (!existsSync(root)) return [];
  const selected = new Map(plans.map(p => [p.seriesId, p.referenceTrackBinding?.domain]));
  return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
    .flatMap(dir => readArtifact<ReferenceTrackAlignmentRecord[]>(join(root, dir, "alignments.json"))?.data ?? [])
    .filter(r => !selected.get(r.seriesId) || selected.get(r.seriesId) === r.trackDomain);
}
