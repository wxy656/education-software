import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyMigrations, LearnerStateStore, LOCAL_DATA_MIGRATIONS, validateLocalDataDatabase,
} from "../../src/local-data/index.js";

const learnerId = "child", subjectId = "english", skillDimension = "decoding_reading";
const day = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString();
const now = day(1);

function memory(t: TestContext) {
  const store = LearnerStateStore.open(":memory:");
  t.after(() => store.close());
  return store;
}

function temporaryFile(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "learner-v9-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "learner.sqlite");
}

function digest(db: DatabaseSync, table: string) {
  const name = table.replaceAll('"', '""');
  const rows = db.prepare(`SELECT * FROM "${name}"`).all().map(row => JSON.stringify(row)).sort();
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

function verifyUpgrade(file: string) {
  const before = new DatabaseSync(file, { readOnly: true });
  const history = before.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
  const tables = before.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
    AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations'`).all();
  const hashes = tables.map(({ name }) => [String(name), digest(before, String(name))] as const);
  before.close();
  LearnerStateStore.open(file).close();
  validateLocalDataDatabase(file);
  const after = new DatabaseSync(file, { readOnly: true });
  try {
    const upgraded = after.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
    assert.deepEqual(upgraded.slice(0, history.length), history);
    assert.equal(upgraded[8]?.name, "v22_playlists_grading_lookups_v9");
    for (const [table, hash] of hashes) assert.equal(digest(after, table), hash, table);
  } finally { after.close(); }
}

test("populated v8 upgrades without changing any prior rows or migration checksums", t => {
  const file = temporaryFile(t);
  const db = new DatabaseSync(file);
  applyMigrations(db, LOCAL_DATA_MIGRATIONS.slice(0, 8));
  db.prepare("INSERT INTO evidence_idempotency_log VALUES (?, ?, ?)").run(learnerId, "existing", now);
  db.close();
  verifyUpgrade(file);
});

const runtime = fileURLToPath(new URL("../../../runtime-data/english-v6/learner.sqlite", import.meta.url));
test("upgrade a consistent copy of the English runtime including committed WAL data", {
  skip: !existsSync(runtime) && "Runtime database absent",
}, async t => {
  const file = temporaryFile(t);
  const db = new DatabaseSync(runtime, { readOnly: true });
  try { await backup(db, file); } finally { db.close(); }
  verifyUpgrade(file);
});

test("profiles and advisor sessions stay isolated by member and subject", t => {
  const s = memory(t);
  for (const id of [learnerId, "other"]) {
    s.upsertLearnerProfile({ learnerId: id, displayName: id, enabledSubjects: [subjectId], createdAt: now, updatedAt: now });
    s.saveAdvisorSession({ learnerId: id, subjectId, sessionId: "a", updatedAt: now, baseVersion: "1", messages: [id] });
  }
  assert.equal(s.listLearnerProfiles().length, 2);
  assert.equal(s.getLearnerProfile(learnerId)?.role, "learner");
  assert.equal(s.getAdvisorSession(learnerId, "math", "a"), null);
  assert.ok(s.deleteAdvisorSession(learnerId, subjectId, "a"));
  assert.equal(s.getAdvisorSession(learnerId, subjectId, "a"), null);
  assert.deepEqual(s.getAdvisorSession("other", subjectId, "a")?.messages, ["other"]);
});

test("playlist edits preserve gaps, reject stale writes and suggest without extending", t => {
  const s = memory(t);
  const ids = [learnerId, subjectId, "raz"] as const;
  const initial = s.mutateMaterialPlaylist(...ids, { addWorkIds: ["a", "b", "c", "d"] });
  assert.equal(initial.version, 1);
  const jumped = s.mutateMaterialPlaylist(...ids, {
    removeWorkIds: ["b"], reorderWorkIds: ["c", "a", "d"], jumpToWorkId: "d", expectedVersion: 1,
  });
  assert.equal(jumped.version, 2);
  assert.equal(jumped.cursorWorkId, "d");
  assert.deepEqual(jumped.items.map(i => i.workId), ["c", "a", "d"]);
  assert.ok(jumped.items.every(i => i.status === "pending"));
  assert.throws(() => s.saveMaterialPlaylist(initial, { expectedVersion: 1 }), { code: "conflict", status: 409 });
  const suggest = () => s.computePlaylistExtensionSuggestion(learnerId, "raz", ["a", "c", "d", "e", "f"], 1);
  assert.equal(suggest(), null);
  const statuses = ["completed", "external_completed", "skipped"] as const;
  const saved = s.saveMaterialPlaylist({
    ...jumped, items: jumped.items.map((item, i) => ({ ...item, status: statuses[i] })),
  }, { expectedVersion: 2 });
  assert.deepEqual(suggest()?.suggestedWorkIds, ["e"]);
  assert.equal(s.computePlaylistExtensionSuggestion(learnerId, "raz", ["a"]), null);
  assert.equal(s.getMaterialPlaylist(learnerId, "raz")?.version, saved.version);
});

test("one-shot priority yields to recency and preferences stay per material", t => {
  const s = memory(t);
  s.updateMaterialPreferences(learnerId, subjectId, "raz", { autoPlayAudio: false });
  s.updateMaterialPreferences(learnerId, subjectId, "raz", { showChineseGloss: false });
  s.updateMaterialPreferences(learnerId, subjectId, "peppa", { videoPlaybackMode: "continuous_manual_stop" });
  s.consumeNextPriority(learnerId, "peppa", day(3));
  s.mutateMaterialPlaylist(learnerId, subjectId, "raz", { nextPriority: { setAt: now, expiresAfterSingleSession: true } });
  const ordered = () => s.listMaterialPlaylists(learnerId, { subjectId, status: "active" });
  assert.equal(ordered()[0].seriesId, "raz");
  s.consumeNextPriority(learnerId, "raz", day(2));
  const [video, book] = ordered();
  assert.equal(book.nextPriority, null);
  assert.equal(book.lastStudiedAt, day(2));
  assert.deepEqual(book.preferences, { autoPlayAudio: false, showChineseGloss: false });
  assert.deepEqual(video.preferences, { videoPlaybackMode: "continuous_manual_stop" });
  s.mutateMaterialPlaylist(learnerId, subjectId, "raz", { status: "paused" });
  assert.equal(ordered().length, 1);
});

test("session completion consumes only priorities set before study", async t => {
  const s = memory(t);
  const seriesId = "raz", workId = "book";
  s.mutateMaterialPlaylist(learnerId, subjectId, seriesId, {
    nextPriority: { setAt: day(2), expiresAfterSingleSession: true },
  });
  const complete = (updatedAt: string) => s.recordCompletion(
    { learnerId, seriesId, workId, atomId: "page", updatedAt, status: "completed" },
    { learnerId, seriesId, workId, exposedAt: updatedAt },
  );
  await complete(now);
  assert.ok(s.getMaterialPlaylist(learnerId, seriesId)?.nextPriority);
  await complete(day(3));
  assert.equal(s.getMaterialPlaylist(learnerId, seriesId)?.nextPriority, null);
  assert.equal(s.getMaterialPlaylist(learnerId, seriesId)?.lastStudiedAt, day(3));
});

test("worksheet grading separates completion, errors and spaced offline success", t => {
  const s = memory(t);
  const record = { gradingId: "g", learnerId, worksheetId: "w", workId: "book", gradedAt: now, updatedAt: now };
  const options = { worksheetConceptIds: ["a", "b"], skillDimension };
  s.recordWorksheetGrading({ ...record, status: "completed_ungraded" }, options);
  assert.deepEqual(s.listDimensionalMastery(learnerId), []);
  assert.deepEqual(s.listMisconceptions(learnerId), []);
  const graded = { ...record, status: "graded_with_errors", errorKind: "concept_or_modeling" } as const;
  for (let i = 0; i < 2; i++) s.recordWorksheetGrading({ ...graded, wrongConceptIds: ["a"] }, options);
  assert.equal(s.getWorksheetGrading(learnerId, "w")?.errorKind, graded.errorKind);
  assert.equal(s.listWorksheetGradings(learnerId, { workId: "book" }).length, 1);
  assert.deepEqual(s.listDueReviewStates(learnerId, now).map(x => x.unitKey), ["a"]);
  assert.equal(s.listMisconceptions(learnerId)[0].occurrenceCount, 1);
  assert.deepEqual(s.getDimensionalMastery(learnerId, "b", skillDimension)?.evidenceSources, ["parent_offline_graded"]);
  for (const n of [1, 2]) {
    s.recordWorksheetGrading({ ...record, gradingId: "g" + n, worksheetId: "w" + n,
      status: "human_graded_all_correct", gradedAt: day(n), updatedAt: day(n) }, options);
    const state = s.getDimensionalMastery(learnerId, "b", skillDimension)!;
    assert.equal(state.status === "mastered", n === 2);
    assert.deepEqual(state.evidenceSources, ["parent_offline_graded"]);
  }
});

test("weak lookups feed spot checks only, explicit stuck feeds review and can be downgraded", t => {
  const s = memory(t);
  const input = { learnerId, workId: "book", conceptId: "cat", surfaceText: " Cat ", createdAt: now };
  const first = s.recordWordLookup(input);
  assert.equal(first.signalLevel, "quick_lookup");
  assert.equal(first.lookupCount, 1);
  const second = s.recordWordLookup({ ...input, surfaceText: "cat" });
  assert.equal(second.lookupId, first.lookupId);
  assert.equal(second.signalLevel, "lookup_weak_signal");
  assert.equal(second.lookupCount, 2);
  assert.deepEqual(s.listDimensionalMastery(learnerId), []);
  assert.deepEqual(s.listMisconceptions(learnerId), []);
  const batch = () => s.buildReviewBatch(learnerId, { asOfIso: now });
  assert.deepEqual(batch().pendingSpotChecks.map(i => i.conceptId), ["cat"]);
  assert.equal(s.recordWordLookup({ ...input, explicitStuck: true }).signalLevel, "explicit_stuck");
  assert.equal(s.listObservations(learnerId)[0].polarity, "hesitation_or_hint");
  assert.equal(batch().reviewQueue[0].conceptId, "cat");
  assert.equal(s.recordWordLookup({ ...input, revokeStuck: true }).signalLevel, "lookup_weak_signal");
  assert.equal(s.listWordLookups(learnerId)[0].lookupCount, 3);
});

test("flashcard graduation, retry safety, human pause and revocation preserve evidence", t => {
  const s = memory(t);
  const base = { learnerId, skillDimension, unitKey: "a", isCorrect: true, evidenceSource: "unprompted_recall" } as const;
  for (const n of [1, 2, 3]) {
    const attempt = { ...base, attemptId: String(n), submittedAt: day(n) };
    assert.ok(s.recordFlashcardReview(attempt));
    assert.equal(s.recordFlashcardReview(attempt), false);
  }
  assert.equal(s.getDimensionalMastery(learnerId, "a", skillDimension)?.status, "cross_day_extracted_stable");
  s.recordFlashcardReview({ ...base, unitKey: "b", attemptId: "wrong", submittedAt: now, isCorrect: false });
  assert.equal(s.listMisconceptions(learnerId).length, 1);
  const due = () => s.listDueReviewStates(learnerId, day(30));
  assert.deepEqual(due().map(x => x.unitKey), ["b"]);
  const paused = s.confirmHumanPass(learnerId, "b", skillDimension, { confirmedAt: day(2) });
  assert.equal(paused.status, "unstable");
  assert.deepEqual(paused.evidenceIds, ["wrong"]);
  assert.deepEqual(due(), []);
  s.revokeHumanPass(learnerId, "b", skillDimension, day(3));
  assert.deepEqual(due()[0].evidenceIds, ["wrong"]);
});

test("reading strengths expose missing and unstable listening, prioritizing watched concepts", t => {
  const s = memory(t);
  const listening = "listening_comprehension";
  for (const unitKey of ["a", "b", "c"]) {
    const base = { learnerId, unitKey, updatedAt: now, confidence: 0.9, evidenceIds: [], distinctSuccessQuestionIds: [],
      repetition: { reviewCount: 3, lapseCount: 0, stabilityDays: 5 } };
    s.upsertDimensionalMastery({ ...base, skillDimension, status: unitKey === "a" ? "cross_day_extracted_stable" : "mastered" });
    if (unitKey !== "a") s.upsertDimensionalMastery({ ...base, skillDimension: listening,
      status: unitKey === "b" ? "unstable" : "mastered" });
  }
  const gaps = s.queryCrossMaterialGaps(learnerId, { exposedConceptIds: ["b"], conceptLabels: new Map([["b", "Bee"]]) });
  assert.equal(gaps.strongCount, 3);
  assert.equal(gaps.gapCount, 2);
  assert.deepEqual(gaps.gapConceptIds, ["b", "a"]);
  assert.equal(gaps.items[0].displayText, "Bee");
  assert.deepEqual(gaps.items.map(i => i.weakStatus), ["unstable", "unknown"]);
});
