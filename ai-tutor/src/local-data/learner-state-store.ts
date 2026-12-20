import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import type {
  AtlasReviewMarkRecord, AtlasRoundState, AtlasReviewStatus, AtlasMarkSource,
  ExerciseSet, ExerciseSetAttempt, ExerciseSetItemOutcome,
  MaterialPlaylist, MaterialPreference, PlaylistExtensionSuggestion, WordLookupEvent, WorksheetGradingRecord,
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
  MS_PER_DAY, applyFlashcardReview, applyHumanPassOverride, revokeHumanPassOverride, buildReviewBatch, isReviewSuppressed,
  type FlashcardReviewAttempt, type FlashcardReviewConfig, type ReviewBatchInput,
  applyObjectivePracticeAttempt,
  applyTeachingObservation,
  rankForgettingQueue,
} from "@education-software/learner-engine";

import { LocalDataError } from "./errors.js";
import { applyMigrations } from "./migrations.js";
import {
  pending, editPlaylist, materialGaps, type AdvisorSession, type GapOptions, type LearnerProfile, type PlaylistMutation,
} from "./v22-helpers.js";
export type { AdvisorSession, GapOptions, LearnerProfile, PlaylistMutation } from "./v22-helpers.js";
export type { AtlasReviewMarkRecord, AtlasRoundState, AtlasReviewStatus, AtlasMarkSource };

type PlanningPolicy = StandingPolicy | WeeklyOverride;

function readPolicy({ weekdayMinutes, weekendMinutes, ...policy }: PlanningPolicy & {
  weekdayMinutes?: number; weekendMinutes?: number;
}) {
  return policy;
}
type ObservationReport = Extract<EvidenceReport, { kind: "observation" }>;
type QuizOrigin = { seriesId: string; workId: string };
type PracticeReport = Extract<EvidenceReport, { kind: "practice_attempt" }> & { patternSummary?: string; quizOrigin?: QuizOrigin };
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
  const due = states.filter(state => {
    const { status, repetition } = state;
    if (isReviewSuppressed(state) || status === "cross_day_extracted_stable") return false;
    return status === "unstable" || status === "review_due"
      || (repetition.nextReviewAt !== undefined && Date.parse(repetition.nextReviewAt) <= asOf);
  });
  return rankForgettingQueue(due, asOfIso).map(({ state }) => state);
}

export interface MemoryDeckForm {
  surface: string;
  workId?: string;
  workTitle?: string;
  seriesId?: string;
  seriesTitle?: string;
  sentence?: string;
  addedAt: string;
  source: "reader_add" | "reader_stuck" | "offline_checkin" | "graph_add" | "manual";
}

export interface MemoryDeckItem {
  learnerId: string;
  subjectId: string;
  canonicalKey: string;
  headword: string;
  meaningBrief: string | null;
  linkedConceptIds: string[];
  forms: MemoryDeckForm[];
  status: "new" | "learning" | "mastered";
  masteredBy?: "auto" | "manual";
  streakCount: number;
  lastSuccessAt?: string;
  reviewCount: number;
  lapseCount: number;
  stabilityDays: number;
  lastReviewAt?: string;
  nextReviewAt?: string;
  createdAt: string;
  updatedAt: string;
}

function deckDue(item: MemoryDeckItem, asOf: number) {
  return item.status === "new" || (item.status === "learning" &&
    (!item.nextReviewAt || Date.parse(item.nextReviewAt) <= asOf));
}

