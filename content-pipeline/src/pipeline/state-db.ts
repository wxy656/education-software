import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { scanArtifactsUnder, type ArtifactEnvelope, type StageId } from "./artifacts.js";
import type { ResourcePoolId } from "./scheduler.js";

export type ArtifactRecord = Omit<ArtifactEnvelope, "schemaVersion" | "producerVersion" | "manualLock" | "generatedAt" | "data"> & {
  filePath: string;
  status: "ready" | "locked" | "missing" | "stale";
  manualLocked: boolean;
  updatedAt?: string;
};

const statuses = ["completed", "running", "ready", "pending", "blocked", "stale", "failed", "locked", "skipped"] as const;
type TaskStatus = typeof statuses[number];

interface TaskIdentity {
  nodeKey: string;
  seriesKey: string;
  stage: StageId;
  nodeType: string;
  executor: ResourcePoolId;
  workId?: string;
}

export interface TaskNode extends TaskIdentity {
  status: TaskStatus;
  dependsOn: string[];
  produces: string[];
  progressDone?: number;
  progressTotal?: number;
  lastError?: string;
  attemptCount?: number;
  updatedAt?: string;
}

export interface TaskRun extends TaskIdentity {
  runId: string;
  status: TaskStatus;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  error?: string;
  meta?: Record<string, unknown>;
}

const schema = `
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS artifacts (
    artifact_id TEXT PRIMARY KEY, series_key TEXT NOT NULL, stage TEXT NOT NULL, artifact_type TEXT NOT NULL,
    work_id TEXT, producer_node TEXT NOT NULL, file_path TEXT NOT NULL, status TEXT NOT NULL,
    input_digest TEXT NOT NULL, content_digest TEXT NOT NULL, dependencies_json TEXT NOT NULL,
    diagnostics_json TEXT NOT NULL, manual_locked INTEGER NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS task_nodes (
    node_key TEXT PRIMARY KEY, series_key TEXT NOT NULL, stage TEXT NOT NULL, node_type TEXT NOT NULL,
    executor TEXT NOT NULL, work_id TEXT, status TEXT NOT NULL, depends_on_json TEXT NOT NULL,
    produces_json TEXT NOT NULL, progress_done INTEGER NOT NULL, progress_total INTEGER NOT NULL,
    last_error TEXT, attempt_count INTEGER NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS task_runs (
    run_id TEXT PRIMARY KEY, node_key TEXT NOT NULL, series_key TEXT NOT NULL, stage TEXT NOT NULL,
    node_type TEXT NOT NULL, work_id TEXT, executor TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL,
    finished_at TEXT, duration_ms INTEGER, error TEXT, meta_json TEXT NOT NULL
  ) STRICT;
`;

const filterColumns = {
  seriesKey: "series_key", stage: "stage", workId: "work_id", status: "status", artifactType: "artifact_type",
  nodeKey: "node_key", nodeType: "node_type", executor: "executor", artifactId: "artifact_id", runId: "run_id",
};

export class PipelineStateDb {
  private readonly db: DatabaseSync;

