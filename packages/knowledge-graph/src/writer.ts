import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { validateContract } from "@education-software/contracts";
import {
  KnowledgeGraphPackageSchema,
  type ConceptAlias,
  type GraphConcept,
  type GraphEdge,
  type GraphTaxonomies,
  type GraphTrap,
  type KnowledgeGraphPackage,
} from "@education-software/contracts/graph-protocol";
import type { SeriesGraph, ShelfBridge } from "@education-software/contracts/pipeline-protocols";
import type { ResourceAsset } from "@education-software/contracts/resource-index";
import { KNOWLEDGE_GRAPH_SCHEMA, readAliases, readTaxonomies } from "./schema.js";

export function assertAcyclicRequires(edges: readonly GraphEdge[]): void {
  const adjacency = new Map<string, string[]>();
  for (const { type, fromId, toId } of edges) {
    if (type !== "requires") continue;
    const neighbors = adjacency.get(fromId);
    if (neighbors) neighbors.push(toId);
    else adjacency.set(fromId, [toId]);
  }

  const complete = new Set<string>();
  const active = new Map<string, number>();
  for (const [id, neighbors] of adjacency) {
    if (complete.has(id)) continue;
    const stack = [{ id, next: neighbors.values() }];
    active.set(id, 0);
    while (stack.length) {
      const current = stack[stack.length - 1];
      const next = current.next.next();
      if (next.done) {
        complete.add(current.id);
        active.delete(current.id);
        stack.pop();
        continue;
      }

      const cycleStart = active.get(next.value);
      if (cycleStart !== undefined) {
        const cycle = [...stack.slice(cycleStart).map(frame => frame.id), next.value];
        throw new Error(`requires cycle: ${cycle.join(" -> ")}`);
      }
      if (complete.has(next.value)) continue;
      active.set(next.value, stack.length);
      stack.push({ id: next.value, next: (adjacency.get(next.value) ?? []).values() });
    }
  }
}

function projectAliases(aliases: readonly ConceptAlias[]): Map<string, ConceptAlias> {
  const byKey = new Map<string, ConceptAlias>();
  for (const alias of aliases) {
    if (!byKey.has(alias.aliasKey)) byKey.set(alias.aliasKey, alias);
  }

  const projected = new Map<string, ConceptAlias>();
  for (const alias of byKey.values()) {
    const path = new Set<string>();
    let key = alias.aliasKey;
    let next = byKey.get(key);
    while (next && next.canonicalKey !== key && !projected.has(key)) {
      if (path.has(key)) {
        throw new Error(`concept alias cycle: ${[...path, key].join(" -> ")}`);
      }
      path.add(key);
      key = next.canonicalKey;
      next = byKey.get(key);
    }
    const canonicalKey = projected.get(key)?.canonicalKey ?? key;
    for (const aliasKey of path) {
      projected.set(aliasKey, { ...byKey.get(aliasKey)!, canonicalKey });
    }
  }
  return projected;
}

