import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { KnowledgeGraphPackage, LearningAtom } from "@education-software/contracts";
import {
  DEFAULT_ENGLISH_TAXONOMIES, exportKnowledgeGraphPackage, validateElectronicExerciseSets, writeKnowledgeGraphSqlite,
} from "@education-software/knowledge-graph";
import { digitizeV23Graph } from "../src/v6/digitize-v23.js";
import { requestOpenAiJson } from "../src/v6/openai-llm.js";

const concept = { conceptId: "cat", subtype: "lexeme", displayText: "cat", meaningBrief: "猫" } as const;
const choices = [{ optionId: "A", text: "cat" }, { optionId: "B", text: "dog" }];

function fixture(): KnowledgeGraphPackage {
  const series: KnowledgeGraphPackage["series"] = [
    { seriesId: "series:pu1", title: "PU1", genre: "structured_textbook", subjectId: "english" },
    { seriesId: "series:peppa", title: "Peppa", genre: "authentic_video", subjectId: "english" },
    { seriesId: "series:raz_f", title: "RAZ", genre: "graded_reader", subjectId: "english" },
  ];
  const atoms: LearningAtom[] = [];
  function add(atomId: string, atomType: string, assetId: string, fields: Partial<LearningAtom> = {}) {
    atoms.push({ atomId, atomType, workId: "PU1", order: atoms.length, origin: "native", trustStatus: "human_verified",
      sourceAnchor: { assetId }, ...fields });
  }
  add("main", "lecture_segment", "main");
  add("ab", "workbook_walkthrough", "ab");
  add("class", "objective_item", "class", { interactionFormId: "single_choice", prompt: "Which pictured animal meows?",
    options: choices, correctOptionIds: ["A"] });
  add("test", "unit_assessment", "paper");
  add("local", "paper_or_oral_item", "paper", { interactionFormId: "listen_tick_or_color", prompt: "Listen and tick.",
    options: choices, answerKey: "B", sourceAnchor: { assetId: "paper", originalItemNo: "Part1_Q1" } });
  for (const [index, [atomId, interactionFormId, prompt]] of [
    ["tts", "listen_tick_or_color", "Listen and choose."], ["match", "match_pairs", "Match animals to sounds."],
    ["cards", "word_card_reorder", "cat / a / is / It"], ["retell", "oral_retell", "Tell the story."],
  ].entries()) {
    add(atomId, "paper_or_oral_item", "paper", { interactionFormId, prompt,
      sourceAnchor: { assetId: "paper", originalItemNo: `Part2_Q${index + 1}` },
      ...(atomId === "tts" && { options: choices, answerKey: "A" }) });
  }
  add("episode", "episode_full", "episode", { workId: "Peppa" });
  add("book", "reader_text", "book", { workId: "RAZ" });
  add("blank", "worksheet", "blank", { workId: "RAZ" });
  const files = [
    ["main", "AJ.mp4", "video"], ["ab", "AB.mp4", "video"], ["class", "class.pdf", "pdf"],
    ["paper", "test/Unit Test.pdf", "pdf"], ["audio", "test/Ex1.mp3", "audio"],
    ["episode", "peppa.mp4", "video"], ["book", "book.pdf", "pdf"], ["blank", "blank.pdf", "pdf"],
  ] as const;
  return {
    schemaVersion: "1.0.0", generatedAt: new Date().toISOString(), taxonomies: DEFAULT_ENGLISH_TAXONOMIES, series, atoms,
    works: series.map(({ seriesId, title }) => ({ seriesId, title, workId: title, order: 1,
      themeIds: [], skillDimensionIds: [], strategyIds: [] })),
    resourceAssets: files.map(([assetId, localRelPath, mediaKind]) => ({ assetId, localRelPath, mediaKind,
      collection: "test", trustStatus: "human_verified" })),
    concepts: [{ ...concept, language: "en", prototype: "cat", examples: ["A cat."] }],
    appearances: [{ atomId: "class", conceptId: "cat", sourceAnchor: { assetId: "class" },
      pedagogicalRole: "deliberate_practice", clarity: 1 }],
    conceptAliases: [], edges: [], traps: [],
  };
}

