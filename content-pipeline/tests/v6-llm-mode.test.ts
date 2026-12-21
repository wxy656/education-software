import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { GraphConcept } from "@education-software/contracts/graph-protocol";
import type { CleanSourceBundle, WorkProfile } from "@education-software/contracts/pipeline-protocols";
import { planVocabulary } from "../src/v6/extract-readers.js";
import { checkClips, checkTerms, checkThemes, validatedTask } from "../src/v6/step1-validator.js";
import { assembleKnowledgeGraphPackage, DEFAULT_ENGLISH_TAXONOMIES } from "@education-software/knowledge-graph";
import { repairStep1 } from "../src/v6/step1-repair.js";
import { runGraphCli } from "../src/v6/graph-cli.js";
import {
  buildSeriesGraphAsync, buildShelfBridgeWithMode, checkOpenAiReady, extractWorkProfile, extractWorkProfileAsync,
  QualityReportCollector, readPipelineConfig, renderPdfContactSheets, renderPdfPages, renderVideoStoryboard, requestOpenAiJson, resolveOpenAiConfig,
  createTaskScheduler, runWeightedPool, resolvePipelineConfig, SemanticConfigError, writePipelineConfig, type OpenAiJsonRequest, type OpenAiJsonRequester,
} from "../src/v6/index.js";

function fixtureDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "v6-llm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function serve(t: TestContext, handle: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const server = createServer((req, res) => {
    Promise.resolve().then(() => handle(req, res)).catch(error => {
      t.diagnostic(String(error.stack ?? error));
      res.writeHead(500).end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}/v1`;
}

function requester(fn: (request: OpenAiJsonRequest) => unknown): OpenAiJsonRequester {
  return async <T>(request: OpenAiJsonRequest) => fn(request) as T;
}

test("weighted workers take the heaviest remaining work and return input order", async () => {
  const starts: number[][] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const results = await runWeightedPool([1, 3, 5, 3], {
    concurrency: 2, weight: n => n,
    worker: async (n, { index, workerId }) => {
      starts.push([index, workerId]);
      if (n === 5) await held;
      if (n === 1) release();
      return index;
    },
  });
  assert.deepEqual(starts, [[2, 1], [1, 2], [3, 2], [0, 2]]);
  assert.deepEqual(results, [0, 1, 2, 3]);
});

test("concurrency resolves CLI over file over default and rejects out-of-range values", t => {
  const configPath = join(fixtureDir(t), "pipeline.json");
  assert.equal(resolvePipelineConfig().concurrency, 4);
  writePipelineConfig(configPath, { semanticMode: "rule", concurrency: 6 });
  assert.equal(resolvePipelineConfig({ configPath }).concurrency, 6);
  assert.equal(resolvePipelineConfig({ configPath, concurrencyOverride: "2" }).concurrency, 2);
  for (const concurrency of [0, 17]) {
    assert.throws(() => resolvePipelineConfig({ concurrencyOverride: String(concurrency) }), SemanticConfigError);
    assert.throws(() => writePipelineConfig(configPath, { semanticMode: "rule", concurrency }), SemanticConfigError);
  }
});

test("semantic mode is explicit, validates credentials, and merges defined overrides", async t => {
  const configPath = join(fixtureDir(t), "pipeline.json");
  const config = { semanticMode: "llm", llm: { baseUrl: "https://example.test/v1/", model: "configured", apiKeyEnv: "PIPELINE_KEY" } } as const;
  writePipelineConfig(configPath, config);
  assert.deepEqual(JSON.parse(JSON.stringify(readPipelineConfig(configPath))), config);
  assert.deepEqual(resolvePipelineConfig({ configPath, llmOverride: { model: "override", baseUrl: undefined }, env: { PIPELINE_KEY: "secret" } }), {
    concurrency: 4, semanticMode: "llm", llm: { baseUrl: "https://example.test/v1", model: "override", apiKey: "secret", timeoutMs: 120_000 },
  });
  assert.deepEqual(resolvePipelineConfig({ env: { OPENAI_API_KEY: "secret" } }), { concurrency: 4, semanticMode: "rule" });
  assert.deepEqual(resolvePipelineConfig({ configPath, modeOverride: "rule", env: {} }), { concurrency: 4, semanticMode: "rule" });
  for (const [missing, llm] of [
    ["baseUrl", { baseUrl: "ftp://example.test", model: "model", apiKey: "secret" }],
    ["model", { baseUrl: "https://example.test/v1", model: "  ", apiKey: "secret" }],
    ["apiKey", { baseUrl: "https://example.test/v1", model: "model" }],
  ] as const) {
    assert.throws(() => resolveOpenAiConfig({ semanticMode: "llm", llm }, {}), error =>
      error instanceof SemanticConfigError && error.statusCode === 400 && error.message.includes(missing) && error.message.includes('"rule"'));
  }
  await assert.rejects(runGraphCli(["step1", "--semantic-mode", "llm"]), /baseUrl/);
  await assert.rejects(extractWorkProfileAsync(videoBundle(), { semanticMode: "llm" }), /requires resolved OpenAI/);
  const baseUrl = await serve(t, (_req, res) => { res.writeHead(401).end("usage limit exceeded"); });
  writePipelineConfig(configPath, { semanticMode: "llm", llm: { baseUrl, model: "model", apiKey: "secret" } });
  await assert.rejects(runGraphCli(["run-all", "--config", configPath]), { statusCode: 503, message: /HTTP 401.*usage limit exceeded/ });
});

test("OpenAI client uses standard endpoints, image data URLs, and strict structured output", async t => {
  const dir = fixtureDir(t);
  const path = join(dir, "frame.jpg");
  writeFileSync(path, Buffer.from([255, 216, 255, 217]));
  const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false };
  let status = 200;
  let models: unknown = { object: "list", data: [{ id: "test-model" }] };
  let content: unknown = [{ type: "text", text: "```json\n" }, { type: "text", text: '{"ok":true}\n```' }];
  const seen: string[] = [];
  const baseUrl = await serve(t, async (req, res) => {
    seen.push(`${req.method} ${req.url}`);
    assert.equal(req.headers.authorization, "Bearer test-key");
    if (req.url === "/v1/models") {
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(models));
      return;
    }
    assert.equal(req.headers["content-type"], "application/json");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), {
      model: "test-model",
      messages: [{ role: "system", content: "Instructions" }, { role: "user", content: [
        { type: "text", text: "Evidence" }, { type: "image_url", image_url: { url: "data:image/jpeg;base64,/9j/2Q==" } },
      ] }],
      response_format: { type: "json_schema", json_schema: { name: "test_shape", strict: true, schema } },
    });
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  const config = { baseUrl, model: "test-model", apiKey: "test-key", timeoutMs: 2000 };
  const request = () => requestOpenAiJson<{ ok: boolean }>({ config, systemPrompt: "Instructions", userPrompt: "Evidence",
    images: [path], schemaName: "test_shape", schema });
  assert.deepEqual(await checkOpenAiReady(config), { ok: true, models: ["test-model"] });
  assert.deepEqual(await request(), { ok: true });
  content = "bad JSON";
  await assert.rejects(request(), /invalid JSON content/);
  status = 429;
  await assert.rejects(request(), /HTTP 429/);
  await assert.rejects(checkOpenAiReady(config), { statusCode: 503, message: /HTTP 429/ });
  status = 200;
  models = { unexpected: [] };
  await assert.rejects(checkOpenAiReady(config), { statusCode: 503, message: /data array/ });
  assert.deepEqual(seen.slice(0, 2), ["GET /v1/models", "POST /v1/chat/completions"]);
  await assert.rejects(checkOpenAiReady(config, async () => { throw new TypeError("offline"); }), { statusCode: 503, message: /unreachable/ });
  const hangingFetch: typeof fetch = async (_url, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
  });
  const keepAlive = setTimeout(() => {}, 100);
  try {
    await assert.rejects(requestOpenAiJson({ config: { ...config, timeoutMs: 5 }, systemPrompt: "", userPrompt: "",
      schemaName: "timeout", schema, fetchImpl: hangingFetch }), /TimeoutError/);
  } finally {
    clearTimeout(keepAlive);
  }
});

