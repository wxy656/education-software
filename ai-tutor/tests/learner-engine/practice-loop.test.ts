import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { validateContract, type CoursePackage, type LearnerModel } from "@education-software/contracts";
import type { BankData, PracticeBackupSnapshot } from "@education-software/contracts/practice";
import { exportWeakConceptsPracticeBank } from "@education-software/learner-engine";
import { mergePracticeBackups } from "@education-software/learner-engine/backup";
import { applyMigrations, LOCAL_DATA_MIGRATIONS, LocalDataStore } from "../../src/local-data/index.js";

const runFile = promisify(execFile);
const early = "2026-06-01T10:00:00.000Z";
const later = "2026-06-01T10:01:00.000Z";
const installedBank: PracticeBackupSnapshot["bankCatalog"][number] = {
  bankId: "installed", version: "1", name: "Installed bank", description: "", questionCount: 1,
  installId: "local", local: true, cacheName: "local-cache", dataPath: "_local-banks/local/questions.json",
};

function backup(fields: Partial<PracticeBackupSnapshot> = {}): PracticeBackupSnapshot {
  return { schemaVersion: 2, attempts: [], questionStates: [], wrongBook: [], progress: [], settings: [], bankCatalog: [], ...fields };
}

function sampleBackup(bankId: string, questionId: string) {
  const wrong = { bankId, questionId, revision: 1, isCorrect: false, submittedAt: early };
  const right = { ...wrong, isCorrect: true, submittedAt: later };
  return backup({
    attempts: [
      { ...wrong, attemptId: "attempt-wrong", selectedOptionIds: ["B"] },
      { ...right, attemptId: "attempt-right", selectedOptionIds: ["A"] },
    ],
    questionStates: [right],
    wrongBook: [{ bankId, questionId, revision: 1, active: true, updatedAt: early }],
    progress: [{ bankId, questionId }],
  });
}

async function readFixture(): Promise<{ coursePackage: CoursePackage; learnerBefore: LearnerModel }> {
  return JSON.parse(await readFile("contracts/examples/primary-math.session.json", "utf8"));
}

async function testDirectory(context: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), "practice-loop-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function makeCatalog(directory: string, coursePackage: CoursePackage) {
  const indexPath = path.join(directory, "index.json");
  await writeFile(path.join(directory, "course.json"), JSON.stringify(coursePackage));
  await writeFile(indexPath, JSON.stringify({
    schemaVersion: "1.0.0",
    generatedAt: coursePackage.generatedAt,
    courses: [{
      courseId: coursePackage.course.courseId,
      lessonId: coursePackage.lessons[0]!.lessonId,
      title: coursePackage.course.title,
      packagePath: "course.json",
      bindings: [
        { kind: "video", ref: coursePackage.materials[0]!.mediaRef, path: "video.mp4" },
        { kind: "knowledge", ref: coursePackage.sources[0]!.ref, path: "knowledge.json" },
      ],
    }],
  }));
  return indexPath;
}

function checkBank(bank: BankData) {
  assert.ok(bank.bankId && bank.version && bank.questions.length);
  assert.equal(new Set(bank.questions.map(({ id }) => id)).size, bank.questions.length);
  assert.equal(new Set(bank.questions.map(({ displayNumber }) => displayNumber)).size, bank.questions.length);
  for (const question of bank.questions) {
    assert.ok(question.id && question.displayNumber && question.stem.trim() && question.explanation);
    assert.ok(Number.isInteger(question.revision) && question.revision > 0);
    assert.equal(question.type, "single");
    assert.deepEqual(question.options.map(({ id, label }) => [id, label]), [["A", "A"], ["B", "B"], ["C", "C"], ["D", "D"]]);
    assert.equal(new Set(question.options.map(({ text }) => text)).size, 4);
    assert.ok(question.options.every(({ text }) => text.trim()));
    assert.equal(question.correctOptionIds.length, 1);
    assert.ok(question.options.some(({ id }) => id === question.correctOptionIds[0]));
  }
}

test("shared backup merge respects removal timestamps and keeps device state", () => {
  const incoming = sampleBackup("sample", "q1");
  incoming.questionStates[0]!.submittedAt = "2026-06-01T11:00:59+01:00";
  incoming.progress.push({ bankId: "second", questionId: "q2" });
  incoming.settings = [{ key: "app", value: { fontSize: 68 } }];
  incoming.bankCatalog = [{ ...installedBank, bankId: "other-device" }];
  const local = sampleBackup("sample", "q1");
  local.wrongBook[0] = { ...local.wrongBook[0]!, active: false, updatedAt: later };
  local.progress = [{ bankId: "sample", questionId: "q3" }];
  local.settings = [{ key: "app", value: { fontSize: 42 } }];
  local.bankCatalog = [installedBank];
  local.attempts.pop();
  const result = mergePracticeBackups(local, incoming);
  assert.deepEqual(result.wrongBook, local.wrongBook);
  assert.deepEqual(result.questionStates, local.questionStates);
  assert.deepEqual(result.settings, local.settings);
  assert.deepEqual(result.bankCatalog, local.bankCatalog);
  assert.deepEqual(result.progress, [local.progress[0], incoming.progress[1]]);
  assert.deepEqual(result.attempts, incoming.attempts);

  const fresh = { ...local.questionStates[0]!, submittedAt: "2026-06-01T10:02:00Z", isCorrect: false };
  const secondBank = { ...fresh, bankId: "second" };
  assert.deepEqual(mergePracticeBackups(local, backup({ questionStates: [secondBank, fresh] })).questionStates, [fresh, secondBank]);
});