test("digitize PU1 videos and mixed paper, preserve local audio and reuse LLM and Doubao caches", async t => {
  const root = mkdtempSync(join(tmpdir(), "v23-"));
  const graphDb = join(root, "input.sqlite"), mediaRoot = join(root, "media"), outDir = join(root, "out");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(mediaRoot, "test"), { recursive: true });
  writeFileSync(join(mediaRoot, "test/Ex1.mp3"), "original");
  mkdirSync(join(root, "prepared-media/pu1"), { recursive: true });
  writeFileSync(join(root, "prepared-media/pu1/class.webp"), "curated");
  writeKnowledgeGraphSqlite(graphDb, fixture());
  const oldKey = process.env.DOUBAO_TTS_API_KEY;
  process.env.DOUBAO_TTS_API_KEY = "stub";
  t.after(() => {
    if (oldKey === undefined) delete process.env.DOUBAO_TTS_API_KEY;
    else process.env.DOUBAO_TTS_API_KEY = oldKey;
  });

  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    if (req.url === "/text-to-speech/test/streaming") {
      calls.push(data.text);
      res.end(["ID3", "speech"].map(part => JSON.stringify({ event: "audio", audio: Buffer.from(part).toString("base64") })).join("\n"));
      return;
    }
    assert.equal(req.url, "/v1/chat/completions");
    const name = data.response_format.json_schema.name;
    calls.push(name);
    const input = JSON.parse(data.messages[1].content);
    const reply = (result: unknown) => res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
    if (name === "v23_video_map") {
      assert.deepEqual(input.concepts, [concept]);
      assert.deepEqual(input.videos.map((v: LearningAtom) => v.atomId), ["main", "ab"]);
      reply({ bindings: ["main", "ab"].map(atomId => ({ atomId, conceptIds: ["cat"] })) });
      return;
    }
    assert.equal(name, "v23_exercise_items");
    assert.deepEqual(input.items.map((item: LearningAtom) => item.atomId), ["tts", "match", "cards", "retell"]);
    reply({ items: input.items.map(({ atomId }: LearningAtom) => ({
      atomId, prompt: null, instruction: null, audioScript: atomId === "tts" ? "I see a cat." : null,
      options: choices.slice().reverse(), correctOptionIds: [atomId === "tts" ? "missing" : "B"],
      matchingPairs: atomId === "match" ? choices.map(({ optionId, text }) => ({
        leftId: optionId, leftText: text, rightId: optionId, rightText: text === "cat" ? "meow" : "woof",
      })) : null,
      wordCards: null, expectedSpeechTexts: atomId === "cards" ? ["It is a cat."] : null,
      oralRubric: null, acceptedAnswers: null,
    })) });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  const run = () => digitizeV23Graph({
    graphDb, mediaRoot, outDir, ttsProvider: "doubao", ttsVoice: "test", ttsBaseUrl: url,
    llmConfig: { baseUrl: url + "/v1", model: "stub", apiKey: "stub", timeoutMs: 1000 },
    requestJson: request => {
      assert.equal(request.config.timeoutMs, 300_000);
      return requestOpenAiJson(request);
    },
  });
  await run();
  const expected = ["v23_video_map", "v23_exercise_items", "I see a cat."];
  assert.deepEqual(calls, expected);
  const pkg = exportKnowledgeGraphPackage(join(outDir, "knowledge-graph.sqlite"));
  assert.deepEqual(pkg.appearances.filter(a => a.evidenceOrigin === "llm_inferred").map(a => [a.atomId, a.conceptId]).sort(),
    [["ab", "cat"], ["main", "cat"]]);
  const sets = pkg.exerciseSets!;
  assert.deepEqual(validateElectronicExerciseSets(sets), { ok: true, errors: [] });
  assert.ok(sets.every(set => !set.modalityCounts.paper_only));
  assert.ok(sets.some(set => set.sections.some(section => section.items.some(item => item.atomId === "class" && item.imageRelPath))));
  assert.deepEqual(sets.filter(set => set.setKind === "unit_paper").map(set => set.workId), ["PU1"]);
  assert.ok(!sets.some(set => set.workId === "RAZ"));
  const paper = sets.find(set => set.setKind === "unit_paper")!;
  assert.equal(paper.itemCount, 5);
  const [local, tts, match, cards, retell] = paper.sections.flatMap(section => section.items);
  assert.equal(local.audioSource, "local_original");
  assert.equal(local.audioAssetId, "audio");
  assert.equal(tts.audioSource, "synthesized_tts");
  assert.match(tts.audioRelPath!, /^prepared-media\/pu1-audio\/[a-f0-9]+\.mp3$/);
  assert.equal(readFileSync(join(outDir, tts.audioRelPath!), "utf8"), "ID3speech");
  assert.deepEqual(tts.options, choices);
  assert.deepEqual(tts.correctOptionIds, ["A"]);
  assert.deepEqual([match.modality, cards.modality, retell.modality], ["matching", "asr_speech", "ai_oral_retell"]);
  assert.ok([match, cards, retell].every(item => !item.options && !item.correctOptionIds));
  await run();
  assert.deepEqual(calls, expected);
});
