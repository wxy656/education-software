import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { validateContract } from "../../src/contracts/index.js";
import {
  TUTOR_SESSION_PHASES,
  canTransitionSession,
  type TutorSessionPhase,
} from "../../src/modules/index.js";

const execFileAsync = promisify(execFile);

const genericModuleFiles = [
  "src/modules/shared.ts",
  "src/modules/course-understanding/port.ts",
  "src/modules/learner-model/port.ts",
  "src/modules/session-planner/port.ts",
  "src/modules/tutor-runtime/port.ts",
  "src/modules/tutor-runtime/session-phases.ts",
  "src/modules/evidence-engine/port.ts",
  "src/modules/ai-harness/port.ts",
  "src/modules/speech-runtime/port.ts",
];

async function loadText(filePath: string): Promise<string> {
  return readFile(path.resolve(filePath), "utf8");
}

async function loadJson(filePath: string): Promise<unknown> {
  return JSON.parse(await loadText(filePath));
}

test("all seven generic modules expose ports without domain constants", async () => {
  assert.equal(genericModuleFiles.filter((file) => file.endsWith("/port.ts")).length, 7);
  for (const filePath of genericModuleFiles) {
    const source = await loadText(filePath);
    assert.doesNotMatch(source, /小学|儿童|孩子|数学/, filePath);
  }
});

test("Session Planner implementation remains provider and domain independent", async () => {
  for (const filePath of [
    "src/session-planner/draft.ts",
    "src/session-planner/planner.ts",
  ]) {
    const source = await loadText(filePath);
    assert.doesNotMatch(source, /小学|儿童|孩子|数学/, filePath);
    assert.doesNotMatch(
      source,
      /model-providers|remote-api-provider|chrome-built-in-ai/,
      filePath,
    );
  }
});

test("pre-session orchestration preserves deterministic ownership boundaries", async () => {
  for (const filePath of [
    "src/pre-session/coordinator.ts",
    "src/pre-session/types.ts",
  ]) {
    const source = await loadText(filePath);
    assert.doesNotMatch(source, /小学|儿童|孩子|数学/, filePath);
    assert.doesNotMatch(source, /player\.play|applyLearnerRevision|saveLearningEvidence/, filePath);
  }
});

test("post-session orchestration preserves deterministic ownership boundaries", async () => {
  for (const filePath of [
    "src/post-session/coordinator.ts",
    "src/post-session/types.ts",
  ]) {
    const source = await loadText(filePath);
    assert.doesNotMatch(source, /小学|儿童|孩子|数学/, filePath);
    assert.doesNotMatch(source, /player\.play|applyLearnerRevision|saveLearningEvidence/, filePath);
  }
});

test("evidence engine decides evidence without touching storage or providers", async () => {
  const source = await loadText("src/evidence-engine/engine.ts");
  assert.doesNotMatch(source, /小学|儿童|孩子|数学/);
  assert.doesNotMatch(source, /LocalDataStore|applyLearnerRevision|model-providers|ai-harness/);
});

test("in-session runtime remains deterministic and provider-independent", async () => {
  const source = await loadText("src/tutor-runtime/runtime.ts");
  assert.doesNotMatch(source, /小学|儿童|孩子|数学/);
  assert.doesNotMatch(source, /model-providers|LocalDataStore|applyLearnerRevision/);
  assert.match(source, /player\.pause/);
  assert.match(source, /event\.append/);
});

test("generic ports depend only on contracts, shared types, or their own module", async () => {
  for (const filePath of genericModuleFiles.filter((file) => file.endsWith("/port.ts"))) {
    const source = await loadText(filePath);
    const imports = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map(
      (match) => match[1],
    );
    for (const importPath of imports) {
      assert.match(
        importPath ?? "",
        /^(\.\.\/\.\.\/contracts\/index\.js|\.\.\/shared\.js|\.\/session-phases\.js)$/,
        `${filePath} imports disallowed dependency ${importPath}`,
      );
    }
  }
});

test("model orchestration and speech runtime remain separate ports", async () => {
  const aiHarness = await loadText("src/modules/ai-harness/port.ts");
  const speechRuntime = await loadText("src/modules/speech-runtime/port.ts");
  assert.doesNotMatch(aiHarness, /transcribeCourse|startLiveTranscription|synthesize/);
  assert.doesNotMatch(speechRuntime, /TeachingTask|TutorActionProposal|LearnerModel/);
});

test("Tutor Runtime exposes requests, while AI only proposes actions", async () => {
  const aiHarness = await loadText("src/modules/ai-harness/port.ts");
  assert.match(aiHarness, /request_pause/);
  assert.match(aiHarness, /CandidateLearningEvidence/);
  assert.doesNotMatch(aiHarness, /player\.play|player\.pause|applyRevision/);

  const tutorRuntime = await loadText("src/modules/tutor-runtime/port.ts");
  assert.match(tutorRuntime, /player\.play/);
  assert.match(tutorRuntime, /player\.pause/);
});

