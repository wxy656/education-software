import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

import { validateContract, type BankData, type SourceAnchor, type WeeklyPlan } from "@education-software/contracts";
import { strToU8, unzipSync, zipSync } from "fflate";

import {
  buildPreparedExerciseInputs, evaluatePracticeBankQuality, generatePlannedExercises, loadPreparedEnglish,
  materializeBankMedia, packPracticeBankZip,
  renderQuickReviewHtml, verifyPracticeBankZip,
  type AudioSceneClipCandidate, type GenerateExercisesInput, type PaperTaskItem, type ScreenCandidateItem,
} from "../src/index.js";

const anchor: SourceAnchor = { assetId: "source", pdfPage: 3, originalItemNo: "12" };
const plan: WeeklyPlan = {
  planId: "sample-plan", curriculumId: "sample", weekLabel: "Sample week", status: "draft",
  activeKnowledgeWindow: {
    tier1FocusKeys: ["focus", "phonics"], tier2FreshKeys: ["fresh"], rollingReviewKeys: ["review"], referenceTrapIds: ["trap"],
  },
  scheduledItems: [
    { slotId: "slot-1", dayIndex: 2, trackId: "audio", activityType: "listening_drill", cardId: "scheduled-clip", rationale: "Listen" },
    { slotId: "slot-2", dayIndex: 4, trackId: "reading", activityType: "reading_session", cardId: "book", rationale: "Read" },
    { slotId: "slot-3", dayIndex: 4, trackId: "core", activityType: "unit_assessment", cardId: "unit-2", rationale: "Review" },
  ],
};
const objective: ScreenCandidateItem = {
  id: "objective", promptText: "Choose the correct label.", canonicalUnitKeys: ["focus"],
  options: [{ id: "one", text: "First" }, { id: "two", text: "Second" }], correctOptionIds: ["two"],
  explanation: "The second label matches.", skillTags: ["recognition"], assessmentWeight: "unit_test", sourceAnchor: anchor,
};
const clips: AudioSceneClipCandidate[] = [
  {
    clipId: "picture", episodeOrCardId: "scheduled-clip", recommendedMode: "audio_to_image_choice",
    targetUnitKeys: [], verbatimQuote: "The tram is arriving.", startMs: 1000, endMs: 3000, sourceAnchor: anchor,
  },
  {
    clipId: "context", episodeOrCardId: "context-card", recommendedMode: "scene_context_choice",
    targetUnitKeys: ["fresh"], verbatimQuote: "  The train\nis leaving. ", startMs: 4000, endMs: 6000, sourceAnchor: anchor,
  },
  {
    clipId: "other-frame", episodeOrCardId: "other", recommendedMode: "audio_to_image_choice",
    targetUnitKeys: ["review"], verbatimQuote: "Please wait on the platform.", startMs: 2000, endMs: 4000, sourceAnchor: anchor,
  },
  {
    clipId: "duplicate-frame", episodeOrCardId: "scheduled-clip", recommendedMode: "scene_context_choice",
    targetUnitKeys: [], verbatimQuote: "The tram is arriving.", startMs: 1000, endMs: 3000, sourceAnchor: anchor,
  },
  {
    clipId: "off-window", episodeOrCardId: "unplanned", recommendedMode: "scene_context_choice",
    targetUnitKeys: ["unplanned"], verbatimQuote: "Unplanned.", startMs: 500, endMs: 1000, sourceAnchor: anchor,
  },
];
const paper: PaperTaskItem = {
  id: "pencil", interactionType: "drawing", promptText: "Draw a route.", canonicalUnitKeys: ["focus"], sourceAnchor: anchor,
};
const input: GenerateExercisesInput = {
  bankId: "sample", version: "v1", title: "Sample", meta: { subjectId: "general" }, plan, audioLocale: "en-GB",
  knowledgeUnits: [
    {
      unitKey: "phonics", unitId: "unit-1", subjectId: "general", unitType: "phonics",
      displayText: "sh", tier: "tier1_productive", expectedSkills: ["decoding"], knownTraps: [],
      canonicalExamples: ["ship", "shop", "fish", "shell"],
    },
    {
      unitKey: "focus", unitId: "unit-1", subjectId: "general", unitType: "concept",
      displayText: "Routes", tier: "tier1_productive", expectedSkills: ["recognition"], knownTraps: [],
    },
  ],
  screenItems: [
    { ...objective, id: "fresh", promptText: "Fresh item", canonicalUnitKeys: ["fresh"] },
    objective,
    { ...objective, id: "trap", promptText: "Trap item", canonicalUnitKeys: [], trapIds: ["trap"] },
    { ...objective, id: "review", promptText: "Review item", canonicalUnitKeys: ["review"] },
    { ...objective, id: "reading", promptText: "What happened in the book?", cardId: "book", canonicalUnitKeys: [],
      assessmentWeight: "reading_quiz" },
    { ...objective, id: "obsolete", canonicalUnitKeys: ["unplanned"] },
  ],
  audioSceneClips: clips,
  paperAndOralItems: [
    paper,
    { ...paper, id: "scheduled-paper", unitId: "unit-2", canonicalUnitKeys: [] },
    { ...paper, id: "unplanned-paper", canonicalUnitKeys: ["unplanned"] },
  ],
};

