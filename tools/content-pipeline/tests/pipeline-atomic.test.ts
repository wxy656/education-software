import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { cachedTask } from "../src/v6/semantic-cache.js";
import { refineWithLlm } from "../src/v6/step2-llm.js";
import { Type } from "@sinclair/typebox";
import { DEFAULT_ENGLISH_TAXONOMIES, writeKnowledgeGraphSqlite } from "@education-software/knowledge-graph";
import {
  assembleLlmBundle, extractWorkProfileAsync, enrichReaderPacks, executePipelineStep, inspectGraphCatalog, inspectMaterial, planMaterial, readingCapabilities, resolveAudioTranscript,
  runBundledLlmStep, splitBundleOutput, synthesizeSpeechWithTiming, transcribeAudioRemote,
  type AtomicCapability, type ExecutionPlan, type OpenAiJsonRequest,
} from "../src/v6/index.js";

function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "atomic-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const runtime = { hasFfmpeg: true, hasLocalWhisper: true, hasRemoteAsr: true, hasRemoteTts: true, hasLlmText: true, hasLlmVision: true };
const ids = { seriesId: "series:test", workId: "one" };
const steps = (plan: ExecutionPlan) => plan.steps.map(s => [s.kind, s.executor, ...s.capabilityIds]);

test("page text and narration determine the reader route and satisfied atoms", async () => {
  const scan = await inspectMaterial({ ...ids, isScannedPdf: true });
  const book = await inspectMaterial({ ...ids, hasPdfTextLayer: true, hasAudio: true });
  const goals = ["reader_pack"] as const;
  const enrich = ["translate_sentences", "extract_word_phrase_gloss"];
  assert.deepEqual(steps(planMaterial(scan, { runtime, goals: [...goals] })), [
    ["bundled_llm", "llm_vision", "ocr_page_text", ...enrich], ["single", "remote_tts", "audio_tts_synthesize"],
  ]);
  assert.deepEqual(steps(planMaterial(book, { runtime, goals: [...goals] })), [
    ["bundled_llm", "llm_text", ...enrich], ["single", "local_align", "audio_align_known_text"],
  ]);
  const ready = planMaterial({ ...book, audioTimingsReady: true, sentencesTranslated: true, wordGlossesReady: true,
    phraseGlossesReady: true }, { runtime, goals: [...goals] });
  assert.deepEqual(ready.steps, []);
  assert.deepEqual(ready.satisfiedCapabilities, [...enrich, "audio_align_known_text"]);
  const blocked = planMaterial(scan, { runtime: { ...runtime, hasLlmVision: false }, goals: [...goals] });
  assert.equal(blocked.steps.length, 0);
  assert.equal(blocked.skippedCapabilities.length, 4);
});

test("visual assessment bundles digitization with tagging before synthesizing missing audio", async () => {
  const inspection = await inspectMaterial({ ...ids, assessmentItemCount: 2, hasVisualItems: true, missingListeningAudioCount: 1 });
  const plan = planMaterial(inspection, { runtime, goals: ["assessment_pack"] });
  assert.deepEqual(steps(plan), [
    ["bundled_llm", "llm_vision", "digitize_assessment_items", "tag_assessment_concepts"],
    ["single", "remote_tts", "audio_tts_synthesize"],
  ]);
  const digitized = { atomId: "q", prompt: "Listen", instruction: null, audioScript: "cat", options: null,
    correctOptionIds: null, matchingPairs: null, wordCards: null, expectedSpeechTexts: null, oralRubric: null, acceptedAnswers: null };
  const slices = await executePipelineStep(plan.steps[0], {
    stageName: "assessment", scope: ids.workId, input: { items: [{ atomId: "q" }] },
    stage: { semanticMode: "llm", requestJson: async () => ({ items: [{ ...digitized, conceptIds: ["cat"] }] }) },
  });
  assert.deepEqual(slices.digitize_assessment_items, { items: [digitized] });
  assert.deepEqual(slices.tag_assessment_concepts, { items: [{ atomId: "q", conceptIds: ["cat"] }] });
  const ready = planMaterial({ ...inspection, assessmentsDigitized: true, assessmentConceptsTagged: true,
    missingListeningAudioCount: 0 }, { runtime, goals: ["assessment_pack"] });
  assert.deepEqual(ready.steps, []);
});

