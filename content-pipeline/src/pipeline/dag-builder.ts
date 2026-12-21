import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { RawInventory, SeriesPlan } from "@education-software/contracts";
import { buildDefaultLessonsAndExerciseSets, type ReferenceTrackAlignmentRecord } from "@education-software/knowledge-graph";
import type { CleanSourceBundle, SeriesGraph, WorkProfile } from "@education-software/contracts/pipeline-protocols";
import { getBlueprint } from "../blueprints/registry.js";
import { optionalJson } from "../v6/io.js";
import type { ReaderSource, TextbookSource } from "../v6/source-data.js";
import { artifactFilePath, artifactIdOf, computeDigest, readArtifact, type ArtifactEnvelope, type StageId } from "./artifacts.js";
import type { ResourcePoolId } from "./scheduler.js";
import type { ArtifactRecord, TaskNode } from "./state-db.js";

export type DagNode = TaskNode & { topoDepth: number; artifacts: ArtifactRecord[] };
export interface SeriesDagSnapshot {
  nodes: DagNode[];
  stageGates: Record<StageId, boolean>;
  referenceTrackSummary: { domain: string; matched: number; unmatched: number; binding: SeriesPlan["referenceTrackBinding"] }[];
}

export const finished = (node: TaskNode) => node.status === "completed" || node.status === "locked";

export function stageReadiness(nodes: DagNode[]) {
  const gates = { layer0: true, step0: false, step1: false, prep_media: false, step2: false, post: false, step3: false };
  let ready = true;
  for (const stage of Object.keys(gates) as StageId[]) {
    gates[stage] = ready;
    ready &&= nodes.filter(n => n.stage === stage).every(finished);
  }
  return gates;
}

function digitizationCounts(graph: SeriesGraph) {
  const counts = new Map<string, Set<string>>();
  const atoms = new Map(graph.atoms.map(a => [a.atomId, a]));
  const { exerciseSets } = buildDefaultLessonsAndExerciseSets({ ...graph, series: [graph.series] });
  for (const set of exerciseSets) for (const section of set.sections) for (const item of section.items) {
    const atom = atoms.get(item.atomId)!;
    const match = item.interactionFormId === "match_pairs";
    const paper = atom.atomType === "paper_or_oral_item" && ((atom.options?.length ?? 0) < 2 || !atom.answerKey?.trim()
      || item.instruction || !atom.prompt || /^Write the pictured/i.test(atom.prompt) || match || item.interactionFormId === "word_card_reorder");
    if (paper || item.modality === "listening" && !item.audioAssetId || match && !item.matchingPairs || item.modality === "ai_oral_retell") {
      if (!counts.has(atom.workId)) counts.set(atom.workId, new Set());
      counts.get(atom.workId)!.add(atom.atomId);
    }
  }
  return counts;
}