export function assembleKnowledgeGraphPackage({
  taxonomies,
  seriesGraphs,
  shelfBridge,
  generatedAt = new Date().toISOString(),
}: {
  taxonomies: GraphTaxonomies;
  seriesGraphs: readonly SeriesGraph[];
  shelfBridge?: ShelfBridge;
  generatedAt?: string;
}): KnowledgeGraphPackage {
  const graphs = [...seriesGraphs].sort((a, b) => a.series.seriesId.localeCompare(b.series.seriesId, "en"));
  for (const graph of graphs) assertAcyclicRequires(graph.edges);

  const aliases = projectAliases(shelfBridge?.conceptAliases ?? []);
  const canonicalId = (id: string) => aliases.get(id)?.canonicalKey ?? id;
  const assets = new Map<string, ResourceAsset>();
  const concepts = new Map<string, GraphConcept>();
  const traps = new Map<string, GraphTrap>();
  const edges = new Map<string, GraphEdge>();
  const appearances: KnowledgeGraphPackage["appearances"] = [];
  const downgradedRequires = new Set<string>();

  function addConcept(concept: GraphConcept): void {
    if (canonicalId(concept.conceptId) === concept.conceptId && !concepts.has(concept.conceptId)) {
      concepts.set(concept.conceptId, concept);
    }
  }

  function addEdge(edge: GraphEdge): void {
    const key = JSON.stringify([edge.type, edge.fromId, edge.toId, edge.conflictType]);
    const previous = edges.get(key);
    if (!previous) {
      edges.set(key, edge);
      return;
    }

    const sourceSeriesIds = [...new Set([
      ...(previous.sourceSeriesIds ?? []), ...(edge.sourceSeriesIds ?? []),
    ])].sort();
    const note = previous.note ?? edge.note;
    edges.set(key, {
      ...previous,
      ...(note !== undefined && { note }),
      ...(sourceSeriesIds.length > 0 && { sourceSeriesIds }),
    });
  }

  for (const concept of shelfBridge?.canonicalConcepts ?? []) addConcept(concept);
  // Keep the bridge's decisions and suppress the original requires edges they downgraded.
  for (const bridgeEdge of [...(shelfBridge?.unifiedConceptEdges ?? []), ...(shelfBridge?.cycleReviewQueue ?? [])]) {
    const edge = { ...bridgeEdge, fromId: canonicalId(bridgeEdge.fromId), toId: canonicalId(bridgeEdge.toId) };
    addEdge(edge);
    if (edge.type === "related_to" && edge.conflictType === "cross_series_cycle") {
      downgradedRequires.add(JSON.stringify([edge.fromId, edge.toId]));
    }
  }

  for (const graph of graphs) {
    for (const asset of graph.resourceAssets) {
      if (!assets.has(asset.assetId)) assets.set(asset.assetId, asset);
    }
    for (const concept of graph.concepts) addConcept(concept);
    for (const appearance of graph.appearances) {
      appearances.push({ ...appearance, conceptId: canonicalId(appearance.conceptId) });
    }
    for (const trap of graph.traps) {
      const previous = traps.get(trap.trapId);
      const conceptIds = [...new Set([
        ...(previous?.conceptIds ?? []), ...trap.conceptIds.map(canonicalId),
      ])];
      const evidenceAnchors = previous
        ? [...new Map([...previous.evidenceAnchors, ...trap.evidenceAnchors].map(
          anchor => [JSON.stringify(anchor), anchor],
        )).values()]
        : trap.evidenceAnchors;
      traps.set(trap.trapId, { ...(previous ?? trap), conceptIds, evidenceAnchors });
    }
    for (const edge of graph.edges) {
      if (!shelfBridge || edge.type === "precedes" || edge.type === "continues_story") {
        addEdge(edge);
        continue;
      }
      const fromId = canonicalId(edge.fromId);
      const toId = canonicalId(edge.toId);
      if (fromId === toId && edge.type !== "requires") continue;
      if (edge.type === "requires" && downgradedRequires.has(JSON.stringify([fromId, toId]))) continue;
      addEdge({
        ...edge,
        fromId,
        toId,
        sourceSeriesIds: [...new Set([...(edge.sourceSeriesIds ?? []), graph.series.seriesId])].sort(),
      });
    }
  }

  const assembledEdges = [...edges.values()];
  assertAcyclicRequires(assembledEdges);
  return {
    schemaVersion: KnowledgeGraphPackageSchema.properties.schemaVersion.const,
    generatedAt,
    taxonomies,
    resourceAssets: [...assets.values()],
    series: graphs.map(graph => graph.series),
    works: graphs.flatMap(graph => graph.works),
    atoms: graphs.flatMap(graph => graph.atoms),
    concepts: [...concepts.values()],
    conceptAliases: [...aliases.values()],
    appearances,
    traps: [...traps.values()],
    edges: assembledEdges,
  };
}

