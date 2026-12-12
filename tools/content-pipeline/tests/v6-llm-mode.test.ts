import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { CleanSourceBundle, WorkProfile } from "@education-software/contracts/pipeline-protocols";
import { DEFAULT_ENGLISH_TAXONOMIES } from "@education-software/knowledge-graph";
import { runGraphCli } from "../src/v6/graph-cli.js";
import {
  buildSeriesGraphAsync, buildShelfBridgeWithMode, checkOpenAiReady, extractWorkProfile, extractWorkProfileAsync,
  readPipelineConfig, renderPdfPages, renderVideoStoryboard, requestOpenAiJson, resolveOpenAiConfig,
  resolvePipelineConfig, SemanticConfigError, writePipelineConfig, type OpenAiJsonRequest, type OpenAiJsonRequester,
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

test("semantic mode is explicit, validates credentials, and merges defined overrides", async t => {
  const configPath = join(fixtureDir(t), "pipeline.json");
  const config = { semanticMode: "llm", llm: { baseUrl: "https://example.test/v1/", model: "configured", apiKeyEnv: "PIPELINE_KEY" } } as const;
  writePipelineConfig(configPath, config);
  assert.deepEqual(JSON.parse(JSON.stringify(readPipelineConfig(configPath))), config);
  assert.deepEqual(resolvePipelineConfig({ configPath, llmOverride: { model: "override", baseUrl: undefined }, env: { PIPELINE_KEY: "secret" } }), {
    semanticMode: "llm", llm: { baseUrl: "https://example.test/v1", model: "override", apiKey: "secret", timeoutMs: 120_000 },
  });
  assert.deepEqual(resolvePipelineConfig({ env: { OPENAI_API_KEY: "secret" } }), { semanticMode: "rule" });
  assert.deepEqual(resolvePipelineConfig({ configPath, modeOverride: "rule", env: {} }), { semanticMode: "rule" });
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
  const baseUrl = await serve(t, (_req, res) => { res.writeHead(401).end(); });
  writePipelineConfig(configPath, { semanticMode: "llm", llm: { baseUrl, model: "model", apiKey: "secret" } });
  await assert.rejects(runGraphCli(["run-all", "--config", configPath]), { statusCode: 503, message: /HTTP 401/ });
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
  return bundle("authentic_video", "peppa_fixture", { video, transcript, cleanedCues: cues, audioSyncStatus: "unverified",
    goldenAudioClips: [{ forbidden: "curated clip marker" }], extractedTier2Chunks: [{ forbidden: "curated chunk marker" }],
  }, [resource("video", "video", { localRelPath: video.localRelPath, durationMs: 35_000 }),
    resource("transcript", "subtitle", { localRelPath: transcript.localRelPath })]);
}
const annotation = { sense: "default", meaningBrief: "释义", grammarPragmaticsBucketId: null };
const appearance = { ...annotation, pedagogicalRole: "clear_authentic_context", clarity: 0.96 };
const videoReply = {
  ...story,
  goldenClips: [0, 1, 2].map(i => ({ startCueIndex: i, endCueIndex: i, focusTitle: `Focus ${i}`, sceneSummary: `Summary ${i}` })),
  concepts: [{ ...appearance, subtype: "lexeme", prototype: "ruler", displayText: "ruler", sense: "straightedge", cueIndex: 2 }],
};

test("video inference locks cues, retries a bad reference once, and caches independently of curated data", async t => {
  const mediaRoot = fixtureDir(t);
  const cacheDir = fixtureDir(t);
  let calls = 0;
  const options = { semanticMode: "llm" as const, mediaRoot, cacheDir, requestJson: requester(request => {
    calls++;
    assert.equal(request.schemaName, "episode_profile");
    assert.match(request.userPrompt, /"cueIndex":0/);
    assert.doesNotMatch(request.userPrompt, /curated|goldenAudioClips|extractedTier2Chunks/);
    assert.deepEqual(request.images, []);
    assert.match(request.systemPrompt, /audio_scene_choice/);
    if (calls === 1) return { ...videoReply, concepts: [{ ...videoReply.concepts[0], cueIndex: -1 }] };
    assert.match(request.userPrompt, /cueIndex -1 must reference/);
    return videoReply;
  }) };
  const input = videoBundle();
  const result = await extractWorkProfileAsync(input, options);
  assert.equal(calls, 2);
  assert.match(readdirSync(join(cacheDir, "step1"))[0], /^peppa_fixture\.[a-f0-9]{64}\.json$/);
  const cached = await extractWorkProfileAsync({ ...input, metadata: { ...input.metadata, goldenAudioClips: [] } }, options);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), cached);
  assert.equal(calls, 2);
  assert.equal(result.atoms[0].origin, "native");
  assert.deepEqual(result.atoms.slice(1).map(atom => [atom.origin, atom.mediaStatus, atom.options?.length, atom.sourceAnchor.quote]),
    cues.slice(0, 3).map(cue => ["ai_derived", "unverified", 4, cue.text]));
  const [use] = result.appearances;
  assert.equal(use.conceptId, "en:lexeme:ruler:straightedge");
  assert.equal(use.sourceAnchor.assetId, transcript.assetId);
  assert.equal(use.sourceAnchor.startMs, cues[2].startMs);
  assert.equal(use.sourceAnchor.quote, cues[2].text);
  let badCalls = 0;
  await assert.rejects(extractWorkProfileAsync(input, { semanticMode: "llm", requestJson: requester(() => {
    badCalls++;
    return { ...videoReply, goldenClips: [videoReply.goldenClips[0], videoReply.goldenClips[0], videoReply.goldenClips[2]] };
  }) }), /overlap/);
  assert.equal(badCalls, 2);
  await assert.rejects(extractWorkProfileAsync(input, { ...options, cacheDir: mediaRoot }), /read-only input directory/);
});