function resumeDeckItem(item: MemoryDeckItem, at: string) {
  item.status = "learning";
  item.masteredBy = undefined;
  item.streakCount = 0;
  item.nextReviewAt = at;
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
      if (!this.#claimAttempt(learnerId, attemptId)) return false;
      if (report.quizOrigin) {
        this.database.prepare("INSERT INTO series_quiz_outcomes VALUES (?, ?, ?, ?, ?, ?, ?)").run(
          learnerId, attemptId, report.quizOrigin.seriesId, report.quizOrigin.workId, report.submittedAt,
          Number(report.independence === "independent"), Number(report.isCorrect));
      }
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

  #recordObservation(learnerId: string, report: ObservationReport, deduplicateSession: boolean, dueNow = false): TeachingObservation {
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
    if (dueNow) transition.state.repetition.nextReviewAt = createdAt;
    this.upsertDimensionalMastery(transition.state);
    if (transition.misconception) this.recordMisconception(transition.misconception);
    return observation;
  }

  quizSummary(learnerId: string, seriesId: string, since: string) {
    // Paper outcomes also enter the quiz log as [setId, itemKey, submittedAt, source].
    // Keep the legacy series average, but count papers only at completion in the overall score.
    return this.database.prepare(`
      SELECT count(DISTINCT q.work_id) AS quizzedWorks, avg(correct) FILTER (WHERE independent) AS independentAccuracy,
        count(*) FILTER (WHERE independent AND p.set_id IS NULL) AS independentItems,
        count(*) FILTER (WHERE independent AND correct AND p.set_id IS NULL) AS independentCorrect
      FROM series_quiz_outcomes q LEFT JOIN exercise_set_attempts p
        ON p.learner_id=q.learner_id AND p.set_kind='unit_paper'
        AND p.set_id=CASE WHEN json_valid(q.attempt_id) THEN json_extract(q.attempt_id, '$[0]') END
      WHERE q.learner_id=? AND q.series_id=? AND julianday(q.submitted_at)>=julianday(?)
    `).get(learnerId, seriesId, since) as { quizzedWorks: number; independentAccuracy: number | null; independentItems: number; independentCorrect: number };
  }

  recordExternalCompletion(learnerId: string, { workId, seriesId }: QuizOrigin, atomIds: string[], note?: string) {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      const updatedAt = new Date().toISOString();
      for (const atomId of atomIds) this.#writeProgress({
        learnerId, seriesId, workId, atomId, status: "external_completed", note, updatedAt,
      });
      this.#advancePlaylist(learnerId, seriesId, workId, atomIds, "external_completed");
    });
  }

  clearExternalCompletion(learnerId: string, { workId, seriesId }: QuizOrigin, atomIds: string[], includeCompleted = false) {
    const reset = (status?: string) => status === "external_completed" || (includeCompleted && status === "completed");
    return this.#transaction("BEGIN IMMEDIATE", () => {
      const updatedAt = new Date().toISOString();
      for (const atomId of atomIds) {
        const current = this.getAtomProgress(learnerId, atomId);
        if (reset(current?.status))
          this.#writeProgress({ learnerId, seriesId, workId, atomId, status: "not_started", updatedAt });
      }
      const list = this.getMaterialPlaylist(learnerId, seriesId);
      if (!list) return;
      const matches = list.items.filter(i => reset(i.status) && i.workId === workId && (!i.atomId || atomIds.includes(i.atomId)));
      if (!matches.length) return;
      for (const match of matches) match.status = "not_started";
      if (!list.items.some(i => i.workId === list.cursorWorkId && i.atomId === list.cursorAtomId && pending(i))) {
        const next = list.items.find(pending);
        list.cursorWorkId = next?.workId;
        list.cursorAtomId = next?.atomId;
      }
      this.#writePlaylist(list, list.version);
    });
  }

  #advancePlaylist(learnerId: string, seriesId: string, workId: string, atomIds: string[], status: "completed" | "external_completed") {
    const list = this.getMaterialPlaylist(learnerId, seriesId);
    if (!list) return;
    const matches = list.items.filter(i => i.workId === workId && (!i.atomId || atomIds.includes(i.atomId)));
    const item = matches.at(-1);
    if (!item) return;
    for (const match of matches) match.status = status;
    const next = list.items.slice(item.order + 1).find(pending) ?? list.items.find(pending);
    list.cursorWorkId = next?.workId;
    list.cursorAtomId = next?.atomId;
    this.#writePlaylist(list, list.version);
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
      const seriesId = progress.seriesId ?? exposure.seriesId;
      if (seriesId) this.consumeNextPriority(progress.learnerId, seriesId, progress.updatedAt);
      if (seriesId && progress.workId && progress.status === "completed")
        this.#advancePlaylist(progress.learnerId, seriesId, progress.workId, [progress.atomId], "completed");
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

  upsertLearnerProfile(profile: LearnerProfile) {
    const row = { ...profile, role: profile.role ?? "learner" };
    this.database.prepare(`
      INSERT INTO learner_profiles (learner_id, display_name, role, enabled_subjects_json, created_at, updated_at, data)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (learner_id) DO UPDATE SET display_name=excluded.display_name, role=excluded.role,
        enabled_subjects_json=excluded.enabled_subjects_json, created_at=excluded.created_at,
        updated_at=excluded.updated_at, data=excluded.data
    `).run(row.learnerId, row.displayName, row.role, JSON.stringify(row.enabledSubjects),
      row.createdAt, row.updatedAt, JSON.stringify(row));
    return row;
  }

  getLearnerProfile(learnerId: string): LearnerProfile | null {
    return this.#get("SELECT data FROM learner_profiles WHERE learner_id=?", learnerId);
  }

  listLearnerProfiles(): LearnerProfile[] {
    return this.database.prepare("SELECT data FROM learner_profiles ORDER BY created_at, learner_id")
      .all().map(row => JSON.parse(row.data as string));
  }

  getAdvisorSession(learnerId: string, subjectId: string, sessionId: string): AdvisorSession | null {
    return this.#get("SELECT data FROM advisor_sessions WHERE learner_id=? AND subject_id=? AND session_id=?",
      learnerId, subjectId, sessionId);
  }

  saveAdvisorSession(session: AdvisorSession) {
    this.database.prepare(`
      INSERT INTO advisor_sessions (learner_id, subject_id, session_id, base_version, updated_at, data)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (learner_id, subject_id, session_id) DO UPDATE SET
        base_version=excluded.base_version, updated_at=excluded.updated_at, data=excluded.data
    `).run(session.learnerId, session.subjectId, session.sessionId, session.baseVersion ?? null,
      session.updatedAt, JSON.stringify(session));
    return session;
  }

  commitAdvisorPlaylists(session: AdvisorSession, playlists: MaterialPlaylist[]) {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      const { learnerId, subjectId, sessionId } = session;
      if (this.getAdvisorSession(learnerId, subjectId, sessionId)?.revision !== session.revision) {
        throw Object.assign(new LocalDataError("conflict", "Advisor draft changed"), { statusCode: 409 });
      }
      const saved = playlists.map(list => this.saveMaterialPlaylist(list, { expectedVersion: list.version }));
      this.saveAdvisorSession({ ...session, revision: randomUUID(), updatedAt: new Date().toISOString() });
      return saved;
    });
  }

  deleteAdvisorSession(learnerId: string, subjectId: string, sessionId: string) {
    return !!this.database.prepare("DELETE FROM advisor_sessions WHERE learner_id=? AND subject_id=? AND session_id=?")
      .run(learnerId, subjectId, sessionId).changes;
  }

  getMaterialPlaylist(learnerId: string, seriesId: string): MaterialPlaylist | null {
    return this.#get("SELECT data FROM material_playlists WHERE learner_id=? AND series_id=?", learnerId, seriesId);
  }

  listMaterialPlaylists(learnerId: string, {
    subjectId, status,
  }: Partial<Pick<MaterialPlaylist, "subjectId" | "status">> = {}): MaterialPlaylist[] {
    return this.#list("material_playlists", learnerId,
      "(status='active' AND next_priority_at IS NOT NULL) DESC, julianday(last_studied_at) DESC, series_id",
      { subject_id: subjectId, status });
  }

  saveMaterialPlaylist(playlist: MaterialPlaylist, { expectedVersion }: { expectedVersion?: number } = {}) {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      const current = this.getMaterialPlaylist(playlist.learnerId, playlist.seriesId);
      return this.#writePlaylist(playlist, current?.version ?? 0, expectedVersion);
    });
  }

  checkPlaylistVersion(version: number, expectedVersion?: number) {
    if (expectedVersion !== undefined && expectedVersion !== version) {
      throw Object.assign(new LocalDataError("conflict", "Playlist version changed", { expectedVersion, version }), {
        status: 409, statusCode: 409,
      });
    }
  }

  #writePlaylist(playlist: MaterialPlaylist, version: number, expectedVersion?: number) {
    this.checkPlaylistVersion(version, expectedVersion);
    const row = { ...playlist, version: version + 1, updatedAt: new Date().toISOString() };
    this.database.prepare(`
      INSERT INTO material_playlists (learner_id, subject_id, series_id, status, next_priority_at,
        last_studied_at, version, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (learner_id, series_id) DO UPDATE SET subject_id=excluded.subject_id, status=excluded.status,
        next_priority_at=excluded.next_priority_at, last_studied_at=excluded.last_studied_at,
        version=excluded.version, updated_at=excluded.updated_at, data=excluded.data
    `).run(row.learnerId, row.subjectId, row.seriesId, row.status, row.nextPriority?.setAt ?? null,
      row.lastStudiedAt ?? null, row.version, row.updatedAt, JSON.stringify(row));
    return row;
  }

  updateMaterialPreferences(learnerId: string, subjectId: string, seriesId: string, patch: MaterialPreference) {
    return this.mutateMaterialPlaylist(learnerId, subjectId, seriesId, { preferences: patch });
  }

  mutateMaterialPlaylist(learnerId: string, subjectId: string, seriesId: string, mutation: PlaylistMutation,
    defaults = new Map<string, PlaylistMutation>()) {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      for (const [id, queue] of defaults) {
        if (id !== seriesId && !this.getMaterialPlaylist(learnerId, id)) {
          this.mutateMaterialPlaylist(learnerId, subjectId, id, { ...queue, status: "active", expectedVersion: 0 });
        }
      }
      const current = this.getMaterialPlaylist(learnerId, seriesId) ?? editPlaylist({
        learnerId, subjectId, seriesId, status: "active", items: [], preferences: {}, version: 0, updatedAt: "",
      }, defaults.get(seriesId) ?? {});
      if (current.subjectId !== subjectId) throw new LocalDataError("conflict", "Playlist belongs to another subject");
      return this.#writePlaylist(editPlaylist(current, mutation), current.version, mutation.expectedVersion);
    });
  }

  consumeNextPriority(learnerId: string, seriesId: string, studiedAt = new Date().toISOString()) {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      const current = this.getMaterialPlaylist(learnerId, seriesId);
      if (!current) return null;
      // A delayed offline completion must not consume a newer priority or move recency backwards.
      if (current.lastStudiedAt && Date.parse(studiedAt) < Date.parse(current.lastStudiedAt)) return current;
      const nextPriority = current.nextPriority && Date.parse(current.nextPriority.setAt) > Date.parse(studiedAt)
        ? current.nextPriority : null;
      if (current.lastStudiedAt === studiedAt && current.nextPriority === nextPriority) return current;
      return this.#writePlaylist({ ...current, nextPriority, lastStudiedAt: studiedAt }, current.version);
    });
  }

  computePlaylistExtensionSuggestion(
    learnerId: string, seriesId: string, catalogWorkIds: readonly string[], batchSize = 5,
  ): PlaylistExtensionSuggestion | null {
    const list = this.getMaterialPlaylist(learnerId, seriesId);
    if (!list?.items.length || batchSize <= 0 ||
      list.items.some(item => !["completed", "external_completed", "skipped"].includes(item.status ?? ""))) return null;
    const scheduled = new Set(list.items.map(item => item.workId));
    const suggestedWorkIds = [...new Set(catalogWorkIds)].filter(id => !scheduled.has(id)).slice(0, batchSize);
    return suggestedWorkIds.length ? {
      seriesId, suggestedWorkIds, count: suggestedWorkIds.length, reason: "playlist_exhausted",
    } : null;
  }

  getExerciseSetAttempt(learnerId: string, setId: string): ExerciseSetAttempt | null {
    return this.#get("SELECT data FROM exercise_set_attempts WHERE learner_id=? AND set_id=?", learnerId, setId);
  }

  listExerciseSetAttempts(learnerId: string, { seriesId, workId, setKind, sectionGroupId, status }:
    Partial<Pick<ExerciseSetAttempt, "seriesId" | "workId" | "setKind" | "sectionGroupId" | "status">> = {}): ExerciseSetAttempt[] {
    return this.#list("exercise_set_attempts", learnerId, "updated_at DESC, set_id",
      { series_id: seriesId, work_id: workId, set_kind: setKind, section_group_id: sectionGroupId, status });
  }

  hasCompletedSectionPractice(learnerId: string, sectionGroupId: string) {
    return this.listExerciseSetAttempts(learnerId, { sectionGroupId, setKind: "lesson_practice", status: "completed" }).length > 0;
  }

  recordExerciseSetAttempt({ learnerId, set, mode, outcomes, markCompleted, photoRefs, updatedAt = new Date().toISOString() }: {
    learnerId: string;
    set: Pick<ExerciseSet, "setId" | "setKind" | "seriesId" | "workId" | "sectionGroupId" | "itemCount">;
    mode: "online" | "photo_grade"; outcomes: ExerciseSetItemOutcome[]; markCompleted?: boolean;
    photoRefs?: string[]; updatedAt?: string;
  }): ExerciseSetAttempt {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      const { setId, setKind, seriesId, workId, sectionGroupId, itemCount: totalItems } = set;
      const previous = this.getExerciseSetAttempt(learnerId, setId);
      const itemOutcomes = { ...previous?.itemOutcomes, ...Object.fromEntries(outcomes.map(o => [o.itemKey, o])) };
      const answeredItems = Object.keys(itemOutcomes).length;
      const correctItems = Object.values(itemOutcomes).filter(o => o.isCorrect).length;
      const completed = markCompleted || answeredItems >= totalItems;
      const attempt: ExerciseSetAttempt = {
        attemptId: previous?.attemptId ?? randomUUID(), learnerId, setId, setKind, seriesId, workId, sectionGroupId,
        modesUsed: [...new Set([...previous?.modesUsed ?? [], mode])], itemOutcomes, totalItems, answeredItems, correctItems,
        accuracy: answeredItems ? correctItems / answeredItems : undefined, photoRefs: photoRefs ?? previous?.photoRefs,
        status: completed ? "completed" : "in_progress", updatedAt,
        completedAt: completed ? previous?.completedAt ?? updatedAt : undefined,
      };
      this.database.prepare(`INSERT OR REPLACE INTO exercise_set_attempts
        (learner_id,set_id,set_kind,series_id,work_id,section_group_id,status,updated_at,completed_at,data)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(learnerId, setId, setKind, seriesId, workId, sectionGroupId ?? null,
          attempt.status, updatedAt, attempt.completedAt ?? null, JSON.stringify(attempt));

      const insertQuiz = this.database.prepare("INSERT OR IGNORE INTO series_quiz_outcomes VALUES (?,?,?,?,?,?,?)");
      const sourceAnchor = { assetId: setId, unitOrBookId: workId };
      for (const { itemKey, submittedAt, source, assisted, conceptIds, skillDimension, itemId, isCorrect, errorKind, aiFeedback } of outcomes) {
        const key = [setId, itemKey, submittedAt, source];
        insertQuiz.run(learnerId, JSON.stringify(key), seriesId, workId, submittedAt, Number(!assisted), Number(isCorrect));
        const evidenceSource = source.startsWith("offline_") ? "offline_photo_graded"
          : source === "ai_oral_evaluated" ? assisted ? "tutor_followup" : "ai_oral_evaluated"
          : assisted ? "assisted_correct" : "validated_quiz";
        for (const unitKey of conceptIds) {
          const attemptId = JSON.stringify([...key, unitKey]);
          if (!this.#claimAttempt(learnerId, attemptId)) continue;
          const result = applyObjectivePracticeAttempt(this.getDimensionalMastery(learnerId, unitKey, skillDimension), {
            learnerId, unitKey, skillDimension, attemptId, questionId: itemId, submittedAt, isCorrect, errorKind, evidenceSource,
            independence: assisted ? "hinted" : "independent", sourceAnchor,
          });
          this.upsertDimensionalMastery(result.state);
          if (!isCorrect) this.recordMisconception({
            learnerId, unitKey, misconceptionId: misconceptionId(learnerId, unitKey, itemId), status: "active",
            patternSummary: aiFeedback || result.misconception?.patternSummary || "Incorrect response on " + itemId,
            sourceAnchors: [sourceAnchor], lastOccurredAt: submittedAt,
          });
        }
      }
      return attempt;
    });
  }

  getWorksheetGrading(learnerId: string, worksheetId: string): WorksheetGradingRecord | null {
    return this.#get("SELECT data FROM worksheet_gradings WHERE learner_id=? AND worksheet_id=?", learnerId, worksheetId);
  }

  listWorksheetGradings(learnerId: string, {
    workId, seriesId, status,
  }: Partial<Pick<WorksheetGradingRecord, "workId" | "seriesId" | "status">> = {}): WorksheetGradingRecord[] {
    return this.#list("worksheet_gradings", learnerId, "graded_at DESC, worksheet_id",
      { work_id: workId, series_id: seriesId, status });
  }

  recordWorksheetGrading(record: WorksheetGradingRecord, {
    worksheetConceptIds = [], skillDimension = "general",
  }: { worksheetConceptIds?: readonly string[]; skillDimension?: string } = {}) {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      const { learnerId, gradingId, worksheetId, workId, seriesId, status, gradedAt, updatedAt } = record;
      this.database.prepare(`
        INSERT INTO worksheet_gradings (grading_id, learner_id, worksheet_id, work_id, series_id, status, graded_at, updated_at, data)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (learner_id, worksheet_id) DO UPDATE SET grading_id=excluded.grading_id,
          work_id=excluded.work_id, series_id=excluded.series_id, status=excluded.status,
          graded_at=excluded.graded_at, updated_at=excluded.updated_at, data=excluded.data
      `).run(gradingId, learnerId, worksheetId, workId, seriesId ?? null, status, gradedAt, updatedAt, JSON.stringify(record));
      if (status === "completed_ungraded") return record;
      const wrong = new Set(status === "graded_with_errors" ? record.wrongConceptIds : []);
      for (const unitKey of new Set([...worksheetConceptIds, ...wrong])) {
        const isCorrect = !wrong.has(unitKey);
        const attemptId = JSON.stringify(["worksheet", gradingId, gradedAt, skillDimension, unitKey, isCorrect]);
        if (!this.#claimAttempt(learnerId, attemptId)) continue;
        const result = applyObjectivePracticeAttempt(this.getDimensionalMastery(learnerId, unitKey, skillDimension), {
          learnerId, unitKey, skillDimension, attemptId, questionId: worksheetId, submittedAt: gradedAt, isCorrect,
          errorKind: isCorrect ? undefined : record.errorKind, evidenceSource: "parent_offline_graded",
          sourceAnchor: { assetId: worksheetId, unitOrBookId: workId },
          misconceptionId: misconceptionId(learnerId, unitKey, worksheetId),
        });
        this.upsertDimensionalMastery(result.state);
        if (result.misconception) this.recordMisconception(result.misconception);
      }
      return record;
    });
  }

  listAtlasMarks(learnerId: string, subjectId: string, conceptIds?: readonly string[]): AtlasReviewMarkRecord[] {
    return this.database.prepare(`
      SELECT learner_id AS learnerId, subject_id AS subjectId, concept_id AS conceptId, status,
        mark_source AS markSource, round_number AS roundNumber, updated_at AS updatedAt
      FROM atlas_review_marks WHERE learner_id = ? AND subject_id = ?
        AND (? IS NULL OR concept_id IN (SELECT value FROM json_each(?))) ORDER BY concept_id
    `).all(learnerId, subjectId, conceptIds ? 1 : null, JSON.stringify(conceptIds ?? [])) as unknown as AtlasReviewMarkRecord[];
  }

  getAtlasRound(learnerId: string, subjectId: string, scopeKey: string): AtlasRoundState {
    const row = this.database.prepare(`
      SELECT scope_key AS scopeKey, round_number AS roundNumber, last_reset_at AS lastResetAt,
        last_round_lit_count AS lastRoundLitCount FROM atlas_review_rounds
      WHERE learner_id = ? AND subject_id = ? AND scope_key = ?
    `).get(learnerId, subjectId, scopeKey) as AtlasRoundState | undefined;
    return row ?? { scopeKey, roundNumber: 1, lastResetAt: null, lastRoundLitCount: 0 };
  }

  upsertAtlasMarks(learnerId: string, subjectId: string,
    entries: Array<{ conceptId: string; status: AtlasReviewStatus; markSource: AtlasMarkSource }>,
    { scopeKey = "all", updatedAt = new Date().toISOString() }: { scopeKey?: string; updatedAt?: string } = {}) {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      const { roundNumber } = this.getAtlasRound(learnerId, subjectId, scopeKey);
      const save = this.database.prepare(`
        INSERT INTO atlas_review_marks VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (learner_id, subject_id, concept_id) DO UPDATE SET status=excluded.status,
          mark_source=excluded.mark_source, round_number=excluded.round_number, updated_at=excluded.updated_at
      `);
      for (const { conceptId, status, markSource } of entries)
        save.run(learnerId, subjectId, conceptId, status, markSource, roundNumber, updatedAt);
      return this.listAtlasMarks(learnerId, subjectId, entries.map(e => e.conceptId));
    });
  }

  resetAtlasMarks(learnerId: string, subjectId: string, { scopeKey, conceptIds, updatedAt = new Date().toISOString() }: {
    scopeKey: string; conceptIds?: readonly string[]; updatedAt?: string;
  }) {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      const removed = this.database.prepare(`
        DELETE FROM atlas_review_marks WHERE learner_id = ? AND subject_id = ?
          AND (? = 0 OR concept_id IN (SELECT value FROM json_each(?))) RETURNING status
      `).all(learnerId, subjectId, conceptIds?.length ?? 0, JSON.stringify(conceptIds ?? []));
      const previousLitCount = removed.filter(row => row.status === "reviewed").length;
      this.database.prepare(`
        INSERT INTO atlas_review_rounds VALUES (?, ?, ?, 2, ?, ?, ?)
        ON CONFLICT (learner_id, subject_id, scope_key) DO UPDATE SET round_number=round_number+1,
          last_reset_at=excluded.last_reset_at, last_round_lit_count=excluded.last_round_lit_count, updated_at=excluded.updated_at
      `).run(learnerId, subjectId, scopeKey, updatedAt, previousLitCount, updatedAt);
      return { round: this.getAtlasRound(learnerId, subjectId, scopeKey), resetCount: removed.length, previousLitCount };
    });
  }

  listMemoryDeckItems(learnerId: string, { subjectId, status, q, dueOnly, asOfIso = new Date().toISOString() }: {
    subjectId?: string; status?: MemoryDeckItem["status"]; q?: string; dueOnly?: boolean; asOfIso?: string;
  } = {}) {
    const query = q?.trim().toLowerCase();
    const asOf = Date.parse(asOfIso);
    return this.#list<MemoryDeckItem>("memory_deck_items", learnerId,
      dueOnly ? "next_review_at, updated_at DESC" : "status = 'mastered', updated_at DESC", { subject_id: subjectId, status })
      .filter(item => (!dueOnly || deckDue(item, asOf)) && (!query ||
        [item.headword, item.canonicalKey, item.meaningBrief, ...item.forms.map(f => f.surface)]
          .some(value => value?.toLowerCase().includes(query))));
  }

  getMemoryDeckItem(learnerId: string, subjectId: string, canonicalKey: string) {
    return this.#get<MemoryDeckItem>(
      "SELECT data FROM memory_deck_items WHERE learner_id=? AND subject_id=? AND canonical_key=?",
      learnerId, subjectId, canonicalKey);
  }

  #saveDeckItem(item: MemoryDeckItem) {
    this.database.prepare(`
      INSERT INTO memory_deck_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (learner_id, subject_id, canonical_key) DO UPDATE SET headword=excluded.headword,
        status=excluded.status, next_review_at=excluded.next_review_at, updated_at=excluded.updated_at, data=excluded.data
    `).run(item.learnerId, item.subjectId, item.canonicalKey, item.headword, item.status, item.nextReviewAt ?? null,
      item.createdAt, item.updatedAt, JSON.stringify(item));
    return item;
  }

  upsertMemoryDeckItem(input: Pick<MemoryDeckItem, "learnerId" | "subjectId" | "canonicalKey" | "headword"> & {
    form: MemoryDeckForm; linkedConceptIds?: string[]; meaningBrief?: string | null;
    overwriteMeaning?: boolean; reactivate?: boolean;
  }) {
    const { learnerId, subjectId, canonicalKey, headword, form } = input;
    return this.#transaction("BEGIN IMMEDIATE", () => {
      const previous = this.getMemoryDeckItem(learnerId, subjectId, canonicalKey);
      const now = new Date().toISOString();
      const item: MemoryDeckItem = previous ?? {
        learnerId, subjectId, canonicalKey, headword, meaningBrief: null, linkedConceptIds: [], forms: [],
        status: "new", streakCount: 0, reviewCount: 0, lapseCount: 0, stabilityDays: 0, createdAt: now, updatedAt: now,
      };
      item.updatedAt = now;
      item.linkedConceptIds = [...new Set([...item.linkedConceptIds, ...(input.linkedConceptIds ?? [])])];
      if (!item.forms.some(f => f.surface.toLowerCase() === form.surface.toLowerCase() &&
        (f.workId ?? "") === (form.workId ?? "") && (f.sentence ?? "") === (form.sentence ?? ""))) item.forms.push(form);
      const meaning = input.meaningBrief?.trim();
      if (meaning && (!item.meaningBrief || input.overwriteMeaning)) item.meaningBrief = meaning;
      if (item.status === "mastered" && input.reactivate !== false) resumeDeckItem(item, now);
      return { item: this.#saveDeckItem(item), created: !previous };
    });
  }

  reviewMemoryDeckItem(learnerId: string, subjectId: string, canonicalKey: string,
    rating: "known" | "fuzzy" | "unknown", reviewedAt = new Date().toISOString()) {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      const item = this.getMemoryDeckItem(learnerId, subjectId, canonicalKey);
      if (!item) throw new LocalDataError("not_found", "Deck item not found");
      item.reviewCount++;
      item.lastReviewAt = item.updatedAt = reviewedAt;
      const at = Date.parse(reviewedAt);
      if (rating === "known") {
        if (!item.lastSuccessAt || at - Date.parse(item.lastSuccessAt) >= MS_PER_DAY) {
          item.streakCount++;
          item.lastSuccessAt = reviewedAt;
        }
        item.stabilityDays = item.stabilityDays ? Math.min(180, Math.round(item.stabilityDays * 2 * 100) / 100) : 1;
      } else {
        if (rating === "unknown") item.lapseCount++;
        item.streakCount = 0;
        item.stabilityDays = rating === "unknown" ? 0.5 : 1;
      }
      const mastered = item.streakCount >= 3;
      item.status = mastered ? "mastered" : "learning";
      item.masteredBy = mastered ? "auto" : undefined;
      item.nextReviewAt = mastered ? undefined : new Date(at + Math.max(1, item.stabilityDays) * MS_PER_DAY).toISOString();
      return this.#saveDeckItem(item);
    });
  }

  patchMemoryDeckItem(learnerId: string, subjectId: string, canonicalKey: string,
    patch: { status?: "mastered" | "learning"; meaningBrief?: string | null }, updatedAt = new Date().toISOString()) {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      const item = this.getMemoryDeckItem(learnerId, subjectId, canonicalKey);
      if (!item) throw new LocalDataError("not_found", "Deck item not found");
      if (patch.status === "mastered") {
        item.status = "mastered";
        item.masteredBy = "manual";
        item.nextReviewAt = undefined;
      } else if (patch.status === "learning") resumeDeckItem(item, updatedAt);
      if (patch.meaningBrief !== undefined) item.meaningBrief = patch.meaningBrief?.trim() || null;
      item.updatedAt = updatedAt;
      return this.#saveDeckItem(item);
    });
  }

  deleteMemoryDeckItem(learnerId: string, subjectId: string, canonicalKey: string) {
    return !!this.database.prepare("DELETE FROM memory_deck_items WHERE learner_id=? AND subject_id=? AND canonical_key=?")
      .run(learnerId, subjectId, canonicalKey).changes;
  }

  memoryDeckSummary(learnerId: string, subjectId: string, asOfIso = new Date().toISOString()) {
    const summary = this.database.prepare(`
      SELECT count(*) AS totalCount, count(*) FILTER (WHERE status='new') AS newCount,
        count(*) FILTER (WHERE status='learning') AS learningCount,
        count(*) FILTER (WHERE status='mastered') AS masteredCount,
        count(*) FILTER (WHERE status='new' OR (status='learning' AND
          (next_review_at IS NULL OR julianday(next_review_at) <= julianday(?)))) AS dueCount
      FROM memory_deck_items WHERE learner_id=? AND subject_id=?
    `).get(asOfIso, learnerId, subjectId) as {
      totalCount: number; newCount: number; learningCount: number; masteredCount: number; dueCount: number;
    };
    return { ...summary };
  }

  listWordLookups(learnerId: string, {
    workId, signalLevel,
  }: Partial<Pick<WordLookupEvent, "workId" | "signalLevel">> = {}): WordLookupEvent[] {
    return this.#list("word_lookup_signals", learnerId, "updated_at DESC, lookup_id",
      { work_id: workId, signal_level: signalLevel });
  }

  recordWordLookup(input: Omit<WordLookupEvent, "lookupId" | "lookupCount" | "signalLevel" | "createdAt"> & {
    createdAt?: string; explicitStuck?: boolean; revokeStuck?: boolean;
  }): WordLookupEvent {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      const { explicitStuck, revokeStuck, createdAt = new Date().toISOString(), ...details } = input;
      const { learnerId, workId, surfaceText } = details;
      const normalized = surfaceText.trim().toLowerCase();
      if (!normalized) throw new LocalDataError("invalid_data", "Lookup text is empty");
      const previous = this.#get<WordLookupEvent>(`
        SELECT data FROM word_lookup_signals WHERE learner_id=? AND work_id=? AND normalized_surface=?
      `, learnerId, workId, normalized);
      if (revokeStuck && !previous) throw new LocalDataError("not_found", "Lookup not found");
      const lookupCount = (previous?.lookupCount ?? 0) + (revokeStuck ? 0 : 1);
      const stuck = !revokeStuck && (explicitStuck || previous?.signalLevel === "explicit_stuck");
      const conceptId = details.conceptId ?? previous?.conceptId;
      const row: WordLookupEvent = {
        ...previous, ...details, conceptId, lookupCount, lookupId: previous?.lookupId ?? randomUUID(),
        signalLevel: stuck ? "explicit_stuck" : lookupCount >= 2 ? "lookup_weak_signal" : "quick_lookup",
        createdAt: previous?.createdAt ?? createdAt,
      };
      this.database.prepare(`
        INSERT INTO word_lookup_signals (lookup_id, learner_id, work_id, concept_id, surface_text, normalized_surface,
          signal_level, lookup_count, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (learner_id, work_id, normalized_surface) DO UPDATE SET concept_id=excluded.concept_id,
          surface_text=excluded.surface_text, signal_level=excluded.signal_level, lookup_count=excluded.lookup_count,
          updated_at=excluded.updated_at, data=excluded.data
      `).run(row.lookupId, learnerId, workId, conceptId ?? null, surfaceText, normalized, row.signalLevel,
        lookupCount, row.createdAt, createdAt, JSON.stringify(row));
      if (stuck && conceptId && (previous?.signalLevel !== "explicit_stuck" || previous.conceptId !== conceptId)) {
        this.#recordObservation(learnerId, {
          kind: "observation", conceptId, createdAt, skillDimension: "decoding_reading", channel: "external_app_log",
          polarity: "hesitation_or_hint", note: surfaceText, anchor: { assetId: workId, unitOrBookId: workId },
        }, false, true);
      }
      return row;
    });
  }

  buildReviewBatch(learnerId: string, options: Pick<ReviewBatchInput, "asOfIso" | "targetMinutes" | "estimateSeconds"> &
    { conceptIds?: readonly string[]; seriesIds?: readonly string[]; workIds?: ReadonlySet<string> }) {
    return this.#transaction("BEGIN", () => buildReviewBatch({
      ...options, states: this.#list<DimensionalMasteryState>("dimensional_mastery", learnerId, "unit_key, skill_dimension",
        { unit_key: options.conceptIds }),
      exposedWorkIds: this.#list<ExposedWorkRecord>("exposed_work_pool", learnerId, "exposed_at DESC",
        { series_id: options.seriesIds }).map(r => r.workId),
      spotCheckCandidates: this.listWordLookups(learnerId, { signalLevel: "lookup_weak_signal" })
        .flatMap(({ conceptId, workId }) => conceptId && (!options.workIds || options.workIds.has(workId)) ? [{
          conceptId, workId, skillDimension: "decoding_reading", signalLevel: "lookup_weak_signal" as const,
        }] : []),
    }));
  }

  #claimAttempt(learnerId: string, attemptId: string) {
    return !!this.database.prepare(`
      INSERT INTO evidence_idempotency_log (learner_id, attempt_id, applied_at) VALUES (?, ?, ?)
      ON CONFLICT DO NOTHING
    `).run(learnerId, attemptId, new Date().toISOString()).changes;
  }

  recordFlashcardReview(attempt: FlashcardReviewAttempt, config?: FlashcardReviewConfig) {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      const { learnerId, unitKey, skillDimension, attemptId } = attempt;
      if (!this.#claimAttempt(learnerId, attemptId)) return false;
      const result = applyFlashcardReview(this.getDimensionalMastery(learnerId, unitKey, skillDimension), attempt, config);
      this.upsertDimensionalMastery(result.state);
      if (result.misconception) this.recordMisconception({
        ...result.misconception, misconceptionId: misconceptionId(learnerId, unitKey, attemptId),
      });
      return true;
    });
  }

  #updateOverride(learnerId: string, conceptId: string, skillDimension: string,
    update: (state: DimensionalMasteryState | undefined) => DimensionalMasteryState) {
    return this.#transaction("BEGIN IMMEDIATE", () => {
      const current = this.getDimensionalMastery(learnerId, conceptId, skillDimension);
      const state = update(current);
      this.upsertDimensionalMastery(state);
      return state;
    });
  }

  confirmHumanPass(learnerId: string, conceptId: string, skillDimension: string,
    confirmation: Parameters<typeof applyHumanPassOverride>[1]) {
    return this.#updateOverride(learnerId, conceptId, skillDimension, state => applyHumanPassOverride(state ?? {
      learnerId, unitKey: conceptId, skillDimension, status: "unknown", confidence: 0,
      evidenceIds: [], distinctSuccessQuestionIds: [],
      repetition: { stabilityDays: 0, reviewCount: 0, lapseCount: 0 }, updatedAt: confirmation.confirmedAt,
    }, confirmation));
  }

  revokeHumanPass(learnerId: string, conceptId: string, skillDimension: string, revokedAt = new Date().toISOString()) {
    return this.#updateOverride(learnerId, conceptId, skillDimension, state => {
      if (!state) throw new LocalDataError("not_found", "Mastery state not found");
      return revokeHumanPassOverride(state, revokedAt);
    });
  }

  queryCrossMaterialGaps(learnerId: string, options: GapOptions = {}) {
    return materialGaps(this.#list("dimensional_mastery", learnerId, "unit_key, skill_dimension", { unit_key: options.conceptIds }), options);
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
