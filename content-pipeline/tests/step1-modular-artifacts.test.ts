import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { CleanSourceBundle, WorkProfile } from "@education-software/contracts/pipeline-protocols";
import { readArtifact, setArtifactManualLock } from "../src/pipeline/artifacts.js";
import { PipelineStateDb } from "../src/pipeline/state-db.js";
import type { OpenAiJsonRequest, OpenAiJsonRequester } from "../src/v6/openai-llm.js";
import { extractLlmWorkProfile, type Step1Options } from "../src/v6/step1-extract.js";
import { repairStep1 } from "../src/v6/step1-repair.js";
import { QualityReportCollector } from "../src/v6/step1-validator.js";

const anchor = (assetId: string) => ({ assetId, localRelPath: assetId + ".pdf", pdfPage: 1 });
const story = { primaryThemeId: "helping_sharing", secondaryThemeIds: [], storyUniverse: null, storyArcNote: null,
  characters: ["Jo"], synopsis: "Jo finds a pen." };
const narrative = { kind: "story", setting: "outside", characters: ["Jo"], events: [], problem: null, resolution: null };
const pen = { subtype: "lexeme", displayText: "pen", prototype: "pen", meaningBrief: "笔", taxonomyRuleId: null, sense: "writing_tool" };
const target = "reader_syllabus_targets";
const visual = "bundle_narrative_story_structure__narrative_concept_context";
const attribution = "assessment_concept_attribution";
const workId = "unit:1";

function bundle(genre: CleanSourceBundle["genre"], metadata: CleanSourceBundle["metadata"], ids: string[]): CleanSourceBundle {
  return { genre, metadata, work: { workId, title: "Jo", seriesId: "series:example", order: 1 },
    sourceAnchors: [anchor(ids[0])], resourceAssets: ids.map(assetId => ({
      assetId, collection: "fixture", trustStatus: "human_verified", localRelPath: assetId + ".pdf",
      mediaKind: assetId === "video" ? "video" : assetId === "script" ? "subtitle" : "pdf", durationMs: 35000,
    })) };
}

function fixture(t: TestContext, respond: (req: OpenAiJsonRequest) => unknown) {
  const artifactsDir = mkdtempSync(join(tmpdir(), "step1-"));
  const stateDb = new PipelineStateDb(join(artifactsDir, "state.sqlite"));
  t.after(() => {
    stateDb.close();
    rmSync(artifactsDir, { recursive: true });
  });
  const calls: string[] = [];
  const requestJson: OpenAiJsonRequester = async <T>(req: OpenAiJsonRequest) => {
    calls.push(req.schemaName);
    return await respond(req) as T;
  };
  const cacheDir = join(artifactsDir, ".cache");
  const path = (type: string) => join(artifactsDir, type, encodeURIComponent(workId) + ".json");
  const options: Step1Options = { semanticMode: "llm", cacheDir, artifactsDir, stateDb, requestJson };
  const reset = () => {
    calls.length = 0;
    rmSync(cacheDir, { recursive: true, force: true });
  };
  return { path, calls, reset, options, stateDb };
}

function reader(word = "pen") {
  return bundle("graded_reader", { book: anchor("book"), uniqueStoryPages: [{ pdfPage: 1, text: "Jo finds a pen." }],
    lessonPlan: { sourceAnchor: anchor("plan"), wordCount: 4, phonicsOrWordWork: [],
      vocabulary: { storyWords: [word], highFrequencyWords: [] } },
    quizFlags: {}, quiz: { objectiveQuestions: [{ itemNo: 1, stem: "What did Jo find?", options: ["A. Pen", "B. Milk"],
      correctOptionId: "A", sourceAnchor: anchor("quiz") }] },
  }, ["book", "plan", "quiz"]);
}

