import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CompanionAlignmentPack, CompanionWrapUpResult } from '@education-software/contracts/companion';

export type CompanionHistoryRecord = Omit<CompanionWrapUpResult, 'candidateEvidenceIds'> &
  Pick<CompanionAlignmentPack, 'inputKind' | 'mode'> & { title: string; cardId?: string; learnerId?: string; subjectId?: string };

export function buildCrossLessonMemoryBrief({ learnerId, subjectId, effectiveApproaches, records }: {
  learnerId: string;
  subjectId: string;
  effectiveApproaches: string[];
  records: Pick<CompanionHistoryRecord, 'learnerId' | 'subjectId' | 'summaryForParent' | 'discussedTopics'>[];
}) {
  const recent = records.filter(row => row.learnerId === learnerId && row.subjectId === subjectId).slice(0, 3);
  return [
    ...effectiveApproaches.slice(0, 5).map(value => '有效教法：' + value),
    ...recent.map(row => '近期课堂：' + [row.summaryForParent, ...row.discussedTopics].join(' · ')),
  ].join('\n');
}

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
  const bySubject = db.prepare(`SELECT summary FROM companion_history
    WHERE summary ->> 'learnerId' = ? AND summary ->> 'subjectId' = ?
    ORDER BY created_at DESC, rowid DESC LIMIT 3`);
  return {
    recentFor(learnerId: string, subjectId: string) {
      return bySubject.all(learnerId, subjectId).map(row => JSON.parse(row.summary as string) as CompanionHistoryRecord);
    },
    save(entry: CompanionHistoryRecord) {
      insert.run(entry.sessionId, new Date().toISOString(), JSON.stringify(entry));
    },
    list() {
      return recent.all().map(row => ({
        ...JSON.parse(row.summary as string) as CompanionHistoryRecord, createdAt: row.created_at as string,
      }));
    },
    close: () => db.close(),
  };
}
