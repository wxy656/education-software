import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { normalizeEnglishLemma } from '../../mvp/memory-deck-service.js';
import { applyMigrations, LearnerStateStore, LOCAL_DATA_MIGRATIONS } from '../../src/local-data/index.js';

test('English inflections preserve invariant words and phrases', () => {
  for (const word of 'glasses sunglasses clothes shorts pants jeans scissors news people police series species bus class grass dress miss pass boss cross chess kiss less mess yes this his its us as is was has'.split(' '))
    assert.equal(normalizeEnglishLemma(word), word);
  for (const [form, lemma] of Object.entries({ children: 'child', went: 'go', running: 'run', studied: 'study',
    playing: 'play', riding: 'ride', boxes: 'box', ' LOOKED  UP ': 'looked up' }))
    assert.equal(normalizeEnglishLemma(form), lemma);
});

test('v12 deck merges forms, schedules reviews, graduates across days and resumes', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  applyMigrations(db, LOCAL_DATA_MIGRATIONS.filter(m => m.version <= 11));
  assert.equal(applyMigrations(db).find(m => m.version === 12)?.name, 'memory_deck_v12');
  const state = new LearnerStateStore(db);
  const key = ['a', 'english', 'look'] as const;
  const day = (d: number) => new Date(Date.UTC(2026, 0, d)).toISOString();
  const add = (surface: string, meaningBrief?: string, reactivate?: boolean) => state.upsertMemoryDeckItem({
    learnerId: 'a', subjectId: 'english', canonicalKey: normalizeEnglishLemma(surface), headword: 'look',
    meaningBrief, linkedConceptIds: ['lexeme', surface.toLowerCase()], reactivate,
    form: { surface, workId: 'book', source: 'manual', addedAt: day(1) },
  });
  assert.ok(add('looked').created);
  assert.equal(add('looks', 'See').created, false);
  const { item } = add('LOOKED', 'ignore');
  assert.deepEqual(item.forms.map(f => f.surface), ['looked', 'looks']);
  assert.deepEqual(item.linkedConceptIds, ['lexeme', 'looked', 'looks']);
  assert.equal(item.meaningBrief, 'See');
  for (const q of ['sEE', 'LOOKED', 'Look']) assert.equal(state.listMemoryDeckItems('a', { q, dueOnly: true }).length, 1);
  assert.equal(state.listMemoryDeckItems('b').length, 0);
  assert.equal(state.listMemoryDeckItems('a', { subjectId: 'math' }).length, 0);
  const review = (d: number, rating: 'known' | 'unknown' | 'fuzzy' = 'known') => state.reviewMemoryDeckItem(...key, rating, day(d));
  assert.equal(review(1).nextReviewAt, day(2));
  assert.equal(review(1).streakCount, 1);
  assert.equal(review(2).status, 'learning');
  assert.equal(state.memoryDeckSummary('a', 'english', day(5)).dueCount, 0);
  assert.equal(state.memoryDeckSummary('a', 'english', day(6)).dueCount, 1);
  const graduated = review(3);
  assert.equal(graduated.masteredBy, 'auto');
  assert.equal(graduated.nextReviewAt, undefined);
  assert.equal(graduated.reviewCount, 4);
  assert.equal(add('looks', '', false).item.status, 'mastered');
  const resumed = add('looks').item;
  assert.equal(resumed.nextReviewAt, resumed.updatedAt);
  assert.equal(resumed.streakCount, 0);
  assert.equal(resumed.masteredBy, undefined);
  assert.equal(review(4, 'fuzzy').stabilityDays, 1);
  const lapse = review(5, 'unknown');
  assert.equal(lapse.lapseCount, 1);
  assert.equal(lapse.stabilityDays, 0.5);
  assert.equal(lapse.nextReviewAt, day(6));
  const manual = state.patchMemoryDeckItem(...key, { status: 'mastered', meaningBrief: ' 看 ' });
  assert.equal(manual.masteredBy, 'manual');
  assert.equal(manual.meaningBrief, '看');
  assert.equal(state.patchMemoryDeckItem(...key, { status: 'learning', meaningBrief: null }, day(6)).nextReviewAt, day(6));
  assert.equal(state.getMemoryDeckItem(...key)?.meaningBrief, null);
  assert.equal(state.deleteMemoryDeckItem(...key), true);
  assert.equal(state.getMemoryDeckItem(...key), null);
});
