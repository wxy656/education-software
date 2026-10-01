import { randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

import { LocalDataError } from "./errors.js";
import {
  LOCAL_DATA_MIGRATIONS,
  migrationChecksum,
} from "./migrations.js";

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function validateLocalDataDatabase(databasePath: string): void {
  let database: DatabaseSync;
  try {
    database = new DatabaseSync(databasePath, {
      readOnly: true,
      enableForeignKeyConstraints: true,
      timeout: 5_000,
    });
  } catch (error) {
    throw new LocalDataError(
      "integrity_error",
      "Local data backup cannot be opened",
      { cause: error instanceof Error ? error.message : String(error) },
    );
  }

  try {
    const integrity = database.prepare("PRAGMA integrity_check").get();
    if (integrity?.integrity_check !== "ok") {
      throw new LocalDataError(
        "integrity_error",
        "Local data backup failed SQLite integrity validation",
        { result: integrity?.integrity_check },
      );
    }

    const foreignKeyViolation = database
      .prepare("PRAGMA foreign_key_check")
      .get();
    if (foreignKeyViolation) {
      throw new LocalDataError(
        "integrity_error",
        "Local data backup contains foreign key violations",
        { violation: foreignKeyViolation },
      );
    }

    const applied = database
      .prepare(
        `SELECT version, name, checksum
         FROM schema_migrations ORDER BY version`,
      )
      .all();
    if (applied.length === 0 || applied.length > LOCAL_DATA_MIGRATIONS.length) {
      throw new LocalDataError(
        "integrity_error",
        "Local data backup has an unsupported migration set",
      );
    }
    for (const [index, migration] of LOCAL_DATA_MIGRATIONS.slice(0, applied.length).entries()) {
      const row = applied[index];
      if (
        !row ||
        row.version !== migration.version ||
        row.name !== migration.name ||
        row.checksum !== migrationChecksum(migration.sql)
      ) {
        throw new LocalDataError(
          "integrity_error",
          `Local data backup migration ${migration.version} does not match this application`,
        );
      }
    }
  } catch (error) {
    if (error instanceof LocalDataError) throw error;
    throw new LocalDataError(
      "integrity_error",
      "Local data backup schema validation failed",
      { cause: error instanceof Error ? error.message : String(error) },
    );
  } finally {
    database.close();
  }
}

export interface RestoreLocalDataOptions {
  replace?: boolean;
}

export async function restoreLocalDataBackup(
  backupPath: string,
  databasePath: string,
  options: RestoreLocalDataOptions = {},
): Promise<void> {
  const sourcePath = path.resolve(backupPath);
  const targetPath = path.resolve(databasePath);
  if (sourcePath === targetPath) {
    throw new LocalDataError(
      "invalid_data",
      "Backup and restore target paths must differ",
    );
  }
  if (!(await exists(sourcePath))) {
    throw new LocalDataError("not_found", `Backup ${sourcePath} was not found`);
  }
  const targetExists = await exists(targetPath);
  if (targetExists && !options.replace) {
    throw new LocalDataError(
      "conflict",
      "Restore target exists; explicitly allow replacement after closing the application",
    );
  }
  if (
    (await exists(`${targetPath}-wal`)) ||
    (await exists(`${targetPath}-shm`))
  ) {
    throw new LocalDataError(
      "conflict",
      "Restore target appears to be open; close the application before restoring",
    );
  }

  validateLocalDataDatabase(sourcePath);
  await mkdir(path.dirname(targetPath), { recursive: true });
  const stagingPath = `${targetPath}.restore-${randomUUID()}.tmp`;
  const rollbackPath = `${targetPath}.restore-${randomUUID()}.previous`;
  try {
    const source = new DatabaseSync(sourcePath, {
      readOnly: true,
      enableForeignKeyConstraints: true,
      timeout: 5_000,
    });
    try {
      await backup(source, stagingPath);
    } finally {
      source.close();
    }
    validateLocalDataDatabase(stagingPath);
    if (targetExists) await rename(targetPath, rollbackPath);
    try {
      await rename(stagingPath, targetPath);
    } catch (error) {
      if (targetExists && (await exists(rollbackPath))) {
        await rename(rollbackPath, targetPath);
      }
      throw error;
    }
    if (targetExists) await rm(rollbackPath, { force: true });
  } finally {
    await rm(stagingPath, { force: true });
  }
}
