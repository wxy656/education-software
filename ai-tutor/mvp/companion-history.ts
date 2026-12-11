import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CompanionAlignmentPack, CompanionWrapUpResult } from '@education-software/contracts/companion';

type HistoryEntry = Omit<CompanionWrapUpResult, 'candidateEvidenceIds'> &
  Pick<CompanionAlignmentPack, 'inputKind' | 'mode'> & { title: string; cardId?: string };

export function openCompanionHistory(learnerDatabaseFile: string) {
  const directory = path.dirname(learnerDatabaseFile);
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(path.join(directory, 'companion-history.sqlite'));
  db.exec(`CREATE TABLE IF NOT EXISTS companion_history (
    session_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, summary TEXT NOT NULL
  )`);
  const insert = db.prepare(`INSERT INTO companion_history (session_id, created_at, summary)
    VALUES (?, ?, ?) ON CONFLICT(session_id) DO NOTHING`);
  const recent = db.prepare(`SELECT created_at, summary FROM companion_history
    ORDER BY created_at DESC, rowid DESC LIMIT 30`);
  return {
    save(entry: HistoryEntry) {
      insert.run(entry.sessionId, new Date().toISOString(), JSON.stringify(entry));
    },
    list() {
      return recent.all().map(row => ({
        ...JSON.parse(row.summary as string) as HistoryEntry, createdAt: row.created_at as string,
      }));
    },
    close: () => db.close(),
  };
}
