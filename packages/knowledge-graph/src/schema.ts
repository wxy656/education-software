import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { ConceptAlias, GraphTaxonomies } from "@education-software/contracts/graph-protocol";

export const KNOWLEDGE_GRAPH_SCHEMA = `
CREATE TABLE graph_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE taxonomies (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  label TEXT NOT NULL,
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
  PRIMARY KEY (work_id, theme_id)
) STRICT;
CREATE INDEX idx_work_themes_theme ON work_themes(theme_id, work_id);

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
  grammar_bucket_id TEXT,
  display_text TEXT,
  meaning_brief TEXT,
  data TEXT NOT NULL
) STRICT;
CREATE INDEX idx_concepts_subtype_bucket ON concepts(subtype, grammar_bucket_id);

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
    'precedes', 'continues_story', 'requires', 'combines_with',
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
`;

export function readTaxonomies(db: DatabaseSync): GraphTaxonomies {
  const taxonomies: GraphTaxonomies = {
    themes: [],
    skillDimensions: [],
    strategies: [],
    interactionForms: [],
    grammarPragmaticsBuckets: [],
  };
  for (const row of db.prepare("SELECT kind, id, label FROM taxonomies ORDER BY rowid").all()) {
    taxonomies[row.kind as keyof GraphTaxonomies].push({
      id: row.id as string,
      label: row.label as string,
    });
  }
  return taxonomies;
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