test("routes an active window into ordered objective, decoding, scene and reading questions", () => {
  const result = generatePlannedExercises(input);
  assert.deepEqual(generatePlannedExercises(input), result);
  const { questions } = result.bankData;
  assert.deepEqual(questions.slice(0, 4).map(({ id }) => id), ["objective", "trap", "review", "fresh"]);
  assert.deepEqual(questions[0].options.map(({ label, id }) => [label, id]), [["A", "one"], ["B", "two"]]);
  assert.deepEqual(questions[0].canonicalUnitKeys, ["focus"]);
  assert.deepEqual(questions[0].skillTags, ["recognition"]);
  assert.equal(questions[0].sourceAnchor, anchor);
  assert.equal(questions[0].assessmentWeight, "unit_test");
  assert.equal(questions.at(-1)?.assessmentWeight, "reading_quiz");
  assert.deepEqual(questions.map(({ displayNumber }) => displayNumber), questions.map((_, index) => String(index + 1)));

  const phonics = questions.find(({ presentationMode }) => presentationMode === "phonics_listening_choice")!;
  assert.equal(phonics.readOptionsOnFocus, false);
  for (const { text, highlightSpans } of phonics.options) {
    assert.deepEqual(highlightSpans?.map(({ start, end }) => text.slice(start, end)), ["sh"]);
  }
  const tts = result.mediaTasks.find((task) => task.kind === "tts");
  assert.equal(tts?.outputRelPath, phonics.audio?.question);
  assert.equal(tts?.text, "ship");
  assert.equal(tts?.audioLocale, "en-GB");

  const picture = questions.find(({ id }) => id === "clip:picture")!;
  assert.equal(picture.presentationMode, "audio_to_image_choice");
  assert.equal(picture.autoPlayCount, 2);
  assert.equal(picture.audio?.question, "audio/picture.mp3");
  assert.equal(picture.options.length, 3);
  assert(picture.options.every(({ image }) => image?.endsWith(".webp")));
  assert.equal(picture.options.find(({ id }) => id === picture.correctOptionIds[0])!.image, "images/picture.webp");
  assert.equal(picture.options.some(({ image }) => image === "images/duplicate-frame.webp"), false);

  const context = questions.find(({ id }) => id === "clip:context")!;
  assert.equal(context.presentationMode, "scene_context_choice");
  assert.equal(context.autoPlayCount, 2);
  assert.equal(context.stemImage, "images/context.webp");
  assert.equal(context.options.find(({ id }) => id === context.correctOptionIds[0])?.text, "The train is leaving.");
  assert.equal(new Set(context.options.map(({ text }) => text)).size, context.options.length);
  assert.deepEqual(result.mediaTasks.find(({ outputRelPath }) => outputRelPath === context.stemImage), {
    kind: "image_frame", outputRelPath: "images/context.webp", timestampMs: 5000, cropBottomRatio: 0.14, sourceRelPath: undefined,
  });
  assert.equal(new Set(result.mediaTasks.map(({ outputRelPath }) => outputRelPath)).size, result.mediaTasks.length);
  assert(!questions.some(({ id }) => ["pencil", "scheduled-paper", "clip:off-window", "obsolete"].includes(id)));
  assert.deepEqual(result.paperAndOralTasks.map(({ id }) => id), ["pencil", "scheduled-paper"]);
  assert.equal(evaluatePracticeBankQuality(result.bankData).ok, true);
});