export function buildSeriesDagNodes(plan: SeriesPlan, { preparedDir, runtimeDir, step0Dir = join(runtimeDir, "step0") }:
  { preparedDir: string; runtimeDir: string; step0Dir?: string }): SeriesDagSnapshot {
  const { seriesKey, genre, works, fallbackSelections } = plan;
  const seriesDir = join(preparedDir, "series", seriesKey);
  const nodes: DagNode[] = [];
  const envelopes = new Map<string, ArtifactEnvelope>();
  const graphPath = artifactFilePath(runtimeDir, "step2", "series-graphs", seriesKey);
  const graph = optionalJson<SeriesGraph>(graphPath);
  const digitize = graph && genre === "structured_textbook" && digitizationCounts(graph);
  const step3 = join(runtimeDir, "step3");
  const trackRoot = join(step3, "reference-tracks");
  const referenceTrackSummary: SeriesDagSnapshot["referenceTrackSummary"] = [];
  const trackPaths: string[] = [];
  if (existsSync(trackRoot)) for (const dir of readdirSync(trackRoot, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const path = join(trackRoot, dir.name, "alignments.json");
    const domain = decodeURIComponent(dir.name);
    if (plan.referenceTrackBinding?.domain && plan.referenceTrackBinding.domain !== domain) continue;
    const saved = readArtifact<ReferenceTrackAlignmentRecord[]>(path);
    if (!saved) continue;
    trackPaths.push(join(trackRoot, dir.name, "graph.json"), path);
    const row = saved.data.find(r => r.seriesId === plan.seriesId);
    const miss = saved.diagnostics.find(d => d.entry.seriesId === plan.seriesId && d.entry.reason === "reference_track_unmatched")?.entry;
    referenceTrackSummary.push({ domain, matched: Number(!!row), unmatched: Number(!!miss),
      binding: row ? { domain, nodeId: row.referenceNodeId, series: row.matchedSeries, source: row.matchSource,
        confidence: row.confidence, reason: row.matchReason } : { domain, reason: miss?.detail as string,
        suggestedTrack: miss?.suggestedTrack as "A" | "B", suggestedAnchorId: miss?.suggestedAnchorId as string } });
  }

  function add(stage: StageId, nodeType: string, executor: ResourcePoolId, workId: string | undefined,
    parents: DagNode[], types: string[], total?: number, external = false, paths?: string[]) {
    const scope = workId ?? seriesKey;
    const produces = types.map(type => artifactIdOf(stage, type, scope));
    const files = paths ?? types.map(type => stage === "step0" ? join(step0Dir, type, encodeURIComponent(scope) + ".json")
      : artifactFilePath(stage === "layer0" ? seriesDir : runtimeDir, stage, type, scope));
    const inputs = new Map<string, string>();
    for (const p of parents) for (const a of p.artifacts) {
      inputs.set(a.artifactId, a.contentDigest);
      inputs.set(a.artifactType, a.contentDigest);
      if (a.artifactType === "profiles") inputs.set("profile", a.contentDigest);
    }
    const artifacts: ArtifactRecord[] = [];
    let progressDone = 0;
    for (const [i, filePath] of files.entries()) {
      const envelope = readArtifact(filePath);
      if (!envelope) continue;
      const { artifactId, artifactType, contentDigest, inputDigest, dependencies, diagnostics, producerNode, generatedAt } = envelope;
      produces[i] = artifactId;
      if (stage === "step0") envelopes.set(artifactId, envelope);
      const manualLocked = !!envelope.manualLock?.locked;
      let stale = envelope.schemaVersion !== 1 || Object.entries(dependencies).some(([key, digest]) =>
        (inputs.has(key) || key.startsWith("layer0:")) && inputs.get(key) !== digest);
      if (stage === "step3" && artifactType.endsWith("/graph")) inputs.set("graph", contentDigest);
      if (total !== undefined) {
        const data = envelope.data as { items?: object; itemDigests?: object; byAtomId?: object };
        progressDone = Object.keys(data.items ?? data.itemDigests ?? data.byAtomId ?? {}).length;
        total = Math.max(total, progressDone);
        stale ||= progressDone < total;
      }
      if (stage === "step1" && artifactType === "profiles") {
        const bundle = envelopes.get(artifactIdOf("step0", "bundles", scope));
        if (bundle) stale ||= inputDigest !== computeDigest([bundle.data, dependencies]);
      }
      artifacts.push({ artifactId, artifactType, seriesKey, workId, stage, producerNode, filePath, contentDigest,
        inputDigest, dependencies, diagnostics, manualLocked, updatedAt: generatedAt,
        status: manualLocked ? "locked" : stale ? "stale" : "ready" });
    }
    const complete = external || files.length > 0 && artifacts.length === files.length;
    const status = stage === "layer0" && plan.legacyAdapter ? "completed"
      : complete && artifacts.some(a => a.manualLocked) && !artifacts.some(a => a.status === "stale") ? "locked"
      : artifacts.some(a => a.status === "stale") || complete && parents.some(p => p.status === "stale") ? "stale"
      : complete ? "completed" : parents.every(finished) ? "ready" : "blocked";
    const node: DagNode = { nodeKey: [seriesKey, stage, nodeType, workId].join(":"), seriesKey, stage, nodeType, executor,
      workId, dependsOn: parents.map(p => p.nodeKey), produces, artifacts, status,
      topoDepth: 1 + Math.max(-1, ...parents.map(p => p.topoDepth)),
      ...(total !== undefined && { progressDone, progressTotal: total }) };
    nodes.push(node);
    return node;
  }

  const inventory = optionalJson<RawInventory>(join(seriesDir, "raw-inventory.json"));
  const extraction = getBlueprint(plan.subjectId, genre).tasks.filter(t =>
    !t.dependsOn.length && t.taskId !== "confirm_structure" && fallbackSelections?.[t.taskId] !== "skip")
    .map(({ taskId, planSteps }) => {
      const steps = planSteps(plan, inventory, { fallbackAccepted: fallbackSelections?.[taskId] === "accept" });
      const executor: ResourcePoolId = taskId === "prepare_videos" ? "local_cpu"
        : steps.some(s => s.executor === "llm_vision") ? "llm_vision"
        : steps.some(s => s.executor === "llm_text") ? "llm_text"
        : steps.some(s => s.executor === "remote_asr") ? "remote_asr" : "local_cpu";
      return { taskId, executor };
    });
  const itemCounts = new Map<string, number>();
  const prepared = works.map(({ workId }) => {
    const layer = extraction.map(({ taskId, executor }) => add("layer0", taskId, executor, workId, [], [taskId]));
    const source = add("step0", "step0_materialize", "local_cpu", workId, layer, ["bundles"]);
    const bundle = envelopes.get(source.produces[0])?.data as CleanSourceBundle | undefined;
    const profilePath = artifactFilePath(runtimeDir, "step1", "profiles", workId);
    const profile = readArtifact<WorkProfile>(profilePath);
    const rule = profile?.producerNode === "rule";
    const step = (type: string, pool: ResourcePoolId, parents: DagNode[], outputs: string[], total?: number, empty = false) =>
      add("step1", type, pool, workId, parents, outputs, total, rule || empty);
    let branches: DagNode[];
    if (genre === "graded_reader") {
      const reader = bundle?.metadata as unknown as ReaderSource | undefined;
      const count = (reader?.quiz?.objectiveQuestions.length ?? 0) + Number(!!reader?.quiz?.extendedResponse)
        + (reader?.paperItems?.length ?? 0) + Number(!!reader?.worksheet);
      const targets = step("raz_targets", "llm_text", [source], ["targets"]);
      branches = [step("raz_visual_analysis", "llm_vision", [targets], ["story", "context"]),
        step("raz_attributions", "llm_text", [targets], ["attributions"], count, !!bundle && !count)];
    } else if (genre === "structured_textbook") {
      const book = bundle?.metadata as unknown as TextbookSource | undefined;
      itemCounts.set(workId, book?.items?.length ?? 0);
      const syllabus = step("pu_syllabus_concepts", "llm_vision", [source], ["syllabus", "concepts"]);
      branches = [step("pu_video_mapping", "llm_text", [syllabus], ["video-bindings"], undefined,
        !!book && (!book.videos?.length || profile?.data.concepts.length === 0)),
        step("pu_item_tagging", "llm_vision", [syllabus], ["item-tags"], book?.items?.length ?? 0)];
    } else {
      const chapter = genre === "chapter_book";
      branches = [step(chapter ? "chapter_visual_analysis" : "video_visual_analysis", "llm_vision", [source],
        chapter ? ["story", "context", "scaffolds"] : ["story", "context"])];
    }
    const assembled = add("step1", "step1_assemble", "local_cpu", workId, branches, ["profiles"]);
    return add("prep_media", "prep_media_work", "local_cpu", workId, [assembled], ["profiles"]);
  });
  const merged = add("step2", "step2_merge_disambiguate", "llm_text", undefined, prepared, ["merged"]);
  const story = add("step2", "step2_story_arcs", "llm_text", undefined, prepared, ["story-arcs"]);
  const relations = add("step2", "step2_relations", "llm_text", undefined, [merged, story], ["relations"]);
  const assembled = add("step2", "step2_assemble_graph", "local_cpu", undefined, [relations], ["graphs"], undefined, !!graph);
  if (graph && assembled.status !== "locked" && [...merged.artifacts, ...story.artifacts, ...relations.artifacts,
    ...prepared.flatMap(n => n.artifacts)].some(a => a.updatedAt! > graph.generatedAt)) assembled.status = "stale";
  for (const { workId } of works) {
    if (genre === "graded_reader" || genre === "chapter_book") {
      const alignment = add("post", "post_reader_align", "local_align", workId, [assembled], ["reader-alignments"]);
      const enrichment = add("post", "post_reader_enrich", "llm_text", workId, [alignment], ["reader-enrichments"]);
      add("post", "post_reader_pack_assemble", "local_cpu", workId, [alignment, enrichment], ["reader-packs"], undefined,
        existsSync(join(runtimeDir, "reader-packs", workId + ".json")));
    } else {
      if (genre === "structured_textbook" && fallbackSelections?.digitize_assessments !== "skip") {
        const count = digitize ? digitize.get(workId)?.size ?? 0 : itemCounts.get(workId)!;
        add("post", "post_digitize_assessments", "llm_vision", workId, [assembled], ["digitized-items"], count);
      }
      if (fallbackSelections?.prepare_videos !== "skip")
        add("post", "post_prepare_videos", "local_cpu", workId, [assembled], ["videos"]);
    }
  }
  add("step3", "step3_shelf_bridge", "llm_text", undefined, [assembled], ["bridges"], undefined, existsSync(join(step3, "shelf-bridge.json")));
  add("step3", "step3_reference_track_align", "local_cpu", undefined, [assembled], [], undefined, false, trackPaths);
  return { nodes, stageGates: stageReadiness(nodes), referenceTrackSummary };
}