test("chapter inference ignores curated checkpoints and chunks and verifies quotes and chapter ranges", async () => {
  const sentence = "Jo went outside because the sun came out. She wants to look for the chicken, sees flies by the puddles, and eats chicken for dinner.";
  const input = bundle("chapter_book", "flyguy_fixture", { book: anchor("book"), audio: anchor("audio"),
    chapters: [{ chapterNo: 1, title: "One", startPdfPage: 2, endPdfPage: 4, cleanText: sentence, wordCount: 15 }],
    pageText: [{ pdfPage: 3, text: sentence }], checkpoints: [{ marker: "forbidden checkpoint" }], chunks: [{ marker: "forbidden chunk" }],
  }, [resource("book", "pdf", { pageCount: 4 }), resource("audio", "audio")]);
  const reply = {
    ...story, strategyIds: ["make_inferences"], qaCheckpoints: [{
      chapterNo: 1, startPdfPage: 3, endPdfPage: 4, detailQuestionEn: "What did Jo see?", inferenceQuestionEn: "Why did Jo leave?",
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
      ({ ...appearance, subtype, sense, displayText: term, prototype: term, pdfPage: 3, quote })),
  };
  let calls = 0;
  const result = await extractWorkProfileAsync(input, { semanticMode: "llm", requestJson: requester(({ userPrompt }) => {
    assert.doesNotMatch(userPrompt, /forbidden/);
    assert.match(userPrompt, /"pdfPage":3/);
    if (++calls === 1) return { ...reply, concepts: [{ ...reply.concepts[0], quote: "looked for" }, ...reply.concepts.slice(1)] };
    assert.match(userPrompt, /no matching quote on source PDF page 3: "looked for"/);
    return reply;
  }) });
  assert.equal(calls, 2);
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
    ["en:lexeme:puddle", undefined],
  ]);
  let badCalls = 0;
  await assert.rejects(extractWorkProfileAsync(input, { semanticMode: "llm", requestJson: requester(() => {
    badCalls++;
    return { ...reply, qaCheckpoints: [{ ...reply.qaCheckpoints[0], endPdfPage: 5 }] };
  }) }), /invalid checkpoint page range/);
  assert.equal(badCalls, 2);
});