test("practice imports migrate existing SQLite data and preserve summary and evidence on restart", async (context) => {
  const directory = await testDirectory(context);
  const { coursePackage, learnerBefore } = await readFixture();
  const { conceptId } = coursePackage.concepts[0]!;
  const databasePath = path.join(directory, "learner.sqlite");
  const oldDatabase = new DatabaseSync(databasePath);
  applyMigrations(oldDatabase, LOCAL_DATA_MIGRATIONS.slice(0, 3));
  oldDatabase.close();
  let store = LocalDataStore.open(databasePath);
  context.after(() => store.close());
  assert.equal(store.appliedMigrations.at(-1)?.version, LOCAL_DATA_MIGRATIONS.at(-1)?.version);
  store.initializeLearner(learnerBefore);
  const snapshot = sampleBackup("sample", "q1");
  const options = { coursePackage, bindings: [
    { bankId: "sample", questionId: "q1", conceptId },
    { bankId: "sample", conceptId: "unmapped" },
  ] };
  const summary = store.importPracticeSnapshot(snapshot, options);
  assert.deepEqual(summary, { banks: [{
    bankId: "sample", answeredCount: 1, correctCount: 1, activeWrongCount: 1,
    activeWrongItems: snapshot.wrongBook, latestSubmittedAt: later,
  }] });
  assert.equal(store.readLatestCompletedSession(learnerBefore.learnerId, coursePackage.course.courseId), undefined);
  const model = store.readLearner()!;
  assert.equal(model.revision, learnerBefore.revision + 1);
  assert.equal(model.conceptStates[0]?.status, "learning");
  assert.equal(model.conceptStates[0]?.evidenceIds.length, 1);

  store.close();
  store = LocalDataStore.open(databasePath);
  assert.deepEqual(store.readPracticeSummary(), summary);
  assert.deepEqual(store.readLearner(), model);
  const db = new DatabaseSync(databasePath, { readOnly: true });
  const row = db.prepare("SELECT session_id FROM learning_evidence WHERE evidence_id = ?")
    .get(model.conceptStates[0]!.evidenceIds[0]!);
  db.close();
  const sessionId = String(row?.session_id);
  const events = store.listLearningEvents(sessionId);
  const evidence = store.listLearningEvidence(sessionId);
  assert.deepEqual(events.map(({ payload }) => payload.attemptId), ["attempt-wrong", "attempt-right"]);
  assert.deepEqual(evidence.map(({ status }) => status), ["rejected", "accepted"]);
  assert.deepEqual(evidence[1]?.eventIds, [events[1]?.eventId]);
  assert.ok(events.every((event) => validateContract("learningEvent", event).ok));
  assert.ok(evidence.every((item) => validateContract("learningEvidence", item).ok));

  const removed = { ...snapshot.wrongBook[0]!, active: false, updatedAt: later };
  store.importPracticeSnapshot(backup({ wrongBook: [removed] }), options);
  assert.equal(store.importPracticeSnapshot(snapshot, options).banks[0]?.activeWrongCount, 0);
  assert.deepEqual(store.readLearner(), model);
  assert.deepEqual(store.listLearningEvents(sessionId), events);
  const next = sampleBackup("bank-binding", "q2");
  next.attempts[0]!.attemptId = "bank-attempt-wrong";
  next.attempts[1]!.attemptId = "bank-attempt-right";
  store.importPracticeSnapshot(next, { coursePackage, bindings: [{ bankId: "bank-binding", conceptId }] });
  assert.equal(store.readLearner()?.conceptStates[0]?.evidenceIds.length, 2);
});