function readerReply(schemaName: string, word = "pen") {
  if (schemaName === target) return { strategyIds: [], unmappedStrategies: [],
    targets: [{ ...pen, sourceText: word, displayText: word, prototype: word }] };
  if (schemaName === visual) return { ...story, discourseProfile: narrative, instances: [], chunks: [] };
  assert.equal(schemaName, attribution);
  return { attributions: [{ atomId: "Q1", conceptIds: ["C1"], strategyIds: [] }] };
}

test("RAZ saves parallel visual results and restores target diagnostics after attribution failure", async t => {
  const started = Promise.withResolvers<void>();
  let fail = true;
  const { path, calls, reset, options, stateDb } = fixture(t, async ({ schemaName }) => {
    if (schemaName === target) return { strategyIds: [], unmappedStrategies: [], targets: [] };
    if (schemaName === visual) await started.promise;
    if (schemaName === attribution && fail) {
      assert.ok(calls.includes(visual));
      started.resolve();
      throw new Error("attribution failed");
    }
    return readerReply(schemaName);
  });
  await assert.rejects(extractLlmWorkProfile(reader(), options), /attribution failed/);
  for (const type of ["targets", "story", "context"]) assert.equal(readArtifact(path(type))?.artifactType, type);
  const warnings = readArtifact(path("targets"))!.diagnostics.filter(d => d.queue === "reviewQueue");
  assert.equal(warnings.length, 1);
  reset();
  fail = false;
  const quality = new QualityReportCollector();
  const profile = await extractLlmWorkProfile(reader(), { ...options, quality });
  assert.deepEqual(calls, [attribution]);
  assert.deepEqual(quality.reviewQueue, warnings.map(d => d.entry));
  assert.ok(profile.appearances.some(a => a.pedagogicalRole === "unit_assessment"));
  const assembled = readArtifact<WorkProfile>(path("profiles"))!;
  assert.deepEqual(assembled.data, JSON.parse(JSON.stringify(profile)));
  assert.equal(assembled.dependencies.context, readArtifact(path("context"))!.contentDigest);
  assert.equal(stateDb.getArtifact(assembled.artifactId)?.contentDigest, assembled.contentDigest);
});

test("RAZ resumes a partial attribution artifact using stable atom IDs", async t => {
  const input = reader();
  const questions = Array.from({ length: 27 }, (_, i) => ({ itemNo: i + 1, stem: "Question " + (i + 1),
    options: ["A. Pen", "B. Milk"], correctOptionId: "A", sourceAnchor: anchor("quiz") }));
  input.metadata!.quiz = { objectiveQuestions: questions };
  const batches: string[][] = [];
  const { path, calls, reset, options } = fixture(t, ({ schemaName, userPrompt }) => {
    if (schemaName !== attribution) return readerReply(schemaName);
    const items: { atomId: string; prompt: string }[] = JSON.parse(userPrompt).input.items;
    batches.push(items.map(item => item.prompt));
    if (batches.length === 2) throw new Error("batch failed");
    return { attributions: items.map(({ atomId }) => ({ atomId, conceptIds: ["C1"], strategyIds: [] })) };
  });
  await assert.rejects(extractLlmWorkProfile(input, options), /batch failed/);
  assert.equal(Object.keys(readArtifact<{ byAtomId: object }>(path("attributions"))!.data.byAtomId).length, 25);
  reset();
  questions[4].stem = "Changed";
  const profile = await extractLlmWorkProfile(input, options);
  assert.deepEqual(calls, [attribution]);
  assert.deepEqual(batches.at(-1), ["Changed", "Question 26", "Question 27"]);
  assert.equal(profile.appearances.filter(a => a.pedagogicalRole === "unit_assessment").length, 27);
});

