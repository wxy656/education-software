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
  MisconceptionRemediationPatch,
  ParentDiagnosisCard,
  SeriesCursorRecord,
  StageInterventionRecord,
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
import { applyMigrations } from "./migrations.js";

type PlanningPolicy = StandingPolicy | WeeklyOverride;

function readPolicy({ weekdayMinutes, weekendMinutes, ...policy }: PlanningPolicy & {
  weekdayMinutes?: number; weekendMinutes?: number;
}) {
  return policy;
}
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

  constructor(private readonly database: DatabaseSync) {}

  close(): void {
    if (this.database.isOpen) this.database.close();
  }

  recordEvidence(learnerId: string, report: ObservationReport, deduplicateSession?: boolean): Promise<TeachingObservation & { atomId?: string }>;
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
        INSERT INTO evidence_idempotency_log (learner_id, attempt_id, applied_at) VALUES (?, ?, ?)
        ON CONFLICT DO NOTHING
      `).run(learnerId, attemptId, new Date().toISOString());
      if (!applied.changes) return false;
      for (const conceptId of new Set(conceptIds)) {
        const existing = this.getDimensionalMastery(learnerId, conceptId, skillDimension);

        const transition = applyObjectivePracticeAttempt(existing, { ...report, learnerId, unitKey: conceptId });
        this.upsertDimensionalMastery(transition.state);
        if (!transition.misconception) continue;

        for (const trapId of trapIds?.length ? trapIds : [undefined]) {
          this.recordMisconception({
            ...transition.misconception,
            trapId,
            misconceptionId: misconceptionId(learnerId, conceptId, trapId ?? questionId),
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
    this.appendObservation(observation);
    const existing = this.getDimensionalMastery(learnerId, unitKey, skillDimension);
    const transition = applyTeachingObservation(existing, observation, {
      trapId: report.trapId,
      misconceptionId: misconceptionId(learnerId, unitKey, report.trapId ?? observation.observationId),
    });
    this.upsertDimensionalMastery(transition.state);
    if (transition.misconception) this.recordMisconception(transition.misconception);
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

  listDimensionalMastery(
    learnerId: string, { unitKey, skillDimension }: Partial<Pick<DimensionalMasteryState, "unitKey" | "skillDimension">> = {},
  ): DimensionalMasteryState[] {
    return this.#list("dimensional_mastery", learnerId, "unit_key, skill_dimension", {
      unit_key: unitKey, skill_dimension: skillDimension,
    });
  }

  recordMisconception(
    occurrence: Omit<MisconceptionRecord, "occurrenceCount"> & { occurrenceCount?: number },
  ): MisconceptionRecord {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      const previous = this.#get<MisconceptionRecord & { conceptId?: string }>(
        "SELECT data FROM misconception_memory WHERE misconception_id = ?", occurrence.misconceptionId,
      );
      if (previous && (previous.learnerId !== occurrence.learnerId
        || (previous.conceptId ?? previous.unitKey) !== occurrence.unitKey)) {
        throw new LocalDataError("conflict", `Misconception ID already in use: ${occurrence.misconceptionId}`);
      }
      const anchors = [...(previous?.sourceAnchors ?? []), ...occurrence.sourceAnchors];
      const defined = Object.fromEntries(Object.entries(occurrence).filter(([, value]) => value !== undefined)) as typeof occurrence;
      const record: MisconceptionRecord = {
        ...previous, ...defined,
        occurrenceCount: (previous?.occurrenceCount ?? 0) + (occurrence.occurrenceCount ?? 1),
        sourceAnchors: [...new Map(anchors.map(anchor => [JSON.stringify(anchor, Object.keys(anchor).sort()), anchor])).values()],
      };
      if (previous?.triedApproaches || occurrence.triedApproaches) {
        record.triedApproaches = [...new Set([...(previous?.triedApproaches ?? []), ...(occurrence.triedApproaches ?? [])])];
      }
      if (previous && Date.parse(previous.lastOccurredAt) > Date.parse(record.lastOccurredAt)) {
        record.lastOccurredAt = previous.lastOccurredAt;
      }
      if (record.resolvedAt && Date.parse(record.lastOccurredAt) > Date.parse(record.resolvedAt)) {
        delete record.resolvedAt;
        record.status = "active";
      } else if (record.resolvedAt) {
        record.status = "resolved";
      }
      this.database.prepare(`
        INSERT INTO misconception_memory (misconception_id, data) VALUES (?, ?)
        ON CONFLICT (misconception_id) DO UPDATE SET data = excluded.data
      `).run(record.misconceptionId, JSON.stringify(record));
      return record;
    });
  }

  resolveMisconception(misconceptionId: string, resolvedAt: string, effectiveRemediationNote?: string): boolean {
    const patch = JSON.stringify({ resolvedAt, status: "resolved", effectiveRemediationNote });
    return this.database.prepare(`
      UPDATE misconception_memory SET data = json_patch(data, ?) WHERE misconception_id = ?
    `).run(patch, misconceptionId).changes > 0;
  }

  async updateMisconceptionRemediation(
    learnerId: string, misconceptionId: string, { triedApproach, resolvedAt, ...patch }: MisconceptionRemediationPatch,
  ): Promise<void> {
    this.#transaction("BEGIN IMMEDIATE", () => {
      const record = this.#get<MisconceptionRecord>(
        "SELECT data FROM misconception_memory WHERE learner_id = ? AND misconception_id = ?", learnerId, misconceptionId,
      );
      if (!record) return;
      const status = patch.status ?? record.status ?? (record.resolvedAt ? "resolved" : "active");
      const cleanPatch = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
      const updated = { ...record, ...cleanPatch, status };
      if (triedApproach) updated.triedApproaches = [...new Set([...(record.triedApproaches ?? []), triedApproach])];
      if (status === "resolved") updated.resolvedAt = resolvedAt ?? record.resolvedAt ?? new Date().toISOString();
      else delete updated.resolvedAt;
      this.database.prepare("UPDATE misconception_memory SET data = ? WHERE misconception_id = ?")
        .run(JSON.stringify(updated), misconceptionId);
    });
  }

  listMisconceptions(
    learnerId: string, { unitKey, unresolvedOnly }: { unitKey?: string; unresolvedOnly?: boolean } = {},
  ): MisconceptionRecord[] {
    return this.#list("misconception_memory", learnerId, "julianday(last_occurred_at) DESC, misconception_id", {
      unit_key: unitKey, status: unresolvedOnly ? ["active", "probe_pending", "escalated"] : undefined,
    });
  }

  appendObservation(observation: TeachingObservation): void {
    this.database.prepare("INSERT INTO teaching_observations (observation_id, data) VALUES (?, ?)")
      .run(observation.observationId, JSON.stringify(observation));
  }

  deleteObservationsBySession(learnerId: string, sessionId: string): void {
    this.database.prepare("DELETE FROM teaching_observations WHERE learner_id = ? AND session_id = ?")
      .run(learnerId, sessionId);
  }

  listObservations(learnerId: string, filters: ObservationFilters = {}): TeachingObservation[] {
    const { conceptId, unitKey = conceptId, skillDimension, channel, sessionId } = filters;
    return this.#list<TeachingObservation & { conceptId?: string }>(
      "teaching_observations", learnerId, "julianday(created_at) DESC, observation_id",
      { unit_key: unitKey, skill_dimension: skillDimension, channel, session_id: sessionId },
    ).map(({ conceptId, ...row }) => ({ ...row, unitKey: conceptId ?? row.unitKey }));
  }

  listDueReviewStates(learnerId: string, asOfIso: string): DimensionalMasteryState[] {
    return dueReviewStates(this.listDimensionalMastery(learnerId), asOfIso);
  }

  async saveStageIntervention(record: StageInterventionRecord): Promise<void> {
    this.database.prepare(`
      INSERT INTO stage_interventions
        (intervention_id, learner_id, plan_id, concept_id, action, status, created_at, updated_at, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (intervention_id) DO UPDATE SET
        plan_id = excluded.plan_id, concept_id = excluded.concept_id, action = excluded.action,
        status = excluded.status, created_at = excluded.created_at, updated_at = excluded.updated_at, data = excluded.data
      WHERE learner_id = excluded.learner_id
    `).run(record.interventionId, record.learnerId, record.planId, record.conceptId, record.action,
      record.status, record.createdAt, record.updatedAt, JSON.stringify(record));
  }

  async listStageInterventions(
    learnerId: string, { planId, status }: { planId?: string; status?: StageInterventionRecord["status"] } = {},
  ): Promise<StageInterventionRecord[]> {
    return this.#list("stage_interventions", learnerId, "created_at DESC, intervention_id", { plan_id: planId, status });
  }

  async saveParentDiagnosisCard(card: ParentDiagnosisCard): Promise<void> {
    if (card.status === "pending") {
      const existing = this.#get<ParentDiagnosisCard>(`
        SELECT data FROM parent_diagnosis_cards WHERE learner_id = ? AND concept_id = ?
          AND status = 'pending' AND json_extract(data, '$.weakSkillAspect') = ?
      `, card.learnerId, card.conceptId, card.weakSkillAspect);
      if (existing) {
        const rounds = new Map([...existing.triedRounds, ...card.triedRounds].map(r => [JSON.stringify([r.round, r.approach]), r]));
        card = { ...card, cardId: existing.cardId, createdAt: existing.createdAt, triedRounds: [...rounds.values()],
          suggestedParentActions: [...new Set([...existing.suggestedParentActions, ...card.suggestedParentActions])] };
      }
    }
    this.database.prepare(`
      INSERT INTO parent_diagnosis_cards
        (card_id, learner_id, concept_id, misconception_id, status, created_at, data)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (card_id) DO UPDATE SET
        concept_id = excluded.concept_id, misconception_id = excluded.misconception_id,
        status = excluded.status, created_at = excluded.created_at, data = excluded.data
      WHERE learner_id = excluded.learner_id
    `).run(card.cardId, card.learnerId, card.conceptId, card.misconceptionId, card.status, card.createdAt, JSON.stringify(card));
  }

  async listParentDiagnosisCards(
    learnerId: string, { status }: { status?: ParentDiagnosisCard["status"] } = {},
  ): Promise<ParentDiagnosisCard[]> {
    return this.#list("parent_diagnosis_cards", learnerId, "created_at DESC, card_id", { status });
  }

  async acknowledgeParentDiagnosisCard(
    learnerId: string, cardId: string, status: "acknowledged" | "resolved", acknowledgedAt = new Date().toISOString(),
  ): Promise<ParentDiagnosisCard | null> {
    return this.#get(`
      UPDATE parent_diagnosis_cards SET status = ?, data = json_patch(data, ?)
      WHERE learner_id = ? AND card_id = ? RETURNING data
    `, status, JSON.stringify({ status, acknowledgedAt }), learnerId, cardId);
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
    const policy = this.#get<PlanningPolicy>("SELECT data FROM planning_policies WHERE learner_id = ? AND policy_id = ?", learnerId, policyId);
    return policy && readPolicy(policy);
  }

  async listPolicies(learnerId: string): Promise<PlanningPolicy[]> {
    return this.#list<PlanningPolicy>("planning_policies", learnerId, "policy_id").map(readPolicy);
  }

  async saveWeeklyDelivery(learnerId: string, delivery: WeeklyDeliveryBundle): Promise<void> {
    this.#writeWeeklyDelivery(learnerId, delivery);
  }

  async savePlanningPublication(learnerId: string, policy: PlanningPolicy | undefined, delivery: WeeklyDeliveryBundle,
    progress: AtomProgressRecord[] = [], exposures: ExposedWorkRecord[] = [], basePlanVersion?: string): Promise<void> {
    this.#transaction("BEGIN IMMEDIATE", () => {
      if (basePlanVersion !== undefined) {
        const active = this.#activeDelivery(learnerId);
        if (basePlanVersion !== (active?.plan.publishedAt ?? active?.plan.generatedAt)) {
          throw Object.assign(new Error("活跃周计划已更新，请重新载入草案后再发布"), { statusCode: 409 });
        }
      }
      for (const row of progress) this.#writeProgress(row);
      for (const row of exposures) this.#writeExposedWork(row);
      if (policy) this.#writePolicy(learnerId, policy);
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
    return this.#activeDelivery(learnerId, curriculumId);
  }

  #activeDelivery(learnerId: string, curriculumId?: string): WeeklyDeliveryBundle | null {
    return this.#get(`
      SELECT data FROM weekly_plans WHERE learner_id = ? AND status = 'active' AND json_type(data, '$.plan') = 'object'
        AND (? IS NULL OR curriculum_id = ?)
      ORDER BY week_label DESC, coalesce(json_extract(data, '$.plan.publishedAt'), json_extract(data, '$.plan.generatedAt')) DESC, plan_id LIMIT 1
    `, learnerId, curriculumId ?? null, curriculumId ?? null);
  }

  saveLegacyWeeklyPlan(plan: WeeklyPlan): void {
    this.database.prepare(`
      INSERT INTO weekly_plans (plan_id, data) VALUES (?, ?)
      ON CONFLICT DO UPDATE SET data = excluded.data
    `).run(plan.planId, JSON.stringify(plan));
  }

  getLegacyWeeklyPlan(planId: string): WeeklyPlan | undefined {
    return this.#get<WeeklyPlan>(`
      SELECT data FROM weekly_plans WHERE plan_id = ? AND json_type(data, '$.plan') IS NULL
    `, planId) ?? undefined;
  }

  listLegacyWeeklyPlans({ curriculumId, status }: Partial<Pick<WeeklyPlan, "curriculumId" | "status">> = {}): WeeklyPlan[] {
    return this.database.prepare(`
      SELECT data FROM weekly_plans WHERE json_type(data, '$.plan') IS NULL
        AND (? IS NULL OR curriculum_id = ?) AND (? IS NULL OR status = ?)
      ORDER BY week_label DESC, plan_id
    `).all(curriculumId ?? null, curriculumId ?? null, status ?? null, status ?? null).map(({ data }) => JSON.parse(data as string));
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
    table: string, learnerId: string, orderBy: string, filters: Record<string, string | readonly string[] | undefined> = {},
  ): T[] {
    const conditions = Object.entries(filters).filter(([, values]) => values !== undefined);
    const where = conditions.map(([column, values]) => typeof values === "string"
      ? `AND ${column} = ?` : `AND ${column} IN (SELECT value FROM json_each(?))`).join(" ");
    return this.database.prepare(`SELECT data FROM ${table} WHERE learner_id = ? ${where} ORDER BY ${orderBy}`)
      .all(learnerId, ...conditions.map(([, values]) => typeof values === "string" ? values : JSON.stringify(values)))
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