test("respects question limits and leaves picture choice out when it lacks distinct frames", () => {
  const limited = generatePlannedExercises({ ...input, maxQuestions: 4, maxPhonicsQuestions: 1, maxClipQuestions: 1 });
  assert.deepEqual(limited.bankData.questions.map(({ id }) => id), ["objective", "phonics:phonics", "clip:picture", "reading"]);
  const sparse = generatePlannedExercises({ ...input, audioSceneClips: clips.slice(0, 2), maxPhonicsQuestions: 0 });
  assert(!sparse.bankData.questions.some(({ presentationMode }) => presentationMode === "audio_to_image_choice"));
  assert(sparse.bankData.questions.some(({ presentationMode }) => presentationMode === "scene_context_choice"));
  assert(sparse.mediaTasks.every(({ outputRelPath }) => !outputRelPath.includes("picture")));
});

test("quality gate rejects invalid grading, decoding, highlights, and missing or unsafe media", () => {
  const { bankData } = generatePlannedExercises(input);
  const broken: BankData = { ...bankData, questions: structuredClone(bankData.questions) };
  const [first] = broken.questions;
  first.correctOptionIds = ["nonexistent"];
  first.stemImage = "images/a/../escape.webp";
  first.audio = { explanation: "audio/missing.mp3" };
  first.options[0].highlightSpans = [{ start: 0, end: 3 }, { start: 2, end: 5 }];
  first.options[1].audio = "/audio/absolute.mp3";
  const phonics = broken.questions.find(({ presentationMode }) => presentationMode === "phonics_listening_choice")!;
  phonics.readOptionsOnFocus = true;
  broken.questions.push({ ...first, stem: " " });
  const qa = evaluatePracticeBankQuality(broken, new Map([
    ["images/unreferenced.png", new Uint8Array(300 * 1024 + 1)],
    ["audio/missing.mp3", new Uint8Array()],
  ]));
  assert.equal(qa.ok, false);
  for (const error of [
    /correctOptionIds/, /readOptionsOnFocus/, /escape.webp/, /absolute.mp3/, /highlightSpans/,
    /Missing or empty media: audio\/missing.mp3/, /exceeds 300 KB/, /Duplicate question ID/, /empty stem/,
  ]) assert.match(qa.errors.join("\n"), error);

  assert.match(evaluatePracticeBankQuality({ ...bankData, questions: [] }).errors.join(), /at least one question/);
  assert.equal(evaluatePracticeBankQuality({ ...bankData, questions: null } as unknown as BankData).ok, false);
  const large = evaluatePracticeBankQuality({
    ...bankData, questions: Array.from({ length: 26 }, (_, index) => ({ ...first, id: String(index),
      options: structuredClone(bankData.questions[0].options), audio: undefined, stemImage: undefined, correctOptionIds: ["two"],
      explanation: undefined })),
  });
  assert(large.ok);
  for (const warning of [/more than 25/, /duplicate stem/, /missing an explanation/]) {
    assert.match(large.warnings.join("\n"), warning);
  }
});