const story = { storyUniverse: "Test universe", characters: ["Jo"], synopsis: "Jo helps a friend.", themeIds: ["helping_sharing"] };
const anchor = (assetId: string) => ({ assetId, localRelPath: `${assetId}.pdf`, pdfPage: 1 });
const resource = (assetId: string, mediaKind: CleanSourceBundle["resourceAssets"][number]["mediaKind"] = "pdf",
  extras: Partial<CleanSourceBundle["resourceAssets"][number]> = {}) =>
  ({ assetId, localRelPath: `${assetId}.pdf`, mediaKind, collection: "fixture", trustStatus: "human_verified" as const, ...extras });
const bundle = (genre: CleanSourceBundle["genre"], workId: string, metadata: CleanSourceBundle["metadata"],
  resourceAssets: CleanSourceBundle["resourceAssets"]): CleanSourceBundle => ({
  work: { workId, seriesId: `series:${genre}`, title: workId, order: 1 }, genre, metadata, resourceAssets,
  sourceAnchors: [anchor(resourceAssets[0].assetId)],
});
const video = { assetId: "video", localRelPath: "video.mp4" };
const transcript = { assetId: "transcript", localRelPath: "transcript.srt" };
const cues = ["I can help.", "I watch television.", "She grabs the ruler.", "Let's look for it."].map((text, i) => ({
  index: i + 10, startMs: 12000 + 5000 * i, endMs: 16000 + 5000 * i, text,
}));
function videoBundle() {
  return bundle("authentic_video", "peppa_fixture", { video, transcript, cleanedCues: [{ index: 1, startMs: 0, endMs: 2000, text: "Peppa Pig.", isIntro: true }, ...cues], audioSyncStatus: "unverified",
    goldenAudioClips: [{ forbidden: "curated clip marker" }], extractedTier2Chunks: [{ forbidden: "curated chunk marker" }],
  }, [resource("video", "video", { localRelPath: video.localRelPath, durationMs: 35_000 }),
    resource("transcript", "subtitle", { localRelPath: transcript.localRelPath })]);
}
const annotation = { sense: null, meaningBrief: "释义", taxonomyRuleId: null };
const scene = { storyUniverse: "Test", characters: ["Jo"], synopsis: "Jo helps a friend.",
  primaryThemeId: "helping_sharing", secondaryThemeIds: [], storyArcNote: null };
const narrative = { kind: "story", setting: "outside", characters: ["Jo"], problem: null, events: [], resolution: null };
const appearance = { ...annotation, contextBrief: "Jo helps", collocationTarget: "grab", surfaceForm: "ruler" };
const videoReply = {
  ...scene, discourseProfile: { kind: "video_episode", scenes: ["Help"], coreEvent: "Help", punchline: null },
  goldenClips: [10, 11, 12].map(i => ({ startCueIndex: i, endCueIndex: i, listeningSkillId: "audio_visual_mapping",
    listeningFocusNote: `Focus ${i}`, sceneSummary: `Summary ${i}` })),
};
const videoLanguage = { concepts: [{ ...appearance, subtype: "lexeme", prototype: "ruler",
  displayText: "ruler", sense: "measuring_tool", cueIndex: 12 }] };

test("video themes retry twice before clamping valid excess IDs", async () => {
  const quality = new QualityReportCollector();
  const result = await validatedTask("peppa_fixture", "peppa_t1_scenes", quality,
    async () => ({ ...scene, secondaryThemeIds: ["sports_hobbies", "family_friends"] }),
    (row, finalAttempt) => checkThemes("authentic_video", row, finalAttempt));
  assert.deepEqual(quality.stage2Retries.map(r => r.attempt), [1, 2]);
  assert.deepEqual(result.secondaryThemeIds, ["sports_hobbies"]);
  const mixed = { ...scene, secondaryThemeIds: ["invalid", "sports_hobbies"] };
  assert.throws(() => checkThemes("authentic_video", mixed), /Invalid themes ID: invalid/);
  checkThemes("authentic_video", mixed, true);
  assert.deepEqual(mixed.secondaryThemeIds, ["sports_hobbies"]);
  assert.throws(() => checkThemes("authentic_video", { ...scene, primaryThemeId: "invalid" }, true), /Invalid themes/);
});

test("video tasks retry locally, preserve cue IDs and invalidate only the relevant taxonomy", async t => {
  const mediaRoot = fixtureDir(t);
  const cacheDir = fixtureDir(t);
  const quality = new QualityReportCollector();
  const calls: string[] = [];
  writeFileSync(join(mediaRoot, "video.mp4"), "fixture");
  const options = { semanticMode: "llm" as const, mediaRoot, cacheDir, quality, renderImages: () => ["storyboard.jpg"],
    requestJson: requester(request => {
    calls.push(request.schemaName);
    assert.match(request.userPrompt, /"cueIndex":10/);
    assert.doesNotMatch(request.userPrompt, /curated|goldenAudioClips|extractedTier2Chunks|Peppa Pig\./);
    assert.deepEqual(request.images, ["storyboard.jpg"]);
    if (request.schemaName === "video_scene_clips") {
      assert.doesNotMatch(JSON.stringify(request.schema), /concepts/);
      return videoReply;
    }
    if (request.schemaName === "video_language_concepts") {
      if (calls.length === 5) return { concepts: [{ ...videoLanguage.concepts[0], cueIndex: -1 }] };
      assert.match(request.userPrompt, /cueIndex or surfaceForm: .*"cueIndex":-1/);
      return videoLanguage;
    }
    assert.equal(request.schemaName, "bundle_video_scene_clips__video_language_concepts");
    assert.deepEqual(Object.keys(JSON.parse(request.userPrompt.split("\n")[0]).taxonomy), ["themes", "listeningSkills", "grammarRules", "pragmaticsFunctions"]);
    const reply = { ...videoReply, ...videoLanguage };
    if (calls.length === 1) return { ...reply, primaryThemeId: "invalid" };
    if (calls.length === 2) {
      assert.match(request.userPrompt, /Invalid themes/);
      return { ...reply, secondaryThemeIds: ["sports_hobbies", "family_friends"] };
    }
    assert.match(request.userPrompt, /Review teaching constraints/);
    return reply;
  }) };
  const input = videoBundle();
  const result = await extractWorkProfileAsync(input, options);
  assert.equal(quality.stage2Retries.length, 1);
  assert.equal(quality.reviewQueue.length, 3);
  assert.equal(calls.length, 3);
  assert.deepEqual(readdirSync(join(cacheDir, "atomic")).sort(), ["video_language_concepts", "video_scene_clips"]);
  const cached = await extractWorkProfileAsync({ ...input, metadata: { ...input.metadata, goldenAudioClips: [] } }, options);
  assert.deepEqual(result, cached);
  assert.equal(calls.length, 3);
  await extractWorkProfileAsync(input, { ...options, taxonomyVersions: { listeningSkills: "2" } });
  await extractWorkProfileAsync(input, { ...options, taxonomyVersions: { grammarRules: "2" } });
  assert.deepEqual(calls.slice(3), ["video_scene_clips", "video_language_concepts", "video_language_concepts"]);
  assert.equal(result.work.primaryThemeId, "helping_sharing");
  assert.equal(result.work.discourseProfile?.kind, "video_episode");
  assert.equal(result.textChunks?.[0].isIntro, true);
  assert.equal(result.textChunks?.[1].isIntro, false);
  assert.equal(result.atoms[1].sceneSummary, "Summary 10");
  assert.equal(result.atoms[1].listeningSkillId, "audio_visual_mapping");
  assert.equal(result.atoms[1].audioFeatureStatus, "text_inferred");
  assert.deepEqual(result.atoms.slice(1).map(atom => [atom.origin, atom.mediaStatus, atom.options?.length, atom.sourceAnchor.quote]),
    cues.slice(0, 3).map(cue => ["ai_derived", "unverified", 3, cue.text]));
  const [use] = result.appearances;
  assert.equal(use.conceptId, "en:lexeme:ruler:measuring_tool");
  assert.equal(use.collocationTarget, "grab");
  assert.equal(use.sourceAnchor.assetId, transcript.assetId);
  assert.equal(use.sourceAnchor.startMs, cues[2].startMs);
  assert.equal(use.sourceAnchor.quote, cues[2].text);
  let badCalls = 0;
  await assert.rejects(extractWorkProfileAsync(input, { semanticMode: "llm", requestJson: requester(() => {
    badCalls++;
    return { ...videoReply, ...videoLanguage, goldenClips: [videoReply.goldenClips[0], videoReply.goldenClips[0]] };
  }) }), /overlap/);
  assert.equal(badCalls, 3);
  await assert.rejects(extractWorkProfileAsync(input, { ...options, cacheDir: mediaRoot }), /read-only input directory/);
  let failed = 0;
  await assert.rejects(extractWorkProfileAsync(input, { semanticMode: "llm", requestJson: requester(() => {
    failed++;
    throw new Error("offline");
  }) }), /offline/);
  assert.equal(failed, 1);
});