test("reader enrichment accepts the legacy cache without a configured requester", async t => {
  const readerPacksDir = temporary(t), cacheDir = join(readerPacksDir, "cache");
  const sentences = [{ sentenceIndex: 0, text: "Go!" }];
  writeFileSync(join(readerPacksDir, "one.json"), JSON.stringify({ ...ids, pages: [
    { pageNumber: 1, text: "Go!", sentences, tokens: [{ text: "Go", isWord: true }] },
  ] }));
  const batch = [{ pageNumber: 1, sentences, words: ["go"] }];
  await cachedTask({ semanticMode: "llm", cacheDir }, "enrich-readers", "one", "book", "v1", {}, batch,
    () => undefined, async () => ({ pages: [{ pageNumber: 1, sentences: [{ sentenceIndex: 0, translationZh: "走！" }],
      wordGlosses: { go: "走" }, phraseGlosses: {} }] }));
  const summary = await enrichReaderPacks({ readerPacksDir, cacheDir });
  assert.equal(summary.booksCached, 1);
  assert.equal(summary.sentencesTranslated, 1);
  assert.equal(summary.missingWords, 0);
});

test("unsubtitled video transcodes before one speech pass and a vision bundle", async t => {
  const videoPath = join(temporary(t), "clip.mp4");
  writeFileSync(videoPath, "mp4v");
  const video = await inspectMaterial({ ...ids, videoPath });
  for (const hasRemoteAsr of [true, false]) {
    assert.deepEqual(steps(planMaterial(video, { runtime: { ...runtime, hasRemoteAsr } })), [
      ["single", "local_media", "video_compat_transcode"],
      ["single", hasRemoteAsr ? "remote_asr" : "local_align", "audio_asr_transcribe"],
      ["bundled_llm", "llm_vision", "video_scene_clips", "video_language_concepts"],
    ]);
  }
  const videoCachePath = join(dirname(videoPath), "cached.mp4");
  writeFileSync(videoCachePath, "avc1");
  assert.ok((await inspectMaterial({ ...ids, videoPath, videoCachePath })).videoCacheReady);
});

test("atomic cache requests only new fields and splits keyed arrays", async t => {
  const cacheDir = temporary(t);
  const caps = ["alpha", "beta", "gamma"].map((id): AtomicCapability => ({
    id, goal: "pedagogy", granularity: "work", inputKey: "story", requires: [], produces: [id],
    resolveExecutor: () => "llm_text", applicable: () => true, isSatisfied: () => false,
    promptFragment: ctx => `Extract ${id} in ${ctx.lang}`, schemaFields: { [id]: Type.String() },
  }));
  const requests: OpenAiJsonRequest[] = [];
  const requestJson = async (request: OpenAiJsonRequest) => {
    requests.push(request);
    return requests.length === 1 ? { alpha: "a", beta: "b" } : { gamma: "c" };
  };
  const run = (capabilities: AtomicCapability[]) => runBundledLlmStep({ stage: { semanticMode: "llm", cacheDir, requestJson },
    input: { text: "a story" }, stageName: "test", scope: "book", ctx: { lang: "English" }, capabilities });
  assert.deepEqual(await run(caps.slice(0, 2)), { alpha: { alpha: "a" }, beta: { beta: "b" } });
  assert.deepEqual(await run(caps), { alpha: { alpha: "a" }, beta: { beta: "b" }, gamma: { gamma: "c" } });
  await run(caps);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map(r => r.schemaName), ["bundle_alpha__beta", "gamma"]);
  for (const [index, request] of requests.entries()) {
    const fields = index ? ["gamma"] : ["alpha", "beta"];
    assert.deepEqual(Object.keys((request.schema as { properties: object }).properties), fields);
    for (const { id } of caps) assert.equal(request.systemPrompt.includes(`Extract ${id} in English`), fields.includes(id));
  }
  assert.deepEqual(readdirSync(join(cacheDir, "atomic")).sort(), ["alpha", "beta", "gamma"]);
  const { schema } = assembleLlmBundle(readingCapabilities);
  assert.deepEqual(Object.keys(schema.properties.pages.items.properties),
    ["pageNumber", "text", "sentences", "wordGlosses", "phraseGlosses"]);
  const split = splitBundleOutput(readingCapabilities, { pages: [{ pageNumber: 4, text: "hi", sentences: [], wordGlosses: {} }] });
  assert.deepEqual(split.ocr_page_text, { pages: [{ pageNumber: 4, text: "hi" }] });
  assert.deepEqual(split.translate_sentences, { pages: [{ pageNumber: 4, sentences: [] }] });
});

