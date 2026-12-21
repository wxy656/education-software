import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CleanSourceBundle, WorkProfile } from "@education-software/contracts/pipeline-protocols";
import { assembleKnowledgeGraphPackage, buildDefaultLessonsAndExerciseSets, DEFAULT_ENGLISH_TAXONOMIES,
  exportKnowledgeGraphPackage, writeKnowledgeGraphSqlite } from "@education-software/knowledge-graph";
import { concept } from "../src/v6/canonical-key.js";
import { curatePu1 } from "../src/v6/extract-textbook.js";
import { runGraphCli } from "../src/v6/graph-cli.js";
import { readJson, writeJson } from "../src/v6/io.js";
import { profileBuilder } from "../src/v6/profile.js";
import { QualityReportCollector } from "../src/v6/step1-validator.js";
import type { TextbookSource } from "../src/v6/source-data.js";
import { ENGLISH_SERIES, inventoryAssets } from "../src/v6/step0-clean.js";
import { extractWorkProfile, extractWorkProfileAsync } from "../src/v6/step1-extract.js";
import { buildSeriesGraph } from "../src/v6/step2-series-graph.js";
import { buildShelfBridge } from "../src/v6/step3-shelf-bridge.js";
import { loadTextbookBundles } from "../src/v6/textbook-source.js";

const book = { assetId: "book", localRelPath: "book.pdf" };
const guide = { assetId: "guide", kind: "guide" as const, title: "Guide", sourceAnchor: { assetId: "guide" },
  vocabulary: "mum dad brother sister cousin grandpa grandma baby friend family".split(" ").map(term => ({ term })),
  grammar: [{ pattern: "Have got" }] };
const source: TextbookSource = { books: [{ role: "student_book", sourceAnchor: book }],
  videos: [], documents: [guide], items: [], conflicts: {} };
const bundle: CleanSourceBundle = {
  genre: "structured_textbook", work: { workId: "pu1_u2", seriesId: "series:pu1", order: 2, title: "Family" },
  resourceAssets: [{ ...book, collection: "test", mediaKind: "pdf", trustStatus: "human_verified" }],
  sourceAnchors: [book], metadata: { ...source },
};

test("PU1 queues short vocabulary coverage on the last attempt but still requires guide grammar", async () => {
  const row = { primaryThemeId: "family_friends", secondaryThemeIds: [], synopsis: "Family", characters: [],
    storyUniverse: null, storyArcNote: null, storyline: null, discourseProfile: { kind: "textbook_unit", topic: "Family", objectives: [] },
    targets: [{ assetId: "guide", displayText: "mum", examples: [] }],
    concepts: [{ targetIndex: 0, subtype: "lexeme", prototype: "mum", displayText: "mum", meaningBrief: "妈妈",
      sense: null, taxonomyRuleId: null }] };
  const quality = new QualityReportCollector();
  const input = { ...bundle, metadata: { ...source, documents: [{ ...guide, grammar: [] }] } };
  const run = () => extractWorkProfileAsync(input, { semanticMode: "llm", quality, requestJson: async () => row });
  await run();
  assert.match(String(quality.reviewQueue[0].reason), /syllabus targets/);
  row.targets = row.targets.concat(row.targets, row.targets, row.targets);
  await run();
  assert.match(String(quality.reviewQueue[1].reason), /distinct normalized concepts/);
  row.concepts = guide.vocabulary.map(({ term }) => ({ ...row.concepts[0], prototype: term }));
  await assert.rejects(extractWorkProfileAsync(bundle, { semanticMode: "llm", requestJson: async () => row }), /grammar or pragmatics/);
});

test("PU1 cleans examples, derives taxonomy and separates syllabus vocabulary from story fragments", () => {
  const profile = extractWorkProfile(bundle);
  const rules = { imperatives: "Follow that truck!", wh_questions: "What’s your name?",
    whose_question: "Whose car is that?", lets_verb: "Let’s go!" };
  profile.concepts.push(...Object.entries(rules).map(([prototype, text]) =>
    ({ ...concept("grammar", "语法句型：" + text, { prototype }), taxonomyRuleId: undefined })),
    ...["sion", "tr", "k_spellings"].map(prototype => concept("phonics", "拼读规则 " + prototype, { prototype })),
    concept("phonics", "拼读规则 a_e → /eɪ/。对应例词：plane、name。", { prototype: "a_e", meaningBrief: "词尾 e 不发音，a 读 /eɪ/" }),
    concept("chunk", "词块 a boy called Alfie", { prototype: "a_boy_called_alfie" }), concept("chunk", "eating a sock"),
    concept("lexeme", "apple"), concept("chunk", "wake now"));
  curatePu1(profile, source);
  const get = (key: string) => profile.concepts.find(c => c.prototype === key)!;
  for (const [key, text] of Object.entries(rules)) {
    assert.ok(get(key).taxonomyRuleId);
    assert.ok(!get(key).displayText!.includes(text));
    assert.equal(get(key).syllabusTier, "core");
  }
  assert.equal(get("lets_verb").taxonomyRuleId, "suggestions");
  assert.equal(get("whose_question").taxonomyRuleId, "whose_questions");
  assert.deepEqual([get("a_e").displayText, get("a_e").meaningBrief], ["a_e → /eɪ/", "词尾 e 不发音，a 读 /eɪ/"]);
  assert.deepEqual(get("a_e").examples, ["plane", "name"]);
  assert.equal(get("k_spellings").displayText, "c / k / ck → /k/");
  assert.deepEqual(["sion", "tr", "k_spellings"].map(k => get(k).taxonomyGroupId), ["word_structure", "blend", "word_structure"]);
  assert.equal(get("mum").syllabusTier, "core");
  assert.deepEqual(get("mum").themeIds, ["family_friends"]);
  assert.equal(get("a_boy_called_alfie").syllabusTier, "story_fragment");
  assert.equal(get("eating_a_sock").syllabusTier, "story_fragment");
  assert.equal(get("apple").syllabusTier, "supporting");
  assert.deepEqual(get("apple").themeIds, ["food_drinks"]);
  assert.deepEqual(get("wake_now").themeIds, [profile.work.primaryThemeId]);
});

