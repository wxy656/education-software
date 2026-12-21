import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import type { AtomTextHit, ConceptAlias, ConceptStats, CrossSubtypeLemmaLink, GraphTaxonomies } from "@education-software/contracts/graph-protocol";

export const REFERENCE_TRACK_SCHEMA = `
CREATE TABLE IF NOT EXISTS reference_track_alignments (
  series_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  track_domain TEXT NOT NULL,
  track_a_standard TEXT NOT NULL,
  track_b_standard TEXT NOT NULL,
  reference_node_id TEXT NOT NULL,
  track TEXT NOT NULL CHECK (track IN ('A', 'B')),
  data TEXT NOT NULL,
  PRIMARY KEY (series_id, track_domain)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_ref_track_domain ON reference_track_alignments(track_domain, subject_id);
`;

export const KNOWLEDGE_GRAPH_SCHEMA = `
CREATE TABLE graph_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE taxonomies (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  label TEXT NOT NULL,
  group_id TEXT,
  parent_id TEXT,
  description TEXT,
  PRIMARY KEY (kind, id)
) STRICT;

CREATE TABLE resource_assets (
  asset_id TEXT PRIMARY KEY,
  collection TEXT NOT NULL,
  media_kind TEXT NOT NULL,
  local_rel_path TEXT NOT NULL,
  sha256 TEXT,
  duration_ms INTEGER,
  data TEXT NOT NULL
) STRICT;

CREATE TABLE series (
  series_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  genre TEXT NOT NULL,
  title TEXT NOT NULL,
  data TEXT NOT NULL
) STRICT;

CREATE TABLE works (
  work_id TEXT PRIMARY KEY,
  series_id TEXT NOT NULL REFERENCES series(series_id),
  work_order INTEGER NOT NULL,
  title TEXT NOT NULL,
  story_universe TEXT,
  media_status TEXT,
  conflict_flag INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
) STRICT;
CREATE INDEX idx_works_series_order ON works(series_id, work_order);

CREATE TABLE work_themes (
  work_id TEXT NOT NULL REFERENCES works(work_id),
  theme_id TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (work_id, theme_id)
) STRICT;
CREATE INDEX idx_work_themes_primary ON work_themes(theme_id, is_primary, work_id);
CREATE INDEX idx_work_themes_theme ON work_themes(theme_id, work_id);

CREATE TABLE lessons (
  lesson_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(work_id),
  series_id TEXT NOT NULL,
  lesson_order INTEGER NOT NULL,
  lesson_role TEXT NOT NULL,
  section_group_id TEXT NOT NULL,
  data TEXT NOT NULL
) STRICT;
CREATE INDEX idx_lessons_series_order ON lessons(series_id, work_id, lesson_order);
CREATE INDEX idx_lessons_section_group ON lessons(section_group_id);

CREATE TABLE exercise_sets (
  set_id TEXT PRIMARY KEY,
  set_kind TEXT NOT NULL,
  series_id TEXT NOT NULL,
  work_id TEXT NOT NULL REFERENCES works(work_id),
  unit_id TEXT NOT NULL,
  section_group_id TEXT,
  data TEXT NOT NULL
) STRICT;
CREATE INDEX idx_exercise_sets_series_kind ON exercise_sets(series_id, set_kind, unit_id);
CREATE INDEX idx_exercise_sets_section ON exercise_sets(section_group_id);

CREATE TABLE learning_atoms (
  atom_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(work_id),
  series_id TEXT NOT NULL,
  atom_order INTEGER NOT NULL,
  atom_type TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('native', 'ai_derived')),
  interaction_form_id TEXT,
  duration_ms INTEGER,
  media_status TEXT,
  conflict_flag INTEGER NOT NULL DEFAULT 0,
  trust_status TEXT NOT NULL,
  data TEXT NOT NULL
) STRICT;
CREATE INDEX idx_learning_atoms_work_order ON learning_atoms(work_id, atom_order);
CREATE INDEX idx_learning_atoms_facets ON learning_atoms(series_id, origin, interaction_form_id);

CREATE TABLE concepts (
  concept_id TEXT PRIMARY KEY,
  language TEXT NOT NULL,
  subtype TEXT NOT NULL,
  prototype TEXT NOT NULL,
  sense TEXT,
  taxonomy_rule_id TEXT,
  taxonomy_group_id TEXT,
  lemma TEXT,
  lexical_feature TEXT,
  display_text TEXT,
  meaning_brief TEXT,
  data TEXT NOT NULL
) STRICT;
CREATE INDEX idx_concepts_subtype_rule ON concepts(subtype, taxonomy_rule_id);
CREATE INDEX idx_concepts_group ON concepts(taxonomy_group_id);
CREATE INDEX idx_concepts_lemma ON concepts(lemma);

CREATE TABLE concept_stats (
  concept_id TEXT PRIMARY KEY REFERENCES concepts(concept_id) ON DELETE CASCADE,
  corpus_work_df INTEGER NOT NULL,
  focus_work_df INTEGER NOT NULL,
  series_count INTEGER NOT NULL,
  per_series_work_count_json TEXT NOT NULL,
  context_count INTEGER NOT NULL,
  corpus_idf REAL NOT NULL,
  focus_idf REAL NOT NULL
) STRICT;

CREATE TABLE cross_subtype_lemma_links (
  lemma TEXT NOT NULL,
  sight_word_concept_id TEXT NOT NULL REFERENCES concepts(concept_id) ON DELETE CASCADE,
  lexeme_concept_id TEXT NOT NULL REFERENCES concepts(concept_id) ON DELETE CASCADE,
  PRIMARY KEY (lemma, sight_word_concept_id, lexeme_concept_id)
) STRICT;

CREATE TABLE atom_text_chunks (
  chunk_id TEXT PRIMARY KEY,
  atom_id TEXT NOT NULL REFERENCES learning_atoms(atom_id),
  work_id TEXT NOT NULL REFERENCES works(work_id),
  series_id TEXT NOT NULL REFERENCES series(series_id),
  locator TEXT NOT NULL,
  start_ms INTEGER,
  end_ms INTEGER,
  pdf_page INTEGER,
  text TEXT NOT NULL,
  intro_flag INTEGER,
  is_intro INTEGER GENERATED ALWAYS AS (coalesce(intro_flag, 0)) STORED
) STRICT;

CREATE VIRTUAL TABLE atom_text_fts USING fts5(text, content='atom_text_chunks', content_rowid='rowid');
CREATE TRIGGER atom_text_insert AFTER INSERT ON atom_text_chunks BEGIN
  INSERT INTO atom_text_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER atom_text_delete AFTER DELETE ON atom_text_chunks BEGIN
  INSERT INTO atom_text_fts(atom_text_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER atom_text_update AFTER UPDATE ON atom_text_chunks BEGIN
  INSERT INTO atom_text_fts(atom_text_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO atom_text_fts(rowid, text) VALUES (new.rowid, new.text);
END;

CREATE TABLE concept_aliases (
  alias_key TEXT PRIMARY KEY,
  canonical_key TEXT NOT NULL REFERENCES concepts(concept_id),
  source_series_id TEXT,
  reason TEXT
) STRICT;
CREATE INDEX idx_concept_aliases_canonical ON concept_aliases(canonical_key);

CREATE TABLE concept_atoms (
  appearance_id INTEGER PRIMARY KEY AUTOINCREMENT,
  concept_id TEXT NOT NULL REFERENCES concepts(concept_id),
  atom_id TEXT NOT NULL REFERENCES learning_atoms(atom_id),
  work_id TEXT NOT NULL,
  series_id TEXT NOT NULL,
  pedagogical_role TEXT NOT NULL,
  clarity REAL NOT NULL,
  evidence_origin TEXT,
  data TEXT NOT NULL
) STRICT;
CREATE INDEX idx_concept_atoms_concept_series_work ON concept_atoms(concept_id, series_id, work_id);
CREATE INDEX idx_concept_atoms_atom ON concept_atoms(atom_id);

CREATE TABLE traps (
  trap_id TEXT PRIMARY KEY,
  data TEXT NOT NULL
) STRICT;

CREATE TABLE trap_concepts (
  trap_id TEXT NOT NULL REFERENCES traps(trap_id),
  concept_id TEXT NOT NULL REFERENCES concepts(concept_id),
  PRIMARY KEY (trap_id, concept_id)
) STRICT;
CREATE INDEX idx_trap_concepts_concept ON trap_concepts(concept_id);

CREATE TABLE graph_edges (
  edge_id INTEGER PRIMARY KEY AUTOINCREMENT,
  edge_type TEXT NOT NULL CHECK (edge_type IN (
    'precedes', 'continues_story', 'requires', 'extends', 'combines_with',
    'confusable_with', 'polysemy_link', 'related_to'
  )),
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  conflict_type TEXT,
  data TEXT NOT NULL
) STRICT;
CREATE INDEX idx_graph_edges_forward ON graph_edges(from_id, edge_type, to_id);
CREATE INDEX idx_graph_edges_reverse ON graph_edges(to_id, edge_type, from_id);

CREATE VIRTUAL TABLE concepts_fts USING fts5(
  concept_id, prototype, display_text, meaning_brief, sense,
  content='concepts', content_rowid='rowid'
);

CREATE TRIGGER concepts_fts_insert AFTER INSERT ON concepts BEGIN
  INSERT INTO concepts_fts(rowid, concept_id, prototype, display_text, meaning_brief, sense)
  VALUES (new.rowid, new.concept_id, new.prototype, new.display_text, new.meaning_brief, new.sense);
END;

CREATE TRIGGER concepts_fts_delete AFTER DELETE ON concepts BEGIN
  INSERT INTO concepts_fts(concepts_fts, rowid, concept_id, prototype, display_text, meaning_brief, sense)
  VALUES ('delete', old.rowid, old.concept_id, old.prototype, old.display_text, old.meaning_brief, old.sense);
END;

CREATE TRIGGER concepts_fts_update AFTER UPDATE ON concepts BEGIN
  INSERT INTO concepts_fts(concepts_fts, rowid, concept_id, prototype, display_text, meaning_brief, sense)
  VALUES ('delete', old.rowid, old.concept_id, old.prototype, old.display_text, old.meaning_brief, old.sense);
  INSERT INTO concepts_fts(rowid, concept_id, prototype, display_text, meaning_brief, sense)
  VALUES (new.rowid, new.concept_id, new.prototype, new.display_text, new.meaning_brief, new.sense);
END;
${REFERENCE_TRACK_SCHEMA}
`;