test("one multipart request yields cached text and timestamps, TTS measures returned audio", async t => {
  const cacheDir = temporary(t), audioPath = join(cacheDir, "source.wav");
  const wav = Buffer.alloc(44 + 16000);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(16000, 40);
  writeFileSync(audioPath, wav);
  let calls = 0;
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer key");
    if (req.url === "/audio/speech") return res.end(wav);
    calls++;
    assert.equal(req.url, "/audio/transcriptions");
    assert.match(req.headers["content-type"]!, /multipart\/form-data/);
    let body = "";
    for await (const chunk of req) body += chunk;
    assert.match(body, /name="response_format"\s+verbose_json/);
    assert.match(body, /name="timestamp_granularities\[\]"\s+word/);
    res.end(JSON.stringify({ text: "Hello", duration: 1, words: [{ word: "Hello", start: 0.1, end: 0.7 }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const asrConfig = { baseUrl: `http://127.0.0.1:${addr.port}`, apiKey: "key", cacheDir };
  const transcript = await transcribeAudioRemote(audioPath, asrConfig);
  assert.deepEqual(transcript, { source: "remote_asr", text: "Hello", durationMs: 1000, words: [{ word: "Hello", startMs: 100, endMs: 700 }] });
  assert.deepEqual(await resolveAudioTranscript({ audioPath, asrConfig }), transcript);
  assert.equal(await resolveAudioTranscript({ audioPath: join(cacheDir, "absent"), knownText: "Hello", asrConfig }), null);
  assert.equal(calls, 1);
  const outputPath = join(cacheDir, "spoken.mp3");
  const speech = await synthesizeSpeechWithTiming({ ...asrConfig, provider: "openai", text: "Hello", outputPath });
  assert.equal(speech.durationMs, 1000);
  assert.deepEqual(speech.words, [{ word: "Hello", startMs: 0, endMs: 1000 }]);
  assert.deepEqual(readFileSync(outputPath), wav);
});

test("catalog and plan CLI read existing pack, electronic exercises and series edges without writes", async t => {
  const root = temporary(t), graphDb = join(root, "graph.sqlite");
  const { seriesId, workId } = ids;
  const sourceAnchor = { assetId: "pdf" };
  const atomId = "question";
  const conceptIds = ["cat", "pet"];
  writeKnowledgeGraphSqlite(graphDb, {
    schemaVersion: "1.0.0", generatedAt: new Date().toISOString(), taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
    series: [{ seriesId, subjectId: "english", title: "Books", genre: "graded_reader" }],
    works: [{ ...ids, title: "Book", order: 1, themeIds: [], skillDimensionIds: [], strategyIds: [], synopsis: "A cat." }],
    atoms: [{ atomId, workId, sourceAnchor, atomType: "reader_quiz_item", order: 1, origin: "native", trustStatus: "human_verified" }],
    resourceAssets: [{ assetId: "pdf", mediaKind: "pdf", collection: "test", localRelPath: "one.pdf", trustStatus: "human_verified" }],
    conceptAliases: [], traps: [], concepts: conceptIds.map(conceptId => ({ conceptId, language: "en", subtype: "lexeme", prototype: conceptId })),
    appearances: conceptIds.map(conceptId => ({ atomId, conceptId, sourceAnchor, pedagogicalRole: "deliberate_practice", clarity: 1 })),
    edges: [{ fromId: "pet", toId: "cat", type: "extends" }],
    exerciseSets: [{ ...ids, setId: "set", setKind: "lesson_practice", subjectId: "english", unitId: "unit",
      unitTitle: "Unit", title: "Questions", modalityCounts: { listening: 1 }, itemCount: 1, conceptIds, skillDimensionIds: [],
      sections: [{ sectionNo: "1", title: "Listen", items: [{ atomId, sourceAnchor, itemId: "q", itemKey: "q", itemNo: "1",
        sectionNo: "1", order: 1, interactionFormId: "single_choice", prompt: "Listen", modality: "listening",
        conceptIds, skillDimensionIds: [], audioScript: "cat", correctOptionIds: ["A"],
        options: [{ optionId: "A", text: "cat" }, { optionId: "B", text: "dog" }] }] }] }],
  });
  const packs = join(root, "reader-packs");
  mkdirSync(packs);
  writeFileSync(join(root, "one.mp3"), "speech");
  writeFileSync(join(packs, "one.json"), JSON.stringify({ ...ids, pageCount: 1, audioRelPath: "one.mp3",
    pages: [{ pageNumber: 1, text: "Cat", audioStartMs: 0, audioEndMs: 500, wordGlosses: { cat: "猫" }, phraseGlosses: {},
      tokens: [{ text: "Cat", isWord: true }], sentences: [{ text: "Cat", translationZh: "猫", startMs: 0, endMs: 500 }] }] }));
  const config = join(root, "pipeline.json");
  writeFileSync(config, JSON.stringify({ semanticMode: "llm", llm: { apiKey: "fixture-secret", model: "test", baseUrl: "https://example.test/v1" } }));
  const before = readdirSync(root);
  const [inspection] = await inspectGraphCatalog({ graphDb, mediaRoot: root });
  assert.equal(inspection.missingListeningAudioCount, 1);
  assert.ok(inspection.assessmentsDigitized && inspection.assessmentConceptsTagged && inspection.conceptsReady);
  assert.deepEqual(inspection.edgeTypes, ["extends"]);
  const output = execFileSync(process.execPath, ["--import", "tsx", "src/v6/graph-cli.ts", "plan", "--graph-db", graphDb,
    "--config", config, "--llm-model", "override", "--media-root", root, "--series", seriesId, "--work-ids", workId, "--goals", "reader_pack,assessment_pack", "--json"], { encoding: "utf8" });
  const plans: ExecutionPlan[] = JSON.parse(output);
  assert.ok(plans[0].runtime.hasLlmVision && plans[0].runtime.hasLlmText);
  assert.doesNotMatch(output, /fixture-secret/);
  assert.deepEqual(plans.map(p => p.inspection), [inspection]);
  assert.deepEqual(plans[0].satisfiedCapabilities, ["translate_sentences", "extract_word_phrase_gloss",
    "digitize_assessment_items", "tag_assessment_concepts", "audio_align_known_text"]);
  assert.deepEqual(readdirSync(root), before);
});

test("a wave bundles compatible non-adjacent capabilities", async () => {
  const inspection = await inspectMaterial(ids);
  const capabilities = ["one", "two", "three"].map((id): AtomicCapability => ({
    id, goal: "pedagogy", granularity: "work", inputKey: id === "two" ? "other" : "shared",
    produces: [id], requires: [], applicable: () => true, isSatisfied: () => false, resolveExecutor: () => "llm_text",
  }));
  assert.deepEqual(steps(planMaterial(inspection, { runtime, capabilities })), [
    ["bundled_llm", "llm_text", "one", "three"], ["single", "llm_text", "two"],
  ]);
});

test("an illustration needs neither speech recognition nor glosses", async t => {
  const readerPacksDir = temporary(t);
  writeFileSync(join(readerPacksDir, "one.json"), JSON.stringify({ ...ids, pageCount: 2, pages: [
    { pageNumber: 1, text: "Cat", tokens: [{ text: "Cat", isWord: true }], wordGlosses: { cat: "猫" }, phraseGlosses: {},
      audioStartMs: 0, audioEndMs: 500, sentences: [{ text: "Cat", translationZh: "猫", startMs: 0, endMs: 500 }] },
    { pageNumber: 2, text: " ", tokens: [], sentences: [], audioStartMs: 500, audioEndMs: 600 },
  ] }));
  const inspection = await inspectMaterial({ ...ids, readerPacksDir });
  assert.ok(inspection.pageTextReady && inspection.hasAudio);
  const plan = planMaterial(inspection, { runtime, goals: ["media_compat", "reader_pack"] });
  assert.deepEqual(plan.steps, []);
  assert.ok(plan.satisfiedCapabilities.includes("extract_word_phrase_gloss"));
  assert.equal((await enrichReaderPacks({ readerPacksDir })).booksEnriched, 0);
});

test("lecture videos skip ASR and only academic series plan progression edges", async () => {
  const lecture = await inspectMaterial({ ...ids, genre: "structured_textbook", hasVideo: true, hasAudio: true });
  const scheduled = planMaterial(lecture, { runtime }).steps.flatMap(s => s.capabilityIds);
  assert.ok(scheduled.includes("course_video_mapping"));
  assert.ok(!scheduled.includes("audio_asr_transcribe"));
  for (const genre of ["authentic_video", "chapter_book"] as const) {
    const inspection = await inspectMaterial({ ...ids, genre, seriesConceptCount: 3 });
    assert.deepEqual(steps(planMaterial(inspection, { runtime, goals: ["knowledge_graph"] })),
      [["single", "llm_text", "graph_edge_confusable"]]);
  }
});

test("a reader without items omits attribution and reuses the cached story on a context miss", async t => {
  const cacheDir = temporary(t);
  const book = { assetId: "book", localRelPath: "book.pdf" };
  const audio = { assetId: "audio", localRelPath: "audio.mp3" };
  const reader = {
    genre: "graded_reader" as const, work: { ...ids, title: "Cats", order: 1 }, sourceAnchors: [book],
    metadata: { book, audio, lessonPlan: { sourceAnchor: book, vocabulary: {} },
      uniqueStoryPages: [{ pdfPage: 1, rotationDegrees: 0, text: "A cat." }] },
    resourceAssets: [book, audio].map(asset => ({ ...asset, mediaKind: asset === book ? "pdf" as const : "audio" as const,
      collection: "test", trustStatus: "human_verified" as const })),
  };
  const calls: string[][] = [];
  const options = { semanticMode: "llm" as const, cacheDir, requestJson: async (request: OpenAiJsonRequest) => {
    const keys = Object.keys((request.schema as { properties: object }).properties);
    calls.push(keys);
    if (keys.includes("targets")) return { targets: [], strategyIds: [], unmappedStrategies: [] };
    assert.doesNotMatch(request.systemPrompt + request.userPrompt + JSON.stringify(request.schema), /attributions|Quiz|Worksheet|quizFlags/);
    assert.ok(!("items" in JSON.parse(request.userPrompt).input));
    const context = { instances: [], chunks: [] };
    if (!keys.includes("discourseProfile")) return context;
    return { ...context, primaryThemeId: "daily_routines", secondaryThemeIds: [], storyUniverse: null,
      characters: [], synopsis: "A cat.", storyArcNote: null,
      discourseProfile: { kind: "nonfiction", topic: "Cats", mainIdea: "Cats", supportingDetails: [], structure: "Description" } };
  } };
  const profile = await extractWorkProfileAsync(reader, options);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes("discourseProfile") && calls[1].includes("chunks"));
  rmSync(join(cacheDir, "atomic", "narrative_concept_context"), { recursive: true });
  assert.deepEqual(await extractWorkProfileAsync(reader, options), profile);
  assert.deepEqual(calls.slice(2), [["instances", "chunks"]]);
});

test("graph refinement sends only missing edge candidates and keeps cached edges", async t => {
  const cacheDir = temporary(t);
  const calls: string[][] = [];
  const options = { semanticMode: "llm" as const, cacheDir, requestJson: async (request: OpenAiJsonRequest) => {
    const keys = Object.keys((request.schema as { properties: object }).properties);
    assert.deepEqual(Object.keys(JSON.parse(request.userPrompt)), keys);
    calls.push(keys);
    return Object.fromEntries(keys.map(key => [key, [{ fromId: "a", toId: "b" }]]));
  } };
  async function build() {
    const graph: Parameters<typeof refineWithLlm>[0] = {
      schemaVersion: "1.0.0", generatedAt: new Date().toISOString(),
      series: { seriesId: ids.seriesId, genre: "structured_textbook", title: "Course", subjectId: "english" },
      works: [], atoms: [], appearances: [], edges: [], traps: [], resourceAssets: [], conceptAliases: [],
      concepts: ["a", "b"].map(conceptId => ({ conceptId, language: "en", subtype: "grammar", prototype: conceptId })),
      taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
    };
    await refineWithLlm(graph, [], options);
    return graph.edges;
  }
  const edges = await build();
  assert.deepEqual(edges.map(e => e.type), ["requires", "extends"]);
  rmSync(join(cacheDir, "atomic", "graph_edge_extends"), { recursive: true });
  assert.deepEqual(await build(), edges);
  assert.deepEqual(calls, [["requires", "extends"], ["extends"]]);
});
