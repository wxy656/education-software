import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

import {
  CONTRACT_SCHEMA_VERSION,
  createEntityId,
  type CoursePackage,
  type LearnerModel,
  type LearningEvent,
  type LearningEvidence,
  type SessionPlan,
  type SessionMemory,
  type TeachingDialogue,
  type MemoryScope,
  type MemorySource,
  type TutorProfile,
} from "@education-software/contracts";
import type { PracticeBackupSnapshot } from "@education-software/contracts/practice";
import {
  DeterministicEvidenceEngine,
  extractPracticeEvidenceFromSnapshot,
  isPracticeBackupSnapshot,
  mergePracticeBackups,
  summarizePracticeSnapshot,
  type PracticeConceptBinding,
} from "@education-software/learner-engine";
import defaultTutorProfile from "../../profiles/tutors/default.v1.json" with { type: "json" };
import {
  type ReviewSuggestion,
  type TutorRuntimeState,
} from "../modules/index.js";
import { LocalDataError } from "./errors.js";
import { replayDialogueAction } from "./dialogue-actions.js";
import { KnowledgeStore } from "./knowledge-store.js";
import { LearnerStateStore } from "./learner-state-store.js";
import {
  applyMigrations,
  type AppliedMigration,
} from "./migrations.js";

export interface CoursePackageIndexEntry {
  courseId: string;
  title: string;
  schemaVersion: string;
  generatedAt: string;
  storedAt: string;
  lessonCount: number;
  conceptCount: number;
}

export interface StoredSession {
  plan: SessionPlan;
  playbackPositionMs: number;
  progressUpdatedAt: string;
  runtimeState?: TutorRuntimeState;
}

export interface SaveSessionInput {
  plan: SessionPlan;
  playbackPositionMs?: number;
  progressUpdatedAt?: string;
  runtimeState?: TutorRuntimeState;
  isPractice?: boolean;
}

export interface PracticeImportOptions {
  coursePackage?: CoursePackage;
  bindings?: readonly PracticeConceptBinding[];
  learnerId?: string;
}

type PracticeSummary = ReturnType<typeof summarizePracticeSnapshot>;

export interface SaveSessionSummaryInput {
  sessionId: string;
  learnerId: string;
  mode: "ai_augmented" | "deterministic_fallback";
  summaryText: string;
  reviewSuggestions: ReviewSuggestion[];
  aiTraceId?: string;
  generatedAt: string;
}

export interface SessionSummaryRecord {
  sessionId: string;
  learnerId: string;
  mode: "ai_augmented" | "deterministic_fallback";
  summaryText: string;
  reviewSuggestions: ReviewSuggestion[];
  aiTraceId?: string;
  generatedAt: string;
}