test("noise and fragment review allows empty language after two corrections", async () => {
  const quality = new QualityReportCollector();
  const term = (prototype: string, subtype = "lexeme") => ({ ...videoLanguage.concepts[0], prototype, subtype });
  const replies = [[term("okay")], [term("look"), term("look for", "chunk")], []];
  const profile = await extractWorkProfileAsync(videoBundle(), { semanticMode: "llm", quality,
    requestJson: requester(() => ({ ...videoReply, concepts: replies.shift() })),
  });
  assert.deepEqual(profile.concepts, []);
  assert.equal(quality.stage2Retries.length, 2);
  assert.match(String(quality.stage2Retries[0].reason), /noise/);
  assert.match(String(quality.stage2Retries[1].reason), /fragment/);
});

test("chapter inference ignores curated checkpoints and chunks and verifies quotes and chapter ranges", async t => {
  const sentence = "Jo went outside because the sun came out. She wants to look for the chicken, sees flies by the puddles, and eats chicken for dinner.";
  const input = bundle("chapter_book", "flyguy_fixture", { book: anchor("book"), audio: anchor("audio"),
    chapters: [{ chapterNo: 1, title: "One", startPdfPage: 2, endPdfPage: 4, cleanText: sentence, wordCount: 15 }],
    pageText: [{ pdfPage: 3, text: sentence }], checkpoints: [{ marker: "forbidden checkpoint" }], chunks: [{ marker: "forbidden chunk" }],
  }, [resource("book", "pdf", { pageCount: 4 }), resource("audio", "audio")]);
  const reply = {
    checkpoints: [{
      chapterNo: 1, startPdfPage: 3, endPdfPage: 4, detailCheckQuestionEn: "What did Jo see?", causeEffectOrInferenceQuestionEn: "Why did Jo leave?",
      expectedKeyPointsZh: ["太阳出来了"], oralRetellPromptEn: "Retell what Jo did.", targetSentenceFrames: ["Jo went outside because ___."],
    }],
    concepts: [
      ["look for", "chunk", "default", "look for"],
      ["wants", "lexeme", "default", "wants"],
      ["chicken", "lexeme", "food", "chicken for dinner"],
      ["chicken", "lexeme", "animal", "the chicken"],
      ["flies", "lexeme", "insect", "flies"],
      ["puddles", "lexeme", "standing_water", "puddles"],
    ].map(([term, subtype, sense, quote]) =>
      ({ ...appearance, surfaceForm: term, subtype, sense, displayText: term, prototype: term, pdfPage: 3, quote })),
  };
  const discourse = { ...scene, strategyIds: ["make_inferences"], discourseProfile: narrative };
  let calls = 0;
  const result = await extractWorkProfileAsync(input, { semanticMode: "llm", requestJson: requester(({ userPrompt, schemaName }) => {
    assert.doesNotMatch(userPrompt, /forbidden/);
    assert.match(schemaName, /^bundle_narrative_story_structure/);
    assert.match(userPrompt, /"pdfPage":3/);
    if (++calls === 1) return { ...discourse, ...reply, concepts: [{ ...reply.concepts[0], quote: "looked for" }] };
    assert.match(userPrompt, /PDF page 3: looked for/);
    return { ...discourse, ...reply };
  }) });
  assert.equal(calls, 2);
  assert.equal(result.textChunks?.[0].pdfPage, 3);
  assert.equal(result.work.discourseProfile?.kind, "story");
  assert.deepEqual(result.atoms.map(atom => [atom.atomType, atom.origin, atom.sourceAnchor.pdfPage, atom.sourceAnchor.endPdfPage]), [
    ["chapter_reading", "native", 2, 4], ["chapter_qa", "ai_derived", 3, 4], ["retell_scaffold", "ai_derived", 3, 4],
  ]);
  assert.ok(result.appearances.every(a => a.sourceAnchor.quote === sentence && a.sourceAnchor.pdfPage === 3 && a.sourceAnchor.assetId === "book"));
  assert.deepEqual(result.concepts.map(({ conceptId, sense }) => [conceptId, sense]), [
    ["en:chunk:look_for", undefined],
    ["en:lexeme:want", undefined],
    ["en:lexeme:chicken:food", "food"],
    ["en:lexeme:chicken:animal", "animal"],
    ["en:lexeme:fly:insect", "insect"],
    ["en:lexeme:puddle:standing_water", "standing_water"],
  ]);
  const mediaRoot = fixtureDir(t);
  writeFileSync(join(mediaRoot, "book.pdf"), "fixture");
  let fresh = 0;
  await extractWorkProfileAsync(input, { semanticMode: "llm", mediaRoot, renderImages: () => ["pages.jpg"],
    requestJson: requester(({ images, schema }) => {
      fresh++;
      assert.deepEqual(images, ["pages.jpg"]);
      for (const key of ["discourseProfile", "concepts", "checkpoints"]) assert.ok(Object.hasOwn((schema as { properties: object }).properties, key));
      return { ...discourse, ...reply };
    }) });
  assert.equal(fresh, 1);
  let badCalls = 0;
  await assert.rejects(extractWorkProfileAsync(input, { semanticMode: "llm", requestJson: requester(() => {
    badCalls++;
    return { ...discourse, concepts: [], checkpoints: [{ ...reply.checkpoints[0], endPdfPage: 5 }] };
  }) }), /Invalid checkpoint page range/);
  assert.equal(badCalls, 3);
});