export function readTaxonomies(db: DatabaseSync): GraphTaxonomies {
  const taxonomies: GraphTaxonomies = {
    themes: [],
    skillDimensions: [],
    strategies: [],
    interactionForms: [],
    phonicsRules: [],
    grammarRules: [],
    pragmaticsFunctions: [],
    listeningSkills: [],
    versions: JSON.parse(db.prepare("SELECT value FROM graph_meta WHERE key = 'taxonomyVersions'").get()!.value as string),
  };
  for (const row of db.prepare("SELECT * FROM taxonomies ORDER BY rowid").all()) {
    taxonomies[row.kind as Exclude<keyof GraphTaxonomies, "versions">].push({
      id: row.id as string,
      label: row.label as string,
      ...(row.group_id !== null && { groupId: row.group_id as string }),
      ...(row.parent_id !== null && { parentId: row.parent_id as string }),
      ...(row.description !== null && { description: row.description as string }),
    });
  }
  return taxonomies;
}

export const statsColumns = `
  concept_id AS conceptId, corpus_work_df AS corpusWorkDf, focus_work_df AS focusWorkDf,
  series_count AS seriesCount, per_series_work_count_json AS perSeriesWorkCount,
  context_count AS contextCount, corpus_idf AS corpusIdf, focus_idf AS focusIdf`;
