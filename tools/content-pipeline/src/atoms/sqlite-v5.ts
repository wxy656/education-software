// Keep this SQL byte-for-byte aligned with ai-tutor migration 5 for its checksum.
export const knowledgeSchemaV5 = `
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
    `;
