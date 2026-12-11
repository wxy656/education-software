import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import type {
  CanonicalKnowledgeUnit,
  DimensionalMasteryState,
  LearnerLedgerQuery,
  LearnerLedgerResponse,
  MaterialCard,
  MisconceptionRecord,
  ResourceAsset,
  TeachingObservation,
  WeeklyPlan,
} from "@education-software/contracts";

import { LocalDataError } from "./errors.js";
import { applyMigrations } from "./migrations.js";

interface KnowledgeBundle {
  resourceAssets?: readonly ResourceAsset[];
  knowledgeUnits?: readonly CanonicalKnowledgeUnit[];
  materialCards?: readonly MaterialCard[];
  weeklyPlans?: readonly WeeklyPlan[];
}

type UnitFilters = Partial<Pick<CanonicalKnowledgeUnit, "subjectId" | "curriculumId" | "unitId" | "tier">>;
type MasteryFilters = Partial<Pick<DimensionalMasteryState, "unitKey" | "skillDimension">>;
type ObservationFilters = Partial<Pick<TeachingObservation, "unitKey" | "skillDimension" | "channel" | "sessionId">>;

export class KnowledgeStore {
  static open(databasePath: string): KnowledgeStore {
    if (databasePath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
    }
    const database = new DatabaseSync(databasePath, { timeout: 5_000 });
    try {
      if (databasePath !== ":memory:") {
        database.exec("PRAGMA journal_mode = WAL");
        database.exec("PRAGMA synchronous = NORMAL");
      }
      applyMigrations(database);
      return new KnowledgeStore(database);
    } catch (error) {
      database.close();
      throw error;
    }
  }

  constructor(private readonly database: DatabaseSync) {}

  close(): void {
    if (this.database.isOpen) this.database.close();
  }

  upsertResourceAsset(asset: ResourceAsset): void {
    this.#upsert("resource_assets", "asset_id", asset.assetId, asset);
  }

  upsertResourceAssets(resourceAssets: readonly ResourceAsset[]): void {
    this.importKnowledgeBundle({ resourceAssets });
  }

  getResourceAsset(assetId: string): ResourceAsset | undefined {
    return this.#get("resource_assets", "asset_id", assetId);
  }

  listResourceAssets({ collection, mediaKind }: Partial<Pick<ResourceAsset, "collection" | "mediaKind">> = {}): ResourceAsset[] {
    return this.#list("resource_assets", "asset_id", { collection, media_kind: mediaKind });
  }

  upsertKnowledgeUnit(unit: CanonicalKnowledgeUnit): void {
    this.#upsert("knowledge_units", "unit_key", unit.unitKey, unit);
  }

  upsertKnowledgeUnits(knowledgeUnits: readonly CanonicalKnowledgeUnit[]): void {
    this.importKnowledgeBundle({ knowledgeUnits });
  }

  getKnowledgeUnit(unitKey: string): CanonicalKnowledgeUnit | undefined {
    return this.#get("knowledge_units", "unit_key", unitKey);
  }