test("planVocabulary normalizes lesson plan entries before deduplication", () => {
  assert.deepEqual(planVocabulary({
    storyWords: ["defend"], contentWords: ["Story critical: defend (v.)", "parties (n)", "Enrichment: "],
    highFrequencyWords: ["the", "the "],
  }), [[["the"], "sight_word"], [["defend", "parties"], "lexeme"]]);
});

test("reader inference preserves official atoms and binds quiz attributions to source item anchors", async () => {
  const input = bundle("graded_reader", "raz_fixture", {
    book: anchor("book"), audio: anchor("audio"),
    uniqueStoryPages: [{ pdfPage: 4, rotationDegrees: 0, text: "Jo will order some juice." }],
    lessonPlan: { sourceAnchor: anchor("plan"), wordCount: 20, phonicsOrWordWork: ["Phonics: Long i"],
      aboutTheBook: "Jo orders orange juice.", vocabulary: { storyWords: ["orange", "juice", "fire truck"], highFrequencyWords: ["they", "the"] } },
    quiz: { objectiveQuestions: [{ itemNo: 1, stem: "What did Jo order?", options: ["A. Juice", "B. Milk"],
      correctOptionId: "A", sourceAnchor: anchor("quiz") }],
    extendedResponse: { prompt: "Retell the story.", sourceAnchor: { ...anchor("quiz"), pdfPage: 2 } } },
    quizFlags: { 1: ["answer_key_suspect"] }, worksheet: { sourceAnchor: anchor("worksheet"), instructions: "Write a sentence." },
  }, [resource("book", "pdf", { pageCount: 6 }), resource("audio", "audio"), resource("plan"), resource("quiz"), resource("worksheet")]);
  const quality = new QualityReportCollector();
  let calls = 0;
  const result = await extractWorkProfileAsync(input, { semanticMode: "llm", quality, requestJson: requester(({ userPrompt, schemaName }) => {
    if (schemaName === "reader_syllabus_targets") {
      assert.match(userPrompt, /Phonics: Long i/);
      return { strategyIds: ["main_idea_and_details"], unmappedStrategies: ["Trace character voice"],
        targets: ["orange", "juice", "they", "the", "Long i", "fire truck"].map(word => ({
          ...annotation, subtype: ["they", "the"].includes(word) ? "sight_word" : word === "Long i" ? "phonics"
            : word === "fire truck" ? "chunk" : "lexeme",
          sourceText: word, prototype: word, displayText: word, sense: word === "orange" ? "fruit" : null,
          meaningBrief: word === "orange" ? "柑橘" : "释义",
        })) };
    }
    const data = JSON.parse(userPrompt.split("\n")[0]).input;
    assert.equal(data.targets[0].conceptId, "C1");
    if (schemaName === "assessment_concept_attribution") {
      assert.match(userPrompt, /What did Jo order/);
      assert.deepEqual(data.items.map((item: { atomId: string }) => item.atomId), ["Q1", "Q2", "Q3"]);
      return { attributions: ["Q1", "Q2", "Q3"].map(atomId => ({ atomId,
        conceptIds: ["C1"], strategyIds: ["make_inferences"] })) };
    }
    assert.equal(schemaName, "bundle_narrative_story_structure__narrative_concept_context");
    assert.equal(data.items, undefined);
    const pdfPage = ++calls === 1 ? 0 : 4;
    if (calls === 2) assert.match(userPrompt, /Invalid PDF page 0/);
    return { ...scene, discourseProfile: narrative, instances: [],
      chunks: [{ ...appearance, surfaceForm: "order some juice", quote: "Jo will order some juice.", subtype: "chunk",
        pdfPage, displayText: "order some juice", prototype: "order some juice" }],
    };
  }) });
  assert.equal(calls, 2);
  assert.deepEqual(quality.toReport().unmappedTaxonomyQueue.map(row => row.displayText), ["Trace character voice", "Long i"]);
  assert.equal(result.textChunks?.[0].atomId, "raz_fixture:reader_text");
  assert.equal(result.appearances[0].evidenceOrigin, "official_syllabus");
  assert.equal(result.concepts.find(c => c.prototype === "the")?.lexicalFeature, "function_word");
  const rule = extractWorkProfile(input);
  assert.deepEqual(result.atoms.map(({ strategyIds: _, ...atom }) => atom), rule.atoms.map(({ strategyIds: _, ...atom }) => atom));
  assert.deepEqual(result.atoms[1].strategyIds, ["make_inferences"]);
  assert.ok(result.atoms[1].conflictFlag);
  assert.ok(result.concepts.some(c => c.conceptId === "en:lexeme:orange:fruit" && c.meaningBrief === "柑橘"));
  assert.ok(result.concepts.some(c => c.conceptId === "en:lexeme:juice" && c.sense === undefined));
  assert.ok(result.concepts.some(c => c.conceptId === "en:sight_word:they" && c.sense === undefined));
  const [quizUse] = result.appearances.filter(use => use.pedagogicalRole === "unit_assessment");
  assert.equal(quizUse.conceptId, "en:lexeme:orange:fruit");
  assert.deepEqual(quizUse.sourceAnchor, result.atoms[1].sourceAnchor);
  assert.equal(result.appearances.find(use => use.conceptId === "en:chunk:fire_truck")?.sourceAnchor.originalItemNo, "Vocabulary");
  assert.equal(result.appearances.find(use => use.conceptId === "en:chunk:order_some_juice")?.sourceAnchor.pdfPage, 4);
});