test("synthetic ZIP round-trips valid media, rejects invalid archives, and safely embeds the review payload", async () => {
  const injection = "</script><script>throw 'no'</script>";
  const { bankData, mediaTasks, paperAndOralTasks } = generatePlannedExercises({ ...input, title: injection });
  const mediaFiles = await materializeBankMedia({ mediaTasks, mediaMode: "synthetic" });
  const webp = Buffer.from(mediaFiles.get("images/picture.webp")!);
  assert.equal(webp.toString("ascii", 0, 4), "RIFF");
  assert.equal(webp.toString("ascii", 8, 16), "WEBPVP8L");
  assert.equal(webp.readUInt32LE(4), webp.length - 8);
  const mp3 = Buffer.from(mediaFiles.get("audio/picture.mp3")!);
  assert.equal(mp3.length % 208, 0);
  assert.equal(mp3.toString("hex", 0, 4), "fffb50c4");
  assert.equal(mp3.toString("hex", 208, 212), "fffb50c4");
  const { zipBytes, qa } = packPracticeBankZip({ bankData, mediaFiles, description: "Synthetic settings" });
  const verified = verifyPracticeBankZip(zipBytes);
  assert(verified.ok, verified.errors.join("; "));
  assert.deepEqual(verified.bankData, JSON.parse(JSON.stringify(bankData)));
  assert.deepEqual(verified.manifest?.resources, ["questions.json", ...[...mediaFiles.keys()].sort()]);
  assert.deepEqual(verified.qa, qa);
  assert.equal(verifyPracticeBankZip(new Uint8Array([1, 2])).ok, false);
  const entries = unzipSync(zipBytes);
  const badZip = verifyPracticeBankZip(zipSync({
    ...entries, "notes.txt": strToU8("unexpected"), "images/../escape.webp": webp,
    "bank-manifest.json": strToU8(JSON.stringify({ ...verified.manifest, questionCount: 100 })),
  }));
  assert.equal(badZip.ok, false);
  assert.match(badZip.errors.join("\n"), /notes.txt/);
  assert.match(badZip.errors.join("\n"), /escape.webp/);
  assert.match(badZip.errors.join("\n"), /question count/);
  assert.throws(() => packPracticeBankZip({ bankData, mediaFiles: new Map() }), /Missing or empty media/);

  const html = renderQuickReviewHtml({ plan, bankData, qa, paperAndOralTasks, mediaDirPrefix: "review-media/" });
  assert(!html.includes(injection));
  assert.match(html, /\\u003c\/script\\u003e/);
  for (const label of ["本周课表快审", "预置题包快审", "纸面与口语任务卡"]) assert(html.includes(label));
  assert.equal(html.match(/<button[^>]+role="tab"/g)?.length, 3);
  assert(!html.includes("innerHTML"));
  const payload = html.match(/<script type="application\/json" id="review-data">(.*?)<\/script>/s)![1];
  assert.equal(JSON.parse(payload).bankData.title, injection);
  assert.equal(JSON.parse(payload).mediaDirPrefix, "review-media/");
  assert.doesNotThrow(() => new Script(html.match(/<script>\n([\s\S]*?)<\/script>/)![1]));
});

function temporaryDirectory(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "w5c-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("materialization reuses non-empty cache files and enforces real-mode source containment", async (t) => {
  const directory = temporaryDirectory(t);
  const cacheDir = join(directory, "cache");
  const mediaRoot = join(directory, "source");
  mkdirSync(join(cacheDir, "images"), { recursive: true });
  mkdirSync(mediaRoot);
  const path = "images/cached.webp";
  const fixture = Uint8Array.from([1, 2, 3]);
  writeFileSync(join(cacheDir, path), fixture);
  const task = { kind: "image_frame", outputRelPath: path, timestampMs: 100, cropBottomRatio: 0.14 } as const;
  const cached = await materializeBankMedia({ mediaTasks: [task], cacheDir, mediaMode: "real" });
  assert.deepEqual(Uint8Array.from(cached.get(path)!), fixture);
  await assert.rejects(materializeBankMedia({ mediaTasks: [task], mediaMode: "real" }), /media source is required/);
  await assert.rejects(materializeBankMedia({
    mediaTasks: [{ ...task, sourceRelPath: "missing.mp4" }], mediaMode: "real", mediaRoot,
  }), /source not found/);
  writeFileSync(join(mediaRoot, "sample.mp4"), "source");
  await assert.rejects(materializeBankMedia({
    mediaTasks: [{ ...task, sourceRelPath: "sample.mp4" }], mediaMode: "real", mediaRoot,
  }), /FFmpeg is required/);
  await assert.rejects(materializeBankMedia({
    mediaTasks: [{ ...task, sourceRelPath: "../outside.mp4" }], mediaMode: "auto", mediaRoot,
  }), /Path escapes/);
  writeFileSync(join(directory, "outside.mp4"), "outside");
  symlinkSync(join(directory, "outside.mp4"), join(mediaRoot, "linked.mp4"));
  await assert.rejects(materializeBankMedia({
    mediaTasks: [{ ...task, sourceRelPath: "linked.mp4" }], mediaMode: "auto", mediaRoot,
  }), /Path escapes/);
});

const preparedDir = "/data/project-other/education_software/_local-data/english-prepared";
const mediaRoot = "/data/英语资料";
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const runCli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, ["--import", "tsx", cli, ...args], {
  encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
}));