function insertPackage(db: DatabaseSync, pkg: KnowledgeGraphPackage): void {
  db.exec("BEGIN");
  try {
    db.exec(KNOWLEDGE_GRAPH_SCHEMA);
    db.prepare("INSERT INTO graph_meta (key, value) VALUES ('schemaVersion', ?), ('generatedAt', ?)")
      .run(pkg.schemaVersion, pkg.generatedAt);

    const taxonomy = db.prepare("INSERT INTO taxonomies (kind, id, label) VALUES (?, ?, ?)");
    for (const [kind, entries] of Object.entries(pkg.taxonomies)) {
      for (const { id, label } of entries) taxonomy.run(kind, id, label);
    }

    const asset = db.prepare(`
      INSERT INTO resource_assets (asset_id, collection, media_kind, local_rel_path, sha256, duration_ms, data)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of pkg.resourceAssets) {
      asset.run(item.assetId, item.collection, item.mediaKind, item.localRelPath,
        item.sha256 ?? null, item.durationMs ?? null, JSON.stringify(item));
    }

    const series = db.prepare("INSERT INTO series (series_id, subject_id, genre, title, data) VALUES (?, ?, ?, ?, ?)");
    for (const item of pkg.series) {
      series.run(item.seriesId, item.subjectId, item.genre, item.title, JSON.stringify(item));
    }

    const work = db.prepare(`
      INSERT INTO works (work_id, series_id, work_order, title, story_universe, media_status, conflict_flag, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const workTheme = db.prepare("INSERT INTO work_themes (work_id, theme_id) VALUES (?, ?)");
    for (const item of pkg.works) {
      work.run(item.workId, item.seriesId, item.order, item.title, item.storyUniverse ?? null,
        item.mediaStatus ?? null, Number(item.conflictFlag ?? false), JSON.stringify(item));
      for (const themeId of item.themeIds) workTheme.run(item.workId, themeId);
    }

    const atom = db.prepare(`
      INSERT INTO learning_atoms (
        atom_id, work_id, series_id, atom_order, atom_type, origin,
        interaction_form_id, duration_ms, media_status, conflict_flag, trust_status, data
      ) VALUES (?, ?, (SELECT series_id FROM works WHERE work_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of pkg.atoms) {
      atom.run(item.atomId, item.workId, item.workId, item.order, item.atomType, item.origin,
        item.interactionFormId ?? null, item.durationMs ?? null, item.mediaStatus ?? null,
        Number(item.conflictFlag ?? false), item.trustStatus, JSON.stringify(item));
    }

    const concept = db.prepare(`
      INSERT INTO concepts (
        concept_id, language, subtype, prototype, sense, grammar_bucket_id, display_text, meaning_brief, data
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of pkg.concepts) {
      concept.run(item.conceptId, item.language, item.subtype, item.prototype, item.sense ?? null,
        item.grammarPragmaticsBucketId ?? null, item.displayText ?? null, item.meaningBrief ?? null,
        JSON.stringify(item));
    }

    const alias = db.prepare(`
      INSERT INTO concept_aliases (alias_key, canonical_key, source_series_id, reason) VALUES (?, ?, ?, ?)
    `);
    for (const item of pkg.conceptAliases) {
      alias.run(item.aliasKey, item.canonicalKey, item.sourceSeriesId ?? null, item.reason ?? null);
    }

    const appearance = db.prepare(`
      INSERT INTO concept_atoms (concept_id, atom_id, work_id, series_id, pedagogical_role, clarity, data)
      VALUES (?, ?, (SELECT work_id FROM learning_atoms WHERE atom_id = ?),
        (SELECT series_id FROM learning_atoms WHERE atom_id = ?), ?, ?, ?)
    `);
    for (const item of pkg.appearances) {
      appearance.run(item.conceptId, item.atomId, item.atomId, item.atomId,
        item.pedagogicalRole, item.clarity, JSON.stringify(item));
    }

    const trap = db.prepare("INSERT INTO traps (trap_id, data) VALUES (?, ?)");
    const trapConcept = db.prepare("INSERT INTO trap_concepts (trap_id, concept_id) VALUES (?, ?)");
    for (const item of pkg.traps) {
      trap.run(item.trapId, JSON.stringify(item));
      for (const id of item.conceptIds) trapConcept.run(item.trapId, id);
    }

    const edge = db.prepare(`
      INSERT INTO graph_edges (edge_type, from_id, to_id, conflict_type, data) VALUES (?, ?, ?, ?, ?)
    `);
    for (const item of pkg.edges) {
      edge.run(item.type, item.fromId, item.toId, item.conflictType ?? null, JSON.stringify(item));
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function writeKnowledgeGraphSqlite(dbPath: ":memory:", pkg: KnowledgeGraphPackage): DatabaseSync;
export function writeKnowledgeGraphSqlite(dbPath: string | DatabaseSync, pkg: KnowledgeGraphPackage): void;
export function writeKnowledgeGraphSqlite(
  dbPath: string | DatabaseSync,
  pkg: KnowledgeGraphPackage,
): void | DatabaseSync {
  const validation = validateContract("knowledgeGraphPackage", pkg);
  if (!validation.ok) {
    throw new Error(`Invalid knowledgeGraphPackage: ${validation.errors.join("; ")}`);
  }

  if (typeof dbPath !== "string") {
    insertPackage(dbPath, pkg);
    return;
  }
  if (dbPath === ":memory:") {
    const db = new DatabaseSync(dbPath);
    try {
      insertPackage(db, pkg);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const stagingDir = mkdtempSync(join(dirname(dbPath), ".knowledge-graph-"));
  const stagingPath = join(stagingDir, "graph.sqlite");
  try {
    const db = new DatabaseSync(stagingPath);
    try {
      insertPackage(db, pkg);
    } finally {
      db.close();
    }
    renameSync(stagingPath, dbPath);
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

export function exportKnowledgeGraphPackage(dbPath: string): KnowledgeGraphPackage {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
  try {
    function readData<T>(table: string): T[] {
      return db.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all()
        .map(row => JSON.parse(row.data as string) as T);
    }

    const meta = Object.fromEntries(db.prepare("SELECT key, value FROM graph_meta").all()
      .map(row => [row.key as string, row.value as string]));
    return {
      schemaVersion: meta.schemaVersion as KnowledgeGraphPackage["schemaVersion"],
      generatedAt: meta.generatedAt,
      taxonomies: readTaxonomies(db),
      resourceAssets: readData("resource_assets"),
      series: readData("series"),
      works: readData("works"),
      atoms: readData("learning_atoms"),
      concepts: readData("concepts"),
      conceptAliases: readAliases(db.prepare("SELECT * FROM concept_aliases ORDER BY rowid")),
      appearances: readData("concept_atoms"),
      traps: readData("traps"),
      edges: readData("graph_edges"),
    };
  } finally {
    db.close();
  }
}

export function importKnowledgeGraphPackage(pkg: KnowledgeGraphPackage, dbPath: ":memory:"): DatabaseSync;
export function importKnowledgeGraphPackage(pkg: KnowledgeGraphPackage, dbPath: string): void;
export function importKnowledgeGraphPackage(pkg: KnowledgeGraphPackage, dbPath: string): void | DatabaseSync {
  if (dbPath === ":memory:") return writeKnowledgeGraphSqlite(dbPath, pkg);
  writeKnowledgeGraphSqlite(dbPath, pkg);
}
