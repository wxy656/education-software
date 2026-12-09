import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import type {
  CanonicalKnowledgeUnit, ContractName, DimensionalMasteryState, MaterialCard, MisconceptionRecord,
  ResourceAsset, WeeklyPlan,
} from "@education-software/contracts";

import { checkContract } from "../contract.js";
import { knowledgeSchemaV5 } from "./sqlite-v5.js";

export interface KnowledgeBundle {
  resourceAssets?: ResourceAsset[];
  knowledgeUnits?: CanonicalKnowledgeUnit[];
  materialCards?: MaterialCard[];
  weeklyPlans?: WeeklyPlan[];
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
}

function ensureKnowledgeSchema(db: DatabaseSync): void {
  if (hasTable(db, "schema_migrations") &&
      db.prepare("SELECT 1 FROM schema_migrations WHERE version = 5").get()) return;

  db.exec(knowledgeSchemaV5);
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY CHECK (version > 0),
      name TEXT NOT NULL UNIQUE,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);
  // A standalone bundle has applied v5. The tutor can apply v1–4 on first open.
  const checksum = createHash("sha256").update(knowledgeSchemaV5).digest("hex");
  db.prepare("INSERT INTO schema_migrations VALUES (5, 'knowledge_ssot', ?, ?)")
    .run(checksum, new Date().toISOString());
}

export function writeKnowledgeBundleToSqlite(dbPath: string, bundle: KnowledgeBundle): void {
  const groups = [
    ["resource_assets", "asset_id", "resourceAsset", bundle.resourceAssets?.map((row) => [row.assetId, row])],
    ["knowledge_units", "unit_key", "canonicalKnowledgeUnit", bundle.knowledgeUnits?.map((row) => [row.unitKey, row])],
    ["material_cards", "card_id", "materialCard", bundle.materialCards?.map((row) => [row.cardId, row])],
    ["weekly_plans", "plan_id", "weeklyPlan", bundle.weeklyPlans?.map((row) => [row.planId, row])],
  ] as const satisfies readonly (readonly [string, string, ContractName, [string, unknown][] | undefined])[];
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    db.exec("BEGIN IMMEDIATE");
    ensureKnowledgeSchema(db);
    for (const [table, idColumn, contract, rows] of groups) {
      if (!rows?.length) continue;
      const upsert = db.prepare(`
        INSERT INTO ${table} (${idColumn}, data) VALUES (?, ?)
        ON CONFLICT (${idColumn}) DO UPDATE SET data = excluded.data
      `);
      for (const [id, row] of rows) {
        checkContract(contract, row, `${table}/${id}`);
        upsert.run(id, JSON.stringify(row));
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}

export interface LearnerSignals {
  learnerId?: string;
  masteryStates: DimensionalMasteryState[];
  misconceptions: MisconceptionRecord[];
}

export function readLearnerSignalsFromSqlite(dbPath: string, learnerId?: string): LearnerSignals {
  const result: LearnerSignals = { learnerId, masteryStates: [], misconceptions: [] };
  if (!existsSync(dbPath)) return result;

  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
  try {
    db.exec("BEGIN");
    const hasMastery = hasTable(db, "dimensional_mastery");
    const hasMisconceptions = hasTable(db, "misconception_memory");
    result.learnerId ??= (hasTable(db, "local_learner")
      ? db.prepare("SELECT learner_id FROM local_learner WHERE singleton = 1").get()?.learner_id as string | undefined
      : undefined);
    result.learnerId ??= [
      ...(hasMastery ? ["SELECT learner_id FROM dimensional_mastery"] : []),
      ...(hasMisconceptions ? ["SELECT learner_id FROM misconception_memory"] : []),
    ].reduce<string | undefined>((first, query) => {
      const id = db.prepare(`${query} ORDER BY learner_id LIMIT 1`).get()?.learner_id as string | undefined;
      return id && (!first || id < first) ? id : first;
    }, undefined);

    if (result.learnerId && hasMastery) {
      result.masteryStates = db.prepare(`
        SELECT data FROM dimensional_mastery WHERE learner_id = ? ORDER BY unit_key, skill_dimension
      `).all(result.learnerId).map(({ data }) => {
        const row = JSON.parse(data as string) as DimensionalMasteryState;
        checkContract("dimensionalMasteryState", row, "dimensional_mastery");
        return row;
      });
    }
    if (result.learnerId && hasMisconceptions) {
      result.misconceptions = db.prepare(`
        SELECT data FROM misconception_memory WHERE learner_id = ?
        ORDER BY julianday(last_occurred_at) DESC, misconception_id
      `).all(result.learnerId).map(({ data }) => {
        const row = JSON.parse(data as string) as MisconceptionRecord;
        checkContract("misconceptionRecord", row, "misconception_memory");
        return row;
      });
    }
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}
