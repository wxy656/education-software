import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export interface AppliedMigration {
  version: number;
  name: string;
  checksum: string;
  appliedAt: string;
}

export const LOCAL_DATA_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "initial_local_data",
    sql: `
      CREATE TABLE local_learner (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        learner_id TEXT NOT NULL UNIQUE,
        revision INTEGER NOT NULL CHECK (revision >= 0),
        schema_version TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        snapshot_json TEXT NOT NULL
      ) STRICT;

      CREATE TABLE course_packages (
        course_id TEXT PRIMARY KEY,
        schema_version TEXT NOT NULL,
        title TEXT NOT NULL,
        generated_at TEXT NOT NULL,
        package_json TEXT NOT NULL,
        stored_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE course_lessons (
        lesson_id TEXT PRIMARY KEY,
        course_id TEXT NOT NULL,
        title TEXT NOT NULL,
        lesson_order INTEGER NOT NULL CHECK (lesson_order >= 0),
        UNIQUE (lesson_id, course_id),
        FOREIGN KEY (course_id) REFERENCES course_packages(course_id)
          ON UPDATE CASCADE ON DELETE RESTRICT
      ) STRICT;

      CREATE TABLE course_concepts (
        concept_id TEXT PRIMARY KEY,
        course_id TEXT NOT NULL,
        title TEXT NOT NULL,
        FOREIGN KEY (course_id) REFERENCES course_packages(course_id)
          ON UPDATE CASCADE ON DELETE RESTRICT
      ) STRICT;

      CREATE TABLE tutor_profiles (
        tutor_profile_id TEXT NOT NULL,
        profile_version TEXT NOT NULL,
        schema_version TEXT NOT NULL,
        title TEXT NOT NULL,
        profile_json TEXT NOT NULL,
        stored_at TEXT NOT NULL,
        PRIMARY KEY (tutor_profile_id, profile_version)
      ) STRICT;

      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        course_id TEXT NOT NULL,
        lesson_id TEXT NOT NULL,
        learner_id TEXT NOT NULL,
        tutor_profile_id TEXT NOT NULL,
        tutor_profile_version TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('planned', 'active', 'completed')),
        plan_json TEXT NOT NULL,
        runtime_state_json TEXT,
        playback_position_ms INTEGER NOT NULL DEFAULT 0
          CHECK (playback_position_ms >= 0),
        progress_updated_at TEXT NOT NULL,
        stored_at TEXT NOT NULL,
        FOREIGN KEY (lesson_id, course_id)
          REFERENCES course_lessons(lesson_id, course_id)
          ON UPDATE CASCADE ON DELETE RESTRICT,
        FOREIGN KEY (learner_id) REFERENCES local_learner(learner_id)
          ON UPDATE CASCADE ON DELETE RESTRICT,
        FOREIGN KEY (tutor_profile_id, tutor_profile_version)
          REFERENCES tutor_profiles(tutor_profile_id, profile_version)
          ON UPDATE CASCADE ON DELETE RESTRICT
      ) STRICT;

      CREATE TABLE learning_events (
        event_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        learner_id TEXT NOT NULL,
        lesson_id TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence >= 0),
        kind TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        event_json TEXT NOT NULL,
        UNIQUE (session_id, sequence),
        FOREIGN KEY (session_id) REFERENCES sessions(session_id)
          ON UPDATE CASCADE ON DELETE RESTRICT,
        FOREIGN KEY (learner_id) REFERENCES local_learner(learner_id)
          ON UPDATE CASCADE ON DELETE RESTRICT,
        FOREIGN KEY (lesson_id) REFERENCES course_lessons(lesson_id)
          ON UPDATE CASCADE ON DELETE RESTRICT
      ) STRICT;

      CREATE TABLE event_concepts (
        event_id TEXT NOT NULL,
        concept_id TEXT NOT NULL,
        PRIMARY KEY (event_id, concept_id),
        FOREIGN KEY (event_id) REFERENCES learning_events(event_id)
          ON UPDATE CASCADE ON DELETE CASCADE,
        FOREIGN KEY (concept_id) REFERENCES course_concepts(concept_id)
          ON UPDATE CASCADE ON DELETE RESTRICT
      ) STRICT;

      CREATE TABLE event_parent_refs (
        event_id TEXT NOT NULL,
        parent_event_id TEXT NOT NULL,
        PRIMARY KEY (event_id, parent_event_id),
        FOREIGN KEY (event_id) REFERENCES learning_events(event_id)
          ON UPDATE CASCADE ON DELETE CASCADE,
        FOREIGN KEY (parent_event_id) REFERENCES learning_events(event_id)
          ON UPDATE CASCADE ON DELETE RESTRICT
      ) STRICT;

      CREATE TABLE learning_evidence (
        evidence_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        learner_id TEXT NOT NULL,
        concept_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('candidate', 'accepted', 'rejected')),
        created_at TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(session_id)
          ON UPDATE CASCADE ON DELETE RESTRICT,
        FOREIGN KEY (learner_id) REFERENCES local_learner(learner_id)
          ON UPDATE CASCADE ON DELETE RESTRICT,
        FOREIGN KEY (concept_id) REFERENCES course_concepts(concept_id)
          ON UPDATE CASCADE ON DELETE RESTRICT
      ) STRICT;

      CREATE TABLE evidence_event_refs (
        evidence_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        PRIMARY KEY (evidence_id, event_id),
        FOREIGN KEY (evidence_id) REFERENCES learning_evidence(evidence_id)
          ON UPDATE CASCADE ON DELETE CASCADE,
        FOREIGN KEY (event_id) REFERENCES learning_events(event_id)
          ON UPDATE CASCADE ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX idx_course_lessons_course
        ON course_lessons(course_id, lesson_order);
      CREATE INDEX idx_course_concepts_course
        ON course_concepts(course_id);
      CREATE INDEX idx_sessions_learner_status
        ON sessions(learner_id, status);
      CREATE INDEX idx_events_session_sequence
        ON learning_events(session_id, sequence);
      CREATE INDEX idx_evidence_session_concept
        ON learning_evidence(session_id, concept_id);
    `,
  },
  {
    version: 2,
    name: "session_summaries",
    sql: `
      CREATE TABLE session_summaries (
        session_id TEXT PRIMARY KEY,
        learner_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('ai_augmented', 'deterministic_fallback')),
        summary_text TEXT NOT NULL,
        review_suggestions_json TEXT NOT NULL,
        ai_trace_id TEXT,
        generated_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(session_id)
          ON UPDATE CASCADE ON DELETE RESTRICT,
        FOREIGN KEY (learner_id) REFERENCES local_learner(learner_id)
          ON UPDATE CASCADE ON DELETE RESTRICT
      ) STRICT;
    `,
  },
  {
    version: 3,
    name: "teaching_memory",
    sql: `
      CREATE TABLE teaching_dialogues (
        dialogue_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        revision INTEGER NOT NULL CHECK (revision >= 0),
        action_event_id TEXT NOT NULL UNIQUE REFERENCES learning_events(event_id),
        dialogue_json TEXT NOT NULL
      ) STRICT;
      CREATE INDEX idx_dialogues_session ON teaching_dialogues(session_id);

      CREATE TABLE session_memory_versions (
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        revision INTEGER NOT NULL CHECK (revision >= 0),
        memory_json TEXT NOT NULL,
        PRIMARY KEY (session_id, revision)
      ) STRICT;
    `,
  },
  {
    version: 4,
    name: "practice_imports",
    sql: `
      CREATE TABLE practice_imports (
        learner_id TEXT PRIMARY KEY REFERENCES local_learner(learner_id) ON UPDATE CASCADE,
        snapshot_json TEXT NOT NULL,
        summary_json TEXT NOT NULL
      ) STRICT;

      ALTER TABLE sessions ADD COLUMN is_practice INTEGER NOT NULL DEFAULT 0 CHECK (is_practice IN (0, 1));
    `,
  },
];

