import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import type {
  AtomProgressRecord,
  DimensionalMasteryState,
  EvidenceProtocolClient,
  EvidenceReport,
  ExposedWorkRecord,
  LearnerCustomConcept,
  LearnerSnapshot,
  LearnerSnapshotQuery,
  MisconceptionRecord,
  SeriesCursorRecord,
  StandingPolicy,
  TeachingObservation,
  WeeklyDeliveryBundle,
  WeeklyOverride,
  WeeklyPlan,
} from "@education-software/contracts";
import {
  applyObjectivePracticeAttempt,
  applyTeachingObservation,
  rankForgettingQueue,
} from "@education-software/learner-engine";

import { LocalDataError } from "./errors.js";
import { KnowledgeStore } from "./knowledge-store.js";
import { applyMigrations } from "./migrations.js";

type PlanningPolicy = StandingPolicy | WeeklyOverride;
type ObservationReport = Extract<EvidenceReport, { kind: "observation" }>;
type PracticeReport = Extract<EvidenceReport, { kind: "practice_attempt" }> & { patternSummary?: string };
type ObservationFilters = Partial<Pick<TeachingObservation, "unitKey" | "skillDimension" | "channel" | "sessionId">>
  & { conceptId?: string };

function misconceptionId(learnerId: string, conceptId: string, causeId: string): string {
  return `mis_${JSON.stringify([learnerId, conceptId, causeId])}`;
}

function asConceptRecord<T extends { unitKey: string }>(
  { unitKey, conceptId = unitKey, ...record }: T & { conceptId?: string },
): Omit<T, "unitKey" | "conceptId"> & { conceptId: string } {
  return { ...record, conceptId };
}

function dueReviewStates(states: DimensionalMasteryState[], asOfIso: string): DimensionalMasteryState[] {
  const asOf = Date.parse(asOfIso);
  const due = states.filter(({ status, repetition }) =>
    status === "unstable" || status === "review_due"
    || (repetition.nextReviewAt !== undefined && Date.parse(repetition.nextReviewAt) <= asOf),
  );
  return rankForgettingQueue(due, asOfIso).map(({ state }) => state);
}

