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
  type LessonNode, type ExerciseSet,
} from "@education-software/contracts/graph-protocol";
import type { SeriesGraph, ShelfBridge } from "@education-software/contracts/pipeline-protocols";
import type { ResourceAsset } from "@education-software/contracts/resource-index";
import {
  KNOWLEDGE_GRAPH_SCHEMA, REFERENCE_TRACK_SCHEMA, linkColumns, readAliases, readChunks, readLinks, readStats, readTaxonomies, statsColumns,
} from "./schema.js";
import type { ReferenceTrackAlignmentRecord } from "./reference-tracks.js";
import { computeStats, lemmaLinks } from "./derived.js";
import { mergeSyllabus, normalizeVocabularyTier, sanitizeKnowledgeGraphPackage } from "./sanitize.js";

export function assertAcyclicRequires(edges: readonly GraphEdge[]): void {
  assertAcyclic(edges, "requires");
}

export function assertAcyclicExtends(edges: readonly GraphEdge[]): void {
  assertAcyclic(edges, "extends");
}

function assertAcyclic(edges: readonly GraphEdge[], kind: "requires" | "extends"): void {
  const adjacency = new Map<string, string[]>();
  for (const { type, fromId, toId } of edges) {
    if (type !== kind) continue;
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
        throw new Error(`${kind} cycle: ${cycle.join(" -> ")}`);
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
  const graphs = seriesGraphs.map(graph => ({
    ...graph, concepts: graph.concepts.map(c => c.syllabusTier === "core"
      ? normalizeVocabularyTier(c, graph.series.genre === "structured_textbook") : c),
  })).sort((a, b) => a.series.seriesId.localeCompare(b.series.seriesId, "en"));
  for (const graph of graphs) {
    assertAcyclicRequires(graph.edges);
    assertAcyclicExtends(graph.edges);
  }

  const aliases = projectAliases([
    ...graphs.flatMap(graph => graph.conceptAliases ?? []), ...(shelfBridge?.conceptAliases ?? []),
  ]);
  const canonicalId = (id: string) => aliases.get(id)?.canonicalKey ?? id;
  const assets = new Map<string, ResourceAsset>();
  const concepts = new Map<string, GraphConcept>();
  const traps = new Map<string, GraphTrap>();
  const edges = new Map<string, GraphEdge>();
  const appearances: KnowledgeGraphPackage["appearances"] = [];
  const downgradedPairs = new Set<string>();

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
  // Keep the bridge's decisions and suppress the original progression edges they downgraded.
  for (const bridgeEdge of [...(shelfBridge?.unifiedConceptEdges ?? []), ...(shelfBridge?.cycleReviewQueue ?? [])]) {
    const edge = { ...bridgeEdge, fromId: canonicalId(bridgeEdge.fromId), toId: canonicalId(bridgeEdge.toId) };
    addEdge(edge);
    if (edge.type === "related_to" && edge.conflictType === "cross_series_cycle") {
      downgradedPairs.add(JSON.stringify([edge.fromId, edge.toId]));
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
      if ((!shelfBridge && !aliases.size) || edge.type === "precedes" || edge.type === "continues_story") {
        addEdge(edge);
        continue;
      }
      const fromId = canonicalId(edge.fromId);
      const toId = canonicalId(edge.toId);
      if (fromId === toId && edge.type !== "requires" && edge.type !== "extends") continue;
      if ((edge.type === "requires" || edge.type === "extends") && downgradedPairs.has(JSON.stringify([fromId, toId]))
        && !edges.has(JSON.stringify([edge.type, fromId, toId, edge.conflictType]))) continue;
      addEdge({
        ...edge,
        fromId,
        toId,
        sourceSeriesIds: [...new Set([...(edge.sourceSeriesIds ?? []), graph.series.seriesId])].sort(),
      });
    }
  }

  for (const graph of graphs) for (const concept of graph.concepts) {
    if (!concept.syllabusTier && !concept.themeIds) continue;
    const id = canonicalId(concept.conceptId);
    const previous = concepts.get(id)!;
    const preferred = id === concept.conceptId && concept.syllabusTier === "core" ? concept : previous;
    concepts.set(id, { ...preferred, ...mergeSyllabus(previous, concept) });
  }
  const assembledEdges = [...edges.values()];
  assertAcyclicRequires(assembledEdges);
  assertAcyclicExtends(assembledEdges);
  const works = graphs.flatMap(graph => graph.works);
  const atoms = graphs.flatMap(graph => graph.atoms);
  const canonicalConcepts = [...concepts.values()];
  return sanitizeKnowledgeGraphPackage({
    schemaVersion: KnowledgeGraphPackageSchema.properties.schemaVersion.const,
    generatedAt,
    taxonomies,
    resourceAssets: [...assets.values()],
    series: graphs.map(graph => graph.series),
    works,
    atoms,
    concepts: canonicalConcepts,
    textChunks: graphs.flatMap(graph => graph.textChunks ?? []),
    conceptAliases: [...aliases.values()],
    appearances,
    traps: [...traps.values()],
    edges: assembledEdges,
  });
}

function insertAlignments(db: DatabaseSync, records: readonly ReferenceTrackAlignmentRecord[]): void {
  const insert = db.prepare(`INSERT OR REPLACE INTO reference_track_alignments
    (series_id, subject_id, track_domain, track_a_standard, track_b_standard, reference_node_id, track, data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const r of records) {
    insert.run(r.seriesId, r.subjectId, r.trackDomain, r.trackAStandard, r.trackBStandard,
      r.referenceNodeId, r.track, JSON.stringify(r));
  }
}

export function writeReferenceTrackAlignments(
  dbOrPath: DatabaseSync | string, records: readonly ReferenceTrackAlignmentRecord[], replaceSeriesId?: string,
): void {
  const db = typeof dbOrPath === "string" ? new DatabaseSync(dbOrPath) : dbOrPath;
  try {
    db.exec("SAVEPOINT reference_tracks");
    db.exec(REFERENCE_TRACK_SCHEMA);
    if (replaceSeriesId) db.prepare("DELETE FROM reference_track_alignments WHERE series_id = ?").run(replaceSeriesId);
    insertAlignments(db, records);
    db.exec("RELEASE reference_tracks");
  } catch (error) {
    db.exec("ROLLBACK TO reference_tracks; RELEASE reference_tracks");
    throw error;
  } finally {
    if (typeof dbOrPath === "string") db.close();
  }
}

export function insertPackage(
  db: DatabaseSync, pkg: KnowledgeGraphPackage, seriesId?: string, alignments?: readonly ReferenceTrackAlignmentRecord[],
): void {
  db.exec("BEGIN");
  try {
    if (!seriesId || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='graph_meta'").get()) {
      db.exec(KNOWLEDGE_GRAPH_SCHEMA);
    }
    if (seriesId) {
      db.prepare("DELETE FROM work_themes WHERE work_id IN (SELECT work_id FROM works WHERE series_id=?)").run(seriesId);
      for (const table of ["concept_atoms", "atom_text_chunks", "learning_atoms", "exercise_sets", "lessons", "works"]) {
        db.prepare(`DELETE FROM ${table} WHERE series_id=?`).run(seriesId);
      }
      db.exec("DELETE FROM concept_stats; DELETE FROM cross_subtype_lemma_links");
    }
    const insert = seriesId ? "INSERT OR REPLACE" : "INSERT";
    db.prepare(`${insert} INTO graph_meta (key, value) VALUES ('schemaVersion', ?), ('generatedAt', ?)`)
      .run(pkg.schemaVersion, pkg.generatedAt);

    const { versions, ...tables } = pkg.taxonomies;
    db.prepare(`${insert} INTO graph_meta VALUES ('taxonomyVersions', ?)`).run(JSON.stringify(versions));
    const taxonomy = db.prepare(`${insert} INTO taxonomies VALUES (?, ?, ?, ?, ?, ?)`);
    for (const [kind, entries] of Object.entries(tables)) {
      for (const entry of entries) {
        taxonomy.run(kind, entry.id, entry.label, entry.groupId ?? null, entry.parentId ?? null, entry.description ?? null);
      }
    }

    const asset = db.prepare(`
      ${insert} INTO resource_assets (asset_id, collection, media_kind, local_rel_path, sha256, duration_ms, data)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of pkg.resourceAssets) {
      asset.run(item.assetId, item.collection, item.mediaKind, item.localRelPath,
        item.sha256 ?? null, item.durationMs ?? null, JSON.stringify(item));
    }

    const series = db.prepare(`${insert} INTO series (series_id, subject_id, genre, title, data) VALUES (?, ?, ?, ?, ?)`);
    for (const item of pkg.series) {
      series.run(item.seriesId, item.subjectId, item.genre, item.title, JSON.stringify(item));
    }

    const work = db.prepare(`
      INSERT INTO works (work_id, series_id, work_order, title, story_universe, media_status, conflict_flag, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const workTheme = db.prepare("INSERT INTO work_themes (work_id, theme_id, is_primary) VALUES (?, ?, ?)");
    for (const item of pkg.works) {
      work.run(item.workId, item.seriesId, item.order, item.title, item.storyUniverse ?? null,
        item.mediaStatus ?? null, Number(item.conflictFlag ?? false), JSON.stringify(item));
      for (const [index, themeId] of item.themeIds.entries()) {
        workTheme.run(item.workId, themeId, Number(themeId === item.primaryThemeId || (!item.primaryThemeId && index === 0)));
      }
    }

    const lesson = db.prepare("INSERT INTO lessons VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const item of pkg.lessons ?? []) {
      lesson.run(item.lessonId, item.workId, item.seriesId, item.order, item.lessonRole, item.sectionGroupId, JSON.stringify(item));
    }
    const exercise = db.prepare("INSERT INTO exercise_sets VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const item of pkg.exerciseSets ?? []) {
      exercise.run(item.setId, item.setKind, item.seriesId, item.workId, item.unitId, item.sectionGroupId ?? null, JSON.stringify(item));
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
        concept_id, language, subtype, prototype, sense, taxonomy_rule_id, taxonomy_group_id,
        lemma, lexical_feature, display_text, meaning_brief, data
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ${seriesId ? `ON CONFLICT(concept_id) DO UPDATE SET
        language=excluded.language, subtype=excluded.subtype, prototype=excluded.prototype, sense=excluded.sense,
        taxonomy_rule_id=excluded.taxonomy_rule_id, taxonomy_group_id=excluded.taxonomy_group_id,
        lemma=excluded.lemma, lexical_feature=excluded.lexical_feature, display_text=excluded.display_text,
        meaning_brief=excluded.meaning_brief, data=excluded.data WHERE data<>excluded.data` : ""}
    `);
    for (const item of pkg.concepts) {
      concept.run(item.conceptId, item.language, item.subtype, item.prototype, item.sense ?? null,
        item.taxonomyRuleId ?? null, item.taxonomyGroupId ?? null, item.lemma ?? null, item.lexicalFeature ?? null,
        item.displayText ?? null, item.meaningBrief ?? null,
        JSON.stringify(item));
    }

    const chunk = db.prepare("INSERT INTO atom_text_chunks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const item of pkg.textChunks ?? []) {
      chunk.run(item.chunkId, item.atomId, item.workId, item.seriesId, item.locator, item.startMs ?? null,
        item.endMs ?? null, item.pdfPage ?? null, item.text, item.isIntro === undefined ? null : Number(item.isIntro));
    }
    const alias = db.prepare(`
      ${insert} INTO concept_aliases (alias_key, canonical_key, source_series_id, reason) VALUES (?, ?, ?, ?)
    `);
    for (const item of pkg.conceptAliases) {
      alias.run(item.aliasKey, item.canonicalKey, item.sourceSeriesId ?? null, item.reason ?? null);
    }

    const appearance = db.prepare(`
      INSERT INTO concept_atoms (concept_id, atom_id, work_id, series_id, pedagogical_role, clarity, evidence_origin, data)
      VALUES (?, ?, (SELECT work_id FROM learning_atoms WHERE atom_id = ?),
        (SELECT series_id FROM learning_atoms WHERE atom_id = ?), ?, ?, ?, ?)
    `);
    for (const item of pkg.appearances) {
      appearance.run(item.conceptId, item.atomId, item.atomId, item.atomId,
        item.pedagogicalRole, item.clarity, item.evidenceOrigin ?? null, JSON.stringify(item));
    }

    const trap = db.prepare(`${insert} INTO traps (trap_id, data) VALUES (?, ?)`);
    const clearTrap = db.prepare("DELETE FROM trap_concepts WHERE trap_id=?");
    const trapConcept = db.prepare("INSERT INTO trap_concepts (trap_id, concept_id) VALUES (?, ?)");
    for (const item of pkg.traps) {
      if (seriesId) clearTrap.run(item.trapId);
      trap.run(item.trapId, JSON.stringify(item));
      for (const id of item.conceptIds) trapConcept.run(item.trapId, id);
    }

    const edge = db.prepare(`
      INSERT INTO graph_edges (edge_type, from_id, to_id, conflict_type, data) VALUES (?, ?, ?, ?, ?)
    `);
    const findEdge = db.prepare(`SELECT edge_id, data FROM graph_edges
      WHERE edge_type=? AND from_id=? AND to_id=? AND conflict_type IS ?`);
    const updateEdge = db.prepare("UPDATE graph_edges SET data=? WHERE edge_id=?");
    for (const item of pkg.edges) {
      const key = [item.type, item.fromId, item.toId, item.conflictType ?? null];
      const row = seriesId && findEdge.get(...key);
      if (!row) edge.run(...key, JSON.stringify(item));
      else {
        const previous: GraphEdge = JSON.parse(row.data as string);
        const ids = [...new Set([...(previous.sourceSeriesIds ?? []), ...(item.sourceSeriesIds ?? [])])].sort();
        updateEdge.run(JSON.stringify({ ...previous, ...item, ...(ids.length && { sourceSeriesIds: ids }) }), row.edge_id);
      }
    }
    const merged: Parameters<typeof computeStats>[0] = seriesId ? {
      works: readData(db, "works"), atoms: readData(db, "learning_atoms"),
      appearances: readData(db, "concept_atoms"), concepts: readData(db, "concepts"),
    } : pkg;
    const stats = db.prepare("INSERT INTO concept_stats VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    for (const item of pkg.conceptStats ?? computeStats(merged)) {
      stats.run(item.conceptId, item.corpusWorkDf, item.focusWorkDf, item.seriesCount,
        JSON.stringify(item.perSeriesWorkCount), item.contextCount, item.corpusIdf, item.focusIdf);
    }
    const link = db.prepare("INSERT INTO cross_subtype_lemma_links VALUES (?, ?, ?)");
    for (const item of pkg.crossSubtypeLemmaLinks ?? lemmaLinks(merged.concepts)) {
      link.run(item.lemma, item.sightWordConceptId, item.lexemeConceptId);
    }
    if (alignments) insertAlignments(db, alignments);
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function writeKnowledgeGraphSqlite(
  dbPath: ":memory:", pkg: KnowledgeGraphPackage, alignments?: readonly ReferenceTrackAlignmentRecord[],
): DatabaseSync;
export function writeKnowledgeGraphSqlite(
  dbPath: string | DatabaseSync, pkg: KnowledgeGraphPackage, alignments?: readonly ReferenceTrackAlignmentRecord[],
): void;
export function writeKnowledgeGraphSqlite(
  dbPath: string | DatabaseSync,
  pkg: KnowledgeGraphPackage,
  alignments?: readonly ReferenceTrackAlignmentRecord[],
): void | DatabaseSync {
  const validation = validateContract("knowledgeGraphPackage", pkg);
  if (!validation.ok) {
    throw new Error(`Invalid knowledgeGraphPackage: ${validation.errors.join("; ")}`);
  }

  if (typeof dbPath !== "string") {
    insertPackage(dbPath, pkg, undefined, alignments);
    return;
  }
  if (dbPath === ":memory:") {
    const db = new DatabaseSync(dbPath);
    try {
      insertPackage(db, pkg, undefined, alignments);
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
      insertPackage(db, pkg, undefined, alignments);
    } finally {
      db.close();
    }
    renameSync(stagingPath, dbPath);
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

function readData<T>(db: DatabaseSync, table: string): T[] {
  return db.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all()
    .map(row => JSON.parse(row.data as string) as T);
}

export function exportKnowledgeGraphPackage(dbPath: string): KnowledgeGraphPackage {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    const lessons = tables.has("lessons") ? readData<LessonNode>(db, "lessons") : [];
    const exerciseSets = tables.has("exercise_sets") ? readData<ExerciseSet>(db, "exercise_sets") : [];
    const meta = Object.fromEntries(db.prepare("SELECT key, value FROM graph_meta").all()
      .map(row => [row.key as string, row.value as string]));
    return {
      schemaVersion: meta.schemaVersion as KnowledgeGraphPackage["schemaVersion"],
      generatedAt: meta.generatedAt,
      taxonomies: readTaxonomies(db),
      resourceAssets: readData(db, "resource_assets"),
      series: readData(db, "series"),
      works: readData(db, "works"),
      ...(lessons.length && { lessons }),
      ...(exerciseSets.length && { exerciseSets }),
      atoms: readData(db, "learning_atoms"),
      concepts: readData(db, "concepts"),
      textChunks: readChunks(db.prepare("SELECT * FROM atom_text_chunks ORDER BY rowid")),
      conceptStats: readStats(db.prepare(`SELECT ${statsColumns} FROM concept_stats ORDER BY rowid`)),
      crossSubtypeLemmaLinks: readLinks(db.prepare(`SELECT ${linkColumns} FROM cross_subtype_lemma_links ORDER BY rowid`)),
      conceptAliases: readAliases(db.prepare("SELECT * FROM concept_aliases ORDER BY rowid")),
      appearances: readData(db, "concept_atoms"),
      traps: readData(db, "traps"),
      edges: readData(db, "graph_edges"),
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