  listKnowledgeUnits({ subjectId, curriculumId, unitId, tier }: UnitFilters = {}): CanonicalKnowledgeUnit[] {
    return this.#list("knowledge_units", "unit_key", {
      subject_id: subjectId, curriculum_id: curriculumId, unit_id: unitId, tier,
    });
  }

  /** Accepts an FTS5 MATCH expression. */
  searchKnowledgeUnits(query: string, options: UnitFilters & { limit?: number } = {}): CanonicalKnowledgeUnit[] {
    if (!query.trim()) return [];
    const { subjectId = null, curriculumId = null, unitId = null, tier = null, limit = 50 } = options;
    return this.#readMany(`
      SELECT units.data FROM knowledge_units_fts
      JOIN knowledge_units AS units ON units.rowid = knowledge_units_fts.rowid
      WHERE knowledge_units_fts MATCH ?
        AND (? IS NULL OR units.subject_id = ?)
        AND (? IS NULL OR units.curriculum_id = ?)
        AND (? IS NULL OR units.unit_id = ?)
        AND (? IS NULL OR units.tier = ?)
      ORDER BY rank, units.unit_key LIMIT ?
    `, query, subjectId, subjectId, curriculumId, curriculumId, unitId, unitId, tier, tier, limit);
  }

  upsertMaterialCard(card: MaterialCard): void {
    this.#upsert("material_cards", "card_id", card.cardId, card);
  }

  upsertMaterialCards(materialCards: readonly MaterialCard[]): void {
    this.importKnowledgeBundle({ materialCards });
  }

  getMaterialCard(cardId: string): MaterialCard | undefined {
    return this.#get("material_cards", "card_id", cardId);
  }

  listMaterialCards({ assetId, trackId }: Partial<Pick<MaterialCard, "assetId" | "trackId">> = {}): MaterialCard[] {
    return this.#list("material_cards", "card_id", { asset_id: assetId, track_id: trackId });
  }

  saveWeeklyPlan(plan: WeeklyPlan): void {
    this.database.prepare(`
      INSERT INTO weekly_plans (plan_id, data) VALUES (?, ?)
      ON CONFLICT DO UPDATE SET data = excluded.data
    `).run(plan.planId, JSON.stringify(plan));
  }

  getWeeklyPlan(planId: string): WeeklyPlan | undefined {
    return this.#readMany<WeeklyPlan>(`
      SELECT data FROM weekly_plans WHERE plan_id = ? AND json_type(data, '$.plan') IS NULL
    `, planId)[0];
  }

  getActiveWeeklyPlan(curriculumId: string): WeeklyPlan | undefined {
    const row = this.database.prepare(`
      SELECT data FROM weekly_plans WHERE curriculum_id = ? AND status = 'active'
        AND json_type(data, '$.plan') IS NULL
      ORDER BY week_label DESC, plan_id LIMIT 1
    `).get(curriculumId);
    return row && JSON.parse(row.data as string) as WeeklyPlan;
  }

  listWeeklyPlans({ curriculumId, status }: Partial<Pick<WeeklyPlan, "curriculumId" | "status">> = {}): WeeklyPlan[] {
    return this.#readMany(`
      SELECT data FROM weekly_plans WHERE json_type(data, '$.plan') IS NULL
        AND (? IS NULL OR curriculum_id = ?) AND (? IS NULL OR status = ?)
      ORDER BY week_label DESC, plan_id
    `, curriculumId ?? null, curriculumId ?? null, status ?? null, status ?? null);
  }

  upsertDimensionalMastery(state: DimensionalMasteryState): void {
    this.database.prepare(`
      INSERT INTO dimensional_mastery (learner_id, unit_key, skill_dimension, data) VALUES (?, ?, ?, ?)
      ON CONFLICT (learner_id, unit_key, skill_dimension) DO UPDATE SET data = excluded.data
    `).run(state.learnerId, state.unitKey, state.skillDimension, JSON.stringify(state));
  }

  getDimensionalMastery(learnerId: string, unitKey: string, skillDimension: string): DimensionalMasteryState | undefined {
    const row = this.database.prepare(`
      SELECT data FROM dimensional_mastery WHERE learner_id = ? AND unit_key = ? AND skill_dimension = ?
    `).get(learnerId, unitKey, skillDimension);
    return row && JSON.parse(row.data as string) as DimensionalMasteryState;
  }

  listDimensionalMastery(learnerId: string, { unitKey, skillDimension }: MasteryFilters = {}): DimensionalMasteryState[] {
    return this.#list("dimensional_mastery", "unit_key, skill_dimension", {
      learner_id: learnerId, unit_key: unitKey, skill_dimension: skillDimension,
    });
  }

  listDueReviewStates(learnerId: string, asOfIso: string): DimensionalMasteryState[] {
    return this.#readMany(`
      SELECT data FROM dimensional_mastery
      WHERE learner_id = ? AND next_review_at IS NOT NULL AND julianday(next_review_at) <= julianday(?)
      ORDER BY julianday(next_review_at), unit_key, skill_dimension
    `, learnerId, asOfIso);
  }

  recordMisconception(
    occurrence: Omit<MisconceptionRecord, "occurrenceCount"> & { occurrenceCount?: number },
  ): MisconceptionRecord {
    const record = { ...occurrence, occurrenceCount: occurrence.occurrenceCount ?? 1 };
    const row = this.database.prepare(`
      INSERT INTO misconception_memory (misconception_id, data) VALUES (?, ?)
      ON CONFLICT (misconception_id) DO UPDATE SET data = json_patch(
        json_patch(misconception_memory.data, excluded.data),
        json_object(
          'occurrenceCount', misconception_memory.occurrence_count + excluded.occurrence_count,
          'sourceAnchors', (SELECT json_group_array(json(value)) FROM (
            SELECT value FROM json_each(misconception_memory.data, '$.sourceAnchors')
            UNION SELECT value FROM json_each(excluded.data, '$.sourceAnchors')
          )),
          'lastOccurredAt', CASE
            WHEN julianday(excluded.last_occurred_at) >= julianday(misconception_memory.last_occurred_at)
            THEN excluded.last_occurred_at ELSE misconception_memory.last_occurred_at END,
          'resolvedAt', CASE
            WHEN julianday(excluded.last_occurred_at) <= julianday(misconception_memory.resolved_at)
            THEN misconception_memory.resolved_at END
        )
      )
      WHERE misconception_memory.learner_id = excluded.learner_id
        AND misconception_memory.unit_key = excluded.unit_key
      RETURNING data
    `).get(record.misconceptionId, JSON.stringify(record));
    if (!row) throw new LocalDataError("conflict", `Misconception ID already in use: ${record.misconceptionId}`);
    return JSON.parse(row.data as string) as MisconceptionRecord;
  }

  resolveMisconception(misconceptionId: string, resolvedAt: string, effectiveRemediationNote?: string): boolean {
    const patch = JSON.stringify({ resolvedAt, effectiveRemediationNote });
    return this.database.prepare(`
      UPDATE misconception_memory SET data = json_patch(data, ?) WHERE misconception_id = ?
    `).run(patch, misconceptionId).changes > 0;
  }

  listMisconceptions(learnerId: string, { unitKey, unresolvedOnly }: { unitKey?: string; unresolvedOnly?: boolean } = {}): MisconceptionRecord[] {
    return this.#readMany(`
      SELECT data FROM misconception_memory
      WHERE learner_id = ? AND (? IS NULL OR unit_key = ?) AND (? = 0 OR resolved_at IS NULL)
      ORDER BY julianday(last_occurred_at) DESC, misconception_id
    `, learnerId, unitKey ?? null, unitKey ?? null, unresolvedOnly ? 1 : 0);
  }

  appendObservation(observation: TeachingObservation): void {
    this.database.prepare("INSERT INTO teaching_observations (observation_id, data) VALUES (?, ?)")
      .run(observation.observationId, JSON.stringify(observation));
  }

  listObservations(learnerId: string, { unitKey, skillDimension, channel, sessionId }: ObservationFilters = {}): TeachingObservation[] {
    return this.#list("teaching_observations", "julianday(created_at) DESC, observation_id", {
      learner_id: learnerId, unit_key: unitKey, skill_dimension: skillDimension, channel, session_id: sessionId,
    });
  }

  readLearnerLedger(query: LearnerLedgerQuery): LearnerLedgerResponse {
    const {
      learnerId, subjectId = null, curriculumId = null, unitId = null, unitKey = null, skillDimension = null,
    } = query;
    const row = this.database.prepare(`
      WITH units AS (
        SELECT unit_key, data FROM knowledge_units
        WHERE (:subjectId IS NULL OR subject_id = :subjectId)
          AND (:curriculumId IS NULL OR curriculum_id = :curriculumId)
          AND (:unitId IS NULL OR unit_id = :unitId)
          AND (:unitKey IS NULL OR unit_key = :unitKey)
      ), mastery AS (
        SELECT * FROM dimensional_mastery WHERE learner_id = :learnerId
          AND (:skillDimension IS NULL OR skill_dimension = :skillDimension)
          AND unit_key IN (SELECT unit_key FROM units)
      ), misconceptions AS (
        SELECT * FROM misconception_memory WHERE learner_id = :learnerId
          AND unit_key IN (SELECT unit_key FROM units)
      ), observations AS (
        SELECT * FROM teaching_observations WHERE learner_id = :learnerId
          AND (:skillDimension IS NULL OR skill_dimension = :skillDimension)
          AND unit_key IN (SELECT unit_key FROM units)
      )
      SELECT json_object(
        'learnerId', :learnerId,
        'knowledgeUnits', (SELECT json_group_array(json(data) ORDER BY unit_key) FROM units
          WHERE :unitKey IS NOT NULL OR :unitId IS NOT NULL OR unit_key IN (
            SELECT unit_key FROM mastery UNION SELECT unit_key FROM misconceptions UNION SELECT unit_key FROM observations
          )),
        'dimensionalMastery', (SELECT json_group_array(json(data) ORDER BY unit_key, skill_dimension) FROM mastery),
        'misconceptions', (SELECT json_group_array(json(data) ORDER BY julianday(last_occurred_at) DESC, misconception_id) FROM misconceptions),
        'observations', (SELECT json_group_array(json(data) ORDER BY julianday(created_at) DESC, observation_id) FROM observations)
      ) AS data
    `).get({ learnerId, subjectId, curriculumId, unitId, unitKey, skillDimension });
    return JSON.parse(row!.data as string) as LearnerLedgerResponse;
  }

  importKnowledgeBundle({
    resourceAssets = [], knowledgeUnits = [], materialCards = [], weeklyPlans = [],
  }: KnowledgeBundle): void {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      for (const asset of resourceAssets) this.upsertResourceAsset(asset);
      for (const unit of knowledgeUnits) this.upsertKnowledgeUnit(unit);
      for (const card of materialCards) this.upsertMaterialCard(card);
      for (const plan of weeklyPlans) this.saveWeeklyPlan(plan);
      this.database.exec("COMMIT");
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }

  #upsert(table: string, idColumn: string, id: string, value: object): void {
    this.database.prepare(`
      INSERT INTO ${table} (${idColumn}, data) VALUES (?, ?)
      ON CONFLICT (${idColumn}) DO UPDATE SET data = excluded.data
    `).run(id, JSON.stringify(value));
  }

  #get<T>(table: string, idColumn: string, id: string): T | undefined {
    const row = this.database.prepare(`SELECT data FROM ${table} WHERE ${idColumn} = ?`).get(id);
    return row && JSON.parse(row.data as string) as T;
  }

  #list<T>(table: string, order: string, filters: Record<string, string | undefined>): T[] {
    const conditions = Object.entries(filters).filter(([, value]) => value !== undefined);
    const where = conditions.map(([column]) => `${column} = ?`).join(" AND ");
    return this.#readMany(
      `SELECT data FROM ${table} ${where ? `WHERE ${where}` : ""} ORDER BY ${order}`,
      ...conditions.map(([, value]) => value!),
    );
  }

  #readMany<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.database.prepare(sql).all(...params).map(({ data }) => JSON.parse(data as string) as T);
  }
}