test("RAZ invalidates dependents on changed targets and ignores model and endpoint changes", async t => {
  let word = "pen";
  const { path, calls, reset, options } = fixture(t, ({ schemaName }) => readerReply(schemaName, word));
  await extractLlmWorkProfile(reader(), options);
  const previous = readArtifact(path("story"))!;
  reset();
  word = "pencil";
  await extractLlmWorkProfile(reader(word), options);
  assert.deepEqual(calls.sort(), [target, visual, attribution].sort());
  assert.notEqual(previous.inputDigest, readArtifact(path("story"))!.inputDigest);
  reset();
  await extractLlmWorkProfile(reader(word), { ...options,
    llmConfig: { model: "another", baseUrl: "https://other.test", apiKey: "test", timeoutMs: 1000 } });
  assert.deepEqual(calls, []);
});

test("PU resumes by itemRef after insertion and runs both batches alongside video mapping", async t => {
  const question = (i: number) => ({ itemRef: "w:guide:" + i, sourceAnchor: { ...anchor("guide"), originalItemNo: String(i) },
    originalInteractionType: "single_choice", category: "adaptation", displayPrompt: "Question " + i,
    options: ["A. Pen", "B. Milk"], answerKey: "A" });
  const items = Array.from({ length: 30 }, (_, i) => question(i + 1));
  const input = bundle("structured_textbook", { books: [], items, conflicts: {},
    documents: [{ assetId: "guide", title: "Guide", kind: "guide", sourceAnchor: anchor("guide"), vocabulary: [{ term: "pen", meaning: "笔" }] }],
    videos: [{ assetId: "video", title: "Teaching", ajIndex: 1, lessonRole: "teaching" }],
  }, ["guide", "video"]);
  const batches: string[][] = [];
  const started = Promise.withResolvers<void>();
  const { path, calls, reset, options } = fixture(t, async ({ schemaName, userPrompt }) => {
    if (schemaName.startsWith("bundle_")) return { ...story, concepts: [{ ...pen, targetIndex: 0 }],
      targets: [{ assetId: "guide", displayText: "pen", examples: [] }], storyline: null,
      discourseProfile: { kind: "textbook_unit", topic: "Tools", objectives: [] } };
    if (schemaName === "course_video_mapping") {
      await started.promise;
      return { bindings: [{ atomId: "V1", conceptIds: ["C1"] }] };
    }
    const rows: typeof items = JSON.parse(userPrompt).input.items;
    batches.push(rows.map(row => row.displayPrompt));
    if (rows.length === 25) await started.promise;
    if (rows.length === 5) {
      assert.ok(calls.includes("course_video_mapping"));
      started.resolve();
      throw new Error("second batch");
    }
    return { links: rows.map(({ itemRef }) => ({ itemRef, conceptIds: ["C1"], skillDimensionIds: [], evidence: "pen" })), traps: [] };
  });
  await assert.rejects(extractLlmWorkProfile(input, options), /second batch/);
  assert.equal(Object.keys(readArtifact<{ items: object }>(path("item-tags"))!.data.items).length, 25);
  assert.equal(readArtifact(path("syllabus"))!.inputDigest, readArtifact(path("concepts"))!.inputDigest);
  assert.ok(readArtifact(path("video-bindings")));
  reset();
  items.unshift(question(0));
  const result = await extractLlmWorkProfile(input, options);
  assert.deepEqual(calls, ["tag_assessment_concepts"]);
  assert.deepEqual(batches.at(-1), [0, 26, 27, 28, 29, 30].map(i => "Question " + i));
  assert.equal(result.appearances.filter(a => a.pedagogicalRole === "deliberate_practice").length, 31);
  reset();
  items[10].answerKey = "B";
  await extractLlmWorkProfile(input, options);
  assert.deepEqual(calls, ["tag_assessment_concepts"]);
  assert.deepEqual(batches.at(-1), ["Question 10"]);
});