test("default and primary learning behavior are valid Tutor Profiles", async () => {
  for (const profilePath of [
    "profiles/tutors/default.v1.json",
    "profiles/tutors/primary-math-lower-grades.v1.json",
  ]) {
    const result = validateContract("tutorProfile", await loadJson(profilePath));
    assert.equal(result.ok, true, `${profilePath}:\n${result.errors.join("\n")}`);
  }
});

test("different course domains use the same generic phase graph", async () => {
  const math = (await loadJson(
    "contracts/examples/primary-math.session.json",
  )) as Record<string, any>;
  const language = (await loadJson(
    "contracts/examples/adult-english.session.json",
  )) as Record<string, any>;
  assert.notEqual(
    math.coursePackage.course.profile.subject,
    language.coursePackage.course.profile.subject,
  );

  const sharedFlow: TutorSessionPhase[] = [
    "pre_session",
    "playing",
    "learner_question",
    "tutor_intervention",
    "practice",
    "playing",
    "post_session",
    "completed",
  ];
  for (const course of [math, language]) {
    assert.ok(course.coursePackage.course.courseId);
    for (let index = 1; index < sharedFlow.length; index += 1) {
      assert.equal(
        canTransitionSession(sharedFlow[index - 1]!, sharedFlow[index]!),
        true,
      );
    }
  }
  assert.deepEqual(TUTOR_SESSION_PHASES, [
    "pre_session",
    "playing",
    "listening",
    "learner_question",
    "tutor_intervention",
    "practice",
    "reviewing",
    "post_session",
    "recoverable_failure",
    "completed",
  ]);
});

test("legacy generic entry points no longer contain embedded domain policy", async () => {
  for (const filePath of ["process_course.py", "mvp/server.mjs"]) {
    assert.doesNotMatch(
      await loadText(filePath),
      /小学|儿童|孩子|数学|数的组成|数位|计数器/,
    );
  }
});

test("course-specific seed and transcript corrections enter through external configuration", async () => {
  const temporaryRoot = await mkdtemp(
    path.join(os.tmpdir(), "interactive-learning-course-test-"),
  );
  try {
    const sourceRoot = path.join(temporaryRoot, "source");
    const lessonDirectory = path.join(sourceRoot, "lesson-a");
    const outputRoot = path.join(temporaryRoot, "output");
    const indexFile = path.join(outputRoot, "index.json");
    const seedFile = path.join(temporaryRoot, "knowledge-seed.json");
    const correctionsFile = path.join(temporaryRoot, "corrections.json");
    await mkdir(lessonDirectory, { recursive: true });
    await writeFile(path.join(lessonDirectory, "placeholder.mp4"), "", "utf8");
    await writeFile(
      seedFile,
      JSON.stringify({
        lesson: "lesson-a",
        knowledge_points: [
          {
            id: "configured-concept",
            title: "Configured concept",
            video_start: "00:00:00",
            video_end: "00:00:01",
          },
        ],
      }),
      "utf8",
    );
    await writeFile(
      correctionsFile,
      JSON.stringify({ "raw phrase": "reviewed phrase" }),
      "utf8",
    );

    await execFileAsync("python3", [
      "process_course.py",
      "--root",
      sourceRoot,
      "--output",
      outputRoot,
      "--index",
      indexFile,
      "--skip-video",
      "--knowledge-seed",
      seedFile,
    ]);

    const packageDirectory = path.join(outputRoot, "lesson-a");
    const knowledgePoints = await loadJson(
      path.join(packageDirectory, "knowledge_points.json"),
    );
    assert.equal(
      (knowledgePoints as Record<string, any>).knowledge_points[0].title,
      "Configured concept",
    );

    await writeFile(
      path.join(packageDirectory, "transcript.json"),
      JSON.stringify({
        source: "logical-source",
        segments: [{ start: 0, end: 1, text: "raw phrase" }],
      }),
      "utf8",
    );
    await execFileAsync("python3", [
      "process_course.py",
      "--root",
      sourceRoot,
      "--output",
      outputRoot,
      "--normalize-only",
      "--package-dir",
      packageDirectory,
      "--transcript-corrections",
      correctionsFile,
    ]);
    const transcript = (await loadJson(
      path.join(packageDirectory, "transcript.json"),
    )) as Record<string, any>;
    assert.equal(transcript.segments[0].original_text, "raw phrase");
    assert.equal(transcript.segments[0].text, "reviewed phrase");
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});