test("reader inference preserves official atoms and binds quiz attributions to source item anchors", async () => {
  const input = bundle("graded_reader", "raz_fixture", {
    book: anchor("book"), audio: anchor("audio"),
    lessonPlan: { sourceAnchor: anchor("plan"), wordCount: 20, phonicsOrWordWork: ["Phonics: Long i"],
      aboutTheBook: "Jo orders orange juice.", vocabulary: { storyWords: ["orange", "juice"], highFrequencyWords: ["they"] } },
    quiz: { objectiveQuestions: [{ itemNo: 1, stem: "What did Jo order?", options: ["A. Juice", "B. Milk"],
      correctOptionId: "A", sourceAnchor: anchor("quiz") }],
    extendedResponse: { prompt: "Retell the story.", sourceAnchor: { ...anchor("quiz"), pdfPage: 2 } } },
    quizFlags: { 1: ["answer_key_suspect"] }, worksheet: { sourceAnchor: anchor("worksheet"), instructions: "Write a sentence." },
  }, [resource("book", "pdf", { pageCount: 6 }), resource("audio", "audio"), resource("plan"), resource("quiz"), resource("worksheet")]);
  let calls = 0;
  const result = await extractWorkProfileAsync(input, { semanticMode: "llm", requestJson: requester(({ userPrompt }) => {
    assert.match(userPrompt, /What did Jo order/);
    assert.match(userPrompt, /Phonics: Long i/);
    const pdfPage = ++calls === 1 ? 0 : 4;
    if (calls === 2) assert.match(userPrompt, /refers to PDF page 0, outside 1–6/);
    return { ...story, strategyIds: ["main_idea_and_details"],
      vocabularyAnnotations: [
        { word: "orange", ...annotation, sense: "fruit", meaningBrief: "柑橘" },
        { word: "juice", ...annotation },
        { word: "they", ...annotation, sense: "pronoun" },
      ],
      chunks: [{ sense: "default", meaningBrief: "点果汁", pdfPage, displayText: "order some juice", prototype: "order some juice" }],
      quizAttributions: [{ itemNo: 1, conceptPrototypes: ["orange", "nonexistent"], strategyIds: ["make_inferences"] }],
    };
  }) });
  assert.equal(calls, 2);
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
  assert.equal(result.appearances.find(use => use.conceptId === "en:chunk:order_some_juice")?.sourceAnchor.pdfPage, 4);
});

function textbookBundle() {
  const itemRef = "w:guide:1:1";
  return bundle("structured_textbook", "pu1_fixture", {
    books: [], videos: [{ assetId: "aj", ajIndex: 1, title: "Teaching", lessonRole: "teaching" }],
    documents: [{ assetId: "guide", title: "Guide", kind: "guide", sourceAnchor: anchor("guide"),
      vocabulary: [{ term: "pen", meaning: "笔" }, { term: "pencil", meaning: "铅笔" }] }],
    knowledge: [], traps: [], conflicts: { [itemRef]: "Keep the original answer under review." },
    items: [{ itemRef, sourceAnchor: { ...anchor("guide"), originalItemNo: "1", quote: "Pick up the pen." },
      originalInteractionType: "single_choice", category: "adaptation", displayPrompt: "Pick up the pen.",
      options: ["A. Pen", "B. Pencil"], answerKey: "A", hasVisualRequired: true },
    { itemRef: "t:test:2", sourceAnchor: { ...anchor("guide"), originalItemNo: "2", quote: "How many pens?" },
      originalInteractionType: "listening_short_response", category: "adaptation", assessment: true, answerKey: "14 / fourteen" }],
  }, [resource("guide"), resource("aj", "video", { durationMs: 40_000 })]);
}