test("repair-pu1 remaps only U2/U3 and preserves digitized lessons, exercises and other series", async t => {
  const root = mkdtempSync(join(tmpdir(), "pu1-repair-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prepared = join(root, "prepared"), runtime = join(root, "runtime");
  const path = (file: string) => join(runtime, file);
  const ids = ["pu1_u1", "pu1_u2", "pu1_u3"];
  const videos = ids.map((unitId, ajIndex) => ({ unitId, ajIndex, assetId: unitId, title: unitId,
    localRelPath: unitId + ".mp4", lessonRole: "teaching" }));
  writeJson(join(prepared, "01-inventory/resource-assets.json"), { assets: [...bundle.resourceAssets,
    ...videos.map(({ assetId, localRelPath }) => ({ assetId, localRelPath, collection: "test", durationMs: 2000,
      trustStatus: "human_verified", mediaKind: "video" }))] });
  writeJson(join(prepared, "02-powerup/pu1-catalog.json"), { corePdfs: [{ ...book, role: "student_book" }], ajLessonVideos: videos });
  const syllabus = (word: string) => writeJson(join(prepared, "06-selection-and-extraction/pu1-full-pedagogy.json"), {
    units: ids.map(unitId => ({ unitId, unitTitle: unitId,
      tier1KnowledgeUnits: [{ unitKey: word, unitType: "word", displayText: word, sourceAnchors: [book] }],
      knownTraps: [{ trapId: unitId + word, linkedUnitKeys: [word], descriptionZh: "易错词", exampleWrong: "mu",
        exampleRight: word, remediationGuidanceZh: "听音辨词" }],
      curatedQuestionPool: {
        readyForTvPractice: (unitId === "pu1_u2" && word === "mum" ? ["Pick one.", "Find mum."] : ["Pick one."])
          .map((promptText, i) => ({ itemRef: "w:paper:1:" + (i + 1), sourceAnchor: book, promptText,
            originalInteractionType: "multiple_choice", options: ["A. mum", "B. dad"], answerKey: "A", linkedUnitKeys: [word] })),
        paperAndOralChecklist: unitId === "pu1_u1" && word === "mum"
          ? [{ itemRef: "w:paper:1:2", sourceAnchor: book, promptText: "Say mum.", linkedUnitKeys: [word] }] : [] },
    })),
  });
  syllabus("old");
  const profiles = loadTextbookBundles(prepared, inventoryAssets(prepared), () => true, true).map(b => extractWorkProfile(b));
  profiles[1].atoms.find(a => a.atomId.endsWith(":w:paper:1:1"))!.atomType = "paper_or_oral_item";
  const saved = { ...profiles[1].textChunks![0], chunkId: "pu1_u2:w:paper:1:1:passage", locator: "passage", text: "My mum." };
  profiles[1].textChunks!.push(saved);
  writeJson(path("step1/work-profiles.json"), profiles);
  profiles[1].atoms[0].mediaStatus = "unverified";
  writeJson(path("prep-media/work-profiles.json"), profiles);
  const reader = profileBuilder({ ...bundle, genre: "graded_reader", work: { ...bundle.work, seriesId: "series:raz_f", workId: "raz_f1" },
    metadata: { uniqueStoryPages: [] } });
  const page = reader.atom("book", "reader_text", "story_read_aloud", book);
  reader.learn({ ...concept("lexeme", "mother"), syllabusTier: "supporting", themeIds: ["home_rooms"] },
    page, book, "systematic_teach");
  reader.atom("quiz", "reader_quiz_item", "single_choice", book, { prompt: "Who?", options: [
    { optionId: "A", text: "mum" }, { optionId: "B", text: "dad" }], correctOptionIds: ["A"] });
  const graphs = [buildSeriesGraph(ENGLISH_SERIES[0], profiles), buildSeriesGraph(ENGLISH_SERIES[3], [reader.profile])];
  const bridge = buildShelfBridge(graphs);
  bridge.conceptAliases.push({ aliasKey: "en:lexeme:mum", canonicalKey: "en:lexeme:mother" });
  writeJson(path("step3/shelf-bridge.json"), bridge);
  const other = path("step2/series-graphs/raz_f.json");
  graphs[1].atoms = graphs[1].atoms.filter(a => a.atomType !== "reader_quiz_item");
  writeJson(other, graphs[1]);
  const bytes = readFileSync(other);
  writeJson(path("step2/series-graphs/pu1.json"), graphs[0]);
  graphs[1].atoms = reader.profile.atoms;
  const pkg = assembleKnowledgeGraphPackage({ seriesGraphs: graphs, taxonomies: DEFAULT_ENGLISH_TAXONOMIES });
  const { lessons, exerciseSets } = buildDefaultLessonsAndExerciseSets(pkg);
  for (const lesson of lessons) if (lesson.seriesId === "series:pu1") lesson.conceptIds = ["removed"];
  for (const set of exerciseSets) for (const item of set.sections[0].items) {
    item.imageRelPath = "picture.webp";
    item.audioRelPath = "sound.mp3";
    item.oralRubric = { targetKeywords: ["mum"], targetPatterns: [], referencePoints: ["family"] };
  }
  const db = path("knowledge-graph.sqlite");
  const video = pkg.atoms.find(a => a.workId === ids[0] && a.atomType === "lecture_segment")!;
  pkg.appearances.push({ ...pkg.appearances[0], atomId: video.atomId, sourceAnchor: video.sourceAnchor, conceptId: "en:lexeme:mother" });
  writeKnowledgeGraphSqlite(db, { ...pkg, lessons, exerciseSets });
  const before = exportKnowledgeGraphPackage(db);
  syllabus("mum");
  const cache = (id: string) => path("llm-cache/step1/" + id + "/pu1_t1_requirements-old.json");
  for (const id of ids) writeJson(cache(id), {});
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const data of req) body += data;
    const { input, title } = JSON.parse(JSON.parse(body).messages[1].content);
    calls.push(title);
    const conceptIds = ["en:lexeme:mum"];
    const result = input.videos ? { bindings: [{ atomId: input.videos[0].atomId, conceptIds }] }
      : { links: [{ itemRef: input.items[0].itemRef, conceptIds, skillDimensionIds: [], evidence: "mum" }], traps: [] };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await runGraphCli(["repair-pu1", "--runtime-dir", runtime, "--prepared-dir", prepared, "--media-root", join(root, "media"),
    "--llm-base-url", "http://127.0.0.1:" + address.port + "/v1", "--llm-model", "gpt-6-luna"]);
  assert.deepEqual(calls, ["pu1_u2", "pu1_u2", "pu1_u3", "pu1_u3"]);
  assert.deepEqual(ids.map(id => existsSync(cache(id))), [true, false, false]);
  assert.deepEqual(readFileSync(other), bytes);
  const after = exportKnowledgeGraphPackage(db);
  assert.ok(after.appearances.some(a => a.atomId === video.atomId && a.conceptId === "en:lexeme:mother"));
  const updated = readJson<WorkProfile[]>(path("step1/work-profiles.json"));
  const atomTypes = (p: WorkProfile) => p.atoms.map(a => [a.atomId, a.atomType]);
  assert.deepEqual(updated.map(atomTypes), profiles.map(atomTypes));
  const chunks = updated[1].textChunks!;
  const atomIds = new Set(updated[1].atoms.map(a => a.atomId));
  assert.ok(chunks.every(c => atomIds.has(c.atomId)));
  assert.equal(new Set(chunks.map(c => c.chunkId)).size, chunks.length);
  assert.ok(chunks.some(c => c.chunkId === saved.chunkId));
  assert.equal(updated[1].atoms[0].mediaStatus, "unverified");
  assert.ok(updated.every(p => p.traps.some(trap => trap.trapId === p.work.workId + "mum")));
  const mother = after.concepts.find(c => c.prototype === "mother")!;
  assert.equal(mother.syllabusTier, "core");
  assert.deepEqual(mother.themeIds, ["home_rooms", "family_friends"]);
  assert.ok(after.atoms.some(a => a.atomId === "raz_f1:quiz"));
  assert.ok(before.exerciseSets!.some(s => s.seriesId === "series:raz_f"));
  assert.deepEqual(after.lessons!.filter(l => l.seriesId === "series:raz_f"), before.lessons!.filter(l => l.seriesId === "series:raz_f"));
  assert.deepEqual(after.exerciseSets!.filter(s => s.seriesId === "series:raz_f"), before.exerciseSets!.filter(s => s.seriesId === "series:raz_f"));
  for (const id of ids.slice(1)) {
    assert.deepEqual(after.lessons!.find(l => l.workId === id)!.conceptIds, ["en:lexeme:mother"]);
    const item = before.exerciseSets!.find(s => s.workId === id)!.sections[0].items[0];
    assert.deepEqual(after.exerciseSets!.find(s => s.workId === id)!.sections[0].items[0], { ...item, conceptIds: ["en:lexeme:mother"] });
  }
});
