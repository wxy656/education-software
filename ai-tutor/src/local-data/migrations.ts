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
  {
    version: 5,
    name: "knowledge_ssot",
    sql: `
      CREATE TABLE resource_assets (
        asset_id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        collection TEXT GENERATED ALWAYS AS (json_extract(data, '$.collection')) NOT NULL,
        media_kind TEXT GENERATED ALWAYS AS (json_extract(data, '$.mediaKind')) NOT NULL
          CHECK (media_kind IN ('video', 'audio', 'pdf', 'docx', 'subtitle', 'image', 'other'))
      ) STRICT;
      CREATE INDEX idx_resource_assets_collection ON resource_assets(collection, media_kind);

      CREATE TABLE knowledge_units (
        unit_key TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        subject_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.subjectId')) NOT NULL,
        curriculum_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.curriculumId')),
        unit_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.unitId')),
        tier TEXT GENERATED ALWAYS AS (json_extract(data, '$.tier')) NOT NULL
          CHECK (tier IN ('tier1_productive', 'tier2_receptive', 'tier3_exposure')),
        display_text TEXT GENERATED ALWAYS AS (json_extract(data, '$.displayText')) NOT NULL,
        meaning_brief TEXT GENERATED ALWAYS AS (json_extract(data, '$.meaningBrief')),
        known_traps_json TEXT GENERATED ALWAYS AS (json_extract(data, '$.knownTraps')) NOT NULL
      ) STRICT;
      CREATE INDEX idx_knowledge_units_subject ON knowledge_units(subject_id, tier);
      CREATE INDEX idx_knowledge_units_curriculum ON knowledge_units(curriculum_id, unit_id);

      CREATE VIRTUAL TABLE knowledge_units_fts USING fts5(
        unit_key, display_text, meaning_brief, known_traps_json,
        content='knowledge_units', content_rowid='rowid'
      );
      CREATE TRIGGER knowledge_units_ai AFTER INSERT ON knowledge_units BEGIN
        INSERT INTO knowledge_units_fts(rowid, unit_key, display_text, meaning_brief, known_traps_json)
        VALUES (new.rowid, new.unit_key, new.display_text, new.meaning_brief, new.known_traps_json);
      END;
      CREATE TRIGGER knowledge_units_au AFTER UPDATE ON knowledge_units BEGIN
        INSERT INTO knowledge_units_fts(knowledge_units_fts, rowid, unit_key, display_text, meaning_brief, known_traps_json)
        VALUES ('delete', old.rowid, old.unit_key, old.display_text, old.meaning_brief, old.known_traps_json);
        INSERT INTO knowledge_units_fts(rowid, unit_key, display_text, meaning_brief, known_traps_json)
        VALUES (new.rowid, new.unit_key, new.display_text, new.meaning_brief, new.known_traps_json);
      END;
      CREATE TRIGGER knowledge_units_ad AFTER DELETE ON knowledge_units BEGIN
        INSERT INTO knowledge_units_fts(knowledge_units_fts, rowid, unit_key, display_text, meaning_brief, known_traps_json)
        VALUES ('delete', old.rowid, old.unit_key, old.display_text, old.meaning_brief, old.known_traps_json);
      END;

      CREATE TABLE material_cards (
        card_id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        asset_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.assetId')) NOT NULL
          REFERENCES resource_assets(asset_id),
        track_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.trackId')) NOT NULL
      ) STRICT;
      CREATE INDEX idx_material_cards_asset ON material_cards(asset_id);
      CREATE INDEX idx_material_cards_track ON material_cards(track_id);

      CREATE TABLE weekly_plans (
        plan_id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        curriculum_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.curriculumId')) NOT NULL,
        week_label TEXT GENERATED ALWAYS AS (json_extract(data, '$.weekLabel')) NOT NULL,
        status TEXT GENERATED ALWAYS AS (json_extract(data, '$.status')) NOT NULL
          CHECK (status IN ('draft', 'approved', 'active', 'completed'))
      ) STRICT;
      CREATE INDEX idx_weekly_plans_curriculum ON weekly_plans(curriculum_id, status, week_label DESC);

      CREATE TABLE dimensional_mastery (
        learner_id TEXT NOT NULL,
        unit_key TEXT NOT NULL REFERENCES knowledge_units(unit_key),
        skill_dimension TEXT NOT NULL,
        data TEXT NOT NULL,
        next_review_at TEXT GENERATED ALWAYS AS (json_extract(data, '$.repetition.nextReviewAt')),
        PRIMARY KEY (learner_id, unit_key, skill_dimension)
      ) STRICT;
      CREATE INDEX idx_dimensional_mastery_unit ON dimensional_mastery(unit_key);
      CREATE INDEX idx_dimensional_mastery_due
        ON dimensional_mastery(learner_id, julianday(next_review_at)) WHERE next_review_at IS NOT NULL;

      CREATE TABLE misconception_memory (
        misconception_id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        learner_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.learnerId')) NOT NULL,
        unit_key TEXT GENERATED ALWAYS AS (json_extract(data, '$.unitKey')) NOT NULL
          REFERENCES knowledge_units(unit_key),
        occurrence_count INTEGER GENERATED ALWAYS AS (json_extract(data, '$.occurrenceCount')) NOT NULL
          CHECK (occurrence_count >= 1),
        last_occurred_at TEXT GENERATED ALWAYS AS (json_extract(data, '$.lastOccurredAt')) NOT NULL,
        resolved_at TEXT GENERATED ALWAYS AS (json_extract(data, '$.resolvedAt'))
      ) STRICT;
      CREATE INDEX idx_misconception_memory_unit ON misconception_memory(unit_key, learner_id);
      CREATE INDEX idx_misconception_memory_learner ON misconception_memory(learner_id, julianday(last_occurred_at));

      CREATE TABLE teaching_observations (
        observation_id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        learner_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.learnerId')) NOT NULL,
        unit_key TEXT GENERATED ALWAYS AS (json_extract(data, '$.unitKey')) NOT NULL
          REFERENCES knowledge_units(unit_key),
        session_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.sessionId')),
        skill_dimension TEXT GENERATED ALWAYS AS (json_extract(data, '$.skillDimension')),
        channel TEXT GENERATED ALWAYS AS (json_extract(data, '$.channel')) NOT NULL
          CHECK (channel IN ('companion_voice', 'paper_homework', 'external_app_log')),
        created_at TEXT GENERATED ALWAYS AS (json_extract(data, '$.createdAt')) NOT NULL
      ) STRICT;
      CREATE INDEX idx_teaching_observations_unit ON teaching_observations(unit_key, learner_id);
      CREATE INDEX idx_teaching_observations_learner ON teaching_observations(learner_id, julianday(created_at));
    `,
  },
  {
    version: 6,
    name: "decouple_knowledge_graph_v6",
    sql: `
      CREATE TABLE dimensional_mastery_v6 (
        learner_id TEXT NOT NULL,
        unit_key TEXT NOT NULL,
        skill_dimension TEXT NOT NULL,
        data TEXT NOT NULL,
        next_review_at TEXT GENERATED ALWAYS AS (json_extract(data, '$.repetition.nextReviewAt')),
        PRIMARY KEY (learner_id, unit_key, skill_dimension)
      ) STRICT;
      INSERT INTO dimensional_mastery_v6 (learner_id, unit_key, skill_dimension, data)
        SELECT learner_id, unit_key, skill_dimension, data FROM dimensional_mastery;
      DROP TABLE dimensional_mastery;
      ALTER TABLE dimensional_mastery_v6 RENAME TO dimensional_mastery;
      CREATE INDEX idx_dimensional_mastery_unit ON dimensional_mastery(unit_key);
      CREATE INDEX idx_dimensional_mastery_due
        ON dimensional_mastery(learner_id, julianday(next_review_at)) WHERE next_review_at IS NOT NULL;

      CREATE TABLE misconception_memory_v6 (
        misconception_id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        learner_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.learnerId')) NOT NULL,
        unit_key TEXT GENERATED ALWAYS AS (coalesce(json_extract(data, '$.conceptId'), json_extract(data, '$.unitKey'))) NOT NULL,
        occurrence_count INTEGER GENERATED ALWAYS AS (json_extract(data, '$.occurrenceCount')) NOT NULL
          CHECK (occurrence_count >= 1),
        last_occurred_at TEXT GENERATED ALWAYS AS (json_extract(data, '$.lastOccurredAt')) NOT NULL,
        resolved_at TEXT GENERATED ALWAYS AS (json_extract(data, '$.resolvedAt'))
      ) STRICT;
      INSERT INTO misconception_memory_v6 (misconception_id, data)
        SELECT misconception_id, data FROM misconception_memory;
      DROP TABLE misconception_memory;
      ALTER TABLE misconception_memory_v6 RENAME TO misconception_memory;
      CREATE INDEX idx_misconception_memory_unit ON misconception_memory(unit_key, learner_id);
      CREATE INDEX idx_misconception_memory_learner ON misconception_memory(learner_id, julianday(last_occurred_at));

      CREATE TABLE teaching_observations_v6 (
        observation_id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        learner_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.learnerId')) NOT NULL,
        unit_key TEXT GENERATED ALWAYS AS (coalesce(json_extract(data, '$.conceptId'), json_extract(data, '$.unitKey'))) NOT NULL,
        session_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.sessionId')),
        skill_dimension TEXT GENERATED ALWAYS AS (json_extract(data, '$.skillDimension')),
        channel TEXT GENERATED ALWAYS AS (json_extract(data, '$.channel')) NOT NULL
          CHECK (channel IN ('companion_voice', 'paper_homework', 'external_app_log')),
        created_at TEXT GENERATED ALWAYS AS (json_extract(data, '$.createdAt')) NOT NULL
      ) STRICT;
      INSERT INTO teaching_observations_v6 (observation_id, data)
        SELECT observation_id, data FROM teaching_observations;
      DROP TABLE teaching_observations;
      ALTER TABLE teaching_observations_v6 RENAME TO teaching_observations;
      CREATE INDEX idx_teaching_observations_unit ON teaching_observations(unit_key, learner_id);
      CREATE INDEX idx_teaching_observations_learner ON teaching_observations(learner_id, julianday(created_at));

      DROP TABLE material_cards;
      DROP TRIGGER knowledge_units_ai;
      DROP TRIGGER knowledge_units_au;
      DROP TRIGGER knowledge_units_ad;
      DROP TABLE knowledge_units_fts;
      DROP TABLE knowledge_units;
      DROP TABLE resource_assets;

      CREATE TABLE weekly_plans_v6 (
        learner_id TEXT NOT NULL DEFAULT '',
        plan_id TEXT NOT NULL,
        data TEXT NOT NULL,
        curriculum_id TEXT GENERATED ALWAYS AS (coalesce(json_extract(data, '$.plan.curriculumId'), json_extract(data, '$.curriculumId'))) NOT NULL,
        week_label TEXT GENERATED ALWAYS AS (coalesce(json_extract(data, '$.plan.weekLabel'), json_extract(data, '$.weekLabel'))) NOT NULL,
        status TEXT GENERATED ALWAYS AS (coalesce(json_extract(data, '$.plan.status'), json_extract(data, '$.status'))) NOT NULL
          CHECK (status IN ('draft', 'approved', 'active', 'completed')),
        PRIMARY KEY (learner_id, plan_id)
      ) STRICT;
      INSERT INTO weekly_plans_v6 (plan_id, data) SELECT plan_id, data FROM weekly_plans;
      DROP TABLE weekly_plans;
      ALTER TABLE weekly_plans_v6 RENAME TO weekly_plans;
      CREATE INDEX idx_weekly_plans_curriculum ON weekly_plans(learner_id, curriculum_id, status, week_label DESC);

      CREATE TABLE atom_progress_log (
        learner_id TEXT NOT NULL,
        atom_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('not_started', 'in_progress', 'completed', 'external_completed')),
        work_id TEXT,
        series_id TEXT,
        position_ms INTEGER CHECK (position_ms IS NULL OR position_ms >= 0),
        page TEXT,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (learner_id, atom_id)
      ) STRICT;
      CREATE INDEX idx_atom_progress_series_work ON atom_progress_log(learner_id, series_id, work_id);

      CREATE TABLE exposed_work_pool (
        learner_id TEXT NOT NULL,
        work_id TEXT NOT NULL,
        series_id TEXT,
        source TEXT,
        exposed_at TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (learner_id, work_id)
      ) STRICT;
      CREATE INDEX idx_exposed_work_series ON exposed_work_pool(learner_id, series_id, exposed_at DESC);

      CREATE TABLE series_cursors (
        learner_id TEXT NOT NULL,
        series_id TEXT NOT NULL,
        next_work_id TEXT NOT NULL,
        next_atom_id TEXT,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (learner_id, series_id)
      ) STRICT;

      CREATE TABLE learner_custom_concepts (
        learner_id TEXT NOT NULL,
        concept_id TEXT NOT NULL CHECK (concept_id LIKE 'custom:%'),
        display_text TEXT NOT NULL,
        mapped_canonical_id TEXT,
        created_at TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (learner_id, concept_id)
      ) STRICT;
      CREATE INDEX idx_learner_custom_concepts_mapped
        ON learner_custom_concepts(mapped_canonical_id) WHERE mapped_canonical_id IS NOT NULL;

      CREATE TABLE planning_policies (
        learner_id TEXT NOT NULL,
        policy_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('standing', 'weekly_override')),
        curriculum_id TEXT NOT NULL,
        week_label TEXT,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (learner_id, policy_id)
      ) STRICT;
      CREATE INDEX idx_planning_policies_curriculum ON planning_policies(learner_id, curriculum_id, kind, week_label);
    `,
  },
  {
    version: 7,
    name: "learner_evidence_v7",
    sql: `
      ALTER TABLE misconception_memory ADD COLUMN status TEXT GENERATED ALWAYS AS (
        coalesce(json_extract(data, '$.status'),
          CASE WHEN json_extract(data, '$.resolvedAt') IS NOT NULL THEN 'resolved' ELSE 'active' END)
      ) VIRTUAL;
      CREATE INDEX idx_misconception_memory_status
        ON misconception_memory(learner_id, status, julianday(last_occurred_at));

      CREATE TABLE evidence_idempotency_log (
        learner_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        applied_at TEXT NOT NULL,
        PRIMARY KEY (learner_id, attempt_id)
      ) STRICT;
      INSERT INTO evidence_idempotency_log (learner_id, attempt_id, applied_at)
        SELECT learner_id, evidence.value, max(json_extract(m.data, '$.updatedAt'))
        FROM dimensional_mastery AS m, json_each(m.data, '$.evidenceIds') AS evidence
        GROUP BY learner_id, evidence.value;
    `,
  },
  {
    version: 8,
    name: "stage_interventions_v8",
    sql: `
      CREATE TABLE stage_interventions (
        intervention_id TEXT PRIMARY KEY,
        learner_id TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        concept_id TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'applied', 'dismissed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX idx_stage_interventions_learner_plan
        ON stage_interventions(learner_id, plan_id, status, created_at DESC);

      CREATE TABLE parent_diagnosis_cards (
        card_id TEXT PRIMARY KEY,
        learner_id TEXT NOT NULL,
        concept_id TEXT NOT NULL,
        misconception_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'acknowledged', 'resolved')),
        created_at TEXT NOT NULL,
        data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX idx_parent_diagnosis_cards_learner_status
        ON parent_diagnosis_cards(learner_id, status, created_at DESC);
    `,
  },
  {
    version: 9,
    name: "v22_playlists_grading_lookups_v9",
    sql: `
      CREATE TABLE learner_profiles (
        learner_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'learner',
        enabled_subjects_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL
      ) STRICT;

      CREATE TABLE material_playlists (
        learner_id TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        series_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'available')),
        next_priority_at TEXT,
        last_studied_at TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (learner_id, series_id)
      ) STRICT;
      CREATE INDEX idx_material_playlists_subject ON material_playlists(learner_id, subject_id, status);

      CREATE TABLE worksheet_gradings (
        grading_id TEXT PRIMARY KEY,
        learner_id TEXT NOT NULL,
        worksheet_id TEXT NOT NULL,
        work_id TEXT NOT NULL,
        series_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('completed_ungraded', 'graded_with_errors', 'human_graded_all_correct')),
        graded_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL,
        UNIQUE (learner_id, worksheet_id)
      ) STRICT;
      CREATE INDEX idx_worksheet_gradings_learner_work ON worksheet_gradings(learner_id, work_id, status);

      CREATE TABLE word_lookup_signals (
        lookup_id TEXT PRIMARY KEY,
        learner_id TEXT NOT NULL,
        work_id TEXT NOT NULL,
        concept_id TEXT,
        surface_text TEXT NOT NULL,
        normalized_surface TEXT NOT NULL,
        signal_level TEXT NOT NULL CHECK (signal_level IN ('quick_lookup', 'lookup_weak_signal', 'explicit_stuck')),
        lookup_count INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL,
        UNIQUE (learner_id, work_id, normalized_surface)
      ) STRICT;
      CREATE INDEX idx_word_lookup_signals_level ON word_lookup_signals(learner_id, signal_level, updated_at DESC);

      CREATE TABLE advisor_sessions (
        learner_id TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        base_version TEXT,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (learner_id, subject_id, session_id)
      ) STRICT;
    `,
  },
  {
    version: 10,
    name: "series_quiz_outcomes",
    sql: `
      CREATE TABLE series_quiz_outcomes (
        learner_id TEXT NOT NULL, attempt_id TEXT NOT NULL, series_id TEXT NOT NULL, work_id TEXT NOT NULL,
        submitted_at TEXT NOT NULL, independent INTEGER NOT NULL, correct INTEGER NOT NULL,
        PRIMARY KEY (learner_id, attempt_id)
      ) STRICT;
    `,
  },
  {
    version: 11,
    name: "exercise_sets_v23",
    sql: `
      CREATE TABLE exercise_set_attempts (
        learner_id TEXT NOT NULL, set_id TEXT NOT NULL, set_kind TEXT NOT NULL, series_id TEXT NOT NULL,
        work_id TEXT NOT NULL, section_group_id TEXT, status TEXT NOT NULL, updated_at TEXT NOT NULL,
        completed_at TEXT, data TEXT NOT NULL, PRIMARY KEY (learner_id, set_id)
      ) STRICT;
      CREATE INDEX idx_exercise_set_attempts_series ON exercise_set_attempts(learner_id, series_id, set_kind);
      CREATE INDEX idx_exercise_set_attempts_section ON exercise_set_attempts(learner_id, section_group_id);
    `,
  },
  {
    version: 12,
    name: "memory_deck_v12",
    sql: `
      CREATE TABLE memory_deck_items (
        learner_id TEXT NOT NULL, subject_id TEXT NOT NULL, canonical_key TEXT NOT NULL, headword TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('new', 'learning', 'mastered')),
        next_review_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (learner_id, subject_id, canonical_key)
      ) STRICT;
      CREATE INDEX idx_memory_deck_due ON memory_deck_items(learner_id, subject_id, status, next_review_at);
    `,
  },
  {
    version: 13,
    name: "knowledge_atlas_v13",
    sql: `
      CREATE TABLE atlas_review_marks (
        learner_id TEXT NOT NULL, subject_id TEXT NOT NULL, concept_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('unreviewed', 'needs_work', 'reviewed')),
        mark_source TEXT NOT NULL CHECK (mark_source IN ('manual', 'quick_scan', 'atlas_quiz', 'ai_oral')),
        round_number INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL,
        PRIMARY KEY (learner_id, subject_id, concept_id)
      ) STRICT;
      CREATE INDEX idx_atlas_status ON atlas_review_marks(learner_id, subject_id, status);
      CREATE TABLE atlas_review_rounds (
        learner_id TEXT NOT NULL, subject_id TEXT NOT NULL, scope_key TEXT NOT NULL,
        round_number INTEGER NOT NULL DEFAULT 1, last_reset_at TEXT,
        last_round_lit_count INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
        PRIMARY KEY (learner_id, subject_id, scope_key)
      ) STRICT;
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