  constructor(filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true });
    this.db = new DatabaseSync(filePath);
    this.db.exec(schema);
  }

  private transaction(fn: () => void) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private list<T>(table: string, filter: Partial<Record<keyof typeof filterColumns, string>>) {
    const keys = (Object.keys(filter) as (keyof typeof filterColumns)[]).filter(key => filter[key] !== undefined);
    const where = keys.length ? " WHERE " + keys.map(key => filterColumns[key] + " = ?").join(" AND ") : "";
    const rows = this.db.prepare(`SELECT * FROM ${table}${where}`).all(...keys.map(key => filter[key]!));
    return rows.map(row => {
      const record: Record<string, unknown> = {};
      for (const [column, value] of Object.entries(row)) {
        if (value === null) continue;
        const key = column.replace(/_json$/, "").replace(/_([a-z])/g, (_, c) => c.toUpperCase());
        record[key] = column.endsWith("_json") ? JSON.parse(String(value)) : column === "manual_locked" ? !!value : value;
      }
      return record as T;
    });
  }

  upsertArtifact(record: ArtifactRecord) {
    this.db.prepare("INSERT OR REPLACE INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      record.artifactId, record.seriesKey, record.stage, record.artifactType, record.workId ?? null,
      record.producerNode, record.filePath, record.status, record.inputDigest, record.contentDigest,
      JSON.stringify(record.dependencies), JSON.stringify(record.diagnostics), Number(record.manualLocked),
      record.updatedAt ?? new Date().toISOString(),
    );
  }

  getArtifact(artifactId: string): ArtifactRecord | undefined {
    return this.listArtifacts({ artifactId })[0];
  }

  listArtifacts(filter: Partial<Pick<ArtifactRecord, "artifactId" | "seriesKey" | "stage" | "artifactType" | "workId" | "status">> = {}) {
    return this.list<ArtifactRecord>("artifacts", filter);
  }

  upsertTaskNode(node: TaskNode) {
    this.db.prepare("INSERT OR REPLACE INTO task_nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      node.nodeKey, node.seriesKey, node.stage, node.nodeType, node.executor, node.workId ?? null, node.status,
      JSON.stringify(node.dependsOn), JSON.stringify(node.produces), node.progressDone ?? 0, node.progressTotal ?? 0,
      node.lastError ?? null, node.attemptCount ?? 0, node.updatedAt ?? new Date().toISOString(),
    );
  }

  upsertTaskNodes(nodes: readonly TaskNode[]) {
    this.transaction(() => {
      for (const node of nodes) this.upsertTaskNode(node);
    });
  }

  getTaskNode(nodeKey: string): TaskNode | undefined {
    return this.listTaskNodes({ nodeKey })[0];
  }

  listTaskNodes(filter: Partial<TaskIdentity & { status: TaskStatus }> = {}) {
    return this.list<TaskNode>("task_nodes", filter);
  }

  summarizeByTaskType(seriesKey: string) {
    const counts = statuses.map(status => `sum(status = '${status}') AS ${status}`);
    const rows = this.db.prepare(`
      SELECT stage, node_type AS nodeType, executor, count(*) AS total, ${counts.join(", ")}
      FROM task_nodes WHERE series_key = ? GROUP BY stage, node_type ORDER BY stage, node_type
    `).all(seriesKey) as (Pick<TaskIdentity, "stage" | "nodeType" | "executor"> & Record<TaskStatus | "total", number>)[];
    return rows.map(row => ({ ...row }));
  }

  recordRunStart(run: TaskIdentity & Partial<Pick<TaskRun, "runId" | "startedAt" | "meta" | "status">>) {
    const runId = run.runId ?? crypto.randomUUID();
    this.db.prepare(`INSERT INTO task_runs
      (run_id, node_key, series_key, stage, node_type, work_id, executor, status, started_at, meta_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      runId, run.nodeKey, run.seriesKey, run.stage, run.nodeType, run.workId ?? null, run.executor,
      run.status ?? "running", run.startedAt ?? new Date().toISOString(), JSON.stringify(run.meta ?? {}),
    );
    return runId;
  }

  recordRunFinish(runId: string, status: TaskStatus, error?: string, meta?: TaskRun["meta"]) {
    const now = new Date().toISOString();
    this.db.prepare(`UPDATE task_runs SET status = ?, finished_at = ?,
      duration_ms = round((julianday(?) - julianday(started_at)) * 86400000),
      error = ?, meta_json = coalesce(?, meta_json) WHERE run_id = ?`)
      .run(status, now, now, error ?? null, meta ? JSON.stringify(meta) : null, runId);
  }

  listRuns(filter: Partial<TaskIdentity & Pick<TaskRun, "runId" | "status">> = {}) {
    return this.list<TaskRun>("task_runs", filter);
  }

  rebuildFromDisk(scanDirs: string[]) {
    const artifacts = scanArtifactsUnder(scanDirs);
    this.transaction(() => {
      this.db.exec("DELETE FROM artifacts");
      for (const { filePath, envelope } of artifacts) {
        const manualLocked = envelope.manualLock?.locked ?? false;
        this.upsertArtifact({ ...envelope, filePath, manualLocked, status: manualLocked ? "locked" : "ready",
          updatedAt: envelope.generatedAt });
      }
    });
    return this.db.prepare("SELECT count(*) AS total FROM artifacts").get()!.total as number;
  }

  close() {
    this.db.close();
  }
}