test("textbook inference keeps controlled drafts and locks item links and traps to real itemRefs", async t => {
  const input = textbookBundle();
  const mediaRoot = fixtureDir(t);
  writeFileSync(join(mediaRoot, "guide.pdf"), "synthetic");
  const result = await extractWorkProfileAsync(input, { semanticMode: "llm", mediaRoot,
    requestJson: requester(({ userPrompt, images }) => {
      assert.deepEqual(images, ["injected.jpg"]);
      assert.match(userPrompt, /"itemRef":"w:guide:1:1"/);
      const trap = { itemRefs: ["w:guide:1:1"], concepts: ["en:lexeme:pen", "en:lexeme:pencil"],
        description: "The pictured pen is easy to confuse with the pencil.", exampleWrong: "pencil",
        exampleRight: "pen", remediationGuidance: "Check the writing tip." };
      return { ...story,
        conceptAnnotations: [{ conceptRef: "en:lexeme:pen", ...annotation, sense: "ink_instrument" }],
        traps: [trap, { ...trap, itemRefs: [...trap.itemRefs, "not-in-source"] }],
        itemConceptLinks: [{ itemRef: "w:guide:1:1", concepts: ["en:lexeme:pen", "en:lexeme:pencil", "unknown"] }],
      };
    }),
    renderImages: sources => {
      assert.equal(sources.length, 1);
      assert.deepEqual(sources[0].kind === "pdf" && sources[0].pages, [1]);
      return ["injected.jpg"];
    },
  });
  const rule = extractWorkProfile(input);
  assert.deepEqual(result.atoms.slice(0, -1), rule.atoms.slice(0, -1));
  const open = result.atoms.at(-1)!;
  assert.equal(open.atomType, "paper_or_oral_item");
  assert.equal(open.preparedAdaptationDraft?.interactionFormId, "fill_in_blank");
  assert.deepEqual(open.preparedAdaptationDraft?.options, [{ optionId: "response-1", text: "14 / fourteen" }]);
  assert.equal(rule.atoms.at(-1)?.preparedAdaptationDraft, undefined);
  const item = result.atoms.at(-2)!;
  assert.ok(item.preparedAdaptationDraft && item.conflictFlag);
  assert.ok(result.appearances.some(use => use.atomId === item.atomId && use.conceptId === "en:lexeme:pen"));
  assert.equal(result.traps.length, 1);
  assert.deepEqual(result.traps[0].evidenceAnchors, [item.sourceAnchor]);
});