export function migrationChecksum(sql: string): string {
  return createHash("sha256").update(sql).digest("hex");
}

function inTransaction<T>(database: DatabaseSync, action: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  }
}

export function applyMigrations(
  database: DatabaseSync,
  migrations: readonly Migration[] = LOCAL_DATA_MIGRATIONS,
): AppliedMigration[] {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY CHECK (version > 0),
      name TEXT NOT NULL UNIQUE,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);

  const ordered = [...migrations].sort((left, right) => left.version - right.version);
  const versions = new Set<number>();
  for (const migration of ordered) {
    if (!Number.isInteger(migration.version) || migration.version <= 0) {
      throw new Error(`Invalid migration version: ${migration.version}`);
    }
    if (versions.has(migration.version)) {
      throw new Error(`Duplicate migration version: ${migration.version}`);
    }
    versions.add(migration.version);

    const expectedChecksum = migrationChecksum(migration.sql);
    const existing = database
      .prepare(
        "SELECT name, checksum FROM schema_migrations WHERE version = ?",
      )
      .get(migration.version);

    if (existing) {
      if (
        existing.name !== migration.name ||
        existing.checksum !== expectedChecksum
      ) {
        throw new Error(
          `Migration ${migration.version} no longer matches its applied definition`,
        );
      }
      continue;
    }

    const appliedAt = new Date().toISOString();
    inTransaction(database, () => {
      database.exec(migration.sql);
      database
        .prepare(
          `INSERT INTO schema_migrations (version, name, checksum, applied_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(migration.version, migration.name, expectedChecksum, appliedAt);
    });
  }

  const applied = database
    .prepare(
      `SELECT version, name, checksum, applied_at AS appliedAt
       FROM schema_migrations ORDER BY version`,
    )
    .all() as unknown as AppliedMigration[];
  const knownVersions = new Set(ordered.map(({ version }) => version));
  const unknown = applied.find(({ version }) => !knownVersions.has(version));
  if (unknown) {
    throw new Error(
      `Database contains unsupported migration ${unknown.version} (${unknown.name})`,
    );
  }
  return applied;
}