function parseStoredJson<T>(serialized: unknown): T {
  try {
    return JSON.parse(serialized as string) as T;
  } catch (error) {
    throw new LocalDataError("integrity_error", "Stored JSON is malformed", {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

function ensureParentDirectory(filePath: string): void {
  if (filePath !== ":memory:") {
    mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  }
}

function sqliteMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isSqliteConstraint(error: unknown): boolean {
  return /constraint failed|UNIQUE constraint|FOREIGN KEY constraint/i.test(
    sqliteMessage(error),
  );
}

function referencedEvidenceIds(model: LearnerModel): Set<string> {
  const ids = new Set<string>();
  for (const state of model.conceptStates) {
    for (const evidenceId of state.evidenceIds) ids.add(evidenceId);
    for (const evidenceId of state.lastTransition?.evidenceIds ?? []) {
      ids.add(evidenceId);
    }
  }
  for (const observation of [
    ...model.observedMisconceptions,
    ...model.effectiveTeachingApproaches,
    ...model.interactionPreferences,
  ]) {
    for (const evidenceId of observation.evidenceIds) ids.add(evidenceId);
  }
  return ids;
}

function jsonEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameMemoryScope(left: MemoryScope, right: MemoryScope): boolean {
  return (Object.keys(left) as Array<keyof MemoryScope>).every((key) => left[key] === right[key]);
}

export class LocalDataStore {
  readonly databasePath: string;
  readonly appliedMigrations: readonly AppliedMigration[];
  readonly knowledge: KnowledgeStore;
  readonly learnerState: LearnerStateStore;
  #database: DatabaseSync;

  private constructor(databasePath: string, database: DatabaseSync) {
    this.databasePath = databasePath;
    this.#database = database;
    database.exec("PRAGMA foreign_keys = ON");
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA synchronous = NORMAL");
    this.appliedMigrations = applyMigrations(database);
    this.knowledge = new KnowledgeStore(database);
    this.learnerState = new LearnerStateStore(database);
  }

  static open(databasePath: string): LocalDataStore {
    if (!databasePath) {
      throw new LocalDataError("invalid_data", "Database path is required");
    }
    ensureParentDirectory(databasePath);
    const database = new DatabaseSync(databasePath, {
      enableForeignKeyConstraints: true,
      timeout: 5_000,
    });
    try {
      return new LocalDataStore(databasePath, database);
    } catch (error) {
      database.close();
      throw error;
    }
  }

  get isOpen(): boolean {
    return this.#database.isOpen;
  }

  close(): void {
    if (!this.#database.isOpen) return;
    if (this.databasePath !== ":memory:") {
      this.#database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    this.#database.close();
  }

  async backupTo(destinationPath: string): Promise<number> {
    this.#assertOpen();
    if (!destinationPath || path.resolve(destinationPath) === path.resolve(this.databasePath)) {
      throw new LocalDataError(
        "invalid_data",
        "Backup destination must differ from the database path",
      );
    }
    ensureParentDirectory(destinationPath);
    return backup(this.#database, destinationPath);
  }

  initializeLearner(model: LearnerModel): LearnerModel {
    this.#assertOpen();
    const current = this.readLearner();
    if (current) {
      if (current.learnerId !== model.learnerId) {
        throw new LocalDataError(
          "conflict",
          `Local data already belongs to learner ${current.learnerId}`,
        );
      }
      return current;
    }

    this.#database
      .prepare(
        `INSERT INTO local_learner
          (singleton, learner_id, revision, schema_version, updated_at, snapshot_json)
         VALUES (1, ?, ?, ?, ?, ?)`,
      )
      .run(
        model.learnerId,
        model.revision,
        model.schemaVersion,
        model.updatedAt,
        JSON.stringify(model),
      );
    return structuredClone(model);
  }

  readLearner(): LearnerModel | undefined {
    this.#assertOpen();
    const row = this.#database
      .prepare("SELECT snapshot_json FROM local_learner WHERE singleton = 1")
      .get();
    if (!row) return undefined;
    return parseStoredJson<LearnerModel>(row.snapshot_json);
  }

  getOrCreateLocalLearner(
    learnerId = "learner_44444444-4444-4444-8444-444444444401",
    primaryLanguage = "zh-CN",
  ): LearnerModel {
    return this.#transaction(() => this.readLearner() ?? this.initializeLearner({
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      learnerId,
      revision: 0,
      updatedAt: new Date().toISOString(),
      profile: { primaryLanguage, accessibilityNeeds: [] },
      conceptStates: [],
      observedMisconceptions: [],
      effectiveTeachingApproaches: [],
      interactionPreferences: [],
    }));
  }

  importPracticeSnapshot(snapshot: unknown, options: PracticeImportOptions = {}): PracticeSummary {
    this.#assertOpen();
    if (!isPracticeBackupSnapshot(snapshot)) {
      throw new LocalDataError("invalid_data", "Invalid practice backup snapshot");
    }
    return this.#transaction(() => {
      const { coursePackage, bindings, learnerId } = options;
      const learner = this.getOrCreateLocalLearner(learnerId, coursePackage?.course.profile.primaryLanguage);
      const previous = this.#database.prepare("SELECT snapshot_json FROM practice_imports WHERE learner_id = ?").get(learner.learnerId);
      const local = previous ? parseStoredJson<PracticeBackupSnapshot>(previous.snapshot_json)
        : { schemaVersion: 2 as const, attempts: [], questionStates: [], progress: [], wrongBook: [], settings: [], bankCatalog: [] };
      const merged = mergePracticeBackups(local, snapshot);
      const summary = summarizePracticeSnapshot(merged);
      if (coursePackage) this.#recordPracticeEvidence(merged, learner, coursePackage, bindings);
      this.#database.prepare(
        `INSERT INTO practice_imports (learner_id, snapshot_json, summary_json) VALUES (?, ?, ?)
         ON CONFLICT(learner_id) DO UPDATE SET snapshot_json = excluded.snapshot_json, summary_json = excluded.summary_json`,
      ).run(learner.learnerId, JSON.stringify(merged), JSON.stringify(summary));
      return summary;
    });
  }

  readPracticeSummary(): PracticeSummary {
    this.#assertOpen();
    const row = this.#database.prepare("SELECT summary_json FROM practice_imports").get();
    return row ? parseStoredJson<PracticeSummary>(row.summary_json) : { banks: [] };
  }

  #recordPracticeEvidence(
    snapshot: PracticeBackupSnapshot, learner: LearnerModel, coursePackage: CoursePackage,
    bindings?: readonly PracticeConceptBinding[],
  ): void {
    const courseId = coursePackage.course.courseId;
    const tutorProfile = defaultTutorProfile as TutorProfile;
    const sessions = new Map<string, { lesson: CoursePackage["lessons"][number]; events: LearningEvent[] }>();
    const lessonSessions = new Map<string, string>();
    const previousEvent = this.#database.prepare("SELECT 1 FROM learning_events WHERE event_id = ?");
    const mapped = extractPracticeEvidenceFromSnapshot({
      snapshot, coursePackage, bindings,
      metadata: (attempt, conceptId) => {
        const lesson = coursePackage.lessons.find((item) => item.conceptIds.includes(conceptId)) ?? coursePackage.lessons[0]!;
        let sessionId = lessonSessions.get(lesson.lessonId);
        if (!sessionId) {
          sessionId = createEntityId("session");
          lessonSessions.set(lesson.lessonId, sessionId);
          sessions.set(sessionId, { lesson, events: [] });
        }
        // The source identity survives retries and overlapping backups.
        const hash = createHash("sha256").update(JSON.stringify([learner.learnerId, attempt.attemptId])).digest("hex");
        const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
        return { learnerId: learner.learnerId, sessionId, eventId: `event_${id}`, evidenceId: `evidence_${id}` };
      },
    }).filter(({ evidence }) => !previousEvent.get(evidence.eventIds[0]!));
    if (!mapped.length) return;

    this.saveCoursePackage(coursePackage);
    this.saveTutorProfile(tutorProfile);
    const updatedAt = new Date(Math.max(Date.now(), Date.parse(learner.updatedAt))).toISOString();
    const engine = new DeterministicEvidenceEngine({ now: () => updatedAt });
    const accepted: LearningEvidence[] = [];
    const rejected: LearningEvidence[] = [];
    const sourceEvents: LearningEvent[] = [];
    for (const { attempt, evidence } of mapped.sort((left, right) =>
      Date.parse(left.attempt.submittedAt) - Date.parse(right.attempt.submittedAt) ||
      left.attempt.attemptId.localeCompare(right.attempt.attemptId))) {
      const { lesson, events } = sessions.get(evidence.sessionId)!;
      const event: LearningEvent = {
        schemaVersion: CONTRACT_SCHEMA_VERSION, eventId: evidence.eventIds[0]!,
        sessionId: evidence.sessionId, learnerId: learner.learnerId, lessonId: lesson.lessonId,
        occurredAt: attempt.submittedAt, sequence: events.length, kind: "learner.response", actor: "learner",
        conceptIds: [evidence.conceptId], parentEventIds: [], payload: { ...attempt, source: "practice_backup" },
      };
      events.push(event);
      sourceEvents.push(event);
      const decision = engine.evaluatePractice(evidence, event);
      (decision.decision === "accepted" ? accepted : rejected).push(decision.evidence);
    }

    for (const [sessionId, { lesson, events }] of sessions) {
      if (!events.length) continue;
      const conceptIds = new Set(events.flatMap((event) => event.conceptIds));
      const concepts = coursePackage.concepts.filter((concept) => conceptIds.has(concept.conceptId));
      this.saveSession({ isPractice: true, plan: {
        schemaVersion: CONTRACT_SCHEMA_VERSION, sessionId, courseId, lessonId: lesson.lessonId,
        learnerId: learner.learnerId, tutorProfileId: tutorProfile.tutorProfileId,
        tutorProfileVersion: tutorProfile.profileVersion, generatedAt: updatedAt, status: "completed",
        inputs: { coursePackageSchemaVersion: coursePackage.schemaVersion, learnerRevision: learner.revision, plannerPolicyVersion: "practice-import-v1" },
        learningObjectives: concepts.map((concept) => ({
          conceptId: concept.conceptId, objective: concept.learningObjectives[0]!, priority: "medium",
        })),
        focusMediaSegmentIds: lesson.mediaSegmentIds,
        assessmentPlan: concepts.map((concept) => ({
          assessmentId: concept.conceptId, conceptId: concept.conceptId, purpose: "Imported practice",
          successCriteria: "Recorded correct answer", maximumHints: 0,
        })),
        prerequisiteChecks: [], plannedInterventions: [], adjustments: [],
      } });
      for (const event of events) this.appendLearningEvent(event);
    }
    for (const evidence of rejected) this.saveLearningEvidence(evidence);
    if (accepted.length) {
      const revision = engine.reviseFromEvidence({ learnerModel: learner, acceptedEvidence: accepted, sourceEvents, tutorProfile });
      if (!revision.ok) throw new LocalDataError("invalid_data", revision.error.message);
      this.applyLearnerRevision(learner.revision, revision.value, accepted);
    }
  }

  saveCoursePackage(coursePackage: CoursePackage): void {
    this.#assertOpen();
    const storedAt = new Date().toISOString();

    this.#transaction(() => {
      this.#database
        .prepare(
          `INSERT INTO course_packages
            (course_id, schema_version, title, generated_at, package_json, stored_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(course_id) DO UPDATE SET
             schema_version = excluded.schema_version,
             title = excluded.title,
             generated_at = excluded.generated_at,
             package_json = excluded.package_json,
             stored_at = excluded.stored_at`,
        )
        .run(
          coursePackage.course.courseId,
          coursePackage.schemaVersion,
          coursePackage.course.title,
          coursePackage.generatedAt,
          JSON.stringify(coursePackage),
          storedAt,
        );

      const lessonStatement = this.#database.prepare(
        `INSERT INTO course_lessons (lesson_id, course_id, title, lesson_order)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(lesson_id) DO UPDATE SET
           title = excluded.title,
           lesson_order = excluded.lesson_order
         WHERE course_lessons.course_id = excluded.course_id`,
      );
      for (const lesson of coursePackage.lessons) {
        const result = lessonStatement.run(
          lesson.lessonId,
          coursePackage.course.courseId,
          lesson.title,
          lesson.order,
        );
        if (Number(result.changes) === 0) {
          throw new LocalDataError(
            "conflict",
            `Lesson ${lesson.lessonId} is already indexed under another course`,
          );
        }
      }

      const conceptStatement = this.#database.prepare(
        `INSERT INTO course_concepts (concept_id, course_id, title)
         VALUES (?, ?, ?)
         ON CONFLICT(concept_id) DO UPDATE SET title = excluded.title
         WHERE course_concepts.course_id = excluded.course_id`,
      );
      for (const concept of coursePackage.concepts) {
        const result = conceptStatement.run(
          concept.conceptId,
          coursePackage.course.courseId,
          concept.title,
        );
        if (Number(result.changes) === 0) {
          throw new LocalDataError(
            "conflict",
            `Concept ${concept.conceptId} is already indexed under another course`,
          );
        }
      }

      const currentLessonIds = new Set(
        coursePackage.lessons.map(({ lessonId }) => lessonId),
      );
      const storedLessons = this.#database
        .prepare("SELECT lesson_id FROM course_lessons WHERE course_id = ?")
        .all(coursePackage.course.courseId);
      const deleteLesson = this.#database.prepare(
        "DELETE FROM course_lessons WHERE lesson_id = ? AND course_id = ?",
      );
      for (const row of storedLessons) {
        const lessonId = String(row.lesson_id);
        if (!currentLessonIds.has(lessonId)) {
          deleteLesson.run(lessonId, coursePackage.course.courseId);
        }
      }

      const currentConceptIds = new Set(
        coursePackage.concepts.map(({ conceptId }) => conceptId),
      );
      const storedConcepts = this.#database
        .prepare("SELECT concept_id FROM course_concepts WHERE course_id = ?")
        .all(coursePackage.course.courseId);
      const deleteConcept = this.#database.prepare(
        "DELETE FROM course_concepts WHERE concept_id = ? AND course_id = ?",
      );
      for (const row of storedConcepts) {
        const conceptId = String(row.concept_id);
        if (!currentConceptIds.has(conceptId)) {
          deleteConcept.run(conceptId, coursePackage.course.courseId);
        }
      }
    });
  }

  readCoursePackage(courseId: string): CoursePackage | undefined {
    this.#assertOpen();
    const row = this.#database
      .prepare("SELECT package_json FROM course_packages WHERE course_id = ?")
      .get(courseId);
    if (!row) return undefined;
    return parseStoredJson<CoursePackage>(row.package_json);
  }

  listCoursePackages(): CoursePackageIndexEntry[] {
    this.#assertOpen();
    return this.#database
      .prepare(
        `SELECT
           package.course_id AS courseId,
           package.title,
           package.schema_version AS schemaVersion,
           package.generated_at AS generatedAt,
           package.stored_at AS storedAt,
           COUNT(DISTINCT lesson.lesson_id) AS lessonCount,
           COUNT(DISTINCT concept.concept_id) AS conceptCount
         FROM course_packages AS package
         LEFT JOIN course_lessons AS lesson ON lesson.course_id = package.course_id
         LEFT JOIN course_concepts AS concept ON concept.course_id = package.course_id
         GROUP BY package.course_id
         ORDER BY package.title, package.course_id`,
      )
      .all() as unknown as CoursePackageIndexEntry[];
  }

  saveTutorProfile(profile: TutorProfile): void {
    this.#assertOpen();
    const serialized = JSON.stringify(profile);
    const existing = this.#database
      .prepare(
        `SELECT profile_json FROM tutor_profiles
         WHERE tutor_profile_id = ? AND profile_version = ?`,
      )
      .get(profile.tutorProfileId, profile.profileVersion);
    if (existing) {
      if (existing.profile_json !== serialized) {
        throw new LocalDataError(
          "conflict",
          `Tutor Profile ${profile.tutorProfileId}@${profile.profileVersion} is immutable`,
        );
      }
      return;
    }

    this.#database
      .prepare(
        `INSERT INTO tutor_profiles
          (tutor_profile_id, profile_version, schema_version, title, profile_json, stored_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        profile.tutorProfileId,
        profile.profileVersion,
        profile.schemaVersion,
        profile.title,
        serialized,
        new Date().toISOString(),
      );
  }

  readTutorProfile(
    tutorProfileId: string,
    profileVersion: string,
  ): TutorProfile | undefined {
    this.#assertOpen();
    const row = this.#database
      .prepare(
        `SELECT profile_json FROM tutor_profiles
         WHERE tutor_profile_id = ? AND profile_version = ?`,
      )
      .get(tutorProfileId, profileVersion);
    if (!row) return undefined;
    return parseStoredJson<TutorProfile>(row.profile_json);
  }

  saveSession(input: SaveSessionInput): void {
    this.#assertOpen();
    const position = input.playbackPositionMs ?? 0;
    if (!Number.isInteger(position) || position < 0) {
      throw new LocalDataError(
        "invalid_data",
        "Playback position must be a non-negative integer",
      );
    }
    const storedAt = new Date().toISOString();
    const progressUpdatedAt = input.progressUpdatedAt ?? storedAt;
    this.#assertPlanAdjustmentSources(input.plan);

    try {
      const result = this.#database
        .prepare(
          `INSERT INTO sessions
            (session_id, course_id, lesson_id, learner_id,
             tutor_profile_id, tutor_profile_version, status, plan_json,
             runtime_state_json, playback_position_ms, progress_updated_at, stored_at, is_practice)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             status = excluded.status,
             plan_json = excluded.plan_json,
             runtime_state_json = excluded.runtime_state_json,
             playback_position_ms = excluded.playback_position_ms,
             progress_updated_at = excluded.progress_updated_at,
             stored_at = excluded.stored_at
           WHERE sessions.course_id = excluded.course_id
             AND sessions.lesson_id = excluded.lesson_id
             AND sessions.learner_id = excluded.learner_id
             AND sessions.tutor_profile_id = excluded.tutor_profile_id
             AND sessions.tutor_profile_version = excluded.tutor_profile_version
             AND sessions.is_practice = excluded.is_practice`,
        )
        .run(
          input.plan.sessionId,
          input.plan.courseId,
          input.plan.lessonId,
          input.plan.learnerId,
          input.plan.tutorProfileId,
          input.plan.tutorProfileVersion,
          input.plan.status,
          JSON.stringify(input.plan),
          input.runtimeState ? JSON.stringify(input.runtimeState) : null,
          position,
          progressUpdatedAt,
          storedAt,
          Number(input.isPractice ?? false),
        );
      if (Number(result.changes) === 0) {
        throw new LocalDataError(
          "conflict",
          `Session ${input.plan.sessionId} identity cannot be changed`,
        );
      }
    } catch (error) {
      if (isSqliteConstraint(error)) {
        throw new LocalDataError(
          "conflict",
          "Session references data that has not been stored",
          { cause: sqliteMessage(error) },
        );
      }
      throw error;
    }
  }

  updateSessionProgress(
    sessionId: string,
    runtimeState: TutorRuntimeState,
    playbackPositionMs: number,
    updatedAt = new Date().toISOString(),
  ): void {
    this.#assertOpen();
    if (!Number.isInteger(playbackPositionMs) || playbackPositionMs < 0) {
      throw new LocalDataError(
        "invalid_data",
        "Playback position must be a non-negative integer",
      );
    }
    const result = this.#database
      .prepare(
        `UPDATE sessions
         SET runtime_state_json = ?, playback_position_ms = ?, progress_updated_at = ?
         WHERE session_id = ?`,
      )
      .run(
        JSON.stringify(runtimeState),
        playbackPositionMs,
        updatedAt,
        sessionId,
      );
    if (Number(result.changes) === 0) {
      throw new LocalDataError("not_found", `Session ${sessionId} was not found`);
    }
  }

  readSession(sessionId: string): StoredSession | undefined {
    this.#assertOpen();
    const row = this.#database
      .prepare(
        `SELECT plan_json, runtime_state_json,
                playback_position_ms, progress_updated_at
         FROM sessions WHERE session_id = ?`,
      )
      .get(sessionId);
    if (!row) return undefined;
    const plan = parseStoredJson<SessionPlan>(row.plan_json);
    const runtimeState = row.runtime_state_json === null ? undefined : parseStoredJson<TutorRuntimeState>(row.runtime_state_json);
    const base: StoredSession = {
      plan,
      playbackPositionMs: Number(row.playback_position_ms),
      progressUpdatedAt: String(row.progress_updated_at),
    };
    return runtimeState ? { ...base, runtimeState } : base;
  }

  readLatestActiveSession(
    learnerId: string,
    courseId: string,
    lessonId?: string,
  ): StoredSession | undefined {
    this.#assertOpen();
    if (!learnerId || !courseId) {
      throw new LocalDataError(
        "invalid_data",
        "Learner and course identifiers are required",
      );
    }
    const row = lessonId
      ? this.#database
          .prepare(
            `SELECT session_id FROM sessions
             WHERE learner_id = ? AND course_id = ? AND lesson_id = ?
               AND status = 'active' AND runtime_state_json IS NOT NULL
             ORDER BY progress_updated_at DESC, stored_at DESC, session_id DESC
             LIMIT 1`,
          )
          .get(learnerId, courseId, lessonId)
      : this.#database
          .prepare(
            `SELECT session_id FROM sessions
             WHERE learner_id = ? AND course_id = ?
               AND status = 'active' AND runtime_state_json IS NOT NULL
             ORDER BY progress_updated_at DESC, stored_at DESC, session_id DESC
             LIMIT 1`,
          )
          .get(learnerId, courseId);
    return row ? this.readSession(String(row.session_id)) : undefined;
  }

  readLatestCompletedSession(
    learnerId: string,
    courseId: string,
    lessonId?: string,
  ): StoredSession | undefined {
    this.#assertOpen();
    if (!learnerId || !courseId) {
      throw new LocalDataError(
        "invalid_data",
        "Learner and course identifiers are required",
      );
    }
    const row = lessonId
      ? this.#database
          .prepare(
            `SELECT session_id FROM sessions
             WHERE learner_id = ? AND course_id = ? AND lesson_id = ?
               AND status = 'completed' AND is_practice = 0
             ORDER BY progress_updated_at DESC, stored_at DESC, session_id DESC
             LIMIT 1`,
          )
          .get(learnerId, courseId, lessonId)
      : this.#database
          .prepare(
            `SELECT session_id FROM sessions
             WHERE learner_id = ? AND course_id = ?
               AND status = 'completed' AND is_practice = 0
             ORDER BY progress_updated_at DESC, stored_at DESC, session_id DESC
             LIMIT 1`,
          )
          .get(learnerId, courseId);
    return row ? this.readSession(String(row.session_id)) : undefined;
  }

  appendLearningEvent(event: LearningEvent): void {
    this.#assertOpen();
    try {
      this.#transaction(() => {
        const last = this.#database.prepare(
          "SELECT MAX(sequence) AS sequence FROM learning_events WHERE session_id = ?",
        ).get(event.sessionId);
        if (typeof last?.sequence === "number" && event.sequence <= last.sequence) {
          throw new LocalDataError("conflict", "Learning Events must be appended in sequence order");
        }
        const sessionRow = this.#database
          .prepare(
            `SELECT learner_id, lesson_id, course_id
             FROM sessions WHERE session_id = ?`,
          )
          .get(event.sessionId);
        if (!sessionRow) {
          throw new LocalDataError(
            "not_found",
            `Event session ${event.sessionId} was not found`,
          );
        }
        if (
          sessionRow.learner_id !== event.learnerId ||
          sessionRow.lesson_id !== event.lessonId
        ) {
          throw new LocalDataError(
            "invalid_data",
            `Event ${event.eventId} does not belong to its Session`,
          );
        }
        for (const conceptId of event.conceptIds) {
          const concept = this.#database
            .prepare(
              `SELECT course_id FROM course_concepts WHERE concept_id = ?`,
            )
            .get(conceptId);
          if (!concept || concept.course_id !== sessionRow.course_id) {
            throw new LocalDataError(
              "invalid_data",
              `Event ${event.eventId} references a concept outside its course`,
            );
          }
        }
        for (const parentEventId of new Set([...event.parentEventIds, ...(event.correctsEventId ? [event.correctsEventId] : [])])) {
          const parent = this.#database
            .prepare(
              `SELECT session_id, learner_id FROM learning_events
               WHERE event_id = ?`,
            )
            .get(parentEventId);
          if (!parent) {
            throw new LocalDataError(
              "not_found",
              `Event ${event.eventId} references missing parent ${parentEventId}`,
            );
          }
          if (
            parent.session_id !== event.sessionId ||
            parent.learner_id !== event.learnerId
          ) {
            throw new LocalDataError(
              "invalid_data",
              `Event ${event.eventId} references a parent from another Session`,
            );
          }
        }

        this.#database
          .prepare(
            `INSERT INTO learning_events
              (event_id, session_id, learner_id, lesson_id, sequence,
               kind, occurred_at, event_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            event.eventId,
            event.sessionId,
            event.learnerId,
            event.lessonId,
            event.sequence,
            event.kind,
            event.occurredAt,
            JSON.stringify(event),
          );
        const conceptStatement = this.#database.prepare(
          "INSERT INTO event_concepts (event_id, concept_id) VALUES (?, ?)",
        );
        for (const conceptId of event.conceptIds) {
          conceptStatement.run(event.eventId, conceptId);
        }
        const parentStatement = this.#database.prepare(
          `INSERT INTO event_parent_refs (event_id, parent_event_id)
           VALUES (?, ?)`,
        );
        for (const parentEventId of event.parentEventIds) {
          parentStatement.run(event.eventId, parentEventId);
        }
        if (event.kind === "dialogue.action_accepted") {
          const current = event.dialogueId ? this.readTeachingDialogue(event.sessionId, event.dialogueId) : undefined;
          const next = replayDialogueAction(current, event);
          this.#assertDialogueReferences(next);
          this.#writeDialogueView(next, event.eventId);
        }
        if (event.correctsEventId) {
          const memory = this.readSessionMemory(event.sessionId);
          if (memory?.entries.some(entry => entry.validity === "valid" && entry.coveredEventIds.includes(event.correctsEventId!))) {
            const snapshot = structuredClone(memory);
            snapshot.revision++;
            snapshot.updatedAt = event.occurredAt;
            for (const entry of snapshot.entries) {
              if (entry.validity === "valid" && entry.coveredEventIds.includes(event.correctsEventId)) {
                entry.validity = "stale";
                entry.revision++;
              }
            }
            this.saveSessionMemory(snapshot, memory.revision);
          }
        }
      });
    } catch (error) {
      if (error instanceof LocalDataError) throw error;
      if (isSqliteConstraint(error)) {
        throw new LocalDataError(
          "conflict",
          `Learning Event ${event.eventId} conflicts with stored data`,
          { cause: sqliteMessage(error) },
        );
      }
      throw error;
    }
  }

  listLearningEvents(sessionId: string): LearningEvent[] {
    this.#assertOpen();
    return this.#database
      .prepare(
        `SELECT event_json FROM learning_events
         WHERE session_id = ? ORDER BY sequence`,
      )
      .all(sessionId)
      .map((row) =>
        parseStoredJson<LearningEvent>(row.event_json),
      );
  }

  readTeachingDialogue(sessionId: string, dialogueId: string): TeachingDialogue | undefined {
    this.#assertOpen();
    const row = this.#database.prepare(
      "SELECT dialogue_json FROM teaching_dialogues WHERE session_id = ? AND dialogue_id = ?",
    ).get(sessionId, dialogueId);
    return row ? parseStoredJson<TeachingDialogue>(row.dialogue_json) : undefined;
  }

  listTeachingDialogues(sessionId: string): TeachingDialogue[] {
    this.#assertOpen();
    return this.#database.prepare(
      "SELECT dialogue_json FROM teaching_dialogues WHERE session_id = ? ORDER BY dialogue_id",
    ).all(sessionId).map((row) => parseStoredJson<TeachingDialogue>(row.dialogue_json));
  }

  rebuildTeachingDialogues(sessionId: string): TeachingDialogue[] {
    this.#assertOpen();
    return this.#transaction(() => {
      const views = new Map<string, { dialogue: TeachingDialogue; eventId: string }>();
      for (const event of this.listLearningEvents(sessionId)) {
        if (event.kind !== "dialogue.action_accepted") continue;
        const current = event.dialogueId ? views.get(event.dialogueId)?.dialogue : undefined;
        const dialogue = replayDialogueAction(current, event);
        views.set(dialogue.dialogueId, { dialogue, eventId: event.eventId });
      }
      this.#database.prepare("DELETE FROM teaching_dialogues WHERE session_id = ?").run(sessionId);
      for (const { dialogue, eventId } of views.values()) this.#writeDialogueView(dialogue, eventId);
      return this.listTeachingDialogues(sessionId);
    });
  }

  commitTeachingMemory(input: {
    events: LearningEvent[];
    memory?: { snapshot: SessionMemory; expectedRevision: number | null };
    progress?: { sessionId: string; runtimeState: TutorRuntimeState; positionMs: number; updatedAt: string };
  }): void {
    this.#assertOpen();
    this.#transaction(() => {
      const sessionIds = new Set(input.events.map((event) => event.sessionId));
      if (input.memory) sessionIds.add(input.memory.snapshot.scope.sessionId);
      if (input.progress) sessionIds.add(input.progress.sessionId);
      if (sessionIds.size > 1) throw new LocalDataError("invalid_data", "Teaching commit spans multiple Sessions");
      for (const event of input.events) this.appendLearningEvent(event);
      if (input.memory) this.saveSessionMemory(input.memory.snapshot, input.memory.expectedRevision);
      if (input.progress) this.updateSessionProgress(input.progress.sessionId, input.progress.runtimeState,
        input.progress.positionMs, input.progress.updatedAt);
    });
  }

  readSessionMemory(sessionId: string, revision?: number): SessionMemory | undefined {
    this.#assertOpen();
    const row = revision === undefined
      ? this.#database.prepare(
        "SELECT memory_json FROM session_memory_versions WHERE session_id = ? ORDER BY revision DESC LIMIT 1",
      ).get(sessionId)
      : this.#database.prepare(
        "SELECT memory_json FROM session_memory_versions WHERE session_id = ? AND revision = ?",
      ).get(sessionId, revision);
    return row ? parseStoredJson<SessionMemory>(row.memory_json) : undefined;
  }

  saveSessionMemory(memory: SessionMemory, expectedRevision: number | null): void {
    this.#assertOpen();
    this.#transaction(() => {
      this.#assertMemoryScope(memory.scope);
      const current = this.readSessionMemory(memory.scope.sessionId);
      if (expectedRevision !== (current?.revision ?? null) || memory.revision !== (current ? current.revision + 1 : 0)) {
        throw new LocalDataError("conflict", "Session Memory revision has changed");
      }
      if (current && !sameMemoryScope(current.scope, memory.scope)) {
        throw new LocalDataError("invalid_data", "Session Memory scope cannot change");
      }
      const learner = this.readLearner();
      if (!learner || memory.learnerModelRevision > learner.revision) {
        throw new LocalDataError("invalid_data", "Memory references an unavailable learner revision");
      }
      const ids = new Set<string>();
      const events = new Map(this.listLearningEvents(memory.scope.sessionId).map((event) => [event.eventId, event]));
      const history = this.#database.prepare(
        "SELECT memory_json FROM session_memory_versions WHERE session_id = ? ORDER BY revision DESC",
      ).all(memory.scope.sessionId).map((row) => parseStoredJson<SessionMemory>(row.memory_json));
      for (const entry of memory.entries) {
        if (ids.has(entry.memoryId)) throw new LocalDataError("invalid_data", "Duplicate memory entry");
        ids.add(entry.memoryId);
        if (entry.validity === "valid" && [...events.values()].some(event =>
          event.correctsEventId && entry.coveredEventIds.includes(event.correctsEventId))) {
          throw new LocalDataError("invalid_data", "Valid memory cannot cover corrected events");
        }
        this.#assertMemorySources(memory.scope, entry.sources);
        this.#assertMemoryConcepts(memory.scope, entry.conceptIds);
        if (entry.kind === "tentative_observation" && entry.certainty === "reported") {
          throw new LocalDataError("invalid_data", "Tentative observations must retain uncertainty");
        }
        for (const dialogueId of entry.dialogueIds) {
          this.#requireScopedDialogue(memory.scope, dialogueId);
        }
        for (const eventId of entry.coveredEventIds) {
          if (!events.has(eventId)) throw new LocalDataError("invalid_data", "Memory coverage references an unavailable event");
        }
        for (const source of entry.sources) {
          if (source.kind === "event" && !entry.coveredEventIds.includes(source.eventId)) {
            throw new LocalDataError("invalid_data", "Memory source is outside its recorded coverage");
          }
        }
        const previous = history.flatMap((version) => version.entries).find((item) => item.memoryId === entry.memoryId);
        if (previous && !jsonEqual(previous, entry) && entry.revision !== previous.revision + 1) {
          throw new LocalDataError("conflict", "Memory entry revision must advance exactly once");
        }
        if (!previous && entry.revision !== 0) throw new LocalDataError("invalid_data", "New memory entries start at revision zero");
        if (entry.supersedes && !history.some((version) => version.entries.some((item) =>
          item.memoryId === entry.supersedes!.memoryId && item.revision === entry.supersedes!.revision))) {
          throw new LocalDataError("invalid_data", "Superseded memory version was not found");
        }
      }
      for (const issue of memory.unresolvedIssues) {
        const dialogue = this.#requireScopedDialogue(memory.scope, issue.dialogueId);
        if (!dialogue.pendingIssues.some((item) => item.issueId === issue.issueId && item.status !== "resolved")) {
          throw new LocalDataError("invalid_data", "Unresolved memory issue was not found in its dialogue");
        }
      }
      this.#assertMemorySources(memory.scope, memory.evidenceIds.map((evidenceId) => ({ kind: "evidence", evidenceId })));
      this.#database.prepare(
        "INSERT INTO session_memory_versions (session_id, revision, memory_json) VALUES (?, ?, ?)",
      ).run(memory.scope.sessionId, memory.revision, JSON.stringify(memory));
    });
  }

  #writeDialogueView(dialogue: TeachingDialogue, eventId: string): void {
    const result = this.#database.prepare(`
      INSERT INTO teaching_dialogues (dialogue_id, session_id, revision, action_event_id, dialogue_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(dialogue_id) DO UPDATE SET revision = excluded.revision,
        action_event_id = excluded.action_event_id, dialogue_json = excluded.dialogue_json
      WHERE teaching_dialogues.session_id = excluded.session_id
    `).run(dialogue.dialogueId, dialogue.scope.sessionId, dialogue.revision, eventId, JSON.stringify(dialogue));
    if (Number(result.changes) !== 1) throw new LocalDataError("conflict", "Dialogue belongs to another Session");
  }

  #assertMemoryScope(scope: MemoryScope): void {
    const session = this.readSession(scope.sessionId);
    if (!session) throw new LocalDataError("not_found", "Memory Session was not found");
    const plan = session.plan;
    const course = this.readCoursePackage(scope.courseId);
    const lesson = course?.lessons.find((item) => item.lessonId === scope.lessonId);
    if (plan.learnerId !== scope.learnerId || plan.courseId !== scope.courseId || plan.lessonId !== scope.lessonId ||
      !lesson?.materialIds.includes(scope.videoMaterialId) ||
      !course?.materials.some((item) => item.materialId === scope.videoMaterialId && item.kind === "video")) {
      throw new LocalDataError("invalid_data", "Memory scope does not match its Session and video");
    }
    const existingScope = this.listTeachingDialogues(scope.sessionId)[0]?.scope ?? this.readSessionMemory(scope.sessionId)?.scope;
    if (existingScope && !sameMemoryScope(existingScope, scope)) {
      throw new LocalDataError("invalid_data", "Memory cannot span different videos in one Session");
    }
  }

  #assertMemoryConcepts(scope: MemoryScope, conceptIds: string[]): void {
    const course = this.readCoursePackage(scope.courseId)!;
    if (conceptIds.some((id) => !course.concepts.some((item) => item.conceptId === id))) {
      throw new LocalDataError("invalid_data", "Memory concept is outside its course");
    }
  }

  #requireScopedDialogue(scope: MemoryScope, dialogueId: string): TeachingDialogue {
    const dialogue = this.readTeachingDialogue(scope.sessionId, dialogueId);
    if (!dialogue || !sameMemoryScope(dialogue.scope, scope)) {
      throw new LocalDataError("invalid_data", "Memory dialogue is outside its scope");
    }
    return dialogue;
  }

  #assertMemorySources(scope: MemoryScope, sources: MemorySource[]): void {
    for (const source of sources) {
      if (source.kind === "event") {
        const row = this.#database.prepare(
          "SELECT session_id, sequence FROM learning_events WHERE event_id = ?",
        ).get(source.eventId);
        if (!row || row.session_id !== scope.sessionId || row.sequence !== source.sequence) {
          throw new LocalDataError("invalid_data", "Memory event source is unavailable or outside its Session");
        }
      } else if (source.kind === "evidence") {
        const row = this.#database.prepare(
          "SELECT session_id, learner_id FROM learning_evidence WHERE evidence_id = ?",
        ).get(source.evidenceId);
        if (!row || row.session_id !== scope.sessionId || row.learner_id !== scope.learnerId) {
          throw new LocalDataError("invalid_data", "Memory evidence source is unavailable or outside its Session");
        }
      } else {
        const course = this.readCoursePackage(scope.courseId)!;
        const lesson = course.lessons.find((item) => item.lessonId === scope.lessonId)!;
        const material = course.materials.find((item) => item.materialId === source.materialId);
        if (!material || !lesson.materialIds.includes(source.materialId) ||
          ![material.mediaRef, material.source.ref].includes(source.ref) ||
          ![material.source.revision, material.source.contentHash].includes(source.revision)) {
          throw new LocalDataError("invalid_data", "Memory material source or revision is unavailable");
        }
      }
    }
  }

  #assertDialogueReferences(dialogue: TeachingDialogue): void {
    this.#assertMemoryScope(dialogue.scope);
    this.#assertMemoryConcepts(dialogue.scope, dialogue.conceptIds);
    this.#assertMemorySources(dialogue.scope, [
      ...dialogue.sources, ...dialogue.pendingIssues.flatMap((issue) => issue.sources),
      ...(dialogue.originalQuestion?.assessmentBasis.status === "available" ? dialogue.originalQuestion.assessmentBasis.sources : []),
    ]);
    if (dialogue.relatedDialogueId) this.#requireScopedDialogue(dialogue.scope, dialogue.relatedDialogueId);
    const eventIds = new Set(this.listLearningEvents(dialogue.scope.sessionId).map((event) => event.eventId));
    const referencedIds = [...dialogue.helpProgress.presentationEventIds,
      ...(dialogue.originalQuestion ? [dialogue.originalQuestion.presentedEventId] : [])];
    if (referencedIds.some((eventId) => !eventIds.has(eventId))) {
      throw new LocalDataError("invalid_data", "Dialogue refers to an unavailable presentation event");
    }
    if (new Set(dialogue.pendingIssues.map((issue) => issue.issueId)).size !== dialogue.pendingIssues.length) {
      throw new LocalDataError("invalid_data", "Duplicate dialogue issue");
    }
  }

  saveLearningEvidence(evidence: LearningEvidence): void {
    this.#assertOpen();
    this.#transaction(() => this.#saveEvidence(evidence));
  }

  listLearningEvidence(sessionId: string): LearningEvidence[] {
    this.#assertOpen();
    return this.#database
      .prepare(
        `SELECT evidence_json FROM learning_evidence
         WHERE session_id = ? ORDER BY created_at, evidence_id`,
      )
      .all(sessionId)
      .map((row) =>
        parseStoredJson<LearningEvidence>(row.evidence_json),
      );
  }

  saveSessionSummary(summary: SaveSessionSummaryInput): void {
    this.#assertOpen();
    const existing = this.#database
      .prepare("SELECT session_id FROM session_summaries WHERE session_id = ?")
      .get(summary.sessionId);
    if (existing) {
      throw new LocalDataError(
        "conflict",
        `Session ${summary.sessionId} already has a stored summary`,
      );
    }
    try {
      this.#database
        .prepare(
          `INSERT INTO session_summaries
            (session_id, learner_id, mode, summary_text,
             review_suggestions_json, ai_trace_id, generated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          summary.sessionId,
          summary.learnerId,
          summary.mode,
          summary.summaryText,
          JSON.stringify(summary.reviewSuggestions),
          summary.aiTraceId ?? null,
          summary.generatedAt,
        );
    } catch (error) {
      if (isSqliteConstraint(error)) {
        throw new LocalDataError(
          "conflict",
          "Session summary references data that has not been stored",
          { cause: sqliteMessage(error) },
        );
      }
      throw error;
    }
  }

  readSessionSummary(sessionId: string): SessionSummaryRecord | undefined {
    this.#assertOpen();
    const row = this.#database
      .prepare(
        `SELECT session_id, learner_id, mode, summary_text,
                review_suggestions_json, ai_trace_id, generated_at
         FROM session_summaries WHERE session_id = ?`,
      )
      .get(sessionId);
    if (!row) return undefined;
    const suggestions = parseStoredJson<ReviewSuggestion[]>(row.review_suggestions_json);
    const record: SessionSummaryRecord = {
      sessionId: String(row.session_id),
      learnerId: String(row.learner_id),
      mode: String(row.mode) as SessionSummaryRecord["mode"],
      summaryText: String(row.summary_text),
      reviewSuggestions: suggestions,
      generatedAt: String(row.generated_at),
    };
    const traceId = row.ai_trace_id;
    if (typeof traceId === "string" && traceId.length > 0) {
      record.aiTraceId = traceId;
    }
    return record;
  }

  applyLearnerRevision(
    expectedRevision: number,
    nextSnapshot: LearnerModel,
    acceptedEvidence: LearningEvidence[],
  ): LearnerModel {
    this.#assertOpen();
    if (
      !Number.isInteger(expectedRevision) ||
      expectedRevision < 0 ||
      nextSnapshot.revision !== expectedRevision + 1
    ) {
      throw new LocalDataError(
        "invalid_data",
        "Learner revision must advance exactly once",
      );
    }
    for (const evidence of acceptedEvidence) {
      if (evidence.status !== "accepted" || !evidence.resolution) {
        throw new LocalDataError(
          "invalid_data",
          `Evidence ${evidence.evidenceId} has not been accepted deterministically or by a human`,
        );
      }
      if (evidence.learnerId !== nextSnapshot.learnerId) {
        throw new LocalDataError(
          "invalid_data",
          `Evidence ${evidence.evidenceId} belongs to another learner`,
        );
      }
    }

    return this.#transaction(() => {
      const current = this.readLearner();
      if (!current) {
        throw new LocalDataError("not_found", "Local learner was not initialized");
      }
      if (
        current.learnerId !== nextSnapshot.learnerId ||
        current.revision !== expectedRevision
      ) {
        throw new LocalDataError(
          "conflict",
          `Expected learner revision ${expectedRevision}, found ${current.revision}`,
        );
      }

      this.#assertTraceableRevision(
        current,
        nextSnapshot,
        new Set(acceptedEvidence.map(({ evidenceId }) => evidenceId)),
      );

      for (const evidence of acceptedEvidence) this.#saveEvidence(evidence);

      for (const evidenceId of referencedEvidenceIds(nextSnapshot)) {
        const row = this.#database
          .prepare(
            `SELECT status, learner_id FROM learning_evidence
             WHERE evidence_id = ?`,
          )
          .get(evidenceId);
        if (
          !row ||
          row.status !== "accepted" ||
          row.learner_id !== nextSnapshot.learnerId
        ) {
          throw new LocalDataError(
            "invalid_data",
            `Learner Model references unavailable accepted evidence ${evidenceId}`,
          );
        }
      }

      const result = this.#database
        .prepare(
          `UPDATE local_learner
           SET revision = ?, schema_version = ?, updated_at = ?, snapshot_json = ?
           WHERE singleton = 1 AND learner_id = ? AND revision = ?`,
        )
        .run(
          nextSnapshot.revision,
          nextSnapshot.schemaVersion,
          nextSnapshot.updatedAt,
          JSON.stringify(nextSnapshot),
          nextSnapshot.learnerId,
          expectedRevision,
        );
      if (Number(result.changes) !== 1) {
        throw new LocalDataError(
          "conflict",
          "Learner Model changed during revision application",
        );
      }
      return structuredClone(nextSnapshot);
    });
  }

  #saveEvidence(evidence: LearningEvidence): void {
    const sessionRow = this.#database
      .prepare(
        "SELECT learner_id FROM sessions WHERE session_id = ?",
      )
      .get(evidence.sessionId);
    if (!sessionRow) {
      throw new LocalDataError(
        "not_found",
        `Evidence session ${evidence.sessionId} was not found`,
      );
    }
    if (sessionRow.learner_id !== evidence.learnerId) {
      throw new LocalDataError(
        "invalid_data",
        `Evidence ${evidence.evidenceId} belongs to another learner`,
      );
    }

    for (const eventId of evidence.eventIds) {
      const eventRow = this.#database
        .prepare(
          "SELECT event_json FROM learning_events WHERE event_id = ?",
        )
        .get(eventId);
      if (!eventRow) {
        throw new LocalDataError(
          "not_found",
          `Evidence ${evidence.evidenceId} references missing event ${eventId}`,
        );
      }
      const event = parseStoredJson<LearningEvent>(eventRow.event_json);
      if (
        event.sessionId !== evidence.sessionId ||
        event.learnerId !== evidence.learnerId ||
        !event.conceptIds.includes(evidence.conceptId)
      ) {
        throw new LocalDataError(
          "invalid_data",
          `Event ${eventId} cannot support evidence ${evidence.evidenceId}`,
        );
      }
    }

    const existingRow = this.#database
      .prepare(
        "SELECT evidence_json FROM learning_evidence WHERE evidence_id = ?",
      )
      .get(evidence.evidenceId);
    if (existingRow) {
      const existing = parseStoredJson<LearningEvidence>(existingRow.evidence_json);
      if (existing.status !== "candidate" && !jsonEqual(existing, evidence)) {
        throw new LocalDataError(
          "conflict",
          `Resolved evidence ${evidence.evidenceId} is immutable`,
        );
      }
      const existingContent = { ...existing, status: undefined, resolution: undefined };
      const nextContent = { ...evidence, status: undefined, resolution: undefined };
      if (!jsonEqual(existingContent, nextContent)) {
        throw new LocalDataError(
          "conflict",
          `Evidence ${evidence.evidenceId} content is immutable`,
        );
      }
      if (existing.status !== "candidate" && existing.status !== evidence.status) {
        throw new LocalDataError(
          "conflict",
          `Resolved evidence ${evidence.evidenceId} cannot change status`,
        );
      }
    }

    try {
      const result = this.#database
        .prepare(
          `INSERT INTO learning_evidence
            (evidence_id, session_id, learner_id, concept_id,
             status, created_at, evidence_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(evidence_id) DO UPDATE SET
             status = excluded.status,
             evidence_json = excluded.evidence_json
           WHERE learning_evidence.session_id = excluded.session_id
             AND learning_evidence.learner_id = excluded.learner_id
             AND learning_evidence.concept_id = excluded.concept_id
             AND learning_evidence.created_at = excluded.created_at`,
        )
        .run(
          evidence.evidenceId,
          evidence.sessionId,
          evidence.learnerId,
          evidence.conceptId,
          evidence.status,
          evidence.createdAt,
          JSON.stringify(evidence),
        );
      if (Number(result.changes) === 0) {
        throw new LocalDataError(
          "conflict",
          `Evidence ${evidence.evidenceId} identity cannot be changed`,
        );
      }
      this.#database
        .prepare("DELETE FROM evidence_event_refs WHERE evidence_id = ?")
        .run(evidence.evidenceId);
      const referenceStatement = this.#database.prepare(
        `INSERT INTO evidence_event_refs (evidence_id, event_id)
         VALUES (?, ?)`,
      );
      for (const eventId of evidence.eventIds) {
        referenceStatement.run(evidence.evidenceId, eventId);
      }
    } catch (error) {
      if (isSqliteConstraint(error)) {
        throw new LocalDataError(
          "conflict",
          `Evidence ${evidence.evidenceId} conflicts with stored data`,
          { cause: sqliteMessage(error) },
        );
      }
      throw error;
    }
  }

  #transaction<T>(action: () => T): T {
    const nested = this.#database.isTransaction;
    if (!nested) this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      if (!nested) this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      if (!nested && this.#database.isTransaction) {
        this.#database.exec("ROLLBACK");
      }
      throw error;
    }
  }

  #assertTraceableRevision(
    current: LearnerModel,
    next: LearnerModel,
    acceptedEvidenceIds: ReadonlySet<string>,
  ): void {
    if (!jsonEqual(current.profile, next.profile)) {
      throw new LocalDataError(
        "invalid_data",
        "Learner profile changes require a separate explicit operation",
      );
    }
    if (Date.parse(next.updatedAt) < Date.parse(current.updatedAt)) {
      throw new LocalDataError(
        "invalid_data",
        "Learner Model updatedAt cannot move backwards",
      );
    }

    const previousStates = new Map(
      current.conceptStates.map((state) => [state.conceptId, state]),
    );
    const nextStates = new Map(
      next.conceptStates.map((state) => [state.conceptId, state]),
    );
    for (const conceptId of previousStates.keys()) {
      if (!nextStates.has(conceptId)) {
        throw new LocalDataError(
          "invalid_data",
          `Learner revision cannot remove concept state ${conceptId}`,
        );
      }
    }

    for (const state of next.conceptStates) {
      const previous = previousStates.get(state.conceptId);
      if (previous && jsonEqual(previous, state)) continue;
      const previousEvidenceIds = new Set(previous?.evidenceIds ?? []);
      if (
        [...previousEvidenceIds].some(
          (evidenceId) => !state.evidenceIds.includes(evidenceId),
        )
      ) {
        throw new LocalDataError(
          "invalid_data",
          `Learner revision cannot remove evidence history for ${state.conceptId}`,
        );
      }
      const newEvidenceIds = state.evidenceIds.filter(
        (evidenceId) => !previousEvidenceIds.has(evidenceId),
      );
      if (
        newEvidenceIds.length === 0 ||
        !newEvidenceIds.some((evidenceId) => acceptedEvidenceIds.has(evidenceId))
      ) {
        throw new LocalDataError(
          "invalid_data",
          `Concept state ${state.conceptId} changed without newly accepted evidence`,
        );
      }
      if (previous && previous.status !== state.status) {
        const transition = state.lastTransition;
        if (
          !transition ||
          transition.from !== previous.status ||
          transition.to !== state.status ||
          !transition.evidenceIds.some((evidenceId) =>
            newEvidenceIds.includes(evidenceId),
          )
        ) {
          throw new LocalDataError(
            "invalid_data",
            `Concept state ${state.conceptId} has no traceable status transition`,
          );
        }
      }
    }
  }

  #assertPlanAdjustmentSources(plan: SessionPlan): void {
    for (const adjustment of plan.adjustments) {
      for (const eventId of adjustment.reasonEventIds) {
        const event = this.#database
          .prepare(
            "SELECT session_id FROM learning_events WHERE event_id = ?",
          )
          .get(eventId);
        if (!event || event.session_id !== plan.sessionId) {
          throw new LocalDataError(
            "invalid_data",
            `Session Plan adjustment references unavailable event ${eventId}`,
          );
        }
      }
    }
  }

  #assertOpen(): void {
    if (!this.#database.isOpen) {
      throw new LocalDataError("database_closed", "Local database is closed");
    }
  }
}
