import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type {
  AtomTextHit,
  ConceptAtomAppearance,
  ConceptStats,
  CrossSubtypeLemmaLink,
  CrossSubtypeLemmaLinksQuery,
  SearchAtomTextQuery,
  CrossSeriesMatches,
  CrossSeriesMatchesQuery,
  FindAtomsQuery,
  FindAtomsResponse,
  GraphConcept,
  GraphConceptNeighborhood,
  GraphEdge,
  GraphProgressionQuery,
  GraphProtocolClient,
  GraphSeries,
  GraphTaxonomies,
  GraphTrap,
  GraphWork,
  GraphWorkDetail,
  LearningAtom,
  LessonNode, ListLessonsQuery, ExerciseSet, ListExerciseSetsQuery,
  ListWorksheetsQuery,
  WorksheetBundle,
  SearchConceptsQuery,
} from "@education-software/contracts/graph-protocol";
import type { ResourceAsset } from "@education-software/contracts/resource-index";
import { aggregateWorksheets } from "./worksheets.js";
import type { ReferenceTrackAlignmentRecord } from "./reference-tracks.js";
import { buildDefaultLessonsAndExerciseSets } from "./exercise-sets.js";
import { isTeacherOnlyAsset } from "./sanitize.js";
import { linkColumns, normalizeLemma, readAliases, readChunks, readLinks, readStats, readTaxonomies, statsColumns } from "./schema.js";

function parseData<T>(data: SQLOutputValue): T {
  return JSON.parse(data as string) as T;
}

// Bind a whole list in one parameter, including empty lists and large ID sets.
function inList(column: string): string {
  return `${column} IN (SELECT value FROM json_each(?))`;
}

export type ResourceAssetFilter = Partial<Pick<ResourceAsset, "collection" | "mediaKind">>;

function immutableSqliteLocation(dbPath: string): string {
  if (dbPath === ":memory:" || dbPath.startsWith("file:")) return dbPath;
  return `${pathToFileURL(resolve(dbPath)).href}?immutable=1`;
}

export class SqliteKnowledgeGraphClient implements GraphProtocolClient {
  private readonly statements = new Map<string, StatementSync>();

  constructor(private readonly db: DatabaseSync) {}

  static open(dbPath: string): SqliteKnowledgeGraphClient {
    return new SqliteKnowledgeGraphClient(
      new DatabaseSync(immutableSqliteLocation(dbPath), { readOnly: true, timeout: 5000 }),
    );
  }

