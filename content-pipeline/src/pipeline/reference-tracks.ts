import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SeriesGraph } from "@education-software/contracts/pipeline-protocols";
import {
  ReferenceTrackRegistry, matchSeriesToReferenceTrack, type AlignFilter, type ReferenceTrackAlignmentRecord,
} from "@education-software/knowledge-graph";
import { syncArtifact } from "../v6/step1-pipeline.js";
import { artifactIdOf, computeDigest, evaluateArtifact, readArtifact, writeArtifact, type ArtifactDiagnostic } from "./artifacts.js";
import type { PipelineStateDb } from "./state-db.js";

export type ReferenceTrackBindingOverride = {
  domain?: string; nodeId?: string; series?: string; level?: string; filter?: AlignFilter;
};

export async function runReferenceTrackAlignments(options: {
  seriesGraphs: readonly SeriesGraph[];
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
  const groups = new Map<string, SeriesGraph["series"][]>();
  for (const { series } of seriesGraphs) {
    const domain = overrides[series.seriesId]?.domain;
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

    const bindings = groups.get(domain)!.map(({ seriesId, subjectId, title, familyTitle, levelLabel }) =>
      ({ series: { seriesId, subjectId, title, familyTitle, levelLabel }, override: overrides[seriesId] }));
    const dependencies = { graph: graph.contentDigest };
    const inputDigest = computeDigest([graphInputDigest, dependencies, bindings]);
    const path = join(dir, "alignments.json");
    const prior = evaluateArtifact<ReferenceTrackAlignmentRecord[]>(path, inputDigest, options);
    let saved = prior.envelope!;
    if (prior.status !== "ready" && prior.status !== "locked") {
      const data: ReferenceTrackAlignmentRecord[] = [];
      const misses: ArtifactDiagnostic[] = [];
      for (const { series, override } of bindings) {
        const record = matchSeriesToReferenceTrack(series, kg, { override, filter: override?.filter });
        if (record) data.push(record);
        else misses.push({ queue: "reviewQueue", entry: { domain, seriesId: series.seriesId, reason: "reference_track_unmatched" } });
      }
      saved = writeArtifact(path, { ...metadata("alignments"), inputDigest, dependencies, diagnostics: misses, data }, readonlyRoots);
    }
    syncArtifact(stateDb, path, saved);
    alignments.push(...saved.data);
  }
  const matched = new Set(alignments.map(record => record.seriesId));
  for (const { series: { seriesId, subjectId } } of seriesGraphs) {
    if (!matched.has(seriesId)) diagnostics.push({ queue: "reviewQueue",
      entry: { seriesId, subjectId, reason: "reference_track_unmatched" } });
  }
  return { alignments, diagnostics, domains };
}

export function loadReferenceTrackAlignments(step3Dir: string): ReferenceTrackAlignmentRecord[] {
  const root = join(step3Dir, "reference-tracks");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
    .flatMap(dir => readArtifact<ReferenceTrackAlignmentRecord[]>(join(root, dir, "alignments.json"))?.data ?? []);
}
