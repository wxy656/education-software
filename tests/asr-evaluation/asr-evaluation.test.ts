import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  ExternalCommandASRProvider,
  ImportedResultsProvider,
  calculateSampleMetrics,
  loadASREvaluationDataset,
  loadImportedASRResults,
  normalizeASRText,
  runASREvaluation,
  validateDataset,
} from "../../src/asr-evaluation/index.js";

const fixtureDirectory = path.resolve("tests/fixtures/asr-evaluation");
const fixedNow = () => new Date("2026-08-23T16:00:00.000Z");

test("normalization and character alignment locate ASR edits", () => {
  assert.equal(normalizeASRText(" ３５，比 53 小！"), "35比53小");
  const metrics = calculateSampleMetrics(
    "十以内的加法",
    "十以内的减法呀",
    ["加法"],
    [],
  );
  assert.equal(metrics.characterEdits, 2);
  assert.deepEqual(metrics.missingKeywords, ["加法"]);
  assert.ok(metrics.characterErrors.some(({ operation }) => operation === "substitution"));
  assert.ok(metrics.characterErrors.some(({ operation }) => operation === "insertion"));
});

test("critical number metrics expose 35/53 semantic reversals", () => {
  const metrics = calculateSampleMetrics("35比53小", "53比35小", ["小"], ["35", "53"]);
  assert.equal(metrics.criticalNumberMatches, 0);
  assert.deepEqual(metrics.criticalNumberErrors, [
    { position: 0, expected: "35", observed: "53" },
    { position: 1, expected: "53", observed: "35" },
  ]);
  assert.ok(metrics.characterErrorRate > 0);
});

test("the same dataset produces stable comparable Provider reports", async () => {
  const dataset = await loadASREvaluationDataset(
    path.join(fixtureDirectory, "dataset.v1.json"),
  );
  const whisperResults = await loadImportedASRResults(
    path.join(fixtureDirectory, "whisper-medium.results.v1.json"),
  );
  const doubaoResults = await loadImportedASRResults(
    path.join(fixtureDirectory, "doubao.results.v1.json"),
  );
  const options = { datasetDirectory: fixtureDirectory, now: fixedNow };
  const whisper = await runASREvaluation(
    dataset,
    new ImportedResultsProvider(whisperResults),
    options,
  );
  const whisperReplay = await runASREvaluation(
    dataset,
    new ImportedResultsProvider(whisperResults),
    options,
  );
  const doubao = await runASREvaluation(
    dataset,
    new ImportedResultsProvider(doubaoResults),
    options,
  );

  assert.deepEqual(whisper, whisperReplay);
  assert.equal(whisper.datasetId, doubao.datasetId);
  assert.equal(whisper.summary.characterErrorRate.rate, 5 / 18);
  assert.equal(whisper.summary.criticalNumberAccuracy.rate, 0);
  assert.equal(whisper.summary.lowConfidenceErrorDetection.rate, 1);
  assert.equal(whisper.summary.recoverySuccess.rate, 1);
  assert.equal(whisper.summary.meanAbsoluteTimestampErrorMs, 110);
  assert.equal(doubao.summary.meanAbsoluteTimestampErrorMs, 40);
  assert.equal(doubao.summary.characterErrorRate.rate, 0);
  assert.equal(doubao.summary.criticalNumberAccuracy.rate, 1);
  assert.deepEqual(whisper.coverage.modes, { course_batch: 1, live_learner: 2 });
  for (const tag of ["math_term", "number", "pause", "quiet", "video_echo"]) {
    assert.equal(whisper.coverage.tags[tag], 1);
  }
  assert.deepEqual(
    whisper.samples.map(({ sampleId }) => sampleId),
    ["course-math-term", "learner-number", "learner-pause-echo"],
  );
  assert.ok(
    whisper.samples.every((sample) => !("audioPath" in sample) && !("audioRef" in sample)),
  );
});

test("missing Provider results fail explicitly without stopping other samples", async () => {
  const dataset = await loadASREvaluationDataset(
    path.join(fixtureDirectory, "dataset.v1.json"),
  );
  const imported = await loadImportedASRResults(
    path.join(fixtureDirectory, "whisper-medium.results.v1.json"),
  );
  imported.results = imported.results.filter(
    ({ sampleId }) => sampleId !== "learner-pause-echo",
  );
  const report = await runASREvaluation(
    dataset,
    new ImportedResultsProvider(imported),
    { datasetDirectory: fixtureDirectory, now: fixedNow },
  );
  assert.equal(report.summary.evaluatedSamples, 2);
  assert.equal(report.summary.failedSamples, 1);
  assert.equal(
    report.samples.find(({ sampleId }) => sampleId === "learner-pause-echo")
      ?.errorCode,
    "missing_result",
  );
});