test("repair-step1 isolates a failed reader, reuses cached targets and persists verified overrides", async t => {
  const dir = fixtureDir(t);
  const reader = (id: string) => bundle("graded_reader", id, {
    book: anchor(id), quizFlags: {}, lessonPlan: { sourceAnchor: anchor(id), wordCount: 5, vocabulary: { storyWords: ["juice", "milk"] } },
    uniqueStoryPages: [{ pdfPage: 3, text: "Jo is here." }, { pdfPage: 5, text: "Jo drinks, juice." }],
  }, [resource(id)]);
  const bundles = [reader("failed"), reader("healthy")];
  const plan = { strategyIds: [], unmappedStrategies: [], targets: ["juice", "milk"].map(word => ({
    ...annotation, subtype: "lexeme", prototype: word, displayText: word, sourceText: word,
  })) };
  const context = { ...scene, discourseProfile: narrative, instances: [], chunks: [] };
  const calls: string[] = [];
  const baseUrl = await serve(t, async (req, res) => {
    if (req.url === "/v1/models") return void res.end(JSON.stringify({ data: [{ id: "test" }] }));
    let body = "";
    for await (const part of req) body += part;
    const { messages, response_format } = JSON.parse(body);
    const { title } = JSON.parse(messages[1].content.split("\n")[0]);
    calls.push(title);
    const result = response_format.json_schema.name === "reader_syllabus_targets" ? plan : title === "failed" ? {} : context;
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
  });
  const config = join(dir, "config.json");
  const llmConfig = { baseUrl, model: "test", apiKey: "secret", timeoutMs: 5000 };
  writePipelineConfig(config, { semanticMode: "llm", llm: llmConfig });
  const run = () => runGraphCli(["step1", "--config", config, "--in-dir", dir, "--out-dir", dir, "--concurrency", "1"]);
  const read = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
  writeFileSync(join(dir, "clean-source-bundles.json"), JSON.stringify(bundles));
  await assert.rejects(run, /1\/2 failed/);
  assert.deepEqual(read("failed-works.json").map((f: { workId: string }) => f.workId), ["failed"]);
  assert.equal(read("work-profiles.partial.json")[0].work.workId, "healthy");
  assert.deepEqual(calls, ["failed", "failed", "failed", "failed", "healthy", "healthy"]);
  const mediaRoot = fixtureDir(t);
  writeFileSync(join(mediaRoot, "failed.pdf"), "fixture");
  const cacheDir = join(dir, "llm-cache");
  let rendered = 0, limited = 0;
  const stats = await repairStep1(bundles, dir, {
    semanticMode: "llm", llmConfig, cacheDir, mediaRoot,
    runLimited: async fn => { limited++; return fn(); },
    runMedia: async fn => { rendered++; return fn(); },
    renderImages: () => ["pages.jpg"],
    requestJson: requester(({ schemaName, userPrompt, images }) => {
      if (schemaName === "repair_reader_quote") {
        const { pageText, item } = JSON.parse(userPrompt);
        return { repair: { pdfPage: pageText.pdfPage, quote: "Jo drinks juice.", surfaceForm: item.surfaceForm } };
      }
      assert.equal(schemaName, "bundle_narrative_story_structure__narrative_concept_context");
      assert.deepEqual(images, ["pages.jpg"]);
      assert.match(userPrompt, /上次失败信息/);
      return { ...context, instances: ["juice", "milk"].map((surfaceForm, i) => ({
        conceptId: "C" + (i + 1), pdfPage: 3, surfaceForm, contextBrief: "Jo", collocationTarget: null, quote: "Missing " + surfaceForm,
      })) };
    }),
  });
  if (stats.failed) assert.fail(read("failed-works.json")[0].error);
  assert.deepEqual(stats, { repaired: 1, corrected: 1, discarded: 1, failed: 0, errors: 0 });
  assert.equal(rendered, 1);
  assert.equal(limited, 1);
  assert.ok(readdirSync(join(cacheDir, "atomic", "narrative_concept_context")).some(name => name.startsWith("failed-")));
  assert.equal(existsSync(join(dir, "failed-works.json")), false);
  const fixed = read("overrides/failed.json");
  assert.equal(fixed.appearances.at(-1).sourceAnchor.pdfPage, 5);
  assert.equal(fixed.appearances.at(-1).conceptId, "en:lexeme:juice");
  calls.length = 0;
  await run();
  assert.deepEqual(calls, []);
  assert.deepEqual(read("work-profiles.json")[0], fixed);
  assert.equal(read("quality-report.json").reviewQueue.length, 0);
  bundles[0].work.title = "revised";
  writeFileSync(join(dir, "clean-source-bundles.json"), JSON.stringify(bundles));
  await run();
  assert.deepEqual(calls, ["revised", "revised"]);
  assert.equal(read("work-profiles.json")[0].work.title, "revised");
});

function textbookBundle() {
  const itemRef = "w:guide:1:1";
  return bundle("structured_textbook", "pu1_fixture", {
    books: [], videos: [{ assetId: "aj", ajIndex: 1, title: "Teaching", lessonRole: "teaching" }],
    documents: [{ assetId: "guide", title: "Guide", kind: "guide", sourceAnchor: anchor("guide"),
      vocabulary: [{ term: "pen", meaning: "笔" }, { term: "pencil", meaning: "铅笔" }] }],
    conflicts: { [itemRef]: "Keep the original answer under review." },
    items: [{ itemRef, sourceAnchor: { ...anchor("guide"), originalItemNo: "1", quote: "Pick up the pen." },
      originalInteractionType: "single_choice", category: "adaptation", displayPrompt: "Pick up the pen.",
      options: ["A. Pen", "B. Pencil"], answerKey: "A", hasVisualRequired: true },
    { itemRef: "t:test:2", sourceAnchor: { ...anchor("guide"), originalItemNo: "2", quote: "How many pens?" },
      originalInteractionType: "listening_short_response", category: "adaptation", assessment: true, answerKey: "14 / fourteen" }],
  }, [resource("guide"), resource("aj", "video", { durationMs: 40_000 })]);
}

test("normalization uses cached syllabus targets and student book images", async t => {
  const mediaRoot = fixtureDir(t), cacheDir = fixtureDir(t);
  writeFileSync(join(mediaRoot, "sb.pdf"), "fixture");
  const input = bundle("structured_textbook", "unit", {
    books: [{ role: "student_book", sourceAnchor: anchor("sb") }], videos: [], documents: [], items: [], conflicts: {},
  }, [resource("sb")]);
  const targets = [{ assetId: "sb", displayText: "pen", examples: ["a pen"] }];
  const calls: string[] = [];
  const options = { semanticMode: "llm" as const, mediaRoot, cacheDir, renderImages: () => ["sb.jpg"],
    requestJson: requester(({ schemaName, images, userPrompt }) => {
      calls.push(schemaName);
      assert.deepEqual(images, ["sb.jpg"]);
      const normalized = { ...scene, concepts: [{ ...annotation, subtype: "lexeme", prototype: "pen", displayText: "pen", targetIndex: 0 }] };
      if (schemaName === "course_concept_normalization") {
        assert.deepEqual(JSON.parse(userPrompt).input.targets, targets);
        return normalized;
      }
      return { ...normalized, targets, storyline: null, discourseProfile: { kind: "textbook_unit", topic: "Tools", objectives: [] } };
    }) };
  const first = await extractWorkProfileAsync(input, options);
  rmSync(join(cacheDir, "atomic", "course_concept_normalization"), { recursive: true });
  assert.deepEqual(await extractWorkProfileAsync(input, options), first);
  assert.deepEqual(calls, ["bundle_course_unit_syllabus__course_concept_normalization", "course_concept_normalization"]);
});