export const linkColumns = `
  lemma, sight_word_concept_id AS sightWordConceptId, lexeme_concept_id AS lexemeConceptId`;

export function readLinks(statement: StatementSync, ...parameters: string[]): CrossSubtypeLemmaLink[] {
  return statement.all(...parameters).map(row => ({
    lemma: row.lemma as string, sightWordConceptId: row.sightWordConceptId as string,
    lexemeConceptId: row.lexemeConceptId as string,
  }));
}

export function normalizeLemma(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase().replace(/['’]/g, "").replace(/[\s-]+/g, "_");
}

export function readStats(statement: StatementSync, ...parameters: string[]): ConceptStats[] {
  return statement.all(...parameters).map(row => ({
    ...row, perSeriesWorkCount: JSON.parse(row.perSeriesWorkCount as string),
  } as ConceptStats));
}

export function readChunks(statement: StatementSync, ...parameters: SQLInputValue[]): AtomTextHit[] {
  return statement.all(...parameters).map(row => ({
    chunkId: row.chunk_id as string, atomId: row.atom_id as string, workId: row.work_id as string,
    seriesId: row.series_id as string, locator: row.locator as string, text: row.text as string,
    ...(row.start_ms !== null && { startMs: row.start_ms as number }),
    ...(row.end_ms !== null && { endMs: row.end_ms as number }),
    ...(row.pdf_page !== null && { pdfPage: row.pdf_page as number }),
    ...(row.intro_flag !== null && { isIntro: Boolean(row.intro_flag) }),
    ...(row.rank !== undefined && { rank: row.rank as number }),
  }));
}

export function readAliases(
  statement: StatementSync,
  ...parameters: string[]
): ConceptAlias[] {
  return statement.all(...parameters).map(row => ({
    aliasKey: row.alias_key as string,
    canonicalKey: row.canonical_key as string,
    ...(row.source_series_id !== null && { sourceSeriesId: row.source_series_id as string }),
    ...(row.reason !== null && { reason: row.reason as string }),
  }));
}