const emptyGraphReply = {
  storyContinuations: [], requiresEdges: [], confusableEdges: [], combinesWithEdges: [], polysemyLinks: [],
};
const knowledge = (subtype: string, prototype: string, sense?: string, bucket?: string) => ({
  conceptId: ["en", subtype, prototype, ...(sense ? [sense] : [])].join(":"),
  language: "en", subtype, prototype, sense, grammarPragmaticsBucketId: bucket,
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

test("series LLM refinement omits fixed rule tables, closes references, and drops cyclic requires", async t => {
  const grammar = [knowledge("grammar", "be_verb"), knowledge("grammar", "be_description"), knowledge("grammar", "verb_ing_form")];
  const lexical = [knowledge("lexeme", "pencil"), knowledge("lexeme", "pen"),
    knowledge("lexeme", "chicken", "food"), knowledge("lexeme", "chicken", "animal")];
  const [a, b, c] = grammar.map(concept => concept.conceptId);
  const [pencil, pen, food, animal] = lexical.map(concept => concept.conceptId);
  const concepts = [...grammar, ...lexical];
  const { series, profiles } = graphInput("structured_textbook", concepts);
  const [first, second] = profiles.map(profile => profile.work.workId);
  let calls = 0;
  const options = { semanticMode: "llm" as const, cacheDir: fixtureDir(t),
    requestJson: requester(({ userPrompt }) => {
      assert.match(userPrompt, /Jo helps a friend/);
      calls++;
      return { ...emptyGraphReply, storyContinuations: [
        { ...pair(first, second), note: "Jo returns." }, { ...pair(first, "foreign"), note: "Ignore." },
        { ...pair(second, first), note: "Backwards." },
      ], requiresEdges: [pair(a, c), pair(c, b), pair(b, a), pair(a, "external")],
      confusableEdges: [pair(pencil, animal), pair(pen, "external")], combinesWithEdges: [pair(b, pencil)],
      polysemyLinks: [pair(food, animal), pair(pencil, pen)] };
    }),
    refineSeriesGraph: async (graph: Awaited<ReturnType<typeof buildSeriesGraphAsync>>) => {
      assert.ok(graph.edges.some(edge => edge.type === "precedes"));
      return graph;
    },
  };
  const result = await buildSeriesGraphAsync(series, profiles, DEFAULT_ENGLISH_TAXONOMIES, options);
  assert.deepEqual(result.edges.filter(e => e.type === "requires").map(e => [e.fromId, e.toId]), [[a, c], [c, b]]);
  assert.equal(result.edges.filter(e => e.type === "continues_story").length, 1);
  assert.equal(result.edges.filter(e => e.type === "confusable_with").length, 1);
  assert.equal(result.edges.filter(e => e.type === "polysemy_link").length, 1);
  assert.equal(result.edges.filter(e => e.type === "combines_with").length, 1);
  assert.doesNotMatch(JSON.stringify(result.edges), /external|foreign/);
  await buildSeriesGraphAsync(series, profiles, DEFAULT_ENGLISH_TAXONOMIES, { ...options, generatedAt: "2026-12-01T00:00:00.000Z" });
  assert.equal(calls, 1);
  const reader = graphInput("graded_reader", concepts);
  const graded = await buildSeriesGraphAsync(reader.series, reader.profiles, undefined, options);
  assert.ok(!graded.edges.some(edge => edge.type === "requires"));
  await assert.rejects(buildSeriesGraphAsync(series, profiles, undefined, {
    ...options, refineSeriesGraph: graph => ({ ...graph, edges: [...graph.edges, { type: "requires", ...pair(b, a) }] }),
  }), /requires cycle/);
});

test("shelf LLM arbitrates bucketed chunks, grammar, and pragmatics while preserving senses and downgrading cycles", async t => {
  const bucket = "action_verb_collocations";
  const tv = knowledge("chunk", "watch_tv", "default", bucket);
  const television = knowledge("chunk", "watch_television", "default", bucket);
  const bike = knowledge("chunk", "ride_a_bike", "default", bucket);
  const bicycle = knowledge("chunk", "ride_a_bicycle", "default", bucket);
  const watchNoun = knowledge("chunk", "watch_television", "program", bucket);
  const otherBucket = knowledge("chunk", "look_at_the_tv", "default", "daily_routine_chunks");
  const permission = knowledge("pragmatics", "may_i", "default", "can_permission");
  const permissionVariant = knowledge("pragmatics", "can_i", "default", "can_permission");
  const ability = knowledge("pragmatics", "can_you", "default", "can_ability");
  const pattern = knowledge("grammar", "present_continuous", "default", "present_continuous");
  const patternVariant = knowledge("grammar", "progressive", "default", "present_continuous");
  const unrelated = knowledge("lexeme", "pencil");
  const first = graphInput("structured_textbook", [tv, bike, permission, pattern, unrelated], "first");
  const second = graphInput("structured_textbook",
    [television, bicycle, watchNoun, otherBucket, ability, permissionVariant, patternVariant, unrelated], "second");
  const [a, b] = await Promise.all([
    buildSeriesGraphAsync(first.series, first.profiles, undefined, { semanticMode: "rule", refineSeriesGraph: graph => {
      graph.edges.push({ type: "requires", ...pair(tv.conceptId, unrelated.conceptId) });
      return graph;
    } }),
    buildSeriesGraphAsync(second.series, second.profiles, undefined, { semanticMode: "rule", refineSeriesGraph: graph => {
      graph.edges.push({ type: "requires", ...pair(unrelated.conceptId, television.conceptId) });
      return graph;
    } }),
  ]);
  const original = structuredClone([a, b]);
  let calls = 0;
  const alias = (from: typeof tv, to: typeof tv) => ({ aliasKey: from.conceptId, canonicalKey: to.conceptId, reason: "Same expression" });
  const options = { semanticMode: "llm" as const, cacheDir: fixtureDir(t), requestJson: requester(({ userPrompt }) => {
    calls++;
    const clusters = JSON.parse(userPrompt) as { subtype: string }[];
    assert.deepEqual(new Set(clusters.map(group => group.subtype)), new Set(["grammar", "pragmatics", "chunk"]));
    return { aliases: [alias(television, tv), alias(watchNoun, tv), alias(otherBucket, tv),
      alias(ability, permission), alias(permissionVariant, permission), alias(patternVariant, pattern)] };
  }) };
  const result = await buildShelfBridgeWithMode([b, a], options);
  assert.deepEqual(result.conceptAliases.map(row => row.aliasKey).sort(),
    [television.conceptId, permissionVariant.conceptId, patternVariant.conceptId].sort());
  assert.ok(result.canonicalConcepts.some(c => c.conceptId === bicycle.conceptId));
  assert.equal(result.cycleReviewQueue.length, 1);
  assert.equal(result.cycleReviewQueue[0].conflictType, "cross_series_cycle");
  assert.deepEqual([a, b], original);
  assert.deepEqual(await buildShelfBridgeWithMode([a, b], options), result);
  assert.equal(calls, 1);
});

test("renderers cache up to six PDF pages and produce two compact storyboard JPEGs", async t => {
  const python = spawnSync("python3", ["-c", "import PIL, pypdfium2, imageio_ffmpeg"]);
  if (python.status !== 0) return t.skip("Render fixtures require Pillow, pypdfium2, and imageio_ffmpeg.");
  const root = fixtureDir(t);
  const outDir = join(root, "visuals");
  const pdfPath = join(root, "book.pdf");
  const videoPath = join(root, "episode.mp4");
  execFileSync("python3", ["-c", String.raw`
import sys, subprocess
from PIL import Image
import imageio_ffmpeg
pages = [Image.new("RGB", (600, 400), (n * 20, 0, 0)) for n in range(10)]
pages[0].save(sys.argv[1], save_all=True, append_images=pages[1:])
subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-loglevel", "error", "-f", "lavfi", "-i",
                "testsrc2=size=160x120:rate=5", "-t", "20", "-c:v", "mpeg4", sys.argv[2]], check=True)
`, pdfPath, videoPath]);
  const options = { pdfPath, pages: Array.from({ length: 10 }, (_, i) => i + 1), outDir, maxWidth: 320 };
  const pages = await renderPdfPages(options);
  assert.deepEqual(pages.map(file => Number(file.match(/_p(\d+)\.jpg$/)?.[1])), [1, 3, 5, 6, 8, 10]);
  const storyboard = { videoPath, durationMs: 20_000, cues, outDir };
  const boards = await renderVideoStoryboard(storyboard);
  assert.equal(boards.length, 2);
  assert.match(boards[1], /_board2\.jpg$/);
  for (const path of [...pages, ...boards]) assert.deepEqual([...readFileSync(path).subarray(0, 2)], [0xff, 0xd8]);
  const mtime = [...boards, ...pages].map(file => statSync(file).mtimeMs);
  assert.deepEqual(await renderPdfPages(options), pages);
  assert.deepEqual(await renderVideoStoryboard(storyboard), boards);
  assert.deepEqual([...boards, ...pages].map(file => statSync(file).mtimeMs), mtime);
});