export class LearnerStateStore implements EvidenceProtocolClient {
  static open(databasePath: string): LearnerStateStore {
    if (databasePath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
    }
    const database = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true, timeout: 5_000 });
    try {
      database.exec("PRAGMA journal_mode = WAL");
      database.exec("PRAGMA synchronous = NORMAL");
      applyMigrations(database);
      return new LearnerStateStore(database);
    } catch (error) {
      database.close();
      throw error;
    }
  }

  // Reuse the learner-memory writes shared with the legacy local data API.
  readonly #memory: KnowledgeStore;

  constructor(private readonly database: DatabaseSync) {
    this.#memory = new KnowledgeStore(database);
  }

  close(): void {
    if (this.database.isOpen) this.database.close();
  }

  recordEvidence(learnerId: string, report: ObservationReport, deduplicateSession?: boolean): Promise<TeachingObservation>;
  recordEvidence(learnerId: string, report: PracticeReport): Promise<boolean>;
  recordEvidence(learnerId: string, report: EvidenceReport): Promise<void>;
  async recordEvidence(
    learnerId: string, report: ObservationReport | PracticeReport, deduplicateSession = false,
  ): Promise<void | TeachingObservation | boolean> {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      if (report.kind === "observation") {
        return this.#recordObservation(learnerId, report, deduplicateSession);
      }

      const { conceptIds, skillDimension, attemptId, trapIds, questionId } = report;
      // An offline retry can arrive after graph aliases or bank metadata have changed.
      const applied = this.database.prepare(`
        SELECT 1 FROM dimensional_mastery, json_each(data, '$.evidenceIds')
        WHERE learner_id = ? AND value = ? LIMIT 1
      `).get(learnerId, attemptId);
      if (applied) return false;
      for (const unitKey of new Set(conceptIds)) {
        const existing = this.#memory.getDimensionalMastery(learnerId, unitKey, skillDimension);

        const transition = applyObjectivePracticeAttempt(existing, { ...report, learnerId, unitKey });
        this.#memory.upsertDimensionalMastery(transition.state);
        if (!transition.misconception) continue;

        for (const trapId of trapIds?.length ? trapIds : [undefined]) {
          this.#memory.recordMisconception({
            ...transition.misconception,
            trapId,
            misconceptionId: misconceptionId(learnerId, unitKey, trapId ?? questionId),
          });
        }
      }
      return true;
    });
  }

  #recordObservation(learnerId: string, report: ObservationReport, deduplicateSession: boolean): TeachingObservation {
    const {
      kind: _kind, conceptId: unitKey, skillDimension = "general", createdAt = new Date().toISOString(), ...details
    } = report;
    if (deduplicateSession && details.sessionId) {
      const existing = this.listObservations(learnerId, {
        sessionId: details.sessionId, channel: details.channel, unitKey, skillDimension: report.skillDimension,
      }).find(row => row.note === details.note && row.polarity === details.polarity);
      if (existing) return existing;
    }
    const observation = {
      ...details, learnerId, unitKey, skillDimension, createdAt, observationId: `obs_${randomUUID()}`,
    };
    this.#memory.appendObservation(observation);
    const existing = this.#memory.getDimensionalMastery(learnerId, unitKey, skillDimension);
    const transition = applyTeachingObservation(existing, observation, {
      trapId: report.trapId,
      misconceptionId: misconceptionId(learnerId, unitKey, report.trapId ?? observation.observationId),
    });
    this.#memory.upsertDimensionalMastery(transition.state);
    if (transition.misconception) this.#memory.recordMisconception(transition.misconception);
    return observation;
  }

  async updateProgress(record: AtomProgressRecord): Promise<void> {
    this.#writeProgress(record);
  }

  #writeProgress(record: AtomProgressRecord): void {
    const { learnerId, atomId, status, workId, seriesId, positionMs, page, updatedAt } = record;
    this.database.prepare(`
      INSERT INTO atom_progress_log (learner_id, atom_id, status, work_id, series_id, position_ms, page, updated_at, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (learner_id, atom_id) DO UPDATE SET
        status = excluded.status, work_id = excluded.work_id, series_id = excluded.series_id,
        position_ms = excluded.position_ms, page = excluded.page, updated_at = excluded.updated_at, data = excluded.data
    `).run(learnerId, atomId, status, workId ?? null, seriesId ?? null, positionMs ?? null, page ?? null,
      updatedAt, JSON.stringify(record));
  }

  getAtomProgress(learnerId: string, atomId: string): AtomProgressRecord | null {
    return this.#get("SELECT data FROM atom_progress_log WHERE learner_id = ? AND atom_id = ?", learnerId, atomId);
  }

  async markExposedWork(record: ExposedWorkRecord): Promise<void> {
    this.#writeExposedWork(record);
  }

  #writeExposedWork(record: ExposedWorkRecord): void {
    const { learnerId, workId, seriesId, source, exposedAt } = record;
    this.database.prepare(`
      INSERT INTO exposed_work_pool (learner_id, work_id, series_id, source, exposed_at, data)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (learner_id, work_id) DO UPDATE SET
        series_id = excluded.series_id, source = excluded.source, exposed_at = excluded.exposed_at, data = excluded.data
      WHERE julianday(excluded.exposed_at) >= julianday(exposed_work_pool.exposed_at)
    `).run(learnerId, workId, seriesId ?? null, source ?? null, exposedAt, JSON.stringify(record));
  }

  async recordCompletion(progress: AtomProgressRecord, exposure: ExposedWorkRecord, observation?: ObservationReport) {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      this.#writeProgress(progress);
      this.#writeExposedWork(exposure);
      return observation && this.#recordObservation(progress.learnerId, observation, true);
    });
  }

  async updateSeriesCursor(record: SeriesCursorRecord): Promise<void> {
    const { learnerId, seriesId, nextWorkId, nextAtomId, updatedAt } = record;
    this.database.prepare(`
      INSERT INTO series_cursors (learner_id, series_id, next_work_id, next_atom_id, updated_at, data)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (learner_id, series_id) DO UPDATE SET
        next_work_id = excluded.next_work_id, next_atom_id = excluded.next_atom_id,
        updated_at = excluded.updated_at, data = excluded.data
    `).run(learnerId, seriesId, nextWorkId, nextAtomId ?? null, updatedAt, JSON.stringify(record));
  }

  async logCustomConcept(concept: LearnerCustomConcept): Promise<void> {
    const { learnerId, conceptId, displayText, mappedCanonicalId, createdAt } = concept;
    if (!conceptId.startsWith("custom:")) {
      throw new LocalDataError("invalid_data", "Custom concept IDs must start with custom:");
    }
    this.database.prepare(`
      INSERT INTO learner_custom_concepts (learner_id, concept_id, display_text, mapped_canonical_id, created_at, data)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (learner_id, concept_id) DO UPDATE SET
        display_text = excluded.display_text, mapped_canonical_id = excluded.mapped_canonical_id,
        created_at = excluded.created_at, data = excluded.data
    `).run(learnerId, conceptId, displayText, mappedCanonicalId ?? null, createdAt, JSON.stringify(concept));
  }

  async queryLearnerSnapshot(query: LearnerSnapshotQuery): Promise<LearnerSnapshot> {
    const { learnerId, conceptIds, seriesIds, skillDimensions, reviewDueBy } = query;
    return this.#transaction("BEGIN", () => {
      const mastery = this.#list<DimensionalMasteryState>("dimensional_mastery", learnerId, "unit_key, skill_dimension", {
        unit_key: conceptIds, skill_dimension: skillDimensions,
      });
      return {
        learnerId,
        mastery: (reviewDueBy ? dueReviewStates(mastery, reviewDueBy) : mastery).map(asConceptRecord),
        misconceptions: this.#list<MisconceptionRecord>(
          "misconception_memory", learnerId, "julianday(last_occurred_at) DESC, misconception_id", { unit_key: conceptIds },
        ).map(asConceptRecord),
        atomProgress: this.#list("atom_progress_log", learnerId, "atom_id", { series_id: seriesIds }),
        exposedWorks: this.#list("exposed_work_pool", learnerId, "julianday(exposed_at) DESC, work_id", { series_id: seriesIds }),
        seriesCursors: this.#list("series_cursors", learnerId, "series_id", { series_id: seriesIds }),
        customConcepts: this.#list("learner_custom_concepts", learnerId, "concept_id", { concept_id: conceptIds }),
      };
    });
  }

  listObservations(learnerId: string, { conceptId, unitKey = conceptId, ...filters }: ObservationFilters = {}): TeachingObservation[] {
    return this.#memory.listObservations(learnerId, { ...filters, unitKey }).map(
      ({ conceptId, ...observation }: TeachingObservation & { conceptId?: string }) =>
        ({ ...observation, unitKey: conceptId ?? observation.unitKey }),
    );
  }

  resolveMisconception(misconceptionId: string, resolvedAt: string, note?: string): boolean {
    return this.#memory.resolveMisconception(misconceptionId, resolvedAt, note);
  }

  listDueReviewStates(learnerId: string, asOfIso: string): DimensionalMasteryState[] {
    return dueReviewStates(this.#memory.listDimensionalMastery(learnerId), asOfIso);
  }

  async savePolicy(learnerId: string, policy: PlanningPolicy): Promise<void> {
    this.#writePolicy(learnerId, policy);
  }

  #writePolicy(learnerId: string, policy: PlanningPolicy): void {
    const { policyId, kind, curriculumId } = policy;
    this.database.prepare(`
      INSERT INTO planning_policies (learner_id, policy_id, kind, curriculum_id, week_label, updated_at, data)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (learner_id, policy_id) DO UPDATE SET
        kind = excluded.kind, curriculum_id = excluded.curriculum_id, week_label = excluded.week_label,
        updated_at = excluded.updated_at, data = excluded.data
    `).run(learnerId, policyId, kind, curriculumId, kind === "weekly_override" ? policy.weekLabel : null,
      new Date().toISOString(), JSON.stringify(policy));
  }

  async getPolicy(learnerId: string, policyId: string): Promise<PlanningPolicy | null> {
    return this.#get("SELECT data FROM planning_policies WHERE learner_id = ? AND policy_id = ?", learnerId, policyId);
  }

  async listPolicies(learnerId: string): Promise<PlanningPolicy[]> {
    return this.#list("planning_policies", learnerId, "policy_id");
  }

  async saveWeeklyDelivery(learnerId: string, delivery: WeeklyDeliveryBundle): Promise<void> {
    this.#writeWeeklyDelivery(learnerId, delivery);
  }

  async savePlanningPublication(learnerId: string, policy: PlanningPolicy, delivery: WeeklyDeliveryBundle): Promise<void> {
    this.#transaction("BEGIN IMMEDIATE", () => {
      this.#writePolicy(learnerId, policy);
      this.#writeWeeklyDelivery(learnerId, delivery);
    });
  }

  #writeWeeklyDelivery(learnerId: string, delivery: WeeklyDeliveryBundle): void {
    this.database.prepare(`
      INSERT INTO weekly_plans (learner_id, plan_id, data) VALUES (?, ?, ?)
      ON CONFLICT (learner_id, plan_id) DO UPDATE SET data = excluded.data
    `).run(learnerId, delivery.plan.planId, JSON.stringify(delivery));
  }

  async getWeeklyDelivery(learnerId: string, planId: string): Promise<WeeklyDeliveryBundle | null> {
    return this.#get(`
      SELECT data FROM weekly_plans WHERE learner_id = ? AND plan_id = ? AND json_type(data, '$.plan') = 'object'
    `, learnerId, planId);
  }

  async getActiveWeeklyDelivery(learnerId: string, curriculumId?: string): Promise<WeeklyDeliveryBundle | null> {
    return this.#get(`
      SELECT data FROM weekly_plans WHERE learner_id = ? AND status = 'active' AND json_type(data, '$.plan') = 'object'
        AND (? IS NULL OR curriculum_id = ?)
      ORDER BY week_label DESC, plan_id LIMIT 1
    `, learnerId, curriculumId ?? null, curriculumId ?? null);
  }

  listLegacyWeeklyPlans(filters?: Partial<Pick<WeeklyPlan, "curriculumId" | "status">>): WeeklyPlan[] {
    return this.#memory.listWeeklyPlans(filters);
  }

  async listWeeklyDeliveries(learnerId: string): Promise<WeeklyDeliveryBundle[]> {
    return this.database.prepare(`
      SELECT data FROM weekly_plans WHERE learner_id = ? AND json_type(data, '$.plan') = 'object'
      ORDER BY week_label DESC, plan_id
    `).all(learnerId).map(({ data }) => JSON.parse(data as string) as WeeklyDeliveryBundle);
  }

  #get<T>(sql: string, ...params: SQLInputValue[]): T | null {
    const row = this.database.prepare(sql).get(...params);
    return row ? JSON.parse(row.data as string) as T : null;
  }

  #list<T>(
    table: string, learnerId: string, orderBy: string, filters: Record<string, readonly string[] | undefined> = {},
  ): T[] {
    const conditions = Object.entries(filters).filter(([, values]) => values !== undefined);
    const where = conditions.map(([column]) => `AND ${column} IN (SELECT value FROM json_each(?))`).join(" ");
    return this.database.prepare(`SELECT data FROM ${table} WHERE learner_id = ? ${where} ORDER BY ${orderBy}`)
      .all(learnerId, ...conditions.map(([, values]) => JSON.stringify(values)))
      .map(({ data }) => JSON.parse(data as string) as T);
  }

  #transaction<T>(begin: "BEGIN" | "BEGIN IMMEDIATE", action: () => T): T {
    const nested = this.database.isTransaction;
    if (nested && begin === "BEGIN") return action();

    this.database.exec(nested ? "SAVEPOINT learner_evidence" : begin);
    try {
      const result = action();
      this.database.exec(nested ? "RELEASE learner_evidence" : "COMMIT");
      return result;
    } catch (error) {
      if (this.database.isTransaction) {
        this.database.exec(nested ? "ROLLBACK TO learner_evidence; RELEASE learner_evidence" : "ROLLBACK");
      }
      throw error;
    }
  }
}
