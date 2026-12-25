import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  matchSeriesToReferenceTrack,
  ReferenceTrackRegistry,
  writeReferenceTrackAlignments,
} from '@education-software/knowledge-graph';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const dbPath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(repoRoot, 'runtime-data/english-v6/knowledge-graph.sqlite');

if (!existsSync(dbPath)) {
  console.error(`SQLite database not found: ${dbPath}`);
  process.exit(1);
}

const db = new DatabaseSync(dbPath, { timeout: 5000 });
try {
  writeReferenceTrackAlignments(db, []);

  const locked = new Set();
  for (const row of db.prepare('SELECT series_id, track_domain, data FROM reference_track_alignments').all()) {
    const record = JSON.parse(row.data);
    if (record.manualLocked) locked.add(`${row.series_id}\0${row.track_domain}`);
  }

  const registry = new ReferenceTrackRegistry().discover();
  const seriesList = db.prepare('SELECT data FROM series ORDER BY series_id').all()
    .map(row => JSON.parse(row.data));

  const records = [];
  let skippedLocked = 0;
  for (const series of seriesList) {
    for (const track of registry.listBySubject(series.subjectId)) {
      if (locked.has(`${series.seriesId}\0${track.domain}`)) {
        skippedLocked++;
        continue;
      }
      const match = matchSeriesToReferenceTrack(series, track.kg);
      if (match) records.push(match);
    }
  }

  writeReferenceTrackAlignments(db, records);

  console.log(`Backfilled ${records.length} reference track alignment(s) in ${dbPath}${skippedLocked ? ` (${skippedLocked} manualLocked preserved)` : ''}:`);
  for (const r of records) {
    const extras = [
      r.matchedSpecificLevel ? `level=${r.matchedSpecificLevel}` : null,
      r.bandPosition ? `bandPosition=${r.bandPosition}` : null,
    ].filter(Boolean).join(', ');
    console.log(`  ${r.seriesId} -> ${r.referenceNodeId}${extras ? ` (${extras})` : ''}`);
  }
} finally {
  db.close();
}
