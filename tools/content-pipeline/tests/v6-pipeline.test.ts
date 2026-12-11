import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { GraphConcept, GraphEdge, GraphSeries } from "@education-software/contracts/graph-protocol";
import type { WorkProfile } from "@education-software/contracts/pipeline-protocols";
import type { MediaKind, ResourceAsset } from "@education-software/contracts/resource-index";
import { assembleKnowledgeGraphPackage, DEFAULT_ENGLISH_TAXONOMIES, exportKnowledgeGraphPackage } from "@education-software/knowledge-graph";
import { runGraphCli } from "../src/v6/graph-cli.js";
import { adaptAssessmentSetToTvBank } from "../src/v6/tv-practice-adapter.js";
import { verifyPracticeBankZip } from "../src/atoms/bank-packer.js";
import { syntheticMedia } from "../src/atoms/media-ffmpeg.js";
import { buildSeriesGraph, buildShelfBridge, canonicalKey, cleanSourceBundles, concept, extractWorkProfile } from "../src/v6/index.js";

function json(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function fixtures(root: string) {
  const prepared = join(root, "prepared");
  const media = join(root, "media");
  mkdirSync(media);
  const inventory: ResourceAsset[] = [];
  const asset = (assetId: string, mediaKind: MediaKind, durationMs?: number) => {
    const localRelPath = `${assetId}.${{ audio: "wav", pdf: "pdf", video: "mp4", subtitle: "srt" }[mediaKind] ?? "bin"}`;
    inventory.push({ assetId, collection: "fixture", mediaKind, localRelPath, durationMs, trustStatus: "human_verified" });
    return { assetId, localRelPath };
  };
  const sb = asset("student", "pdf"), ab = asset("activity", "pdf"), tb = asset("teacher", "pdf");
  const aj = asset("lecture", "video", 12500);
  const guide = asset("guide", "docx");
  const unitId = "pu1_u7";
  const itemAnchor = { ...guide, unitOrBookId: unitId, originalItemNo: "1", quote: "What are you doing?" };
  json(join(prepared, "02-powerup/pu1-catalog.json"), {
    corePdfs: [
      { ...sb, role: "student_book" }, { ...ab, role: "activity_book" }, { ...tb, role: "teacher_book" },
    ],
    ajLessonVideos: [{ ...aj, unitId, ajIndex: 42, pageMarker: 82, title: "AJ 42", lessonRole: "teaching" }],
  });
  json(join(prepared, "06-selection-and-extraction/pu1-full-pedagogy.json"), {
    units: [{
      unitId, unitTitle: "Let's play!",
      tier1KnowledgeUnits: [{ unitKey: "en.chunk.watch_television", unitType: "chunk", displayText: "watch television",
        meaningZh: "看电视", sourceAnchors: [itemAnchor], canonicalExamples: ["I am watching television."] }],
      knownTraps: [{ trapId: "pu1_u7:trap", linkedUnitKeys: ["en.chunk.watch_television"],
        evidenceItemRefs: ["w:guide:1:1"], descriptionZh: "Keep the auxiliary.", exampleWrong: "I watching television.",
        exampleRight: "I am watching television.", remediationGuidanceZh: "Say the auxiliary aloud." }],
      curatedQuestionPool: {
        readyForTvPractice: [{ itemRef: "w:guide:1:1", originalInteractionType: "multiple_choice", sourceAnchor: itemAnchor,
          promptText: "What are you doing?", options: [{ id: "A", text: "I am playing." }, { id: "B", text: "I playing." }],
          answerKey: "A", readyForTvPractice: true }],
        recommendedControlledAdaptations: [{ itemRef: "w:guide:1:2", originalInteractionType: "picture_true_false",
          sourceAnchor: { ...itemAnchor, originalItemNo: "2" }, promptText: "Does this match the picture?",
          answerKey: "true", passageOrStimulus: "I am watching television.", adaptationDesign: { verificationZh: "Match the original picture." },
          tv_12_key: true, readOptionsOnFocus: true }],
        paperAndOralChecklist: [{ itemRef: "w:guide:1:3", originalInteractionType: "picture_write_word",
          sourceAnchor: { ...itemAnchor, originalItemNo: "3" }, promptText: "Write the word for the picture." }],
      },
    }],
    sourceConflicts: [{ unitId, conflictId: "source-conflict", itemRefs: ["w:guide:1:1"], sourceAnchors: [itemAnchor],
      findingZh: "Source wording differs.", handlingZh: "Review the printed answer." }],
  });
  json(join(prepared, "02-powerup/u7-u8-guides-v2.json"), { documents: [{
    ...guide, unitId, lessonCode: "U7_guide", originalFileTitle: "U7 guide", sourceAnchor: itemAnchor,
    coreVocabulary: Array.from({ length: 30 }, (_, i) => ({ term: `term ${i}`, meaning: "word" })),
    keySentencesAndGrammar: [{ pattern: "Present continuous", examples: ["I am playing.", "What are you doing?"] }],
    phonicsPoints: [{ spelling: "i_e", sound: "long i", examples: ["ride", "bike"] }],
  }] });

  const cues = [
    "Peppa wants to watch TV in the living room.", "Can we go to the park this morning?",
    "Of course, but you must put on your boots.", "Let's jump up and down in the puddles!",
    "George is looking for his toy dinosaur.", "Here you are. Thank you very much!",
    "We went to the park and had fun.",
  ].map((text, i) => ({ index: i + 1, text, startMs: 15000 + 6000 * i, endMs: 19000 + 6000 * i }));
  for (const season of [1, 2]) {
    const episodeId = `peppa_s0${season}e01`;
    const video = asset(`peppa_video_${season}`, "video", 65000);
    const srt = season === 1 ? asset("peppa_subtitle_1", "subtitle") : undefined;
    json(join(prepared, `03-peppa/peppa-s${season}-manifest.json`), { episodes: [{
      episodeId, episodeNum: 1, videoLocalRelPath: video.localRelPath, videoAssetId: video.assetId,
      srtAssetId: srt?.assetId, srtLocalRelPath: srt?.localRelPath, originalSrtEpisodeNum: srt ? 4 : undefined,
    }] });
    json(join(prepared, `03-peppa/s${season}-transcripts/${episodeId}.json`),
      { title: "Muddy Puddles", cleanedCues: cues, wordCount: 67 });
  }

  const book = asset("raz_book", "pdf"), audio = asset("raz_narration", "audio");
  const lesson = asset("raz_lesson", "pdf"), quiz = asset("raz_quiz", "pdf"), worksheet = asset("raz_worksheet", "pdf");
  const bookId = "raz_f21";
  const quizAnchor = { ...quiz, pdfPage: 1 };
  json(join(prepared, "04-raz-f/raz-f-manifest.json"), { books: [{ bookId, title: "Jupe and the Chicken",
    slots: { bookPdf: book, audioMp3: audio, lessonPlanPdf: lesson, quizPdf: quiz, worksheetPdf: worksheet } }] });
  json(join(prepared, "04-raz-f/lesson-plans.json"), { plans: [{ bookId, sourceAnchor: { ...lesson, pdfPage: 1 },
    wordCount: 100, aboutTheBook: "Jupe and Zog cook chicken for dinner.",
    readingStrategy: "Make, revise, and confirm predictions", comprehensionSkill: "Cause and effect",
    phonicsOrWordWork: ["Phonics: Long vowel i", "Grammar and Mechanics: Past tense verbs"],
    vocabulary: { highFrequencyWords: ["they", "we"], contentVocabulary: ["chicken"], storyWords: ["dinner"] },
  }] });
  json(join(prepared, "04-raz-f/quizzes.json"), { quizzes: [{ bookId, sourceAnchor: quizAnchor,
    objectiveQuestions: Array.from({ length: 5 }, (_, i) => ({
      itemNo: i + 1, stem: `Original question ${i + 1}?`, options: [{ id: "A", text: "Jupe" }, { id: "B", text: "Zog" }],
      correctOptionId: "B", sourceAnchor: quizAnchor,
    })), extendedResponse: { prompt: "Explain what happened.", sourceAnchor: { ...quizAnchor, pdfPage: 2 } },
  }] });
  json(join(prepared, "04-raz-f/worksheets-index.json"), { worksheets: [{ bookId,
    sourceAnchor: { ...worksheet, pdfPage: 1 }, instructions: "Complete the sentences." }] });
  json(join(prepared, "06-selection-and-extraction/raz-f-selection.json"), { curatedQuizAudit: { allQuizAudits: [
    { bookId, objectiveItems: [{ itemNo: 2, flags: ["answer_key_suspect"] }] },
  ] } });
  // One second of PCM, so the Step 0 test exercises the actual duration probe and cache.
  const wave = Buffer.alloc(44 + 16000);
  wave.write("RIFF"); wave.writeUInt32LE(wave.length - 8, 4); wave.write("WAVEfmt ", 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
  wave.write("data", 36); wave.writeUInt32LE(16000, 40);
  writeFileSync(join(media, audio.localRelPath), wave);

  const fly = asset("fly_book", "pdf"), flyAudio = asset("fly_narration", "audio", 10000);
  const flyId = "flyguy_01";
  const chapters = [1, 2, 3].map(chapterNo => ({ chapterNo, title: `Chapter ${chapterNo}`, startPdfPage: chapterNo * 3,
    endPdfPage: chapterNo * 3 + 2, wordCount: 9, cleanText: "Buzz found Fly Guy, then asked for help." }));
  const pageText = chapters.map(ch => ({ pdfPage: ch.startPdfPage, text: "Buzz found Fly Guy because he looked in the jar." }));
  const checkpoints = chapters.map(ch => ({
    chapterNo: ch.chapterNo, startPdfPage: ch.startPdfPage, endPdfPage: ch.endPdfPage,
    detailCheckQuestionEn: "Who did Buzz find?", causeEffectOrInferenceQuestionEn: "Why did he look in the jar?",
    expectedKeyPointsZh: { detailCheck: ["Fly Guy"], causeEffectOrInference: ["He was looking for his pet."] },
    oralRetellPromptEn: "Retell what happened.", targetSentenceFrames: ["Buzz looked because ___."],
  }));
  const flyRecord = { title: "Hi, Fly Guy!", pdfAssetId: fly.assetId, pdfLocalRelPath: fly.localRelPath,
    audioAssetId: flyAudio.assetId, audioLocalRelPath: flyAudio.localRelPath };
  json(join(prepared, "05-flyguy/flyguy-manifest.json"), { books: [
    { ...flyRecord, bookId: flyId, seriesRole: "main_series" }, { ...flyRecord, bookId: "flyguy_21", seriesRole: "outlier_series" },
  ] });
  json(join(prepared, `05-flyguy/books/${flyId}.json`), { chapters, pageText, synopsis: "Buzz finds a pet.",
    totalStoryWordCount: 27 });
  json(join(prepared, "06-selection-and-extraction/flyguy-selection.json"), { allMainSeriesBooks: [{
    bookId: flyId, chapterCheckpoints: checkpoints, extractedTier2Chunks: [{ unitKey: "en.chunk.look_in",
      displayText: "looked in", meaningZh: "往里看", sourceAnchor: { ...fly, pdfPage: 3, quote: pageText[0].text }, chapterNo: 1 }],
  }] });
  json(join(prepared, "01-inventory/resource-assets.json"), { assets: inventory });
  return { prepared, media, narration: audio.localRelPath, cues };
}

test("v6 CLI builds independent stage files, prepares media and packs both shelf and one series", async t => {
  const root = mkdtempSync(join(tmpdir(), "v6-pipeline-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { prepared, media, narration, cues } = fixtures(root);
  const stage = (key: string) => join(root, key);
  const out = (key: string) => ["--out-dir", stage(key)];
  const input = (key: string) => ["--in-dir", stage(key)];
  await runGraphCli(["step0", "--prepared-dir", prepared, "--media-root", media, "--slice", "full", ...out("l0")]);
  const cached = join(media, narration + ".cached");
  renameSync(join(media, narration), cached);
  const bundles = cleanSourceBundles({ preparedDir: prepared, mediaRoot: media, outDir: stage("l0"), slice: "full" });
  assert.equal(bundles.length, 5);
  assert.equal(bundles.find(b => b.work.workId === "raz_f21")!.resourceAssets.find(a => a.localRelPath === narration)!.durationMs, 1000);
  assert.equal(bundles.find(b => b.work.workId === "peppa_s01e01")!.misfiledResolutions?.length, 1);
  renameSync(cached, join(media, narration));
  const pu1 = extractWorkProfile(bundles[0]);
  assert.ok(pu1.concepts.length > 30);
  assert.equal(pu1.traps[0].evidenceAnchors[0].originalItemNo, "1");
  await runGraphCli(["step1", ...input("l0"), ...out("l1")]);
  const errorFile = join(root, "errata.json");
  json(errorFile, { works: { pu1_u7: { errata: [{ note: "Confirmed against the source." }] } },
    atoms: { "pu1_u7:w:guide:1:1": { conflictFlag: false, trustStatus: "human_verified" } } });
  await runGraphCli(["prep-media", ...input("l1"), "--media-root", media, "--media-mode", "synthetic",
    "--errata", errorFile, ...out("prepped")]);
  await runGraphCli(["step2", ...input("prepped"), ...out("l2")]);
  await runGraphCli(["pack", "--step2-dir", stage("l2"), "--series", "pu1", ...out("single")]);
  const single = exportKnowledgeGraphPackage(join(stage("single"), "knowledge-graph.sqlite"));
  assert.deepEqual(single.series.map(row => row.seriesId), ["series:pu1"]);
  assert.equal(single.conceptAliases.length, 0);
  assert.equal(single.atoms.find(atom => atom.atomId === "pu1_u7:w:guide:1:1")!.conflictFlag, false);
  assert.ok(single.works[0].errata?.some(entry => entry.note === "Confirmed against the source."));
  assert.ok(single.edges.some(edge => edge.type === "requires" && edge.fromId === "en:grammar:be_verb"));
  await runGraphCli(["step3", ...input("l2"), ...out("l3")]);
  await runGraphCli(["pack", "--step2-dir", stage("l2"), "--step3-file", join(stage("l3"), "shelf-bridge.json"), ...out("shelf")]);

  const dbPath = join(stage("shelf"), "knowledge-graph.sqlite");
  const shelf = exportKnowledgeGraphPackage(dbPath);
  assert.equal(shelf.works.length, 5);
  assert.ok(shelf.conceptAliases.some(alias => alias.aliasKey === "en:chunk:watch_television" && alias.canonicalKey === "en:chunk:watch_tv"));
  for (const series of ["peppa_s01e01", "peppa_s02e01"]) {
    const clips = shelf.atoms.filter(atom => atom.workId === series && atom.atomType === "golden_audio_clip");
    assert.ok(clips.length >= 3 && clips.length <= 6);
    for (const clip of clips) {
      assert.equal(clip.mediaStatus, "ready");
      const { audioRelPath, keyframeRelPath, startMs, endMs, sha256, keyframeSha256, audioSyncStatus } = clip.preparedMediaSlices![0];
      assert.equal(audioSyncStatus, series === "peppa_s02e01" ? "aligned" : "unverified");
      assert.ok(endMs! - startMs! >= 3000 && endMs! - startMs! <= 8000);
      assert.equal(clip.sourceAnchor.quote, cues.filter(c => c.startMs >= startMs! && c.endMs <= endMs!).map(c => c.text).join("\n"));
      for (const [file, digest] of [[audioRelPath, sha256], [keyframeRelPath!, keyframeSha256]]) {
        assert.equal(digest, createHash("sha256").update(readFileSync(join(stage("shelf"), file))).digest("hex"));
      }
    }
  }
  assert.deepEqual(shelf.atoms.filter(a => a.atomType === "chapter_reading").map(a => [a.sourceAnchor.pdfPage, a.sourceAnchor.endPdfPage]),
    [[3, 5], [6, 8], [9, 11]]);
  assert.equal(shelf.atoms.filter(a => a.atomType === "chapter_qa").length, 3);
  assert.equal(shelf.atoms.filter(a => a.atomType === "retell_scaffold").length, 3);
  assert.equal(shelf.atoms.filter(a => a.atomType === "reader_quiz_item").length, 5);
  assert.equal(shelf.atoms.find(a => a.atomId === "raz_f21:quiz_2")!.conflictFlag, true);
  assert.deepEqual(shelf.atoms.find(a => a.atomId === "raz_f21:quiz_2")!.correctOptionIds, ["B"]);
  const draft = shelf.atoms.find(a => a.atomType === "controlled_adaptation");
  assert.equal(draft?.mediaStatus, "ready");
  assert.match(draft?.preparedAdaptationDraft?.passage ?? "", /^I am watching television\./);
  assert.equal(draft?.preparedAdaptationDraft?.sourceAnchor.assetId, "guide");

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const columns = db.prepare("SELECT name FROM pragma_table_info('learning_atoms')").all();
    const atoms = db.prepare("SELECT data FROM learning_atoms").all();
    assert.doesNotMatch(JSON.stringify({ columns, atoms }), /tv_12_key|readyForTvPractice|readOptionsOnFocus/);
  } finally {
    db.close();
  }
  symlinkSync(prepared, stage("input-link"));
  await assert.rejects(runGraphCli(["step0", "--prepared-dir", prepared, "--media-root", media,
    "--out-dir", join(stage("input-link"), "child")]), /read-only input directory/);
});

function graph(id: string, concepts: GraphConcept[], edges: GraphEdge[] = []) {
  const series: GraphSeries = { seriesId: `series:${id}`, title: id, genre: "structured_textbook", subjectId: "english" };
  const profile: WorkProfile = { work: { workId: id, seriesId: series.seriesId, title: id, order: 1,
    themeIds: ["food_drinks"], skillDimensionIds: [], strategyIds: [] }, concepts,
    atoms: [], appearances: [], resourceAssets: [], traps: [] };
  return buildSeriesGraph(series, [profile], DEFAULT_ENGLISH_TAXONOMIES,
    { generatedAt: "2026-01-01T00:00:00.000Z", refineSeriesGraph: graph => ({ ...graph, edges: [...graph.edges, ...edges] }) });
}

test("L3 preserves senses and pragmatic functions, merges aliases and downgrades a cross-series cycle", () => {
  const farm = concept("lexeme", "Chicken", { evidence: "The hen lives on a farm." });
  const food = concept("lexeme", "chicken", { evidence: "We eat roast chicken for dinner." });
  assert.equal(farm.conceptId, canonicalKey("en", "lexeme", "chicken", "animal"));
  assert.equal(food.conceptId, canonicalKey("en", "lexeme", "chicken", "food"));
  const permission = concept("pragmatics", "Can we?", { prototype: "can_permission" });
  const ability = concept("pragmatics", "Can you swim?", { prototype: "can_ability" });
  const tv = concept("chunk", "watch TV"), television = concept("chunk", "watch television");
  const ride = concept("chunk", "ride a bike"), bicycle = concept("chunk", "ride a bicycle");
  const football = concept("chunk", "play football"), soccer = concept("chunk", "play soccer");
  const grab = concept("lexeme", "grab"), grabbed = concept("lexeme", "grabbed");
  const first = graph("a", [farm, food, permission, ability, tv, ride, football, grab], [
    { type: "requires", fromId: tv.conceptId, toId: grab.conceptId },
  ]);
  const second = graph("b", [farm, food, permission, ability, television, bicycle, soccer, grabbed], [
    { type: "requires", fromId: grabbed.conceptId, toId: television.conceptId },
    { type: "related_to", fromId: farm.conceptId, toId: food.conceptId },
  ]);
  const initial = structuredClone([first, second]);
  const bridge = buildShelfBridge([second, first], { customAliases: [
    { aliasKey: farm.conceptId, canonicalKey: food.conceptId },
    { aliasKey: permission.conceptId, canonicalKey: ability.conceptId },
  ] });
  assert.deepEqual([first, second], initial);
  assert.deepEqual(bridge.conceptAliases.map(alias => [alias.aliasKey, alias.canonicalKey]).sort(), [
    [bicycle.conceptId, ride.conceptId], [grabbed.conceptId, grab.conceptId],
    [soccer.conceptId, football.conceptId], [television.conceptId, tv.conceptId],
  ].sort());
  for (const entry of [farm, food, permission, ability]) {
    assert.ok(bridge.canonicalConcepts.some(concept => concept.conceptId === entry.conceptId));
  }
  assert.deepEqual(bridge.crossSeriesThemeIndex.food_drinks, ["a", "b"]);
  assert.deepEqual(bridge.unifiedConceptEdges.find(e => e.type === "polysemy_link")!.sourceSeriesIds, ["series:a", "series:b"]);
  assert.equal(bridge.cycleReviewQueue.length, 1);
  assert.equal(bridge.cycleReviewQueue[0].type, "related_to");
  assert.equal(bridge.cycleReviewQueue[0].conflictType, "cross_series_cycle");
  const packed = assembleKnowledgeGraphPackage({ taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
    seriesGraphs: [first, second], shelfBridge: bridge });
  assert.equal(packed.edges.filter(edge => edge.type === "requires").length, 1);
  assert.equal(packed.edges.filter(edge => edge.conflictType === "cross_series_cycle").length, 1);
  assert.throws(() => graph("cycle", [grab, tv], [
    { type: "requires", fromId: grab.conceptId, toId: tv.conceptId },
    { type: "requires", fromId: tv.conceptId, toId: grab.conceptId },
  ]), /requires cycle/);
});

test("TV practice adapter filters neutral AssessmentSet, reuses prepped media, and packs verified offline ZIP", t => {
  const dir = mkdtempSync(join(tmpdir(), "v6-tv-adapter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const audioRel = "prepared-media/peppa/peppa_s2/clip1.mp3";
  const imageRel = "prepared-media/peppa/peppa_s2/clip1.webp";
  mkdirSync(join(dir, "prepared-media/peppa/peppa_s2"), { recursive: true });
  writeFileSync(join(dir, audioRel), syntheticMedia.get(".mp3")!);
  writeFileSync(join(dir, imageRel), syntheticMedia.get(".webp")!);

  const adapted = adaptAssessmentSetToTvBank({
    preparedMediaDir: dir,
    bankId: "pu1-weekly",
    version: "v1",
    curriculumId: "power_up_l1",
    assessmentSet: {
      assessmentSetId: "set-1",
      items: [
        {
          itemId: "item-clip",
          atomId: "peppa_s02e01:golden_1",
          workId: "peppa_s02e01",
          seriesId: "series:peppa_s2",
          conceptIds: ["en:chunk:watch_tv"],
          trapIds: ["trap.u7.1"],
          skillDimension: "listening_comprehension",
          interactionFormId: "audio_scene_choice",
          prompt: "Listen and pick what happens.",
          sourceAnchor: { assetId: "v1", startMs: 1000, endMs: 5000 },
          preparedMediaSlices: [{ sourceAnchor: { assetId: "v1", startMs: 1000, endMs: 5000 }, audioRelPath: audioRel, keyframeRelPath: imageRel }],
          options: [{ optionId: "A", text: "Watch TV" }, { optionId: "B", text: "Ride a bike" }],
          correctOptionIds: ["A"],
          assessmentWeight: "daily_practice",
        },
        {
          itemId: "item-paper-skip",
          atomId: "pu1_u7:paper_1",
          conceptIds: ["en:chunk:watch_tv"],
          skillDimension: "written_spelling",
          interactionFormId: "picture_write_word",
          prompt: "Write the word on paper.",
          sourceAnchor: { assetId: "w1", pdfPage: 1 },
          expectedResponse: "watch TV",
        },
      ],
    },
  });

  assert.equal(adapted.bankData.questions.length, 1);
  assert.deepEqual(adapted.skippedItemIds, ["item-paper-skip"]);
  const [q] = adapted.bankData.questions;
  assert.equal(q.presentationMode, "scene_context_choice");
  assert.equal(q.readOptionsOnFocus, true);
  assert.equal(q.autoPlayCount, 2);
  assert.deepEqual(q.conceptIds, ["en:chunk:watch_tv"]);
  assert.equal(q.atomId, "peppa_s02e01:golden_1");
  assert.deepEqual(q.trapIds, ["trap.u7.1"]);
  assert.equal(q.skillDimension, "listening_comprehension");
  const verified = verifyPracticeBankZip(adapted.zipBytes);
  assert.equal(verified.ok, true, verified.errors.join("; "));
});
