import { aggregateTextbookWorksheets } from "../src/v6/textbook-items.js";
import { alignReaderAudioTimings, loadStructuredReaderPack, renderReaderPages, tokenizeReaderPage } from "../src/v6/index.js";
import { extractPdfTexts, uniqueStoryPages } from "../src/v6/pdf-text-extract.js";
import { quoteKey } from "../src/v6/profile.js";
import { checkPage } from "../src/v6/step1-validator.js";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { EvidenceProtocolClient, LearnerSnapshot, NeutralAssessmentItem } from "@education-software/contracts";
import type { GraphConcept, GraphEdge, GraphSeries } from "@education-software/contracts/graph-protocol";
import type { WorkProfile } from "@education-software/contracts/pipeline-protocols";
import type { MediaKind, ResourceAsset } from "@education-software/contracts/resource-index";
import { assembleKnowledgeGraphPackage, DEFAULT_ENGLISH_TAXONOMIES, exportKnowledgeGraphPackage, writeKnowledgeGraphSqlite, SqliteKnowledgeGraphClient } from "@education-software/knowledge-graph";
import { DefaultPlanSolver } from "../../../packages/curriculum-planner/src/plan-solver.js";
import { DEFAULT_PU1_CURRICULUM_PROFILE, synthesizeEffectivePolicy } from "../../../packages/curriculum-planner/src/policy.js";
import { runGraphCli } from "../src/v6/graph-cli.js";
import { adaptAssessmentSetToTvBank } from "../src/v6/tv-practice-adapter.js";
import { verifyPracticeBankZip } from "../src/atoms/bank-packer.js";
import { isWebp, MAX_WEBP_BYTES, resolveFfmpegBinary, syntheticMedia } from "../src/atoms/media-ffmpeg.js";
import { canonicalSense, inferLexicalFeature, baseLexeme, grammarRuleId, themesFor } from "../src/v6/canonical-key.js";
import { buildSeriesGraph, buildShelfBridge, canonicalKey, cleanSourceBundles, concept, extractWorkProfile, prepareOfflineMedia } from "../src/v6/index.js";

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
    const localRelPath = `${assetId}.${{ audio: "wav", pdf: "pdf", docx: "docx", video: "mp4", subtitle: "srt" }[mediaKind] ?? "bin"}`;
    inventory.push({ assetId, collection: "fixture", mediaKind, localRelPath, durationMs, trustStatus: "human_verified" });
    return { assetId, localRelPath };
  };
  const sb = asset("student", "pdf"), ab = asset("activity", "pdf"), tb = asset("teacher", "pdf");
  const aj = asset("lecture", "video", 12500), aj2 = asset("walkthrough", "video", 7500);
  const guide = asset("guide", "docx"), companion = asset("companion", "docx"), empty = asset("empty", "docx");
  const offline = asset("指引单", "docx");
  const unitId = "pu1_u7";
  const itemAnchor = { ...guide, unitOrBookId: unitId, originalItemNo: "1", quote: "What are you doing?" };
  json(join(prepared, "02-powerup/pu1-catalog.json"), {
    corePdfs: [
      { ...sb, role: "student_book" }, { ...ab, role: "activity_book" }, { ...tb, role: "teacher_book" },
    ],
    ajLessonVideos: [{ ...aj, unitId, ajIndex: 42, pageMarker: 82, title: "AJ 42", lessonRole: "teaching" },
      { ...aj2, unitId, ajIndex: 43, pageMarker: 83, title: "AJ 43", lessonRole: "practice" }],
  });
  const vocabulary = ["plane / bus / motorbike / lorry", "dad / father", "arm / arms", "foot → feet", "big / small",
    "camera / take photos", "pencil case", "ice cream", "between", "armchair", "happy", "sad",
    "behind", "under", "above", "in front of", "next to", "on the wall"];
  json(join(prepared, "06-selection-and-extraction/pu1-full-pedagogy.json"), {
    units: [{
      unitId, unitTitle: "Let's play!",
      tier1KnowledgeUnits: [{ unitKey: "en.chunk.watch_television", unitType: "chunk", displayText: "watch television",
        meaningZh: "看电视", sourceAnchors: [itemAnchor], canonicalExamples: ["I am watching television."] },
        ...vocabulary.map((displayText, i) => ({ unitKey: `en.vocab.group_${i}`, unitType: "vocab", displayText,
          sourceAnchors: [itemAnchor] })),
        { unitKey: "en.grammar.have_question", unitType: "grammar", displayText: "Have you/they got …? — Yes, I/they have.",
          sourceAnchors: [itemAnchor] },
        { unitKey: "en.grammar.verb_ing_form", unitType: "grammar_pattern", displayText: "play → playing",
          sourceAnchors: [itemAnchor] },
        { unitKey: "en.chunk.between", unitType: "chunk", displayText: "between", sourceAnchors: [itemAnchor] },
      ],
      knownTraps: [{ trapId: "pu1_u7:trap", linkedUnitKeys: ["en.chunk.watch_television"],
        evidenceItemRefs: ["w:guide:1:1"], descriptionZh: "Keep the auxiliary.", exampleWrong: "I watching television.",
        exampleRight: "I am watching television.", remediationGuidanceZh: "Say the auxiliary aloud." },
        { trapId: "pu1_u7:word_trap", linkedUnitKeys: ["en.vocab.group_8", "en.vocab.group_9", "en.vocab.group_10", "en.vocab.group_11"],
          descriptionZh: "Use the adjective that fits.", exampleWrong: "The child is happy beside the armchair.",
          exampleRight: "The child is sad beside the armchair.", remediationGuidanceZh: "Compare the expression." }],
      curatedQuestionPool: {
        readyForTvPractice: [{ itemRef: "w:guide:1:1", originalInteractionType: "multiple_choice", sourceAnchor: itemAnchor,
          promptText: "What are you doing?", options: [{ id: "A", text: "I am playing." }, { id: "B", text: "I playing." }],
          answerKey: "A", linkedUnitKeys: ["en.chunk.watch_television"], readyForTvPractice: true }],
        recommendedControlledAdaptations: [{ itemRef: "w:guide:1:2", originalInteractionType: "picture_true_false",
          sourceAnchor: { ...itemAnchor, originalItemNo: "2" }, promptText: "Does this match the picture?",
          answerKey: "true", passageOrStimulus: "I am watching television.", adaptationDesign: { verificationZh: "Match the original picture." },
          tv_12_key: true, readOptionsOnFocus: true },
          ...[companion, empty].map((source, i) => ({
            itemRef: `w:${source.assetId}:1:1`, originalInteractionType: "picture_true_false",
            sourceAnchor: { ...source, pdfPage: i === 0 ? 2 : undefined }, promptText: "Does this match the picture?",
            answerKey: "true", hasVisualRequired: true,
          })),
          { itemRef: "w:guide:1:4", originalInteractionType: "grammar_fill", sourceAnchor: itemAnchor,
            promptText: "Fill the gap with the source phrase.", answerKey: "is looking at the window" },
          { itemRef: "w:guide:1:5", originalInteractionType: "picture_choice_and_word", sourceAnchor: itemAnchor,
            promptText: "Which vehicle is this?", answerKey: "bus", wordBank: ["bus", "plane", "lorry"], options: ["bus"] },
        ],
        paperAndOralChecklist: [{ itemRef: "w:guide:1:3", originalInteractionType: "picture_write_word",
          sourceAnchor: { ...itemAnchor, originalItemNo: "3" }, promptText: "Write the word for the picture." }],
      },
    }],
    sourceConflicts: [{ unitId, conflictId: "source-conflict", itemRefs: ["w:guide:1:1"], sourceAnchors: [itemAnchor],
      findingZh: "原键与题干冲突，答案未核实。", handlingZh: "停用评分。" },
    { unitId, conflictId: "figure-only", itemRefs: ["w:guide:1:2"],
      findingZh: "原题配图提供人物和位置。", handlingZh: "只允许保留原图和原选项的改编。" }],
  });
  json(join(prepared, "02-powerup/u7-u8-guides-v2.json"), { documents: [{
    ...offline, unitId, sourceAnchor: offline, originalFileTitle: "指引单",
  }, {
    ...guide, unitId, lessonCode: "U7_guide", originalFileTitle: "U7 guide", sourceAnchor: itemAnchor,
    learningObjectives: ["Talk about sports"], homeworkTasks: ["Read page 82"], commonTrapsAndNotes: ["Check spelling"],
    coreVocabulary: [...Array.from({ length: 30 }, (_, i) => ({ term: `term ${i}`, meaning: "word" })),
      { displayText: "socks ／ shoes / boots / bike" }, { term: "eye / eyes" }, { term: "camera / take photos" }],
    crossCurricularPoints: ['Cross-curricular lesson "Shapes around us"'],
    keySentencesAndGrammar: [{ pattern: "Present continuous", examples: ["I am playing.", "What are you doing?"] }],
    phonicsPoints: [{ spelling: "i_e", sound: "long i", examples: ["ride", "bike"] }],
  }] });

  const cues = [
    "Peppa wants to watch TV in the living room.", "Can we go to the park this morning?",
    "Of course, but you must put on your boots.", "Let's jump up and down in the puddles!",
    "George is looking for his toy dinosaur.", "Here you are. Thank you very much!",
    "We went to the park and had fun.",
    "George has lost Mr. Dinosaur. Oh, well done, Peppa.",
    "Peppa puts a telescope beside the garden fence.",
  ].map((text, i) => ({ index: i + 1, text, startMs: 15000 + 6000 * i, endMs: 19000 + 6000 * i }));
  for (const season of [1, 2]) {
    const episodeId = `peppa_s0${season}e01`;
    const video = asset(`peppa_video_${season}`, "video", 70000);
    const srt = season === 1 ? asset("peppa_subtitle_1", "subtitle") : undefined;
    json(join(prepared, `03-peppa/peppa-s${season}-manifest.json`), { episodes: [{
      episodeId, episodeNum: 1, videoLocalRelPath: video.localRelPath, videoAssetId: video.assetId,
      srtAssetId: srt?.assetId, srtLocalRelPath: srt?.localRelPath, originalSrtEpisodeNum: srt ? 4 : undefined,
    }] });
    json(join(prepared, `03-peppa/s${season}-transcripts/${episodeId}.json`),
      { title: "Telescope in the Muddy Puddles", cleanedCues: [
        { index: 0, startMs: 2000, endMs: 6000, text: "I'm Peppa Pig. This is my little brother, George." }, ...cues,
      ], wordCount: 82 });
    const curated = cues[7];
    json(join(prepared, `06-selection-and-extraction/peppa-s${season}-selection.json`), {
      topSelections: { pu1_u7: [episodeId] },
      allEpisodeProfiles: [{ episodeId, u7Alignment: "excluded from L1", unitAlignments: ["pu1_u7"],
        extractedTier2Chunks: [{ displayText: "lose sight of", meaningZh: "看不见",
          sourceAnchor: { ...(srt ?? video), startMs: curated.startMs, endMs: curated.endMs, quote: curated.text },
          unitKey: "ignore_this_unit_key", usageNoteZh: "discard" }] }],
      goldenAudioClips: [
        { episodeId, startMs: curated.startMs, endMs: curated.endMs, verbatimQuote: curated.text,
          listeningComprehensionFocusZh: "听出玩具不见了", targetUnitId: "pu1_u7", targetUnitKeys: ["ignore"] },
        { episodeId, startMs: 0, endMs: 9000, verbatimQuote: "Invalid curated clip" },
      ],
    });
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
    phonicsOrWordWork: ["Phonics: Phoneme blending", "Phonics: Long vowel i", "Grammar and Mechanics: Past tense verbs"],
    vocabulary: { highFrequencyWords: ["they", "we"], contentVocabulary: ["chicken"], storyWords: ["dinner"] },
  }] });
  json(join(prepared, "04-raz-f/quizzes.json"), { quizzes: [{ bookId, sourceAnchor: quizAnchor,
    objectiveQuestions: Array.from({ length: 5 }, (_, i) => ({
      itemNo: i + 1, stem: i === 0 ? "Who cooks chickens?" : `Original question ${i + 1}?`, options: [{ id: "A", text: "Jupe" }, { id: "B", text: "Zog" }],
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
    bookId: flyId, chapterCheckpoints: checkpoints, extractedTier2Chunks: [
      { unitKey: "en.chunk.look_in", displayText: "looked in", meaningZh: "往里看",
        sourceAnchor: { ...fly, pdfPage: 3, quote: pageText[0].text }, chapterNo: 1 },
      { unitKey: "en.chunk.pick_up", displayText: "picked\nup", meaningZh: "捡起",
        sourceAnchor: { ...fly, pdfPage: 3, quote: "Buzz picked up the jar." }, chapterNo: 1 },
    ],
  }] });
  json(join(prepared, "01-inventory/resource-assets.json"), { assets: inventory });
  return { prepared, media, narration: audio.localRelPath, cues };
}

test("teacher inputs stay offline and RAZ syllabus terms use matching student pages", t => {
  const root = mkdtempSync(join(tmpdir(), "v6-teacher-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { prepared, media } = fixtures(root);
  const bundles = cleanSourceBundles({ preparedDir: prepared, mediaRoot: media, outDir: root, slice: "full" });
  const raz = bundles.find(b => b.genre === "graded_reader")!;
  assert.ok(raz.metadata!.lessonPlan);
  const pu = bundles.find(b => b.genre === "structured_textbook")!;
  assert.match(JSON.stringify(pu.metadata!.books), /teacher_book/);
  assert.match(JSON.stringify(pu.metadata!.documents), /指引单/);
  for (const bundle of [pu, raz]) {
    assert.ok(![...bundle.resourceAssets, ...bundle.sourceAnchors].some(a =>
      ["teacher", "指引单", "raz_lesson"].includes(a.assetId)));
  }
  raz.metadata!.uniqueStoryPages = [{ pdfPage: 3, text: "They cook." }, { pdfPage: 6, text: "Chicken for dinner!" }];
  const profile = extractWorkProfile(raz);
  assert.ok(!profile.concepts.some(c => c.prototype === "phoneme_blending"));
  const uses = profile.appearances.filter(a => a.pedagogicalRole === "systematic_teach");
  assert.ok(uses.every(a => a.sourceAnchor.assetId === "raz_book" && a.evidenceOrigin === "official_syllabus"));
  assert.equal(uses.find(a => a.surfaceForm === "chicken")?.sourceAnchor.pdfPage, 6);
  assert.equal(uses.find(a => a.surfaceForm === "we")?.sourceAnchor.pdfPage, 3);
});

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
  const [raw] = cleanSourceBundles({ preparedDir: prepared, mediaRoot: media, outDir: stage("l0"),
    semanticMode: "llm", workIds: ["pu1_u7"] });
  assert.equal(raw.metadata!.legacyKnowledge, undefined);
  assert.equal(raw.metadata!.legacyTraps, undefined);
  assert.ok(pu1.appearances.some(a => a.evidenceOrigin === "legacy_curated"));
  assert.ok(pu1.appearances.some(a => a.evidenceOrigin === "institution_guide"));
  assert.equal(pu1.work.primaryThemeId, pu1.work.themeIds[0]);
  assert.ok(pu1.textChunks?.some(chunk => chunk.text.includes("I am watching television.")));
  for (const value of ["Talk about sports", "Read page 82", "Check spelling"]) {
    assert.ok(JSON.stringify(raw.metadata!.documents).includes(value));
    assert.ok(!pu1.textChunks?.some(chunk => chunk.text.includes(value)));
  }
  const bodyWords = cues.map(cue => cue.text.split(" ").length).reduce((a, b) => a + b);
  assert.equal(bundles[1].metadata!.wordsPerMinute, Math.round(bodyWords * 60000 / (cues.at(-1)!.endMs - cues[0].startMs)));
  assert.equal(extractWorkProfile(bundles[1]).textChunks?.[0].isIntro, true);
  assert.ok(pu1.concepts.length > 30);
  assert.equal(pu1.work.durationMs, 20000);
  assert.equal(pu1.work.errata?.length, 2);
  assert.equal(pu1.work.synopsis, 'Cross-curricular lesson "Shapes around us"');
  assert.ok(!pu1.atoms.some(atom => atom.passage?.includes("Shapes around us")));
  const ids = new Set(pu1.concepts.map(concept => concept.conceptId));
  for (const term of ["plane", "bus", "motorbike", "lorry", "dad", "father", "arm", "foot", "big", "small",
    "camera", "pencil_case", "ice_cream", "sock", "shoe", "boot", "eye"]) assert.ok(ids.has(`en:lexeme:${term}`), term);
  assert.ok(ids.has("en:chunk:take_photos"));
  for (const term of ["behind", "between", "under", "above"]) {
    assert.ok(ids.has(`en:lexeme:${term}`), term);
    assert.ok(!ids.has(`en:chunk:${term}`), term);
  }
  for (const term of ["in_front_of", "next_to", "on_the_wall"]) assert.ok(ids.has(`en:chunk:${term}`), term);
  assert.ok(![...ids].some(id => /plane_bus|dad_father|foot_feet|big_small|camera_photos|shapes_around_us/.test(id)));
  assert.ok(pu1.appearances.some(a => a.conceptId === "en:lexeme:arm" && a.surfaceForm === "arms"));
  assert.ok(pu1.appearances.some(a => a.conceptId === "en:lexeme:foot" && a.surfaceForm === "feet"));
  assert.equal(pu1.concepts.find(c => c.conceptId === "en:grammar:have_got_question")?.taxonomyRuleId, "have_got_question");
  assert.equal(pu1.atoms.find(a => a.atomId.endsWith("w:guide:1:1"))?.conflictFlag, true);
  assert.equal(pu1.atoms.find(a => a.atomId.endsWith("w:guide:1:2"))?.conflictFlag, undefined);
  const fill = pu1.atoms.find(a => a.atomId.endsWith("w:guide:1:4"));
  assert.equal(fill?.interactionFormId, "fill_in_blank");
  assert.equal(fill?.preparedAdaptationDraft?.interactionFormId, "fill_in_blank");
  const choice = pu1.atoms.find(a => a.atomId.endsWith("w:guide:1:5"))?.preparedAdaptationDraft;
  assert.equal(choice?.interactionFormId, "single_choice");
  assert.ok(choice!.options.length >= 3);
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
  assert.deepEqual(single.conceptAliases, [
    { aliasKey: "en:grammar:present_continuous", canonicalKey: "en:grammar:present_continuous_statement" },
  ]);
  assert.equal(single.atoms.find(atom => atom.atomId === "pu1_u7:w:guide:1:1")!.conflictFlag, false);
  assert.ok(single.works[0].errata?.some(entry => entry.note === "Confirmed against the source."));
  assert.ok(!ids.has("en:grammar:be_verb"));
  assert.ok(!ids.has("en:lexeme:ride"));
  assert.equal(single.concepts.find(c => c.prototype === "i_e")?.taxonomyGroupId, "long_vowel_magic_e");
  assert.equal(single.conceptStats?.length, single.concepts.length);
  assert.ok(single.edges.some(edge => edge.type === "requires" && edge.fromId === "en:grammar:verb_ing_form"));
  assert.ok(single.edges.some(edge => edge.type === "combines_with" && edge.fromId === "en:phonics:i_e" && edge.toId === "en:lexeme:bike"));
  assert.ok(!single.edges.some(edge => edge.type === "requires" && edge.fromId.startsWith("en:phonics:")));
  assert.deepEqual(single.edges.filter(edge => edge.type === "confusable_with").map(edge => [edge.fromId, edge.toId]).sort(),
    [["en:chunk:in_front_of", "en:lexeme:behind"], ["en:lexeme:big", "en:lexeme:small"], ["en:lexeme:happy", "en:lexeme:sad"]]);
  await runGraphCli(["step3", ...input("l2"), ...out("l3")]);
  await runGraphCli(["pack", "--step2-dir", stage("l2"), "--step3-file", join(stage("l3"), "shelf-bridge.json"), ...out("shelf")]);

  const dbPath = join(stage("shelf"), "knowledge-graph.sqlite");
  const shelf = exportKnowledgeGraphPackage(dbPath);
  assert.equal(shelf.works.length, 5);
  assert.ok(!shelf.resourceAssets.some(a => ["teacher", "指引单", "raz_lesson"].includes(a.assetId)));
  assert.ok(shelf.resourceAssets.some(a => a.assetId === "guide"));
  assert.ok(!shelf.atoms.some(a => a.atomType === "guide"));
  assert.ok(!shelf.concepts.some(c => c.prototype === "phoneme_blending"));
  const syllabus = shelf.appearances.filter(a => a.pedagogicalRole === "systematic_teach");
  assert.ok(syllabus.some(a => a.evidenceOrigin === "institution_guide" && a.sourceAnchor.assetId === "student"));
  assert.ok(syllabus.some(a => a.evidenceOrigin === "official_syllabus" && a.sourceAnchor.assetId === "raz_book"));
  assert.ok(shelf.textChunks?.some(chunk => chunk.startMs === cues[0].startMs && chunk.text === cues[0].text));
  assert.ok(!shelf.conceptAliases.some(alias => alias.aliasKey === "en:chunk:watch_television" && alias.canonicalKey === "en:chunk:watch_tv"));
  for (const bundle of bundles.filter(b => b.genre === "authentic_video")) {
    assert.doesNotMatch(JSON.stringify(bundle.metadata), /unitAlignments|u7Alignment|targetUnit|topSelections|usageNote/);
  }
  assert.ok(shelf.concepts.some(c => c.conceptId === "en:chunk:lose_sight_of" && c.meaningBrief === "看不见"));
  assert.ok(shelf.concepts.some(c => c.conceptId === "en:lexeme:telescope"));
  assert.equal(shelf.concepts.find(c => c.conceptId === "en:chunk:pick_up")?.displayText, "picked up");
  assert.ok(!shelf.concepts.some(c => c.conceptId === "en:lexeme:pick_up"));
  assert.ok(!shelf.concepts.some(c => /george_has_lost_mr|well_done_peppa/.test(c.prototype)));
  for (const series of ["peppa_s01e01", "peppa_s02e01"]) {
    const clips = shelf.atoms.filter(atom => atom.workId === series && atom.atomType === "golden_audio_clip");
    assert.ok(clips.length >= 3 && clips.length <= 5);
    assert.ok(clips.some(clip => clip.prompt && clip.sourceAnchor.startMs === cues[7].startMs));
    for (const [index, clip] of clips.entries()) {
      assert.ok(clips.slice(index + 1).every(other => clip.sourceAnchor.endMs! <= other.sourceAnchor.startMs!));
    }
    for (const clip of clips) {
      assert.equal(clip.mediaStatus, "ready");
      assert.equal(clip.prompt, "Listen to the clip and choose the matching scene.");
      assert.ok(clip.options!.length >= 3 && clip.options!.length <= 4);
      assert.equal(new Set(clip.options!.map(o => o.text)).size, clip.options!.length);
      assert.equal(clip.options!.find(o => o.optionId === clip.correctOptionIds![0])?.imageRelPath,
        clip.preparedMediaSlices![0].keyframeRelPath);
      for (const option of clip.options!) {
        assert.equal(option.text, `Scene ${option.optionId.slice("scene-".length)}`);
        assert.ok(isWebp(readFileSync(join(stage("shelf"), option.imageRelPath!))));
      }
      const { audioRelPath, keyframeRelPath, startMs, endMs, sha256, keyframeSha256, audioSyncStatus } = clip.preparedMediaSlices![0];
      assert.equal(clip.preparedMediaSlices![0].sourceAnchor.quote, undefined);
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
  assert.ok(shelf.textChunks?.some(chunk => chunk.pdfPage && chunk.atomId.includes("chapter_")));
  assert.equal(shelf.atoms.filter(a => a.atomType === "chapter_qa").length, 3);
  assert.equal(shelf.atoms.filter(a => a.atomType === "retell_scaffold").length, 3);
  const video = bundles.find(b => b.work.workId === "peppa_s01e01")!;
  const kite = extractWorkProfile({
    ...video, work: { ...video.work, title: "Flying a Kite" },
    metadata: { ...video.metadata, cleanedCues: [...cues,
      { index: 10, text: "Let's fly the kite.", startMs: 68100, endMs: 69900 }] },
  });
  assert.ok(kite.appearances.some(a => a.atomId === "peppa_s01e01:episode_full" && a.conceptId === "en:lexeme:fly:verb"));
  assert.ok(!kite.concepts.some(c => c.conceptId === "en:lexeme:fly"));
  const quizzes = shelf.atoms.filter(a => a.atomType === "reader_quiz_item");
  assert.equal(quizzes.length, 5);
  for (const quiz of quizzes) assert.ok(shelf.appearances.some(a => a.atomId === quiz.atomId && a.pedagogicalRole === "unit_assessment"));
  const client = SqliteKnowledgeGraphClient.open(dbPath);
  t.after(() => client.close());
  const linked = await client.findAtoms({ conceptIds: ["en:lexeme:chicken:food"], pedagogicalRoles: ["unit_assessment"] });
  assert.ok(linked.some(result => result.atom.atomId === "raz_f21:quiz_1"));
  assert.ok(linked.some(result => result.atom.atomId === "raz_f21:quiz_3"));
  assert.equal(shelf.atoms.find(a => a.atomId === "raz_f21:quiz_2")!.conflictFlag, true);
  assert.deepEqual(shelf.atoms.find(a => a.atomId === "raz_f21:quiz_2")!.correctOptionIds, ["B"]);
  const draft = shelf.atoms.find(a => a.atomType === "controlled_adaptation");
  assert.equal(draft?.mediaStatus, "ready");
  assert.match(draft?.preparedAdaptationDraft?.passage ?? "", /^I am watching television\./);
  assert.equal(draft?.preparedAdaptationDraft?.sourceAnchor.assetId, "guide");
  const illustration = draft!.preparedAdaptationDraft!.imageRelPath!;
  assert.match(illustration, /^prepared-media\/pu1\/.+\.webp$/);
  for (const dir of ["prepped", "l2", "single", "shelf"]) {
    assert.deepEqual(readFileSync(join(stage(dir), illustration)), syntheticMedia.get(".webp"));
  }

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

test("run-all preserves sealed series and prepared media across imports", async t => {
  const root = mkdtempSync(join(tmpdir(), "v6-incremental-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { prepared, media } = fixtures(root);
  const out = join(root, "out");
  const graphs = join(out, "step2", "series-graphs");
  const build = (series: string) => runGraphCli(["run-all", "--prepared-dir", prepared, "--media-root", media,
    "--out-dir", out, "--series", series, "--slice", "full", "--media-mode", "synthetic"]);
  await build("pu1");
  const pu1 = readFileSync(join(graphs, "pu1.json"));
  await build("peppa_s1");
  const peppa = readFileSync(join(graphs, "peppa_s1.json"));
  await build("raz_f");
  assert.deepEqual(readdirSync(graphs).sort(), ["peppa_s1.json", "pu1.json", "raz_f.json"]);
  assert.deepEqual(readFileSync(join(graphs, "pu1.json")), pu1);
  assert.deepEqual(readFileSync(join(graphs, "peppa_s1.json")), peppa);
  const shelf = exportKnowledgeGraphPackage(join(out, "knowledge-graph.sqlite"));
  assert.deepEqual(shelf.series.map(s => s.seriesId).sort(), ["series:peppa_s1", "series:pu1", "series:raz_f"]);
  const image = shelf.atoms.find(a => a.atomType === "controlled_adaptation")?.preparedAdaptationDraft?.imageRelPath;
  assert.ok(image && image.startsWith("prepared-media/pu1/"));
  assert.deepEqual(readFileSync(join(out, image)), syntheticMedia.get(".webp"));
  const peppaWorks = shelf.works.filter(w => w.seriesId === "series:peppa_s1");
  assert.ok(peppaWorks.length);
  for (const work of peppaWorks) {
    const slices = shelf.atoms.filter(a => a.workId === work.workId).flatMap(a => a.preparedMediaSlices ?? []);
    assert.ok(slices.length, work.workId);
    for (const slice of slices) {
      assert.equal(createHash("sha256").update(readFileSync(join(out, slice.audioRelPath))).digest("hex"), slice.sha256);
      assert.ok(slice.keyframeRelPath);
      assert.equal(createHash("sha256").update(readFileSync(join(out, slice.keyframeRelPath))).digest("hex"), slice.keyframeSha256);
    }
  }
});

test("rule L2 resolves taxonomy conflicts and scans only eligible text once per atom", () => {
  const series: GraphSeries = { seriesId: "series:test", title: "Test", genre: "graded_reader", subjectId: "english" };
  const { seriesId } = series;
  const sourceAnchor = { assetId: "book", localRelPath: "book.pdf", pdfPage: 1 };
  const kite = concept("lexeme", "kite");
  const profiles: WorkProfile[] = ["first", "second"].map((workId, order) => ({
    work: { workId, seriesId, title: workId, order, themeIds: [], skillDimensionIds: [], strategyIds: [] },
    resourceAssets: [{ assetId: "book", localRelPath: "book.pdf", collection: "test", mediaKind: "pdf", trustStatus: "human_verified" }],
    concepts: [kite, concept("chunk", "look for"), concept("chunk", "put on"), concept("lexeme", "ice cream"),
      concept("sight_word", "saw"), concept("grammar", "boots"), concept("phonics", "on"),
      concept("phonics", "short_i"), concept("phonics", "i_e"),
      concept("grammar", "present_continuous_wh", { ruleId: order ? "present_continuous_wh" : "present_continuous" })],
    atoms: [{ atomId: workId, workId, order, sourceAnchor, origin: "native", atomType: "reading", trustStatus: "human_verified" }],
    textChunks: ["Kite saw", "Kites! Looking for ice cream. Put your boots on. See!", "Kite"].map((text, i) =>
      ({ atomId: workId, workId, seriesId, chunkId: workId + i, locator: String(i), pdfPage: i + 2, text, isIntro: i === 0 })),
    appearances: order ? [] : [{ conceptId: kite.conceptId, atomId: workId, sourceAnchor, pedagogicalRole: "systematic_teach", clarity: 1 }],
    traps: [],
  }));
  const result = buildSeriesGraph(series, profiles);
  assert.equal(result.concepts.find(c => c.prototype === "present_continuous_wh")!.taxonomyRuleId, "present_continuous_wh");
  assert.ok(result.edges.some(e => e.type === "extends" && e.fromId === "en:phonics:short_i" && e.toId === "en:phonics:i_e"));
  const hits = result.appearances.filter(a => a.pedagogicalRole === "incidental");
  assert.deepEqual(hits.map(a => a.surfaceForm), ["Looking for", "ice cream", "Put your boots on", "Kites", "Looking for", "ice cream", "Put your boots on"]);
  assert.ok(hits.every(a => a.sourceAnchor.pdfPage === 3 && a.clarity === 0.65 && a.evidenceOrigin === "source_text"));
});

test("run-all selects work IDs and records LLM provenance that standalone pack can reuse", async t => {
  const root = mkdtempSync(join(tmpdir(), "v6-llm-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { prepared, media } = fixtures(root);
  writeFileSync(join(prepared, "06-selection-and-extraction/peppa-s1-selection.json"), "Invalid curated data");
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/models") {
      res.end(JSON.stringify({ data: [{ id: "configured-model" }] }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { response_format } = JSON.parse(Buffer.concat(chunks).toString());
    const name = response_format.json_schema.name;
    requests.push(name);
    const response = {
      storyUniverse: "Peppa Pig", characters: ["Peppa"], synopsis: "Peppa learns to play together.",
      primaryThemeId: "sports_hobbies", secondaryThemeIds: [], storyArcNote: null,
      discourseProfile: { kind: "video_episode", scenes: [], coreEvent: "Playing", punchline: null },
      goldenClips: [1, 2, 3].map(i => ({ startCueIndex: i, endCueIndex: i, listeningSkillId: "audio_visual_mapping",
        listeningFocusNote: `Focus ${i}`, sceneSummary: `Scene ${i}` })),
      concepts: [{ subtype: "chunk", displayText: "watch TV", prototype: "watch TV", sense: null, meaningBrief: "看电视",
        taxonomyRuleId: "action_verb_collocations", cueIndex: 1, surfaceForm: "watch TV", collocationTarget: "TV", contextBrief: "看电视" }],
    };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(response) } }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const config = join(root, "pipeline.json");
  json(config, { semanticMode: "llm", llm: { baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "configured-model", apiKey: "fixture" } });
  const out = join(root, "graph");
  await runGraphCli(["check-llm", "--config", config]);
  await runGraphCli(["run-all", "--prepared-dir", prepared, "--media-root", media, "--out-dir", out,
    "--config", config, "--work-ids", "peppa_s01e01", "--series", "peppa_s1", "--media-mode", "synthetic", "--llm-model", "override-model"]);
  assert.deepEqual(requests, ["bundle_video_scene_clips__video_language_concepts"]);
  assert.equal(JSON.parse(readFileSync(join(out, "quality-report.json"), "utf8")).reviewQueue.length, 3);
  const metadata = JSON.parse(readFileSync(join(out, "build-meta.json"), "utf8"));
  assert.ok(Number.isFinite(Date.parse(metadata.builtAt)));
  assert.deepEqual(metadata, { builtAt: metadata.builtAt, semanticMode: "llm", llmModel: "override-model",
    seriesIds: ["series:peppa_s1"], workCount: 1, atomCount: 4, conceptCount: 1 });
  const sqlite = exportKnowledgeGraphPackage(join(out, "knowledge-graph.sqlite"));
  assert.equal(sqlite.works[0].workId, "peppa_s01e01");
  const repack = join(root, "repack");
  await runGraphCli(["pack", "--step2-dir", join(out, "step2"), "--step3-file", join(out, "step3", "shelf-bridge.json"), "--out-dir", repack]);
  const repacked = JSON.parse(readFileSync(join(repack, "build-meta.json"), "utf8"));
  assert.deepEqual({ ...repacked, builtAt: metadata.builtAt }, metadata);
  await runGraphCli(["step0", "--prepared-dir", prepared, "--media-root", media,
    "--out-dir", join(root, "work-id"), "--work-ids", "raz_f21"]);
  const clean = JSON.parse(readFileSync(join(root, "work-id", "clean-source-bundles.json"), "utf8"));
  assert.deepEqual(clean.map((bundle: { work: { workId: string } }) => bundle.work.workId), ["raz_f21"]);
});

function graph(id: string, concepts: GraphConcept[], edges: GraphEdge[] = []) {
  const series: GraphSeries = { seriesId: `series:${id}`, title: id, genre: "structured_textbook", subjectId: "english" };
  const profile: WorkProfile = { work: { workId: id, seriesId: series.seriesId, title: id, order: 1,
    themeIds: ["food_drinks"], skillDimensionIds: [], strategyIds: [] }, concepts,
    atoms: [{ atomId: id, workId: id, order: 1, atomType: "textbook_pages", origin: "native",
      sourceAnchor: { assetId: id }, trustStatus: "human_verified" }],
    appearances: concepts.map(({ conceptId }) => ({ conceptId, atomId: id, sourceAnchor: { assetId: id },
      pedagogicalRole: "systematic_teach", clarity: 1 })),
    resourceAssets: [{ assetId: id, localRelPath: id + ".pdf", mediaKind: "pdf", collection: "test",
      trustStatus: "human_verified" }], traps: [] };
  return buildSeriesGraph(series, [profile], DEFAULT_ENGLISH_TAXONOMIES,
    { generatedAt: "2026-01-01T00:00:00.000Z", refineSeriesGraph: graph => ({ ...graph, edges: [...graph.edges, ...edges] }) });
}

test("sanitize CLI migrates a legacy SQLite file and leaves the input intact", async t => {
  const root = mkdtempSync(join(tmpdir(), "v6-migrate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = join(root, "old.sqlite"), output = join(root, "new.sqlite");
  const pkg = assembleKnowledgeGraphPackage({ taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
    seriesGraphs: [graph("unit", [concept("lexeme", "pen")])] });
  pkg.resourceAssets.push({ assetId: "plan", collection: "raz", localRelPath: "lesson_plan.pdf",
    mediaKind: "pdf", trustStatus: "human_verified" });
  pkg.appearances[0].sourceAnchor = { assetId: "plan", pdfPage: 8 };
  writeKnowledgeGraphSqlite(input, pkg);
  await runGraphCli(["sanitize", "--in", input, "--out", output]);
  assert.equal(exportKnowledgeGraphPackage(input).resourceAssets.length, 2);
  const migrated = exportKnowledgeGraphPackage(output);
  assert.deepEqual(migrated.resourceAssets.map(a => a.assetId), ["unit"]);
  assert.deepEqual(migrated.appearances[0].sourceAnchor, { assetId: "unit" });
});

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
  const grab = concept("lexeme", "grab");
  const grabbed = { ...concept("lexeme", "grabbed"), conceptId: "en:lexeme:grabbed", prototype: "grabbed" };
  const first = graph("a", [farm, food, permission, ability, tv, ride, football, grab], [
    { type: "requires", fromId: tv.conceptId, toId: grab.conceptId },
  ]);
  const second = graph("b", [farm, food, permission, ability, tv, television, bicycle, soccer, grabbed], [
    { type: "requires", fromId: grabbed.conceptId, toId: tv.conceptId },
    { type: "related_to", fromId: farm.conceptId, toId: food.conceptId },
  ]);
  const initial = structuredClone([first, second]);
  const bridge = buildShelfBridge([second, first], { customAliases: [
    { aliasKey: farm.conceptId, canonicalKey: food.conceptId },
    { aliasKey: permission.conceptId, canonicalKey: ability.conceptId },
  ] });
  assert.deepEqual([first, second], initial);
  assert.deepEqual(bridge.conceptAliases.map(alias => [alias.aliasKey, alias.canonicalKey]).sort(), [
    [grabbed.conceptId, grab.conceptId],
  ].sort());
  for (const entry of [farm, food, permission, ability, bicycle, soccer, television]) {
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
  const quote = "I want to watch television.";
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
          interactionFormId: "audio_scene_choice", taskTier: "conditional", verificationAspect: "listening",
          prompt: "Listen and pick what happens.",
          sourceAnchor: { assetId: "v1", startMs: 1000, endMs: 5000, quote },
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
  assert.equal(q.taskTier, "conditional");
  assert.equal(q.interactionFormId, "audio_scene_choice");
  assert.equal(q.verificationAspect, "listening");
  assert.equal(q.explanation, quote);
  assert.equal(q.readOptionsOnFocus, true);
  assert.equal(q.autoPlayCount, 2);
  assert.deepEqual(q.conceptIds, ["en:chunk:watch_tv"]);
  assert.equal(q.atomId, "peppa_s02e01:golden_1");
  assert.deepEqual(q.trapIds, ["trap.u7.1"]);
  assert.equal(q.skillDimension, "listening_comprehension");
  const verified = verifyPracticeBankZip(adapted.zipBytes);
  assert.equal(verified.ok, true, verified.errors.join("; "));
});

test("canonical forms keep inflections, senses and controlled rules consistent", async () => {
  for (const sense of ["music_theater", "sport_game", "writing_tool", "measuring_tool"]) assert.equal(canonicalSense("lexeme", sense), sense);
  for (const sense of ["default", "none", "in_the_house"]) assert.equal(canonicalSense("lexeme", sense), undefined);
  assert.equal(inferLexicalFeature("in_front_of", "chunk"), "spatial_preposition");
  for (const [word, expected] of Object.entries({
    bus: "bus", dress: "dress", glass: "glass", grass: "grass", class: "class", chess: "chess", tennis: "tennis",
    yes: "yes", this: "this", has: "has", is: "is", was: "was", boots: "boot", shoes: "shoe", socks: "sock",
    eyes: "eye", ears: "ear", lorries: "lorry", boxes: "box", watches: "watch", riding: "ride", children: "child",
  })) assert.equal(baseLexeme(word), expected, word);
  for (const word of ["downstairs", "upstairs", "outdoors", "indoors", "towards", "always", "perhaps",
    "sometimes", "besides", "across", "afterwards", "forwards", "backwards"]) {
    assert.equal(baseLexeme(word), word);
  }
  for (const [title, theme] of [
    ["Scaredy Crow", "farm_animals"], ["Does It Sink or Float", "science_discovery"],
    ["Using Less Energy", "science_discovery"], ["Some Birds Go", "nature_seasons"],
  ]) assert.ok(themesFor(title).includes(theme));
  for (const [word, evidence, sense] of [
    ["chicken", "food drinks", "food"], ["chicken", "farm animals", "animal"], ["fly", "Fly Guy", "insect"],
    ["fly", "Birds can fly.", "verb"], ["play", "play the guitar", "music_theater"], ["play", "play football", "sport_game"],
    ["orange", "colours", "color"], ["orange", "fruit", "fruit"], ["ruler", "king", "leader"], ["ruler", "pencil", "measuring_tool"],
  ]) assert.equal(concept("lexeme", word, { evidence }).sense, sense);
  for (const [prototype, ruleId] of Object.entries({
    like_statements: "like_statements", do_you_like: "like_questions", does_like: "like_questions",
    want_statements: "want_statements", want_questions: "want_questions", can_i_have: "requests",
    would_you_like: "offers", demonstratives: "demonstratives", there_question: "there_is_are",
    some_any: "some_any", wearing: "present_continuous", be_description: "be_description",
    whose_questions: "whose_questions", quotation_marks: "quotation_marks", nouns: "nouns",
    ending_er: "comparatives",
  })) assert.equal(grammarRuleId(prototype), ruleId);
  for (const prototype of ["can_i_have", "would_you_like", "here_you_are", "lets_suggestion", "thank_you", "excuse_me", "sorry", "can_permission"]) {
    assert.equal(concept("grammar", prototype).subtype, "pragmatics");
  }

  assert.equal(concept("phonics", "Digraph ee").taxonomyRuleId, "ee");
  assert.equal(concept("phonics", "Short vowel Aa").taxonomyGroupId, "short_vowel");
  assert.deepEqual(buildShelfBridge([graph("a", [concept("lexeme", "bicycle"), concept("lexeme", "bike"),
    concept("lexeme", "mother"), concept("lexeme", "mum")])]).conceptAliases, []);
  const pairs = [
    ["color", "colour"], ["favorite", "favourite"], ["gray", "grey"],
  ].map(pair => pair.map(term => concept("lexeme", term)));
  const equivalent = concept("grammar", "existence", { prototype: "there_existential" });
  const distinct = concept("grammar", "possessive nouns");
  const alias = { aliasKey: equivalent.conceptId, canonicalKey: "en:grammar:there_is_are" };
  const graphs = [graph("a", [...new Map(pairs.map(([from]) => [from.conceptId, from])).values(), equivalent, distinct]),
    graph("b", [concept("grammar", "there_is_are"), ...new Map(pairs.map(([, to]) => [to.conceptId, to])).values()])];
  const sync = buildShelfBridge(graphs, { resolveRuleAliases: () => [alias] });
  const asyncBridge = await buildShelfBridge(graphs, { resolveRuleAliases: async ruleIds => {
    assert.ok(ruleIds.get("there_is_are")?.some(c => c.conceptId === equivalent.conceptId));
    return [alias, { aliasKey: distinct.conceptId, canonicalKey: alias.canonicalKey }];
  } });
  assert.deepEqual(sync, asyncBridge);
  for (const [from, to] of pairs) assert.ok(sync.conceptAliases.some(a => a.aliasKey === from.conceptId && a.canonicalKey === to.conceptId));
  assert.ok(sync.conceptAliases.some(a => a.aliasKey === alias.aliasKey && a.canonicalKey === alias.canonicalKey));
});

test("RAZ quotes match across PDF line breaks and typography", () => {
  assert.equal(quoteKey("Today is Mother\r\n’s Day ."), quoteKey("Today is Mother’s Day."));
  assert.equal(quoteKey("“Hello!”"), quoteKey('"Hello!"'));
});

test("RAZ quotes tolerate reordered PDF text runs on one or two lines", () => {
  const check = (text: string, quote: string, surfaceForm: string) =>
    checkPage([{ pdfPage: 9, text }], { pdfPage: 9, quote, surfaceForm });
  check("s bed. ’ Dad and I sneak back upstairs to Mom", "Dad and I sneak back upstairs to Mom’s bed.", "sneak");
  const text = "s Day! ’\r\nr We both say, “Happy Mothe";
  check(text, "We both say, “Happy Mother’s Day!”", "Happy");
  assert.throws(() => check(text, "We ran to the park.", "ran"), /No matching quote/);
});

test("RAZ quotes tolerate relocated punctuation while matching contiguous whole words", () => {
  const pages = [{ pdfPage: 1, text: "But some very odd pets have lived \r\n. at the White House, too" }];
  const row = { pdfPage: 1, quote: "But some very odd pets have lived at the White House, too.", surfaceForm: "lived. at" };
  checkPage(pages, row);
  assert.throws(() => checkPage(pages, { ...row, surfaceForm: "lived near" }), /No matching quote/);
  assert.throws(() => checkPage([{ pdfPage: 1, text: "cats" }], { ...row, quote: "cat.", surfaceForm: "cat" }), /No matching quote/);
});

test("RAZ rotated copies match even with split words", () => {
  const pages = uniqueStoryPages([
    { pdfPage: 3, rotationDegrees: 0, text: "Today is Mother\r\n’s Day." },
    { pdfPage: 4, rotationDegrees: 180, text: "s Day. ’\r\nr Today is Mothe" },
    { pdfPage: 5, rotationDegrees: 180, text: "We made a card." },
  ]);
  assert.deepEqual(pages.map(p => p.pdfPage), [3, 5]);
});

test("RAZ text cache preserves first spread, excludes covers and keeps different rotated pages", t => {
  const out = mkdtempSync(join(tmpdir(), "v6-folded-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const path = join(out, "reader.pdf");
  assert.deepEqual(extractPdfTexts([path], out)(path), []);
  if (spawnSync("python3", ["-c", "import pypdfium2"]).status !== 0) return t.skip("Requires pypdfium2");
  execFileSync("python3", ["-c", String.raw`
import ctypes, sys
import pypdfium2 as pdfium
from pypdfium2 import raw
with pdfium.PdfDocument.new() as pdf:
    for i, label in enumerate(["Cover", "Title", "First spread", "First spread", "Second", "Different", "www.readinga-z.com"]):
        page = pdf.new_page(280, 120)
        text = raw.FPDFPageObj_NewTextObj(pdf, b"Helvetica", 12)
        encoded = ctypes.create_string_buffer(label.encode("utf-16-le") + b"\0\0")
        raw.FPDFText_SetText(text, ctypes.cast(encoded, ctypes.POINTER(ctypes.c_ushort)))
        raw.FPDFPageObj_Transform(text, 1, 0, 0, 1, 10, 50)
        raw.FPDFPage_InsertObject(page, text)
        if i in (3,5):
            page.set_rotation(180)
        page.gen_content()
        page.close()
    pdf.save(sys.argv[1])
`, path]);
  const pages = extractPdfTexts([path], out)(path);
  assert.deepEqual(uniqueStoryPages(pages).map(p => [p.pdfPage, p.rotationDegrees]), [[3, 0], [5, 0], [6, 180]]);
  assert.deepEqual(extractPdfTexts([path], out)(path), pages);
  assert.equal(Object.keys(JSON.parse(readFileSync(join(out, "pdf-text-cache.json"), "utf8"))).length, 1);
});

test("PU1 illustrations match PDF question text when the page is omitted", async t => {
  if (spawnSync("python3", ["-c", "import PIL, pdfplumber, pypdfium2"]).status !== 0) {
    return t.skip("PDF fixtures require Pillow, pdfplumber, and pypdfium2");
  }
  const root = mkdtempSync(join(tmpdir(), "v6-pdf-pages-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mediaRoot = join(root, "media");
  const outDir = join(root, "out");
  mkdirSync(mediaRoot);
  execFileSync("python3", ["-c", String.raw`
import ctypes, sys
import pypdfium2 as pdfium
from pypdfium2 import raw

with pdfium.PdfDocument.new() as pdf:
    for label in ["Centre number: 2 These are rulers", "Find the pencils.", "2  THESE ARE RULERS."]:
        page = pdf.new_page(280, 120)
        text = raw.FPDFPageObj_NewTextObj(pdf, b"Helvetica", 12)
        encoded = ctypes.create_string_buffer(label.encode("utf-16-le") + b"\0\0")
        raw.FPDFText_SetText(text, ctypes.cast(encoded, ctypes.POINTER(ctypes.c_ushort)))
        raw.FPDFPageObj_Transform(text, 1, 0, 0, 1, 10, 50)
        raw.FPDFPage_InsertObject(page, text)
        page.gen_content()
        page.close()
    pdf.save(sys.argv[1])
`, join(mediaRoot, "exercise.pdf")]);
  const sourceAnchor = { assetId: "exercise", localRelPath: "exercise.pdf" };
  const cases = [
    { quote: "2 These are rulers!" }, { pdfPage: 3 },
    {}, { pdfPage: 2, quote: "2 These are rulers!" },
  ];
  const profile: WorkProfile = {
    work: { workId: "pu1_u1", seriesId: "series:pu1", title: "Exercise", order: 1,
      themeIds: [], skillDimensionIds: [], strategyIds: [] },
    resourceAssets: [{ ...sourceAnchor, collection: "fixture", mediaKind: "pdf", trustStatus: "human_verified" }],
    concepts: [], appearances: [], traps: [],
    atoms: cases.map(({ pdfPage, quote }, index) => ({
      atomId: `pu1_u1:exercise:${index}`, workId: "pu1_u1", order: index, atomType: "question",
      sourceAnchor: { ...sourceAnchor, quote }, origin: "native", trustStatus: "human_verified",
      preparedAdaptationDraft: {
        sourceAnchor: { ...sourceAnchor, pdfPage }, interactionFormId: "single_choice", prompt: "Choose correctly.",
        passage: "Use the original illustration at the source anchor.",
        options: [{ optionId: "A", text: "Yes" }, { optionId: "B", text: "No" }], correctOptionIds: ["A"],
      },
    })),
  };
  const [prepared] = await prepareOfflineMedia([profile], { mediaRoot, outDir });
  const [matched, pageThree, fallback, pageTwo] = prepared.atoms.map(atom => {
    assert.equal(atom.mediaStatus, "ready");
    return readFileSync(join(outDir, atom.preparedAdaptationDraft!.imageRelPath!));
  });
  assert.deepEqual(matched, pageThree);
  assert.deepEqual(fallback, pageTwo);
  assert.notDeepEqual(pageTwo, pageThree);
});

test("real PU1 illustrations and Peppa clip choices survive packing and planner delivery", async t => {
  const ffmpeg = resolveFfmpegBinary();
  if (!ffmpeg || spawnSync("python3", ["-c", "import PIL, pypdfium2"]).status !== 0) {
    return t.skip("Real media fixtures require ffmpeg, Pillow, and pypdfium2");
  }
  const root = mkdtempSync(join(tmpdir(), "v6-real-media-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { prepared, media } = fixtures(root);
  execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=5",
    "-f", "lavfi", "-i", "sine=frequency=440", "-t", "70", "-c:v", "mpeg4", "-c:a", "aac", join(media, "peppa_video_1.mp4")]);
  execFileSync("python3", ["-c", String.raw`
import io, pathlib, sys, zipfile
from PIL import Image
root = pathlib.Path(sys.argv[1])
pages = [Image.new("RGB", (160, 120), color) for color in ("red", "green")]
pages[0].save(root / "companion.pdf", save_all=True, append_images=pages[1:])
for name in ("guide", "companion", "empty"):
    with zipfile.ZipFile(root / (name + ".docx"), "w") as doc:
        if name != "empty":
            image = io.BytesIO()
            Image.new("RGB", (120, 90), "blue").save(image, format="PNG")
            doc.writestr("word/media/image1.png", image.getvalue())
            image = io.BytesIO()
            Image.new("RGB", (120, 90), "red").save(image, format="PNG")
            doc.writestr("word/media/image2.png", image.getvalue())
            doc.writestr("word/document.xml",
                '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
                'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
                'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
                '<w:p><w:r><w:t>What are you doing?</w:t><a:blip r:embed="r1"/></w:r></w:p></w:document>')
            doc.writestr("word/_rels/document.xml.rels",
                '<Relationships><Relationship Id="r1" Target="media/image1.png"/></Relationships>')
Image.new("RGB", (50, 50), "orange").save(root / "shared.png")
Image.effect_noise((1200, 1200), 100).convert("RGB").save(root / "oversize.webp", lossless=True)
`, media]);
  const args = ["--prepared-dir", prepared, "--media-root", media, "--series", "pu1,peppa_s1", "--slice", "full"];
  const out = join(root, "graph");
  await runGraphCli(["run-all", ...args, "--out-dir", out, "--media-mode", "real"]);
  const db = join(out, "knowledge-graph.sqlite");
  const graph = SqliteKnowledgeGraphClient.open(db);
  t.after(() => graph.close());
  const pkg = exportKnowledgeGraphPackage(db);
  const adaptations = ["guide", "companion", "empty"].map(id =>
    pkg.atoms.find(atom => atom.atomId === `pu1_u7:w:${id}:1:${id === "guide" ? 2 : 1}`)!);
  for (const [index, atom] of adaptations.slice(0, 2).entries()) {
    assert.equal(atom.mediaStatus, "ready");
    const path = join(out, atom.preparedAdaptationDraft!.imageRelPath!);
    const bytes = readFileSync(path);
    assert.ok(isWebp(bytes) && bytes.length <= MAX_WEBP_BYTES);
    const pixel = execFileSync("python3", ["-c", "from PIL import Image; import sys; print(*Image.open(sys.argv[1]).getpixel((10, 10)))", path],
      { encoding: "utf8" }).trim().split(" ").map(Number);
    const channel = index === 0 ? 2 : 1;
    assert.ok(pixel[channel] > 100 && pixel.filter((_, other) => channel !== other).every(value => value < 20));
  }
  assert.equal(adaptations[2].preparedAdaptationDraft?.imageRelPath, undefined);
  assert.equal(adaptations[2].mediaStatus, "missing");
  const cache = JSON.parse(readFileSync(join(out, "prep-media", "prepared-media-cache.json"), "utf8"));
  assert.ok(Object.values(cache).some(value => value && Object.hasOwn(value, "imageSha256")));
  const clips = pkg.atoms.filter(atom => atom.atomType === "golden_audio_clip");
  const clipIds = new Set(clips.map(clip => clip.atomId));
  const focusConceptIds = [...new Set(pkg.appearances.filter(a => clipIds.has(a.atomId)).map(a => a.conceptId))];
  const generatedAt = "2026-12-11T00:00:00.000Z";
  const snapshot: LearnerSnapshot = {
    learnerId: "fixture", mastery: [], misconceptions: [], atomProgress: [], seriesCursors: [], customConcepts: [],
    exposedWorks: [{ learnerId: "fixture", workId: "peppa_s01e01", source: "living_room_watch", exposedAt: generatedAt }],
  };
  const evidence = { queryLearnerSnapshot: async () => snapshot } satisfies Pick<EvidenceProtocolClient, "queryLearnerSnapshot">;
  const effectivePolicy = synthesizeEffectivePolicy(DEFAULT_PU1_CURRICULUM_PROFILE, {
    policyId: "family", kind: "standing", curriculumId: "power_up_l1",
    seriesTargets: { "series:pu1": 0, "series:peppa_s1": 0 }, carryOverUnfinished: false, skillWeights: {},
  }, { policyId: "week", kind: "weekly_override", curriculumId: "power_up_l1", weekLabel: "2026-W50", focusConceptIds }, "2026-W50");
  const { assessmentSet } = await new DefaultPlanSolver().solve({
    learnerId: "fixture", effectivePolicy, graph, evidence: evidence as EvidenceProtocolClient, generatedAt,
  });
  const listeningItems = assessmentSet.items.filter(item => clipIds.has(item.atomId));
  assert.ok(listeningItems.length >= 2);
  assert.ok(readFileSync(join(media, "oversize.webp")).length > MAX_WEBP_BYTES);
  const sharedAudio = listeningItems[0].preparedMediaSlices![0].audioRelPath;
  const sharedQuestions: NeutralAssessmentItem[] = [1, 2, 3, 4].map(index => ({
    ...listeningItems[0], itemId: `shared-${index}`, interactionFormId: "single_choice", audioRelPath: sharedAudio,
    preparedMediaSlices: undefined, imageRelPath: "shared.png",
    options: [{ optionId: "A", text: "First", imageRelPath: "oversize.webp" }, { optionId: "B", text: "Second" }],
    correctOptionIds: ["A"],
  }));
  const adapted = adaptAssessmentSetToTvBank({
    assessmentSet: { ...assessmentSet, items: [...listeningItems, ...sharedQuestions] },
    bankId: "real-peppa", version: "v1", preparedMediaDir: out, mediaRoot: media,
  });
  assert.deepEqual(adapted.skippedItemIds, []);
  assert.equal(verifyPracticeBankZip(adapted.zipBytes).ok, true);
  const sceneQuestions = adapted.bankData.questions.filter(q => listeningItems.some(item => item.itemId === q.id));
  assert.equal(sceneQuestions.length, listeningItems.length);
  for (const q of sceneQuestions) {
    const item = listeningItems.find(item => item.itemId === q.id)!;
    assert.equal(q.presentationMode, "audio_to_image_choice");
    assert.ok(item.sourceAnchor.quote);
    assert.equal(q.explanation, item.sourceAnchor.quote);
    assert.deepEqual(q.options.map(option => option.text), item.options!.map(option => option.text));
    assert.ok(q.audio?.question);
    assert.equal(q.stemImage, undefined);
    assert.ok(q.options.every(option => option.image && isWebp(Buffer.from(adapted.mediaFiles.get(option.image)!))));
  }
  const shared = adapted.bankData.questions.filter(q => q.id.startsWith("shared-"));
  assert.equal(new Set(shared.map(q => q.audio?.question)).size, 1);
  assert.equal(new Set(shared.map(q => q.stemImage)).size, 1);
  assert.equal(adapted.qa.stats.audioCount, listeningItems.length);
  assert.equal(adapted.qa.stats.imageCount, clips.length + 2);
  for (const image of [shared[0].stemImage!, shared[0].options[0].image!]) {
    const converted = Buffer.from(adapted.mediaFiles.get(image)!);
    assert.ok(isWebp(converted) && converted.length <= MAX_WEBP_BYTES);
  }
});

test("reader tokens preserve typography and match words, inflections and whole chunks", () => {
  const text = "“Don’t pick up cats!”  Pick, up.";
  const { tokens, sentences } = tokenizeReaderPage(text, new Map([
    ["dont", "negation"], ["pick_up", "chunk"], ["cat", "animal"], ["pick", "verb"],
  ]));
  assert.equal(tokens.map(t => t.text).join(""), text);
  assert.deepEqual(sentences.map(s => s.text), ["“Don’t pick up cats!”", "Pick, up."]);
  assert.deepEqual(tokens.filter(t => t.isWord).map(t => [t.normalized, t.conceptId, t.sentenceIndex]), [
    ["dont", "negation", 0], ["pick", "chunk", 0], ["up", undefined, 0], ["cats", "animal", 0],
    ["pick", "verb", 1], ["up", undefined, 1],
  ]);
  assert.ok(tokens.every((t, i) => t.tokenIndex === i));
});

function timingPages() {
  return ["Go. Come back!", "One two three."].map((text, i) => ({
    text, pageNumber: i + 1, pdfPage: i + 3, ...tokenizeReaderPage(text),
  }));
}

test("reader timings fall back to word counts across pages and sentences", async () => {
  const pages = await alignReaderAudioTimings({ pages: timingPages(), durationMs: 6000 });
  assert.deepEqual(pages.map(p => [p.audioStartMs, p.audioEndMs]), [[0, 3000], [3000, 6000]]);
  assert.deepEqual(pages.flatMap(p => p.sentences.map(s => [s.startMs, s.endMs])), [[0, 1000], [1000, 3000], [3000, 6000]]);
});

test("reader timings snap to a detected pause and keep sentence endpoints contiguous", async t => {
  const ffmpeg = resolveFfmpegBinary();
  if (!ffmpeg) return t.skip("Requires ffmpeg");
  const root = mkdtempSync(join(tmpdir(), "reader-pause-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const audioPath = join(root, "speech.wav");
  execFileSync(ffmpeg, ["-loglevel", "error", "-f", "lavfi", "-i", "sine=duration=6",
    "-af", "volume=enable='between(t,3,4)':volume=0", audioPath]);
  const [a, b] = await alignReaderAudioTimings({ pages: timingPages(), audioPath });
  assert.ok(Math.abs(a.audioEndMs! - 3500) < 40);
  assert.equal(a.sentences.at(-1)?.endMs, b.audioStartMs);
  assert.equal(b.audioEndMs, 6000);
});

test("extract-readers writes and caches cropped spreads and portrait pages with graph concepts", async t => {
  if (spawnSync("python3", ["-c", "import pypdfium2, PIL"]).status !== 0) return t.skip("Requires PDFium and Pillow");
  const root = mkdtempSync(join(tmpdir(), "reader-pack-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { prepared, media } = fixtures(root);
  const outDir = join(root, "packs"), workId = "raz_f21", pdfPath = join(media, "raz_book.pdf");
  execFileSync("python3", ["-c", String.raw`
import ctypes, sys, pypdfium2 as pdfium
from pypdfium2 import raw
def label(page, x, y, value):
    obj = raw.FPDFPageObj_NewTextObj(pdf, b"Helvetica", 12)
    buf = ctypes.create_string_buffer(value.encode("utf-16-le") + b"\0\0")
    raw.FPDFText_SetText(obj, ctypes.cast(buf, ctypes.POINTER(ctypes.c_ushort)))
    raw.FPDFPageObj_Transform(obj, 1, 0, 0, 1, x, y)
    raw.FPDFPage_InsertObject(page, obj)
with pdfium.PdfDocument.new() as pdf:
    page = pdf.new_page(396, 612)
    label(page, 30, 500, "Dinner")
    label(page, 30, 450, "Written by Ann")
    label(page, 30, 50, "www.readinga-z.com")
    page.gen_content()
    page.close()
    for rotation in [0, 180]:
        page = pdf.new_page(612, 792)
        page.set_cropbox(0, 396, 612, 792)
        page.set_rotation(rotation)
        label(page, 25, 600, "They cook.")
        label(page, 330, 600, "Chicken for dinner!")
        label(page, 25, 200, "Outside the crop.")
        page.gen_content()
        page.close()
    page = pdf.new_page(396, 612)
    label(page, 30, 200, "We eat.")
    label(page, 30, 50, "Dinner • Level F")
    label(page, 350, 30, "5")
    page.gen_content()
    page.close()
    page = pdf.new_page(612, 792)
    page.set_cropbox(0, 0, 612, 396)
    page.set_rotation(180)
    label(page, 260, 120, "A single wide page.")
    page.gen_content()
    page.close()
    page = pdf.new_page(396, 612)
    label(page, 30, 50, "www.readinga-z.com")
    page.gen_content()
    page.close()
    pdf.save(sys.argv[1])
`, pdfPath]);
  await runGraphCli(["run-all", "--prepared-dir", prepared, "--media-root", media, "--out-dir", root,
    "--series", "raz_f", "--slice", "full", "--media-mode", "synthetic"]);
  mkdirSync(outDir, { recursive: true });
  const untouched = { workId: "other", relPath: "other.json", pageCount: 7 };
  writeFileSync(join(outDir, "index.json"), JSON.stringify({ packs: [untouched] }));
  await runGraphCli(["extract-readers", "--graph-db", join(root, "knowledge-graph.sqlite"), "--media-root", media,
    "--out-dir", outDir, "--work-ids", workId, "--concurrency", "1"]);
  assert.equal(loadStructuredReaderPack(outDir, "missing"), null);
  const pack = loadStructuredReaderPack(outDir, workId)!;
  assert.deepEqual(pack.pages.map(p => [p.pageNumber, p.pdfPage, p.half, p.text]), [
    [0, 1, undefined, "Dinner Written by Ann"],
    [1, 2, "left", "They cook."], [2, 2, "right", "Chicken for dinner!"], [3, 4, undefined, "We eat."],
    [4, 5, undefined, "A single wide page."],
  ]);
  assert.ok(pack.pages[2].tokens[0].conceptId);
  assert.equal(pack.audioAssetId, "raz_narration");
  assert.equal(pack.pages[4].audioEndMs, 1000);
  const { packs } = JSON.parse(readFileSync(join(outDir, "index.json"), "utf8"));
  assert.deepEqual(packs[0], untouched);
  assert.equal(packs[1].pageCount, 5);
  const cached = await renderReaderPages({ pdfPath, outDir, workId, coverFallbackText: pack.title });
  assert.deepEqual(cached.map(p => p.imageRelPath), pack.pages.map(p => p.imageRelPath));
  execFileSync("python3", ["-c", "import sys; from PIL import Image; assert [Image.open(p).height > 1280 for p in sys.argv[1:]] == [True, True, True, True, False]",
    ...cached.map(p => join(outDir, p.imageRelPath))]);
});

test("textbook worksheets map composite test numbers and keep document-only sheets", () => {
  const work = { workId: "u1", seriesId: "pu1", title: "Unit 1", order: 1, themeIds: [], skillDimensionIds: [], strategyIds: [] };
  const atom = { workId: "u1", order: 1, origin: "native", trustStatus: "inferred" } as const;
  const bundles = aggregateTextbookWorksheets({ works: [work], assets: [], appearances: [], atoms: [
    { ...atom, atomId: "u1:t:test:part2_q4", atomType: "paper_or_oral_item",
      sourceAnchor: { assetId: "test", localRelPath: "Unit Test.pdf", originalItemNo: "Part2_Q4" } },
    { ...atom, atomId: "u1:sheet", atomType: "worksheet",
      sourceAnchor: { assetId: "sheet", localRelPath: "unit/语法1.png" } },
  ] });
  assert.equal(bundles[0].worksheetKind, "unit_test");
  assert.equal(bundles[0].items[0].itemKey, "2.4");
  assert.equal(bundles[1].lessonLabel, "语法1");
  assert.equal(bundles[1].thumbnailRelPath, "unit/语法1.png");
  assert.equal(bundles[1].itemCount, 0);
});

const pu1Database = join(import.meta.dirname, "../../../runtime-data/english-v6/knowledge-graph.sqlite");
test("PU1 collapses 2,241 paper atoms into 139 item-bearing files", { skip: !existsSync(pu1Database) }, async t => {
  const client = SqliteKnowledgeGraphClient.open(pu1Database);
  t.after(() => client.close());
  const bundles = await client.listWorksheets({ seriesId: "series:pu1" });
  assert.equal(bundles.reduce((sum, bundle) => sum + bundle.itemCount, 0), 2241);
  assert.equal(bundles.filter(bundle => bundle.itemCount).length, 139);
  assert.ok(bundles.length < 200);
  const counts = new Map<string, number>();
  for (const bundle of bundles) {
    counts.set(bundle.workId, (counts.get(bundle.workId) ?? 0) + 1);
    assert.equal(new Set(bundle.items.map(item => item.itemKey)).size, bundle.itemCount, bundle.title);
  }
  assert.ok(Math.max(...counts.values()) <= 25);
});