test("step1 shares the concurrency limit across works and preserves work and batch order", async t => {
  const dir = fixtureDir(t);
  const ids = ["pu1_b", "pu1_a"];
  const bundles = ids.map(workId => {
    const input = textbookBundle();
    input.work.workId = input.work.title = workId;
    return input;
  });
  writeFileSync(join(dir, "clean-source-bundles.json"), JSON.stringify(bundles));
  let active = 0, peak = 0;
  const requests: string[] = [];
  const baseUrl = await serve(t, async (req, res) => {
    if (req.url === "/v1/models") {
      res.end(JSON.stringify({ data: [{ id: "test" }] }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { messages, response_format } = JSON.parse(body);
    const { title, input } = JSON.parse(messages[1].content);
    const name = response_format.json_schema.name;
    requests.push(name);
    const itemRef = input.items?.[0].itemRef;
    const conceptIds = ["C1"];
    const visual = input.items?.[0].hasVisualRequired;
    const result = name === "bundle_course_unit_syllabus__course_concept_normalization" ? {
      discourseProfile: { kind: "textbook_unit", topic: "Tools", objectives: [] }, storyline: null,
      targets: [{ assetId: "guide", displayText: "pen", examples: [] }],
      ...scene, concepts: [{ ...annotation, subtype: "lexeme", prototype: "pen", displayText: "pen", targetIndex: 0, sense: "writing_tool" }],
    } : name === "course_video_mapping" ? { bindings: [{ atomId: input.videos[0].atomId, conceptIds }] } : {
      links: [{ itemRef, conceptIds, skillDimensionIds: [], evidence: "pen" }],
      traps: [{ itemRefs: [itemRef], conceptIds, description: visual ? "visual" : "listening", exampleWrong: null, exampleRight: null, remediationGuidance: null }],
    };
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, visual && title === ids[0] ? 120 : 30));
    active--;
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
  });
  const config = join(dir, "config.json");
  writePipelineConfig(config, { semanticMode: "llm", llm: { baseUrl, model: "test", apiKey: "secret" } });
  await runGraphCli(["step1", "--config", config, "--in-dir", dir, "--out-dir", dir, "--concurrency", "3"]);
  assert.equal(peak, 3);
  assert.equal(requests.length, ids.length * 4);
  assert.equal(requests.filter(name => name === "bundle_course_unit_syllabus__course_concept_normalization").length, ids.length);
  const profiles: WorkProfile[] = JSON.parse(readFileSync(join(dir, "work-profiles.json"), "utf8"));
  assert.deepEqual(profiles.map(p => p.work.workId), ids);
  for (const p of profiles) {
    assert.deepEqual(p.traps.map(trap => trap.description), ["visual", "listening"]);
    assert.deepEqual(p.traps.map(trap => trap.evidenceAnchors[0].originalItemNo), ["1", "2"]);
  }
});

test("textbook inference keeps controlled drafts and locks item links and traps to real itemRefs", async t => {
  const input = textbookBundle();
  const { mediaLimit, llmLimit } = createTaskScheduler(1);
  let rendering = false;
  let batchAttempts = 0;
  const quality = new QualityReportCollector();
  const mediaRoot = fixtureDir(t);
  writeFileSync(join(mediaRoot, "guide.pdf"), "synthetic");
  const result = await extractWorkProfileAsync(input, { semanticMode: "llm", mediaRoot, quality,
    runLimited: llmLimit,
    runMedia: fn => mediaLimit(async () => {
      rendering = true;
      const images = await fn();
      rendering = false;
      return images;
    }),
    requestJson: requester(({ userPrompt, images, schemaName, systemPrompt }) => {
      if (images?.length) assert.equal(rendering, false);
      if (schemaName === "bundle_course_unit_syllabus__course_concept_normalization") assert.match(systemPrompt, /prototype/);
      if (schemaName === "bundle_course_unit_syllabus__course_concept_normalization") return {
        discourseProfile: { kind: "textbook_unit", topic: "Tools", objectives: [] }, storyline: null,
        targets: [{ assetId: "guide", displayText: "pen", examples: ["a pen", "a pen"] }],
        ...scene, concepts: [{ ...annotation, subtype: "lexeme", prototype: "pen", displayText: "pen", targetIndex: 0, sense: "writing_tool" }],
      };
      if (schemaName === "course_video_mapping") {
        const { videos, concepts } = JSON.parse(userPrompt.split("\n")[0]).input;
        assert.equal(videos[0].durationMs, 40_000);
        assert.equal(videos[0].atomId, "V1");
        assert.equal(concepts[0].conceptId, "C1");
        return { bindings: [{ atomId: "V1", conceptIds: ["C1", "C99"] }, { atomId: "V99", conceptIds: ["C1"] }] };
      }
      assert.equal(schemaName, "tag_assessment_concepts");
      const { items, concepts } = JSON.parse(userPrompt.split("\n")[0]).input;
      const visual = items[0].hasVisualRequired;
      assert.equal(concepts[0].examples, undefined);
      assert.deepEqual(images, visual ? ["injected.jpg"] : []);
      const itemRef = items[0].itemRef;
      assert.equal(itemRef, "Q1");
      const conceptIds = [concepts[0].conceptId];
      if (visual && ++batchAttempts === 2) assert.match(userPrompt, /Trap must reference at least one supplied conceptId/);
      return { links: [{ itemRef, conceptIds, skillDimensionIds: visual ? ["written_spelling"] : ["written_spelling", "bad_skill"], evidence: "Pick up the pen." }],
        traps: visual ? [{ itemRefs: [itemRef], conceptIds: batchAttempts === 1 ? [] : conceptIds, description: "Check the tip.", exampleWrong: "pencil",
          exampleRight: "pen", remediationGuidance: "Check the writing tip." }] : [] };
    }),
    renderImages: async sources => {
      await llmLimit(async () => assert.equal(rendering, true));
      assert.equal(sources.length, 1);
      assert.deepEqual(sources[0].kind === "pdf" && sources[0].pages, [1]);
      return ["injected.jpg"];
    },
  });
  const rule = extractWorkProfile(input);
  assert.equal(result.work.discourseProfile?.kind, "textbook_unit");
  assert.equal(result.appearances[0].evidenceOrigin, "institution_guide");
  const video = result.atoms.find(a => a.atomType === "lecture_segment")!;
  assert.ok(result.appearances.some(a => a.atomId === video.atomId && a.conceptId === "en:lexeme:pen:writing_tool" &&
    a.pedagogicalRole === "systematic_teach" && a.evidenceOrigin === "llm_inferred" && a.clarity === 0.9));
  const open = result.atoms.at(-1)!;
  assert.equal(open.atomType, "controlled_adaptation");
  assert.equal(open.preparedAdaptationDraft?.interactionFormId, "fill_in_blank");
  assert.deepEqual(open.preparedAdaptationDraft?.options, [{ optionId: "response-1", text: "14 / fourteen" }]);
  assert.deepEqual(rule.atoms.at(-1)?.preparedAdaptationDraft, open.preparedAdaptationDraft);
  const item = result.atoms.at(-2)!;
  assert.ok(item.preparedAdaptationDraft && item.conflictFlag);
  assert.ok(result.appearances.some(use => use.atomId === item.atomId && use.conceptId === "en:lexeme:pen:writing_tool"));
  assert.deepEqual(open.skillDimensionIds, ["written_spelling"]);
  assert.deepEqual(quality.reviewQueue.map(entry => entry.reason), [
    "Unknown conceptId C99", "Unknown video atomId V99", "Invalid skillDimensions ID: bad_skill",
  ]);
  assert.equal(batchAttempts, 2);
  assert.equal(result.traps.length, 1);
  assert.deepEqual(result.traps[0].evidenceAnchors, [item.sourceAnchor]);
});

test("overlapping chunks retry twice and invalid rules clear only on the final attempt", async () => {
  const quality = new QualityReportCollector();
  const chunks = ["take_a_drink", "comes_to_take_a_drink"].map(prototype => ({ prototype, subtype: "chunk", taxonomyRuleId: null }));
  await validatedTask("peppa_fixture", "language", quality, async () => chunks,
    (terms, finalAttempt) => checkTerms("authentic_video", terms, false, finalAttempt));
  assert.deepEqual(quality.stage2Retries.map(r => r.attempt), [1, 2]);
  const invalid = { ...chunks[1], taxonomyRuleId: "invalid" };
  assert.throws(() => checkTerms("authentic_video", [invalid]), /Invalid chunk rule ID/);
  checkTerms("authentic_video", [invalid], false, true);
  assert.equal(invalid.taxonomyRuleId, null);
});

test("clip count retries twice and clamps only after validating every clip", async () => {
  const quality = new QualityReportCollector();
  const cues = Array.from({ length: 6 }, (_, index) => ({
    index, startMs: index * 3000, endMs: (index + 1) * 3000, isIntro: false, text: "Hello",
  }));
  const clips = cues.map(({ index }) => ({ startCueIndex: index, endCueIndex: index, listeningSkillId: "audio_visual_mapping" }));
  assert.throws(() => checkClips(cues, 18000, [], true), /at least one valid clip/);
  assert.throws(() => checkClips(cues, 17999, clips, true), /within episode/);
  await validatedTask("peppa_fixture", "peppa_t1_scenes", quality, async () => clips,
    (rows, finalAttempt) => checkClips(cues, 18000, rows, finalAttempt));
  assert.equal(quality.stage2Retries.length, 2);
  assert.equal(clips.length, 5);
  const extended = [...cues, { ...cues[5], index: 6, startMs: 18000, endMs: 27360 }];
  const long = { ...clips[0], startCueIndex: 6, endCueIndex: 6 };
  const mixed = [clips[0], long, clips[1]];
  checkClips(extended, 27360, mixed, true);
  assert.deepEqual(mixed, [clips[0], clips[1]]);
  assert.throws(() => checkClips(extended, 27360, [long], true), /at least one valid clip/);
});

test("chunk review accepts content words and pragmatic chunks but flags light verbs", () => {
  const term = (prototype: string, subtype = "lexeme", taxonomyRuleId: string | null = null) => ({ prototype, subtype, taxonomyRuleId });
  checkTerms("authentic_video", [term("kite"), term("fly a kite", "chunk"), term("please help", "chunk", "requests")]);
  assert.throws(() => checkTerms("authentic_video", [term("look"), term("look for", "chunk")]), /fragment: look/);
});

const knowledge = (subtype: string, prototype: string, sense?: string, ruleId?: string) => ({
  conceptId: ["en", subtype, prototype, ...(sense ? [sense] : [])].join(":"),
  language: "en", subtype, prototype, sense, taxonomyRuleId: ruleId,
});
function graphInput(genre: CleanSourceBundle["genre"], concepts: WorkProfile["concepts"], title = genre as string) {
  const series = { seriesId: `series:${title}`, genre, subjectId: "english", title };
  const profiles: WorkProfile[] = ["first", "second"].map((id, order) => ({
    work: { ...story, workId: `${title}:${id}`, seriesId: series.seriesId, title: id, order, skillDimensionIds: [], strategyIds: [] },
    resourceAssets: [], atoms: [], concepts, appearances: [], traps: [],
  }));
  return { series, profiles };
}
const pair = (fromId: string, toId: string) => ({ fromId, toId });

const alias = (from: GraphConcept, to: GraphConcept) =>
  ({ aliasKey: from.conceptId, canonicalKey: to.conceptId, reason: "Same expression" });

test("L2 merges local aliases before bounded sense and phrasal scans", async () => {
  const grab = knowledge("lexeme", "grab"), grabbed = knowledge("lexeme", "grabbed");
  const saw = knowledge("sight_word", "saw"), was = knowledge("sight_word", "was");
  const food = knowledge("lexeme", "chicken", "food"), animal = knowledge("lexeme", "chicken", "animal");
  const put = knowledge("chunk", "put_on");
  const { series, profiles } = graphInput("authentic_video", [grab, grabbed, saw, was, food, animal, put,
    knowledge("grammar", "boots"), knowledge("phonics", "on")]);
  const profile = profiles[0];
  const { workId, seriesId } = profile.work;
  profile.resourceAssets = [resource("book")];
  profile.atoms = ["intro", "focus", "body"].map((atomId, order) => ({ atomId, order, workId, origin: "native",
    atomType: "reading", sourceAnchor: anchor("book"), trustStatus: "human_verified" }));
  profile.textChunks = profile.atoms.map(({ atomId }) => ({ atomId, workId, seriesId, chunkId: atomId, locator: atomId,
    text: atomId === "focus" ? "Grabbed it." : "Put your boots on. Eat chicken. See!", isIntro: atomId === "intro" }));
  profile.appearances = [grab, grabbed].map(({ conceptId }) => ({ atomId: "focus", conceptId, pedagogicalRole: "systematic_teach",
    clarity: 1, sourceAnchor: { ...anchor("book"), quote: "Grabbed it." } }));
  profile.traps = [{ trapId: "one", description: "Example", evidenceAnchors: [anchor("book")], conceptIds: [grab.conceptId, grabbed.conceptId] }];
  const graph = await buildSeriesGraphAsync(series, profiles, undefined, { semanticMode: "llm",
    requestJson: requester(({ schemaName, userPrompt }) => {
      if (schemaName === "b0_merge") {
        assert.match(userPrompt, /Grabbed it/);
        return { aliases: [alias(grabbed, grab), alias(grab, grabbed), alias(saw, was), alias(food, animal)] };
      }
      if (schemaName === "b1_disambiguate_0") {
        const hits = JSON.parse(userPrompt);
        assert.equal(hits.length, 3);
        return { confirmedHitIds: hits.filter((h: GraphConcept) => h.sense !== "animal").map((h: { hitId: string }) => h.hitId) };
      }
      if (schemaName === "graph_edge_confusable") return { confusable_with: [] };
      assert.equal(schemaName, "b3_story");
      return { edges: [] };
    }) });
  assert.deepEqual(graph.conceptAliases, [{ ...alias(grabbed, grab), sourceSeriesId: seriesId }]);
  assert.ok(!graph.concepts.some(c => c.conceptId === grabbed.conceptId));
  assert.deepEqual(graph.traps[0].conceptIds, [grab.conceptId]);
  assert.deepEqual(graph.appearances.map(a => [a.atomId, a.conceptId, a.surfaceForm]),
    [["focus", grab.conceptId, undefined], ["body", put.conceptId, "Put your boots on"], ["body", food.conceptId, "chicken"]]);
  assert.equal(graph.edges.filter(e => e.type === "polysemy_link").length, 1);
  assert.ok(!graph.edges.some(e => e.type === "continues_story"));
});

test("L2 tasks cache separately, enforce genre, candidate membership and both DAGs", async t => {
  const grammar = ["present_continuous_statement", "present_continuous_wh"].map(id =>
    ({ ...knowledge("grammar", id, undefined, id), taxonomyGroupId: "tense_aspect" }));
  const phonics = knowledge("phonics", "i_e", undefined, "i_e");
  const [a, b] = grammar.map(c => c.conceptId);
  const c = phonics.conceptId;
  const words = ["bike", "give", "ship", "sheep", "saw", "was"].map(w => knowledge("lexeme", w));
  const [bike, , , , saw, was] = words.map(w => w.conceptId);
  const concepts = [...grammar, phonics, ...words, knowledge("chunk", "ride_bike", undefined, "action_verb_collocations"),
    knowledge("chunk", "play_ball", undefined, "action_verb_collocations")];
  const calls: string[] = [];
  const options = { semanticMode: "llm" as const, cacheDir: fixtureDir(t), requestJson: requester(async ({ schemaName, userPrompt }) => {
    calls.push(schemaName);
    const input = JSON.parse(userPrompt);
    if (schemaName === "b0_merge") return { aliases: [alias(grammar[0], grammar[1])] };
    if (schemaName === "b3_story") {
      const [{ fromId, toId }] = input.pairs;
      assert.match(userPrompt, /Jo helps a friend/);
      return { edges: [pair(fromId, toId), pair(toId, fromId), pair(fromId, "foreign")].map(p => ({ ...p, note: "Jo returns." })) };
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(calls.includes("b3_story"));
    if (input.requires) assert.equal(input.requires.length, 3);
    if (input.combines_with) assert.match(userPrompt, /give/);
    for (const channel of ["visual", "phonetic", "structural", "trap_or_semantic"]) assert.ok(userPrompt.includes(channel));
    return {
      ...(input.requires && { requires: [pair(a, c), pair(c, b), pair(b, a), pair(a, bike)] }),
      ...(input.extends && { extends: [pair(a, b), pair(b, a), pair(a, a)] }),
      ...(input.combines_with && { combines_with: [pair(c, bike), pair(c, saw)] }),
      confusable_with: [pair(was, saw), pair(a, bike)],
    };
  }) };
  for (const genre of ["structured_textbook", "graded_reader", "authentic_video", "chapter_book"] as const) {
    const { series, profiles } = graphInput(genre, concepts);
    calls.length = 0;
    const graph = await buildSeriesGraphAsync(series, profiles, undefined, options);
    const academic = genre === "structured_textbook" || genre === "graded_reader";
    assert.equal(calls.length, 3);
    assert.ok(calls.includes("b0_merge") && calls.includes("b3_story"));
    assert.ok(calls.some(name => academic ? name.startsWith("bundle_graph_edge_") : name === "graph_edge_confusable"));
    if (genre === "structured_textbook") {
      assert.deepEqual(graph.edges.slice(-6).map(edge => edge.type),
        ["requires", "requires", "extends", "combines_with", "confusable_with", "continues_story"]);
    }
    const pairs = (type: string) => graph.edges.filter(e => e.type === type).map(e => [e.fromId, e.toId]);
    assert.deepEqual(pairs("requires"), genre === "structured_textbook" ? [[a, c], [c, b]] : []);
    assert.deepEqual(pairs("extends"), academic ? [[a, b]] : []);
    assert.deepEqual(pairs("combines_with"), academic ? [[c, bike]] : []);
    assert.deepEqual(pairs("confusable_with"), [[saw, was]]);
    assert.deepEqual(pairs("continues_story"), [profiles.map(p => p.work.workId)]);
    calls.length = 0;
    await buildSeriesGraphAsync(series, profiles, undefined, options);
    assert.deepEqual(calls, []);
  }
});

test("shelf arbitrates only cross-series chunks, merges controlled rules and projects both DAGs", async t => {
  const rules = [["phonics", "i_e"], ["grammar", "present_continuous"], ["pragmatics", "requests"]];
  const bases = rules.map(([type, id]) => knowledge(type, id, undefined, id));
  const variants = rules.map(([type, id]) => knowledge(type, "alternate_" + id, undefined, id));
  const chunk = knowledge("chunk", "pick_up_bag"), other = knowledge("chunk", "pick_the_bag_up");
  const food = knowledge("lexeme", "chicken", "food"), animal = knowledge("lexeme", "chicken", "animal");
  const graphs = await Promise.all([[...bases, chunk, food], [...variants, other, animal]].map(async (concepts, i) => {
    const { series, profiles } = graphInput("structured_textbook", concepts, String(i));
    const profile = profiles[0];
    const atomId = profile.work.workId + ":student_book";
    profile.resourceAssets = [resource("book")];
    profile.atoms = [{ atomId, workId: profile.work.workId, order: 1, origin: "native",
      atomType: "textbook_pages", sourceAnchor: anchor("book"), trustStatus: "human_verified" }];
    profile.appearances = concepts.map(({ conceptId }) => ({ conceptId, atomId, sourceAnchor: anchor("book"),
      pedagogicalRole: "systematic_teach", clarity: 1 }));
    const graph = await buildSeriesGraphAsync(series, profiles);
    for (const type of ["requires", "extends"] as const) graph.edges.push({ type,
      ...pair(concepts[i].conceptId, concepts[1-i].conceptId) });
    return graph;
  }));
  const original = structuredClone(graphs);
  let calls = 0;
  const options = { semanticMode: "llm" as const, cacheDir: fixtureDir(t), requestJson: requester(({ userPrompt }) => {
    calls++;
    assert.match(userPrompt, /pick_the_bag_up/);
    assert.doesNotMatch(userPrompt, /phonics|grammar|pragmatics|chicken/);
    return { aliases: [alias(other, chunk), alias(chunk, other), alias(food, animal)] };
  }) };
  const result = await buildShelfBridgeWithMode(graphs, options);
  assert.deepEqual(result.conceptAliases.map(row => row.aliasKey).sort(), [...variants, other].map(c => c.conceptId).sort());
  assert.deepEqual(result.unifiedConceptEdges.find(e => e.type === "polysemy_link")!.sourceSeriesIds, ["series:0", "series:1"]);
  assert.equal(result.cycleReviewQueue.length, 2);
  assert.ok(result.cycleReviewQueue.every(e => e.conflictType === "cross_series_cycle"));
  const packed = assembleKnowledgeGraphPackage({ taxonomies: DEFAULT_ENGLISH_TAXONOMIES, seriesGraphs: graphs, shelfBridge: result });
  for (const type of ["requires", "extends"]) assert.equal(packed.edges.filter(e => e.type === type).length, 1);
  assert.deepEqual(graphs, original);
  assert.deepEqual(await buildShelfBridgeWithMode([...graphs].reverse(), options), result);
  assert.equal(calls, 1);
});

test("renderers cover all PDF pages and produce two compact storyboard JPEGs", async t => {
  const python = spawnSync("python3", ["-c", "import PIL, pypdfium2, shutil; assert shutil.which('ffmpeg')"]);
  if (python.status !== 0) return t.skip("Render fixtures require Pillow, pypdfium2, and ffmpeg.");
  const root = fixtureDir(t);
  const outDir = join(root, "visuals");
  const pdfPath = join(root, "book.pdf");
  const videoPath = join(root, "episode.mp4");
  execFileSync("python3", ["-c", String.raw`
import sys, subprocess
from PIL import Image
from PIL import ImageDraw
pages = [Image.new("RGB", (600, 400), (n * 20, 0, 0)) for n in range(10)]
ImageDraw.Draw(pages[0]).rectangle((0,0,599,120), fill="red")
pages[0].save(sys.argv[1], save_all=True, append_images=pages[1:])
subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i",
                "testsrc2=size=160x120:rate=5", "-t", "20", "-c:v", "mpeg4", sys.argv[2]], check=True)
`, pdfPath, videoPath]);
  const options = { pdfPath, pages: Array.from({ length: 10 }, (_, i) => i + 1), outDir, maxWidth: 320 };
  const pages = await renderPdfPages(options);
  assert.deepEqual(pages.map(file => Number(file.match(/_p(\d+)\.jpg$/)?.[1])), options.pages);
  const sheets = await renderPdfContactSheets({ ...options, rotations: { 1: 180 } });
  assert.equal(sheets.length, 2);
  execFileSync("python3", ["-c", `from PIL import Image
import sys
a,b = map(Image.open,sys.argv[1:])
assert a.width == b.width == 640 and a.height*2 == b.height*3
assert a.getpixel((8,8))[0] < 30 and a.getpixel((8,200))[0] > 200`, ...sheets]);
  const storyboard = { videoPath, durationMs: 20_000, cues, outDir };
  const boards = await renderVideoStoryboard(storyboard);
  assert.equal(boards.length, 2);
  execFileSync("python3", ["-c", "from PIL import Image; import sys; assert Image.open(sys.argv[1]).size == (1920,592)", boards[0]]);
  assert.match(boards[1], /_board2\.jpg$/);
  for (const path of [...pages, ...boards]) assert.deepEqual([...readFileSync(path).subarray(0, 2)], [0xff, 0xd8]);
  const mtime = [...boards, ...pages].map(file => statSync(file).mtimeMs);
  assert.deepEqual(await renderPdfPages(options), pages);
  assert.deepEqual(await renderVideoStoryboard(storyboard), boards);
  assert.deepEqual([...boards, ...pages].map(file => statSync(file).mtimeMs), mtime);
});