test("review banks prioritize weak concepts and generate stable, valid single-choice questions", async () => {
  const { coursePackage, learnerBefore } = await readFixture();
  const first = coursePackage.concepts[0]!;
  const statuses = ["mastered", "unknown", "review_due", "learning", "unstable"] as const;
  const concepts = statuses.map((status, index) => ({
    ...first, conceptId: `concept_11111111-1111-4111-8111-11111111120${index}`,
    title: status, learningObjectives: [`Objective ${index}`],
  }));
  coursePackage.concepts = concepts;
  const learnerModel: LearnerModel = {
    ...learnerBefore,
    conceptStates: concepts.map(({ conceptId }, i) => ({ conceptId, status: statuses[i]!, confidence: i / 5, evidenceIds: [] })),
  };
  const bank = exportWeakConceptsPracticeBank({ coursePackage, learnerModel, bankId: "review", version: "v2", title: "Targeted review" });
  checkBank(bank);
  assert.equal(bank.bankId, "review");
  assert.equal(bank.title, "Targeted review");
  assert.equal(bank.version, "v2");
  assert.deepEqual(bank.questions.map(({ id }) => id), [4, 3, 2, 1].map((index) => concepts[index]!.conceptId));
  const fallback = exportWeakConceptsPracticeBank({ coursePackage, learnerModel: { ...learnerModel, conceptStates: [] } });
  checkBank(fallback);
  assert.equal(fallback.questions.length, 5);
  for (const question of bank.questions) {
    const original = fallback.questions.find(({ id }) => id === question.id)!;
    assert.deepEqual(question, { ...original, displayNumber: question.displayNumber });
  }
  const mastered = learnerModel.conceptStates[0]!;
  mastered.reviewDueAt = early;
  const scheduled = exportWeakConceptsPracticeBank({ coursePackage, learnerModel, now: later });
  assert.ok(scheduled.questions.some(({ id }) => id === mastered.conceptId));
  const sparseCourse = {
    ...coursePackage,
    concepts: [{ ...first, learningObjectives: ["记住这节课在课程中的顺序", "识别本课使用的学习材料"] }],
  };
  checkBank(exportWeakConceptsPracticeBank({ coursePackage: sparseCourse, learnerModel }));
});

test("local-data CLI imports practice and exports a bank using the selected Course Package", async (context) => {
  const directory = await testDirectory(context);
  const { coursePackage, learnerBefore } = await readFixture();
  const indexPath = await makeCatalog(directory, coursePackage);
  const db = path.join(directory, "learner.sqlite");
  const source = path.join(directory, "backup.json");
  const destination = path.join(directory, "review.json");
  const bank = exportWeakConceptsPracticeBank({ coursePackage, learnerModel: learnerBefore });
  await writeFile(source, JSON.stringify(sampleBackup(bank.bankId, bank.questions[0]!.id)));
  const args = ["--db", db, "--course-index", indexPath, "--course-id", coursePackage.course.courseId];
  const { stdout } = await runFile(process.execPath, ["--import", "tsx", "scripts/local-data.ts", "import-practice", "--from", source, ...args]);
  assert.equal(JSON.parse(stdout).banks[0].activeWrongCount, 1);
  await runFile(process.execPath, ["--import", "tsx", "scripts/local-data.ts", "export-practice-bank", "--to", destination, ...args]);
  assert.deepEqual(JSON.parse(await readFile(destination, "utf8")), bank);
  const store = LocalDataStore.open(db);
  try {
    assert.equal(store.readLearner()?.conceptStates[0]?.status, "learning");
  } finally {
    store.close();
  }
});

test("live practice HTTP APIs import snapshots, return the summary, and export question banks", { timeout: 20_000 }, async (context) => {
  const directory = await testDirectory(context);
  const { coursePackage, learnerBefore } = await readFixture();
  const indexPath = await makeCatalog(directory, coursePackage);
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address() as { port: number };
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const child = spawn(process.execPath, ["--import", "tsx", "mvp/server.ts"], {
    env: {
      ...process.env, PORT: String(port), COURSE_INDEX_FILE: indexPath, COURSE_ID: coursePackage.course.courseId,
      LEARNER_DB_PATH: path.join(directory, "learner.sqlite"), OPENAI_API_KEY: "",
      COURSE_LIBRARY_ROOT: path.join(directory, "library"), COURSE_LIBRARY_OUTPUT: path.join(directory, "output"),
      COURSE_LIBRARY_DB: path.join(directory, "library.sqlite"),
      TUTOR_PROFILE_FILE: path.resolve("profiles/tutors/default.v1.json"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exit = once(child, "exit");
  context.after(async () => { child.kill(); await exit; });
  let startupLog = "";
  child.stderr.on("data", (chunk) => { startupLog += chunk.toString(); });
  await new Promise<void>((resolve, reject) => {
    exit.then(() => reject(new Error(startupLog)));
    child.stdout.on("data", (chunk) => {
      startupLog += chunk.toString();
      if (startupLog.includes(`http://127.0.0.1:${port}`)) resolve();
    });
  });

  const url = `http://127.0.0.1:${port}/api/practice`;
  const post = (body: unknown) => fetch(`${url}/import`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const bank = exportWeakConceptsPracticeBank({ coursePackage, learnerModel: learnerBefore });
  const snapshot = sampleBackup(bank.bankId, bank.questions[0]!.id);
  assert.equal((await post({ schemaVersion: 1 })).status, 400);
  const imported = await post(snapshot);
  assert.equal(imported.status, 200);
  const summary = await imported.json();
  assert.deepEqual(summary.banks[0].activeWrongItems, snapshot.wrongBook);
  const stored = await fetch(`${url}/summary`);
  assert.equal(stored.status, 200);
  assert.deepEqual(await stored.json(), summary);
  const exported = await fetch(`${url}/export-bank?courseId=${coursePackage.course.courseId}`);
  assert.equal(exported.status, 200);
  assert.deepEqual(await exported.json(), bank);
  assert.equal((await fetch(`${url}/export-bank?courseId=missing`)).status, 404);
});