test("Track D Units 7 and 8 build and verify an actual FFmpeg ZIP with parent review outputs", {
  skip: !existsSync(preparedDir) || !existsSync(mediaRoot),
}, (t) => {
  const outDir = temporaryDirectory(t);
  const dbPath = join(outDir, "learner.sqlite");
  const common = ["--prepared-dir", preparedDir, "--units", "pu1_u7,pu1_u8", "--out-dir", outDir];
  const summary = runCli("build-plan", ...common, "--week-label", "2026-W50", "--plan-status", "active", "--db", dbPath);
  const weeklyPlan = JSON.parse(readFileSync(join(outDir, "weekly-plan.json"), "utf8")) as WeeklyPlan;
  assert.equal(summary.scheduledItemCount, weeklyPlan.scheduledItems.length);
  assert.equal(weeklyPlan.status, "active");
  assert.equal(weeklyPlan.weekLabel, "2026-W50");
  assert(existsSync(join(outDir, "knowledge-bundle.json")));
  assert(existsSync(dbPath));
  const prepared = loadPreparedEnglish({ preparedDir, unitIds: ["pu1_u7", "pu1_u8"] });
  const inputs = buildPreparedExerciseInputs({ prepared, plan: weeklyPlan, knowledgeUnits: prepared.backboneUnits });
  const truth = inputs.screenItems.find(({ id }) => id.endsWith(":reading_tf_q1"));
  assert(truth?.promptText.includes("\n\nJenny wants to play football."));
  assert.deepEqual(truth.options, [{ id: "A", text: "True" }, { id: "B", text: "False" }]);
  assert.deepEqual(truth.correctOptionIds, ["A"]);
  const worksheet = inputs.screenItems.find(({ id }) => id === "w:feedback_u7_l3:3:1");
  assert.deepEqual(worksheet?.options[0], { id: "A", text: "is working" });
  assert(inputs.audioSceneClips.every(({ sourceRelPath }) => sourceRelPath?.endsWith(".mp4")));

  const bank = runCli("build-bank", ...common, "--plan", join(outDir, "weekly-plan.json"),
    "--media-root", mediaRoot, "--media-mode", "real", "--bank-id", "track-d", "--version", "v1");
  const zipPath = join(outDir, "track-d-v1.zip");
  const zip = readFileSync(zipPath);
  assert.equal(bank.zipPath, zipPath);
  const verified = verifyPracticeBankZip(zip);
  assert(verified.ok, verified.errors.join("; "));
  assert.equal(runCli("verify-zip", zipPath).ok, true);
  const invalid = join(outDir, "invalid.zip");
  writeFileSync(invalid, "invalid archive");
  assert.equal(spawnSync(process.execPath, ["--import", "tsx", cli, "verify-zip", invalid]).status, 1);

  const { bankData } = verified;
  assert(bankData);
  assert(validateContract("bankData", bankData).ok);
  assert.deepEqual(JSON.parse(readFileSync(join(outDir, "track-d.json"), "utf8")), bankData);
  assert(bankData.questions.some(({ assessmentWeight }) => assessmentWeight === "reading_quiz"));
  const paperTasks = JSON.parse(readFileSync(join(outDir, "paper-tasks.json"), "utf8")) as PaperTaskItem[];
  assert(paperTasks.some(({ unitId }) => unitId === "pu1_u7"));
  assert(paperTasks.some(({ unitId }) => unitId === "pu1_u8"));
  assert(paperTasks.every(({ promptText, sourceAnchor }) => promptText && sourceAnchor));

  const entries = Object.entries(unzipSync(zip));
  const audio = entries.filter(([path]) => path.endsWith(".mp3"));
  const images = entries.filter(([path]) => path.endsWith(".webp"));
  assert(audio.length > 0 && audio.every(([, bytes]) => bytes.length > 1000));
  assert(images.length > 0 && images.every(([, bytes]) => bytes.length > 1000 && bytes.length <= 300 * 1024));
  for (const [path, bytes] of [...audio, ...images]) {
    assert.deepEqual(readFileSync(join(outDir, "review-media", path)), Buffer.from(bytes));
  }
  const html = readFileSync(join(outDir, "review.html"), "utf8");
  assert.match(html, /^<!doctype html>/);
  assert(html.includes("review-media/"));
  assert(html.includes("2026-W50"));
});