test("imported results cannot be compared against a different dataset", async () => {
  const dataset = await loadASREvaluationDataset(
    path.join(fixtureDirectory, "dataset.v1.json"),
  );
  const imported = await loadImportedASRResults(
    path.join(fixtureDirectory, "whisper-medium.results.v1.json"),
  );
  imported.datasetId = "another-dataset";
  await assert.rejects(
    runASREvaluation(dataset, new ImportedResultsProvider(imported), {
      datasetDirectory: fixtureDirectory,
      now: fixedNow,
    }),
    /target dataset another-dataset/u,
  );
});

test("external command Providers use structured stdout without a shell", async () => {
  const provider = new ExternalCommandASRProvider({
    schemaVersion: "1.0.0",
    providerId: "command-fixture",
    modelRef: "fixture/model",
    command: process.execPath,
    args: [
      "-e",
      'process.stdout.write(JSON.stringify({status:"success",text:process.argv[1],finalResultLatencyMs:4}))',
      "{language}",
    ],
    timeoutMs: 5_000,
  });
  const result = await provider.transcribe(
    {
      sampleId: "command-sample",
      mode: "course_batch",
      audioRef: "fixture-audio://command-sample",
      audioPath: path.resolve("unused audio.wav"),
      language: "zh-CN",
      keywords: [],
    },
    { signal: new AbortController().signal },
  );
  assert.deepEqual(result, {
    status: "success",
    text: "zh-CN",
    finalResultLatencyMs: 4,
  });
});

test("unexpected Provider exceptions become per-sample failures", async () => {
  const dataset = await loadASREvaluationDataset(
    path.join(fixtureDirectory, "dataset.v1.json"),
  );
  let calls = 0;
  const report = await runASREvaluation(
    dataset,
    {
      providerId: "throwing-fixture",
      modelRef: "fixture/throwing",
      async transcribe() {
        calls += 1;
        if (calls === 1) throw new Error("private Provider detail");
        return { status: "success", text: "合成结果" };
      },
    },
    { datasetDirectory: fixtureDirectory, now: fixedNow },
  );
  assert.equal(report.summary.failedSamples, 1);
  assert.equal(report.samples[0]?.errorCode, "provider_exception");
  assert.doesNotMatch(JSON.stringify(report), /private Provider detail/u);
});

test("dataset validation rejects absolute paths, duplicate IDs, and unconfirmed blanks", () => {
  const invalid = {
    schemaVersion: "1.0.0",
    datasetId: "invalid-dataset",
    title: "Invalid",
    samples: [
      {
        sampleId: "duplicate",
        mode: "course_batch",
        audioRef: "fixture-audio://one",
        audioPath: path.resolve("synthetic-real.wav"),
        language: "zh-CN",
        referenceText: "",
        keywords: [],
        criticalNumbers: [],
        tags: ["quiet"],
      },
      {
        sampleId: "duplicate",
        mode: "live_learner",
        audioRef: "fixture-audio://two",
        audioPath: "../real.wav",
        language: "zh-CN",
        referenceText: "文本",
        keywords: [],
        criticalNumbers: [],
        tags: ["quiet"],
      },
    ],
  };
  assert.throws(
    () => validateDataset(invalid),
    /audioPath must be a safe relative path[\s\S]*referenceText must be human-confirmed text[\s\S]*sampleId must be unique/,
  );
});

test("CLI writes a portable report from imported results", async () => {
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "asr-eval-test-"));
  try {
    const outputPath = path.join(temporaryDirectory, "report.json");
    const { spawn } = await import("node:child_process");
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          "scripts/asr-eval.ts",
          "run",
          "--dataset",
          path.join(fixtureDirectory, "dataset.v1.json"),
          "--results",
          path.join(fixtureDirectory, "whisper-medium.results.v1.json"),
          "--output",
          outputPath,
        ],
        { stdio: "ignore" },
      );
      child.on("error", reject);
      child.on("close", resolve);
    });
    assert.equal(exitCode, 0);
    const report = JSON.parse(await readFile(outputPath, "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(report.datasetId, "synthetic-asr-baseline");
    assert.doesNotMatch(JSON.stringify(report), /audio\/|\\private|tests\/fixtures/u);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});