for (const genre of ["chapter_book", "authentic_video"] as const) test(genre + " reassembles independent visual outputs", async t => {
  const chapter = genre === "chapter_book";
  const text = "Jo finds a pen.";
  const input = chapter ? bundle(genre, { book: anchor("book"),
    chapters: [{ chapterNo: 1, title: "One", startPdfPage: 1, endPdfPage: 1, cleanText: text, wordCount: 4 }],
    pageText: [{ pdfPage: 1, text }], checkpoints: [], chunks: [] }, ["book"])
    : bundle(genre, { video: anchor("video"), transcript: anchor("script"), audioSyncStatus: "unverified",
      cleanedCues: [1, 2, 3].map(index => ({ index, startMs: index * 5000, endMs: index * 5000 + 4000, text, isIntro: false })),
    }, ["video", "script"]);
  const { path, calls, reset, options } = fixture(t, () => chapter ? {
    ...story, strategyIds: [], discourseProfile: narrative, concepts: [], checkpoints: [{ chapterNo: 1, startPdfPage: 1, endPdfPage: 1,
      detailCheckQuestionEn: "What?", causeEffectOrInferenceQuestionEn: "Why?", expectedKeyPointsZh: ["笔"],
      oralRetellPromptEn: "Retell.", targetSentenceFrames: ["Jo finds __."] }],
  } : { ...story, concepts: [], discourseProfile: { kind: "video_episode", scenes: ["Outside"], coreEvent: "Find", punchline: null },
    goldenClips: [1, 2, 3].map(i => ({ startCueIndex: i, endCueIndex: i, listeningSkillId: "audio_visual_mapping",
      listeningFocusNote: "Listen", sceneSummary: "Find " + i })) });
  const profile = await extractLlmWorkProfile(input, options);
  assert.equal(calls.length, 1);
  assert.deepEqual(readArtifact(path("context"))!.data, { concepts: [] });
  assert.equal("concepts" in readArtifact<object>(path("story"))!.data, false);
  if (chapter) assert.ok(readArtifact(path("scaffolds")));
  reset();
  rmSync(path("profiles"));
  assert.deepEqual(await extractLlmWorkProfile(input, options), profile);
  assert.deepEqual(calls, []);
});

test("force preserves a locked module", async t => {
  const { path, options, calls, reset } = fixture(t, ({ schemaName }) => readerReply(schemaName));
  await extractLlmWorkProfile(reader(), options);
  const locked = setArtifactManualLock(path("targets"), { locked: true });
  reset();
  await extractLlmWorkProfile(reader(), { ...options, force: true });
  assert.deepEqual(readArtifact(path("targets")), locked);
  assert.deepEqual(calls.sort(), [visual, attribution].sort());
});

for (const repairOptions of [{}, { lockRepaired: true }]) test(
  `repair updates context and assembled profile with ${repairOptions.lockRepaired ? "explicit locking" : "no lock by default"}`, async t => {
  const { path, options } = fixture(t, ({ schemaName }) => {
    if (schemaName === "repair_reader_quote") return { repair: { pdfPage: 1, surfaceForm: "pen", quote: "Jo finds a pen." } };
    if (schemaName !== visual) return readerReply(schemaName);
    return { ...readerReply(visual), instances: [{ conceptId: "C1", pdfPage: 1, quote: "Missing pen.", surfaceForm: "pen",
      contextBrief: "Jo", collocationTarget: null }] };
  });
  await extractLlmWorkProfile(reader(), options);
  const stats = await repairStep1([reader()], options.artifactsDir!, { ...options, ...repairOptions });
  assert.equal(stats.corrected, 1);
  for (const type of ["context", "profiles"]) {
    const artifact = readArtifact(path(type))!;
    assert.equal(!!artifact.manualLock?.locked, !!repairOptions.lockRepaired);
    assert.equal(options.stateDb!.getArtifact(artifact.artifactId)?.status, repairOptions.lockRepaired ? "locked" : "ready");
  }
  const context = readArtifact<{ instances: { quote: string }[] }>(path("context"))!;
  assert.equal(context.data.instances[0].quote, "Jo finds a pen.");
  assert.equal(readArtifact(path("profiles"))!.dependencies.context, context.contentDigest);
});