  private statement(sql: string): StatementSync {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  close(): void {
    this.statements.clear();
    this.db.close();
  }

  getSeriesReferenceAlignments(seriesId: string, trackDomain?: string): ReferenceTrackAlignmentRecord[] {
    return this.referenceAlignments({ series_id: seriesId, track_domain: trackDomain });
  }

  listReferenceTrackAlignments(
    { subjectId, trackDomain }: { subjectId?: string; trackDomain?: string } = {},
  ): ReferenceTrackAlignmentRecord[] {
    return this.referenceAlignments({ subject_id: subjectId, track_domain: trackDomain });
  }

  private referenceAlignments(filter: Record<string, string | undefined>): ReferenceTrackAlignmentRecord[] {
    if (!this.statement("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reference_track_alignments'").get()) return [];
    const clauses: string[] = [];
    const parameters: string[] = [];
    for (const [column, value] of Object.entries(filter)) {
      if (value === undefined) continue;
      clauses.push(`${column} = ?`);
      parameters.push(value);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.statement(`SELECT data FROM reference_track_alignments ${where} ORDER BY series_id, track_domain`)
      .all(...parameters).map(row => parseData<ReferenceTrackAlignmentRecord>(row.data));
  }

  get graphRevision(): string {
    return this.statement("SELECT value FROM graph_meta WHERE key = 'generatedAt'").get()!.value as string;
  }

  async resolveConceptId(conceptId: string): Promise<string | null> {
    return this.resolveConceptIds([conceptId])[0] ?? null;
  }

  async getTaxonomies(): Promise<GraphTaxonomies> {
    return readTaxonomies(this.db);
  }

  private hiddenAssets?: Set<string>;

  private teacherAssets() {
    return this.hiddenAssets ??= new Set(this.statement("SELECT asset_id, local_rel_path FROM resource_assets").all()
      .filter(row => isTeacherOnlyAsset({ localRelPath: row.local_rel_path as string }))
      .map(row => row.asset_id as string));
  }

  private studentAtomFilter() {
    const ids = this.teacherAssets();
    const clauses = ["a.atom_type <> 'guide'"];
    if (ids.size) clauses.push("a.data ->> '$.sourceAnchor.assetId' NOT IN (SELECT value FROM json_each(?))");
    const parameters: SQLInputValue[] = ids.size ? [JSON.stringify([...ids])] : [];
    return { clauses, parameters };
  }

  readCatalogSnapshot() {
    const { clauses, parameters } = this.studentAtomFilter();
    const trapsByConcept = new Map<string, GraphTrap[]>();
    for (const row of this.statement(`
      SELECT tc.concept_id, t.data FROM trap_concepts tc JOIN traps t ON t.trap_id = tc.trap_id
      ORDER BY tc.concept_id, t.trap_id
    `).iterate()) {
      const id = row.concept_id as string;
      const traps = trapsByConcept.get(id) ?? [];
      const trap = parseData<GraphTrap>(row.data);
      trap.evidenceAnchors = trap.evidenceAnchors.filter(a => !this.teacherAssets().has(a.assetId));
      if (trap.evidenceAnchors.length) traps.push(trap);
      trapsByConcept.set(id, traps);
    }
    const aliases = new Map<string, string>();
    for (const row of this.statement("SELECT alias_key, canonical_key FROM concept_aliases").iterate()) {
      aliases.set(row.alias_key as string, row.canonical_key as string);
    }
    return {
      series: this.readData<GraphSeries>("SELECT data FROM series ORDER BY series_id"),
      works: this.readData<GraphWork>("SELECT data FROM works ORDER BY series_id, work_order, work_id"),
      atoms: this.readData<LearningAtom>(`
        SELECT a.data FROM learning_atoms a WHERE ${clauses.join(" AND ")} ORDER BY work_id, atom_order, atom_id
      `, ...parameters),
      concepts: this.readData<GraphConcept>("SELECT data FROM concepts"),
      appearances: this.readData<ConceptAtomAppearance>(`
        SELECT ca.data FROM concept_atoms ca JOIN works w ON w.work_id = ca.work_id
        JOIN learning_atoms a ON a.atom_id = ca.atom_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY ca.series_id, w.work_order, w.work_id, a.atom_order, a.atom_id, ca.appearance_id
      `, ...parameters).filter(a => !this.teacherAssets().has(a.sourceAnchor.assetId)),
      edges: this.readData<GraphEdge>("SELECT data FROM graph_edges WHERE edge_type IN ('requires', 'extends') ORDER BY edge_id"),
      trapsByConcept, aliases,
      assets: this.readData<ResourceAsset>("SELECT data FROM resource_assets ORDER BY asset_id").filter(a => !isTeacherOnlyAsset(a)),
    };
  }

  private defaults?: ReturnType<typeof buildDefaultLessonsAndExerciseSets>;

  private catalogDefaults() {
    if (!this.defaults) {
      const snapshot = this.readCatalogSnapshot();
      this.defaults = buildDefaultLessonsAndExerciseSets({ ...snapshot, resourceAssets: snapshot.assets });
    }
    return this.defaults;
  }

  private populated(table: "lessons" | "exercise_sets") {
    return this.statement("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
      && this.statement(`SELECT 1 FROM ${table} LIMIT 1`).get();
  }

  async listLessons({ seriesId, workId, sectionGroupId }: ListLessonsQuery = {}): Promise<LessonNode[]> {
    if (!this.populated("lessons")) return this.catalogDefaults().lessons.filter(lesson =>
      (!seriesId || seriesId === lesson.seriesId) && (!workId || workId === lesson.workId)
      && (!sectionGroupId || sectionGroupId === lesson.sectionGroupId));
    return this.filteredRows("lessons", { series_id: seriesId, work_id: workId, section_group_id: sectionGroupId });
  }

  async listExerciseSets({ seriesId, workId, unitId, setKind, sectionGroupId, storedOnly }:
    ListExerciseSetsQuery & { storedOnly?: boolean } = {}): Promise<ExerciseSet[]> {
    if (!this.populated("exercise_sets")) return storedOnly ? [] : this.catalogDefaults().exerciseSets.filter(set =>
      (!seriesId || seriesId === set.seriesId) && (!workId || workId === set.workId) && (!unitId || unitId === set.unitId)
      && (!setKind || setKind === set.setKind) && (!sectionGroupId || sectionGroupId === set.sectionGroupId));
    return this.filteredRows("exercise_sets", { series_id: seriesId, work_id: workId, unit_id: unitId,
      set_kind: setKind, section_group_id: sectionGroupId });
  }

  private filteredRows<T>(table: string, filters: Record<string, string | undefined>): T[] {
    const columns = Object.keys(filters).filter(key => filters[key] !== undefined);
    const where = columns.length ? " WHERE " + columns.map(key => `${key} = ?`).join(" AND ") : "";
    return this.readData<T>(`SELECT data FROM ${table}${where} ORDER BY rowid`, ...columns.map(key => filters[key]!));
  }

  async getExerciseSet(setId: string): Promise<ExerciseSet | null> {
    if (!this.populated("exercise_sets")) return this.catalogDefaults().exerciseSets.find(set => set.setId === setId) ?? null;
    return this.readData<ExerciseSet>("SELECT data FROM exercise_sets WHERE set_id = ?", setId)[0] ?? null;
  }

  async listSeries(): Promise<GraphSeries[]> {
    return this.readData("SELECT data FROM series ORDER BY series_id");
  }

  async getProgression({ seriesId, fromWorkId, limit }: GraphProgressionQuery): Promise<GraphWork[]> {
    const start = fromWorkId === undefined ? "" : `
      AND (work_order, work_id) >= (
        SELECT work_order, work_id FROM works WHERE work_id = ? AND series_id = ?
      )
    `;
    const parameters = fromWorkId === undefined ? [seriesId] : [seriesId, fromWorkId, seriesId];
    return this.readData(`
      SELECT data FROM works WHERE series_id = ? ${start}
      ORDER BY work_order, work_id LIMIT ?
    `, ...parameters, limit ?? -1);
  }

  async listWorksheets({ workId, seriesId, worksheetKind }: ListWorksheetsQuery = {}): Promise<WorksheetBundle[]> {
    const works = this.readData<GraphWork>(`
      SELECT data FROM works WHERE (? IS NULL OR work_id = ?) AND (? IS NULL OR series_id = ?)
      ORDER BY series_id, work_order, work_id
    `, workId ?? null, workId ?? null, seriesId ?? null, seriesId ?? null);
    const { clauses, parameters } = this.studentAtomFilter();
    const atoms = this.readData<LearningAtom>(`
      SELECT a.data FROM learning_atoms a WHERE ${inList("a.work_id")} AND ${clauses.join(" AND ")}
      AND a.atom_type IN ('paper_or_oral_item','worksheet','feedback','unit_assessment','lecture_segment','workbook_walkthrough')
      ORDER BY a.work_id, a.atom_order, a.atom_id
    `, JSON.stringify(works.map(work => work.workId)), ...parameters);
    const appearances = this.readData<ConceptAtomAppearance>(`
      SELECT data FROM concept_atoms WHERE ${inList("atom_id")} ORDER BY appearance_id
    `, JSON.stringify(atoms.map(atom => atom.atomId))).filter(a => !this.teacherAssets().has(a.sourceAnchor.assetId));
    const assets = this.readData<ResourceAsset>(`
      SELECT data FROM resource_assets WHERE ${inList("asset_id")}
    `, JSON.stringify([...new Set(atoms.map(atom => atom.sourceAnchor.assetId))]));
    const bundles = aggregateWorksheets({ works, atoms, appearances, assets });
    return worksheetKind ? bundles.filter(bundle => bundle.worksheetKind === worksheetKind) : bundles;
  }

  async getWorksheet(worksheetId: string): Promise<WorksheetBundle | null> {
    const row = this.statement(`
      SELECT work_id FROM works WHERE substr(?, 1, length(work_id) + 1) = work_id || ':'
      ORDER BY length(work_id) DESC LIMIT 1
    `).get(worksheetId);
    if (!row) return null;
    const bundles = await this.listWorksheets({ workId: row.work_id as string });
    return bundles.find(bundle => bundle.worksheetId === worksheetId) ?? null;
  }

  async getWorkDetail(workId: string): Promise<GraphWorkDetail | null> {
    const work = this.lookupWork(workId);
    if (!work) return null;

    const { clauses, parameters } = this.studentAtomFilter();
    const atoms = this.readData<LearningAtom>(`
      SELECT a.data FROM learning_atoms a WHERE work_id = ? AND ${clauses.join(" AND ")} ORDER BY atom_order, atom_id
    `, workId, ...parameters);
    const appearances = this.readData<ConceptAtomAppearance>(`
      SELECT ca.data FROM learning_atoms a JOIN concept_atoms ca ON ca.atom_id = a.atom_id
      WHERE a.work_id = ? AND ${clauses.join(" AND ")}
      ORDER BY a.atom_order, a.atom_id, ca.appearance_id
    `, workId, ...parameters).filter(a => !this.teacherAssets().has(a.sourceAnchor.assetId));
    const storyContinuations = this.readData<GraphEdge>(`
      SELECT data FROM graph_edges
      WHERE edge_type = 'continues_story' AND (from_id = ? OR to_id = ?)
      ORDER BY from_id, to_id, edge_id
    `, workId, workId);
    const thematicWorks = this.findThematicWorks(work, "same");

    return {
      work,
      atoms,
      appearances,
      storyContinuations,
      themePredecessors: thematicWorks.filter(related => related.order < work.order),
      themeSuccessors: thematicWorks.filter(related => related.order > work.order),
    };
  }

  async getConceptNeighborhood(conceptId: string): Promise<GraphConceptNeighborhood | null> {
    const canonicalId = this.resolveConceptIds([conceptId])[0];
    if (canonicalId === undefined) return null;

    const row = this.statement("SELECT data FROM concepts WHERE concept_id = ?").get(canonicalId)!;
    const aliases = readAliases(this.statement(`
      SELECT * FROM concept_aliases WHERE canonical_key = ? ORDER BY alias_key
    `), canonicalId);
    const edges = this.readData<GraphEdge>(`
      SELECT data FROM graph_edges WHERE from_id = ? OR to_id = ?
      ORDER BY edge_type, from_id, to_id, edge_id
    `, canonicalId, canonicalId);
    const appearances = this.readData<ConceptAtomAppearance>(`
      SELECT ca.data FROM concept_atoms ca
      JOIN works w ON w.work_id = ca.work_id
      JOIN learning_atoms a ON a.atom_id = ca.atom_id
      WHERE ca.concept_id = ?
      ORDER BY ca.series_id, w.work_order, w.work_id, a.atom_order, a.atom_id, ca.appearance_id
    `, canonicalId);
    const traps = this.readData<GraphTrap>(`
      SELECT t.data FROM trap_concepts tc JOIN traps t ON t.trap_id = tc.trap_id
      WHERE tc.concept_id = ? ORDER BY t.trap_id
    `, canonicalId);
    return { concept: parseData<GraphConcept>(row.data), aliases, edges, appearances, traps };
  }

  async getConceptStats(conceptIds?: string[]): Promise<ConceptStats[]> {
    const where = conceptIds ? `WHERE ${inList("concept_id")}` : "";
    const parameters = conceptIds ? [JSON.stringify(this.resolveConceptIds(conceptIds))] : [];
    return readStats(this.statement(`SELECT ${statsColumns} FROM concept_stats ${where} ORDER BY rowid`), ...parameters);
  }

  async getCrossSubtypeLemmaLinks({ conceptIds, lemmas }: CrossSubtypeLemmaLinksQuery): Promise<CrossSubtypeLemmaLink[]> {
    const clauses: string[] = [];
    const parameters: string[] = [];
    if (conceptIds) {
      const ids = JSON.stringify(this.resolveConceptIds(conceptIds));
      clauses.push(`(${inList("sight_word_concept_id")} OR ${inList("lexeme_concept_id")})`);
      parameters.push(ids, ids);
    }
    if (lemmas) {
      clauses.push(inList("lemma"));
      parameters.push(JSON.stringify(lemmas.map(normalizeLemma)));
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return readLinks(this.statement(`SELECT ${linkColumns} FROM cross_subtype_lemma_links ${where} ORDER BY rowid`),
      ...parameters);
  }

  async searchAtomText({ text, workIds, seriesIds, excludeIntro = true, limit }: SearchAtomTextQuery): Promise<AtomTextHit[]> {
    const tokens = text.match(/[\p{L}\p{M}\p{N}]+/gu);
    if (!tokens) return [];
    const clauses = ["atom_text_fts MATCH ?"];
    const parameters = [tokens.map(token => `"${token}"`).join(" AND ")];
    if (excludeIntro) clauses.push("c.is_intro = 0");
    for (const [column, ids] of [["c.work_id", workIds], ["c.series_id", seriesIds]] as const) {
      if (!ids) continue;
      clauses.push(inList(column));
      parameters.push(JSON.stringify(ids));
    }
    return readChunks(this.statement(`
      SELECT c.*, atom_text_fts.rank FROM atom_text_fts JOIN atom_text_chunks c ON c.rowid = atom_text_fts.rowid
      WHERE ${clauses.join(" AND ")} ORDER BY atom_text_fts.rank, c.chunk_id LIMIT ?
    `), ...parameters, limit ?? -1);
  }

  async getCrossSeriesMatches(query: CrossSeriesMatchesQuery): Promise<CrossSeriesMatches> {
    let conceptIds: string[];
    let excludedSeries: string | null;
    let themeMatches: GraphWork[] = [];
    if ("workId" in query) {
      const work = this.lookupWork(query.workId);
      if (!work) return { conceptMatches: [], themeMatches };
      excludedSeries = work.seriesId;
      conceptIds = this.statement(`
        SELECT DISTINCT ca.concept_id FROM learning_atoms a
        JOIN concept_atoms ca ON ca.atom_id = a.atom_id WHERE a.work_id = ?
      `).all(work.workId).map(row => row.concept_id as string);
      themeMatches = this.findThematicWorks(work, "other", query.themeTier === "primary");
    } else {
      conceptIds = this.resolveConceptIds(query.conceptIds);
      excludedSeries = query.excludeSeriesId ?? null;
    }
    if (conceptIds.length === 0) return { conceptMatches: [], themeMatches };

    const matches = new Map<string, CrossSeriesMatches["conceptMatches"][number]>();
    const rows = this.statement(`
      SELECT w.work_id, w.data AS work_data, ca.data AS appearance_data
      FROM concept_atoms ca
      JOIN works w ON w.work_id = ca.work_id
      JOIN learning_atoms a ON a.atom_id = ca.atom_id
      WHERE ${inList("ca.concept_id")} AND (? IS NULL OR ca.series_id <> ?)
      ORDER BY ca.series_id, w.work_order, w.work_id, a.atom_order, a.atom_id, ca.appearance_id
    `).all(JSON.stringify(conceptIds), excludedSeries, excludedSeries);
    for (const row of rows) {
      const workId = row.work_id as string;
      let match = matches.get(workId);
      if (!match) {
        match = { work: parseData<GraphWork>(row.work_data), appearances: [] };
        matches.set(workId, match);
      }
      match.appearances.push(parseData<ConceptAtomAppearance>(row.appearance_data));
    }
    return { conceptMatches: [...matches.values()], themeMatches };
  }

  async findAtoms(query: FindAtomsQuery): Promise<FindAtomsResponse> {
    const { clauses, parameters } = this.studentAtomFilter();
    const appearanceClauses: string[] = [];
    const appearanceParameters: SQLInputValue[] = [];
    for (const [column, values] of [
      ["a.data ->> '$.listeningSkillId'", query.listeningSkillIds],
      ["a.origin", query.origins],
      ["a.interaction_form_id", query.interactionFormIds],
      ["a.series_id", query.seriesIds],
      ["a.trust_status", query.trustStatuses],
    ] as const) {
      if (values === undefined) continue;
      clauses.push(inList(column));
      parameters.push(JSON.stringify(values));
    }
    if (query.themeIds !== undefined) {
      clauses.push(`EXISTS (
        SELECT 1 FROM work_themes wt WHERE wt.work_id = a.work_id AND ${inList("wt.theme_id")}
        ${query.themeTier === "primary" ? "AND wt.is_primary = 1" : ""}
      )`);
      parameters.push(JSON.stringify(query.themeIds));
    }
    if (query.strategyIds !== undefined) {
      // An atom inherits its work's strategies when it has no strategy annotation.
      clauses.push(`EXISTS (
        SELECT 1 FROM json_each(coalesce(a.data -> '$.strategyIds', w.data -> '$.strategyIds')) s
        WHERE ${inList("s.value")}
      )`);
      parameters.push(JSON.stringify(query.strategyIds));
    }
    if (query.maxDurationMs !== undefined) {
      clauses.push("a.duration_ms <= ?");
      parameters.push(query.maxDurationMs);
    }
    if (!query.includeConflicts) clauses.push("a.conflict_flag = 0");
    if (!query.includeUnreadyMedia) clauses.push("(a.media_status IS NULL OR a.media_status = 'ready')");

    if (query.conceptIds !== undefined) {
      const conceptIds = this.resolveConceptIds(query.conceptIds);
      if (conceptIds.length === 0) return [];
      appearanceClauses.push(inList("ca.concept_id"));
      appearanceParameters.push(JSON.stringify(conceptIds));
    }
    for (const [column, ids] of [
      ["taxonomy_rule_id", query.taxonomyRuleIds], ["taxonomy_group_id", query.taxonomyGroupIds],
    ] as const) {
      if (!ids) continue;
      appearanceClauses.push(`ca.concept_id IN (SELECT concept_id FROM concepts WHERE ${inList(column)})`);
      appearanceParameters.push(JSON.stringify(ids));
    }
    if (query.pedagogicalRoles !== undefined) {
      appearanceClauses.push(inList("ca.pedagogical_role"));
      appearanceParameters.push(JSON.stringify(query.pedagogicalRoles));
    }
    if (query.minClarity !== undefined) {
      appearanceClauses.push("ca.clarity >= ?");
      appearanceParameters.push(query.minClarity);
    }
    const appearanceFilter = appearanceClauses.length ? `AND ${appearanceClauses.join(" AND ")}` : "";
    if (appearanceClauses.length) {
      clauses.push(`a.atom_id IN (
        SELECT ca.atom_id FROM concept_atoms ca WHERE ${appearanceClauses.join(" AND ")}
      )`);
      parameters.push(...appearanceParameters);
    }

    const atoms = this.readData<LearningAtom>(`
      SELECT a.data FROM learning_atoms a JOIN works w ON w.work_id = a.work_id
      WHERE ${clauses.join(" AND ")}
      ORDER BY a.series_id, w.work_order, w.work_id, a.atom_order, a.atom_id
      LIMIT ?
    `, ...parameters, query.limit ?? -1);
    if (atoms.length === 0) return [];

    const matches = new Map<string, FindAtomsResponse[number]>(
      atoms.map(atom => [atom.atomId, { atom, appearances: [] }]),
    );
    const appearances = this.readData<ConceptAtomAppearance>(`
      SELECT ca.data FROM concept_atoms ca WHERE ${inList("ca.atom_id")} ${appearanceFilter}
      ORDER BY ca.appearance_id
    `, JSON.stringify([...matches.keys()]), ...appearanceParameters);
    for (const appearance of appearances) {
      if (!this.teacherAssets().has(appearance.sourceAnchor.assetId)) matches.get(appearance.atomId)!.appearances.push(appearance);
    }
    return [...matches.values()];
  }

  async searchConcepts({ text, subtypes, limit }: SearchConceptsQuery): Promise<GraphConcept[]> {
    const tokens = text.match(/[\p{L}\p{M}\p{N}]+/gu);
    if (!tokens) return [];
    // Quote each term so FTS operators in user input are searched as text.
    const match = tokens.map(token => `"${token}"`).join(" AND ");
    const subtypeFilter = subtypes === undefined ? "" : `AND ${inList("c.subtype")}`;
    const parameters = subtypes === undefined ? [match] : [match, JSON.stringify(subtypes)];
    return this.readData(`
      SELECT c.data FROM concepts_fts JOIN concepts c ON c.rowid = concepts_fts.rowid
      WHERE concepts_fts MATCH ? ${subtypeFilter}
      ORDER BY concepts_fts.rank, c.concept_id LIMIT ?
    `, ...parameters, limit ?? -1);
  }

  async getResourceAsset(assetId: string): Promise<ResourceAsset | null> {
    const row = this.statement("SELECT data FROM resource_assets WHERE asset_id = ?").get(assetId);
    const asset = row && parseData<ResourceAsset>(row.data);
    return asset && !isTeacherOnlyAsset(asset) ? asset : null;
  }

  async listResourceAssets({ collection, mediaKind }: ResourceAssetFilter = {}): Promise<ResourceAsset[]> {
    return this.readData<ResourceAsset>(`
      SELECT data FROM resource_assets
      WHERE (? IS NULL OR collection = ?) AND (? IS NULL OR media_kind = ?)
      ORDER BY asset_id
    `, collection ?? null, collection ?? null, mediaKind ?? null, mediaKind ?? null).filter(a => !isTeacherOnlyAsset(a));
  }

  private resolveConceptIds(ids: readonly string[]): string[] {
    return this.statement(`
      SELECT DISTINCT coalesce(c.concept_id, a.canonical_key) AS concept_id
      FROM json_each(?) requested
      LEFT JOIN concepts c ON c.concept_id = requested.value
      LEFT JOIN concept_aliases a ON a.alias_key = requested.value
      WHERE c.concept_id IS NOT NULL OR a.canonical_key IS NOT NULL
    `).all(JSON.stringify(ids)).map(row => row.concept_id as string);
  }

  private lookupWork(workId: string): GraphWork | null {
    const row = this.statement("SELECT data FROM works WHERE work_id = ?").get(workId);
    return row ? parseData<GraphWork>(row.data) : null;
  }

  private findThematicWorks(work: GraphWork, scope: "same" | "other", primary = false): GraphWork[] {
    const seriesComparison = scope === "same" ? "=" : "<>";
    return this.readData(`
      SELECT w.data FROM works w
      WHERE w.series_id ${seriesComparison} ? AND w.work_id IN (
        SELECT related.work_id FROM work_themes wt
        JOIN work_themes related ON related.theme_id = wt.theme_id
        WHERE wt.work_id = ? AND related.work_id <> wt.work_id
          ${primary ? "AND wt.is_primary = 1 AND related.is_primary = 1" : ""}
      )
      ORDER BY w.series_id, w.work_order, w.work_id
    `, work.seriesId, work.workId);
  }

  private readData<T>(sql: string, ...parameters: SQLInputValue[]): T[] {
    return this.statement(sql).all(...parameters).map(row => parseData<T>(row.data));
  }
}
