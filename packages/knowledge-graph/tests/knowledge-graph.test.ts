import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { classifyEnglishPhonics, ENGLISH_GRAMMAR_STATIONS, resolveEnglishGrammarStation, validateContract } from "@education-software/contracts";
import type {
  ConceptAtomAppearance,
  GraphConcept,
  GraphEdge,
  GraphWork,
  KnowledgeGraphPackage,
  LearningAtom,
} from "@education-software/contracts/graph-protocol";
import type { SeriesGraph, ShelfBridge } from "@education-software/contracts/pipeline-protocols";
import type { ResourceAsset } from "@education-software/contracts/resource-index";
import {
  aggregateWorksheets,
  buildDefaultLessonsAndExerciseSets, validateElectronicExerciseSets,
  assembleKnowledgeGraphPackage,
  assertAcyclicRequires,
  DEFAULT_ENGLISH_TAXONOMIES,
  exportKnowledgeGraphPackage,
  exportSeriesPackSlice, importSeriesPack,
  importKnowledgeGraphPackage,
  isTeacherOnlyAsset, isTeacherMetaConcept, sanitizeKnowledgeGraphPackage,
  SqliteKnowledgeGraphClient,
  writeKnowledgeGraphSqlite,
} from "../src/index.js";

const taxonomies = DEFAULT_ENGLISH_TAXONOMIES;
const generatedAt = "2026-12-11T08:00:00.000Z";
const ride: GraphConcept = {
  conceptId: "en:chunk:ride-a-bike",
  language: "en",
  subtype: "chunk",
  prototype: "ride a bike",
  syllabusTier: "supporting",
  sense: "cycling",
  displayText: "Ride a bike",
  meaningBrief: "Travel by bicycle",
  taxonomyGroupId: "verbs",
  taxonomyRuleId: "action_verb_collocations",
};
const aliasRide: GraphConcept = { ...ride, conceptId: "en:chunk:ride-a-bicycle", prototype: "ride a bicycle" };
const sayingRide = "en:chunk:cycling-expression";
const balance: GraphConcept = {
  conceptId: "en:lexeme:balance",
  language: "en",
  subtype: "lexeme",
  prototype: "balance",
  syllabusTier: "supporting",
  meaningBrief: "Stay upright while cycling",
};
const pedal: GraphConcept = {
  conceptId: "en:lexeme:pedal",
  language: "en",
  subtype: "lexeme",
  prototype: "pedal",
};
const lantern: GraphConcept = {
  conceptId: "en:lexeme:lantern",
  language: "en",
  subtype: "lexeme",
  prototype: "lantern",
  syllabusTier: "supporting",
};

const trailAudio: ResourceAsset = {
  assetId: "trail:audio",
  collection: "trail",
  mediaKind: "audio",
  localRelPath: "trail/ride.ogg",
  durationMs: 1_200,
  trustStatus: "human_verified",
};
const readerPdf: ResourceAsset = {
  assetId: "reader:book",
  collection: "reader",
  mediaKind: "pdf",
  localRelPath: "reader/bicycle.pdf",
  sha256: null,
  pageCount: 8,
  trustStatus: "ai_extracted",
};
const audioAnchor = { assetId: trailAudio.assetId, startMs: 0, endMs: 1_200 };
const pageAnchor = { assetId: readerPdf.assetId, pdfPage: 3 };

function work(seriesId: string, suffix: string, order: number, themeIds: string[]): GraphWork {
  return {
    workId: `${seriesId}-${suffix}`, seriesId, order, themeIds,
    title: `${seriesId} ${suffix}`, skillDimensionIds: ["decoding_reading"], strategyIds: ["retell"],
  };
}

const park = "parks_playgrounds";
const sports = "sports_hobbies";
const lesson: LearningAtom = {
  atomId: "trail-2:lesson",
  workId: "trail-2",
  order: 1,
  atomType: "audio_clip",
  origin: "native",
  interactionFormId: "story_read_aloud",
  sourceAnchor: audioAnchor,
  trustStatus: "human_verified",
  durationMs: 1_200,
  mediaStatus: "ready",
};
const quiz: LearningAtom = {
  atomId: "trail-2:quiz",
  workId: "trail-2",
  order: 2,
  atomType: "question",
  origin: "ai_derived",
  interactionFormId: "single_choice",
  strategyIds: ["sequence"],
  sourceAnchor: audioAnchor,
  durationMs: 800,
  trustStatus: "inferred",
};
const lateRead: LearningAtom = {
  ...lesson, atomId: "trail-4:read", workId: "trail-4", durationMs: undefined,
};
const readerAudio: LearningAtom = {
  ...lesson, atomId: "reader-1:audio", workId: "reader-1", sourceAnchor: pageAnchor,
};
const readerRead: LearningAtom = {
  ...lesson, atomId: "reader-3:read", workId: "reader-3", sourceAnchor: { ...pageAnchor, pdfPage: 4 },
};

function appearance(
  concept: GraphConcept,
  atom: LearningAtom,
  pedagogicalRole: ConceptAtomAppearance["pedagogicalRole"],
  clarity: number,
): ConceptAtomAppearance {
  return { conceptId: concept.conceptId, atomId: atom.atomId, sourceAnchor: atom.sourceAnchor, pedagogicalRole, clarity };
}

const rideLesson = appearance(ride, lesson, "clear_authentic_context", 0.9);
const balanceLesson = appearance(balance, lesson, "systematic_teach", 0.95);
const rideQuiz = appearance(ride, quiz, "deliberate_practice", 0.8);
const rideLateRead = appearance(ride, lateRead, "incidental", 0.3);
const aliasAudio = appearance(aliasRide, readerAudio, "clear_authentic_context", 0.85);
const aliasRead = appearance(aliasRide, readerRead, "incidental", 0.2);
const balanceAudio = appearance(balance, readerAudio, "incidental", 0.4);

const storyIn: GraphEdge = { type: "continues_story", fromId: "trail-1", toId: "trail-2", note: "They find a bike." };
const storyOut: GraphEdge = { type: "continues_story", fromId: "trail-2", toId: "trail-4" };
const prerequisite: GraphEdge = { type: "requires", fromId: ride.conceptId, toId: balance.conceptId };
const incoming: GraphEdge = { type: "combines_with", fromId: pedal.conceptId, toId: ride.conceptId };
const trap = {
  trapId: "bike-balance-trap",
  conceptIds: [ride.conceptId, balance.conceptId],
  description: "Keep balance before taking both feet off the ground.",
  evidenceAnchors: [audioAnchor],
};

const trail: SeriesGraph = {
  schemaVersion: "1.0.0", generatedAt, taxonomies,
  series: { seriesId: "trail", subjectId: "english", title: "On the Trail", genre: "chapter_book" },
  resourceAssets: [trailAudio],
  works: [
    work("trail", "4", 4, [park, sports]),
    work("trail", "2-side", 2, [park]),
    work("trail", "2", 2, [park, sports]),
    work("trail", "1", 1, [park, sports]),
    work("trail", "3", 3, ["food_drinks"]),
  ],
  atoms: [quiz, lateRead, lesson],
  concepts: [ride, balance, pedal, lantern],
  appearances: [rideLateRead, rideQuiz, rideLesson, balanceLesson,
    appearance(pedal, lateRead, "incidental", 0.5), appearance(lantern, lateRead, "incidental", 0.5)],
  traps: [trap],
  edges: [storyOut, prerequisite, storyIn, incoming, { type: "precedes", fromId: "trail-2", toId: "trail-3" }],
};

const reversePrerequisite = {
  type: "requires", fromId: balance.conceptId, toId: aliasRide.conceptId,
} satisfies GraphEdge;
const reader: SeriesGraph = {
  schemaVersion: "1.0.0", generatedAt, taxonomies,
  series: { seriesId: "reader", subjectId: "english", title: "Short Reads", genre: "graded_reader" },
  resourceAssets: [readerPdf, trailAudio],
  works: [
    work("reader", "3", 3, ["school_classroom"]),
    work("reader", "2", 2, [sports]),
    work("reader", "1", 1, [sports, park]),
  ],
  atoms: [readerRead, readerAudio],
  concepts: [aliasRide, { ...aliasRide, conceptId: sayingRide }, balance],
  appearances: [aliasRead, aliasAudio, balanceAudio],
  traps: [{ ...trap, conceptIds: [aliasRide.conceptId, sayingRide], evidenceAnchors: [pageAnchor] }],
  edges: [
    reversePrerequisite,
    { type: "combines_with", fromId: aliasRide.conceptId, toId: balance.conceptId, note: "Link the phrase to balance." },
  ],
};

const downgraded = {
  type: "related_to",
  fromId: balance.conceptId,
  toId: ride.conceptId,
  conflictType: "cross_series_cycle",
  sourceSeriesIds: ["reader"],
} satisfies ShelfBridge["cycleReviewQueue"][number];
const bridge: ShelfBridge = {
  seriesIds: ["trail", "reader"],
  canonicalConcepts: [ride, balance],
  conceptAliases: [
    { aliasKey: aliasRide.conceptId, canonicalKey: ride.conceptId, sourceSeriesId: "reader", reason: "Equivalent phrase" },
    { aliasKey: sayingRide, canonicalKey: aliasRide.conceptId },
    { aliasKey: aliasRide.conceptId, canonicalKey: ride.conceptId },
  ],
  crossSeriesThemeIndex: { [park]: ["trail-1", "trail-2", "trail-2-side", "trail-4", "reader-1"] },
  unifiedConceptEdges: [{ ...prerequisite, sourceSeriesIds: ["trail"] }, downgraded],
  cycleReviewQueue: [downgraded],
};

function singlePackage(graph = trail): KnowledgeGraphPackage {
  return assembleKnowledgeGraphPackage({ taxonomies, seriesGraphs: [graph], generatedAt });
}

function multiPackage(): KnowledgeGraphPackage {
  return assembleKnowledgeGraphPackage({ taxonomies, seriesGraphs: [trail, reader], shelfBridge: bridge, generatedAt });
}

test("English atlas resolves each platform once and keeps specific prototypes ahead of broad rules", () => {
  const platforms = ENGLISH_GRAMMAR_STATIONS.flatMap(s => s.platforms);
  assert.equal(ENGLISH_GRAMMAR_STATIONS.filter(s => s.tier === "core").length, 15);
  assert.equal(new Set(platforms.map(p => p.title + " · " + p.formula)).size, platforms.length);
  for (const platform of platforms) {
    assert.equal(resolveEnglishGrammarStation({ prototype: platform.canonicalPrototype })?.platform, platform);
  }
  for (const [prototype, id] of [
    ["prepositions_of_place_in_front_of_between_behind", "prepositions_place:B"],
    ["with_feature", "prepositions_place:C"], ["holiday_place_phrases_and_can_cant", "can_cant:B"],
  ]) {
    assert.equal(resolveEnglishGrammarStation({ prototype, taxonomyRuleId: "prepositions_of_place" })?.platform.platformId, id);
  }
});

test("English atlas merges evidence, aliases and references, removes mechanics and is idempotent", () => {
  const pkg = singlePackage();
  const add = (subtype: GraphConcept["subtype"], prototype: string, taxonomyRuleId = prototype) => {
    const c = { conceptId: "en:" + subtype + ":" + prototype, language: "en", subtype, prototype, taxonomyRuleId,
      examples: [prototype, "shared"] };
    pkg.concepts.push(c);
    pkg.appearances.push(appearance(c, lesson, "systematic_teach", 1));
    return c.conceptId;
  };
  const old = add("grammar", "age", "how_old");
  const main = add("grammar", "how_old");
  const noise = add("grammar", "quotation_marks");
  add("pragmatics", "recognize_question");
  add("grammar", "homophones");
  add("phonics", "sh_blend");
  add("phonics", "sh");
  add("pragmatics", "would_you_like", "offers");
  add("pragmatics", "offers");
  pkg.conceptAliases.push({ aliasKey: "legacy", canonicalKey: old });
  pkg.traps[0].conceptIds = [old, main, noise];
  pkg.edges = [old, main, noise].map(fromId => ({ type: "requires", fromId, toId: ride.conceptId }));
  pkg.edges.push({ type: "related_to", fromId: old, toId: main });
  pkg.series[0].genre = "structured_textbook";
  pkg.atoms = [{ ...lesson, atomType: "lecture_segment" }, { ...quiz, atomType: "objective_item",
    prompt: "How old are you?", answerKey: "Six." }, lateRead];
  const { lessons, exerciseSets } = buildDefaultLessonsAndExerciseSets(pkg);
  lessons[0].conceptIds = exerciseSets[0].conceptIds = exerciseSets[0].sections[0].items[0].conceptIds = [old, main, noise];
  Object.assign(pkg, { lessons, exerciseSets });
  const clean = sanitizeKnowledgeGraphPackage(pkg);
  assert.deepEqual(sanitizeKnowledgeGraphPackage(clean), clean);
  assert.deepEqual(clean.traps[0].conceptIds, [main]);
  assert.deepEqual(clean.lessons![0].conceptIds, [main]);
  assert.deepEqual(clean.exerciseSets![0].conceptIds, [main]);
  assert.deepEqual(clean.exerciseSets![0].sections[0].items[0].conceptIds, [main]);
  assert.deepEqual(clean.edges, [{ type: "requires", fromId: main, toId: ride.conceptId }]);
  assert.deepEqual(clean.conceptAliases.filter(a => a.canonicalKey === main).map(a => a.aliasKey), ["legacy", old]);
  assert.deepEqual(clean.concepts.filter(c => c.subtype === "grammar").map(c => c.examples), [["how_old", "shared", "age"]]);
  assert.deepEqual(clean.concepts.filter(c => c.subtype === "pragmatics").map(c => c.examples), [["offers", "shared", "would_you_like"]]);
  assert.deepEqual(clean.concepts.filter(c => c.subtype === "phonics").map(c => classifyEnglishPhonics(c).group),
    ["word_work", "phonics_sound"]);
  assert.equal(clean.appearances.filter(a => a.conceptId === main).length, 1);
  assert.ok(!clean.appearances.some(a => [old, noise].includes(a.conceptId)));
  assert.equal(clean.concepts.find(c => c.conceptId === pedal.conceptId)?.syllabusTier, "supporting");
});

test("merging grammar platforms keeps reciprocal extensions acyclic", () => {
  const pkg = singlePackage();
  const [base, question, extra] = ["present_continuous_statement", "present_continuous_wh", "wearing"];
  for (const prototype of [base, question, extra]) {
    const c = { language: "en", subtype: "grammar", prototype, conceptId: prototype };
    pkg.concepts.push(c);
    pkg.appearances.push(appearance(c, lesson, "systematic_teach", 1));
  }
  pkg.edges = [{ type: "extends", fromId: extra, toId: base }, { type: "extends", fromId: base, toId: question }];
  const clean = sanitizeKnowledgeGraphPackage(pkg);
  assert.deepEqual(clean.edges, [
    { type: "related_to", fromId: question, toId: base }, { type: "extends", fromId: base, toId: question },
  ]);
  assert.deepEqual(sanitizeKnowledgeGraphPackage(clean), clean);
});

test("only structured textbook core vocabulary stays core across series", () => {
  const book = { ...trail, series: { ...trail.series, genre: "structured_textbook" as const },
    concepts: [{ ...ride, syllabusTier: "core" as const }, balance, pedal, { ...lantern, syllabusTier: "story_fragment" as const }] };
  const graded = structuredClone(reader);
  graded.concepts.find(c => c.conceptId === balance.conceptId)!.syllabusTier = "core";
  const pkg = assembleKnowledgeGraphPackage({ taxonomies, seriesGraphs: [book, graded], generatedAt });
  const tiers = new Map(pkg.concepts.map(c => [c.conceptId, c.syllabusTier]));
  assert.equal(tiers.get(ride.conceptId), "core");
  assert.equal(tiers.get(balance.conceptId), "supporting");
  assert.equal(tiers.get(pedal.conceptId), "supporting");
  assert.equal(tiers.get(lantern.conceptId), "story_fragment");
});

test("L3 alias projection drops confusable edges that collapse to self-loops", () => {
  const edges: GraphEdge[] = [
    { type: "confusable_with", fromId: aliasRide.conceptId, toId: ride.conceptId },
    { type: "confusable_with", fromId: aliasRide.conceptId, toId: balance.conceptId },
  ];
  const pkg = assembleKnowledgeGraphPackage({
    taxonomies, seriesGraphs: [trail, { ...reader, edges }], shelfBridge: bridge, generatedAt,
  });
  assert.deepEqual(pkg.edges.filter(edge => edge.type === "confusable_with"), [
    { type: "confusable_with", fromId: ride.conceptId, toId: balance.conceptId, sourceSeriesIds: ["reader"] },
  ]);
});

function memoryClient(t: TestContext, pkg: KnowledgeGraphPackage): SqliteKnowledgeGraphClient {
  const db = new DatabaseSync(":memory:");
  const client = new SqliteKnowledgeGraphClient(db);
  t.after(() => client.close());
  writeKnowledgeGraphSqlite(db, pkg);
  return client;
}

function testDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "knowledge-graph-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("series slices rebuild shared concepts, edges and statistics idempotently", t => {
  const dir = testDirectory(t);
  const source = join(dir, "full.sqlite"), target = join(dir, "merged.sqlite");
  const pkg = multiPackage();
  pkg.textChunks = [{ chunkId: "one", atomId: lesson.atomId, workId: lesson.workId,
    seriesId: "trail", locator: "1", text: "ride" }];
  pkg.concepts.push({ ...balance, conceptId: "sight", subtype: "sight_word" });
  pkg.appearances.push({ ...balanceLesson, conceptId: "sight" });
  delete pkg.conceptStats;
  delete pkg.crossSubtypeLemmaLinks;
  pkg.edges.push({ type: "precedes", fromId: quiz.atomId, toId: lesson.atomId });
  writeKnowledgeGraphSqlite(source, pkg);
  const first = exportSeriesPackSlice(source, "trail");
  const second = exportSeriesPackSlice(pkg, "reader");
  assert.equal(second.textChunks.length, 0);
  assert.ok(first.edges.some(edge => edge.fromId === quiz.atomId));
  const sorted = (file: string) => Object.fromEntries(Object.entries(exportKnowledgeGraphPackage(file))
    .map(([key, rows]) => [key, Array.isArray(rows) ? rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) : rows]));
  importSeriesPack(target, first);
  importSeriesPack(target, second);
  assert.deepEqual(sorted(target), sorted(source));
  importSeriesPack(target, first);
  assert.deepEqual(sorted(target), sorted(source));
  const db = new DatabaseSync(target);
  t.after(() => db.close());
  const shared = second.edges.find(e => e.type === "requires")!;
  shared.sourceSeriesIds = ["reader"];
  importSeriesPack(db, second);
  assert.deepEqual(JSON.parse(db.prepare("SELECT data FROM graph_edges WHERE edge_type='requires'").get()!.data as string)
    .sourceSeriesIds, ["reader", "trail"]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM atom_text_fts WHERE atom_text_fts MATCH 'ride'").get()!.n, 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("AJ peers share practice; mixed papers stay intact in stored and legacy catalogs", async t => {
  const pkg = multiPackage();
  pkg.series.find(row => row.seriesId === "trail")!.genre = "structured_textbook";
  pkg.series.push({ seriesId: "peppa", subjectId: "english", genre: "authentic_video", title: "Peppa" });
  pkg.works.push(work("peppa", "1", 1, []));
  const main = pkg.atoms.find(atom => atom.atomId === lesson.atomId)!;
  main.atomType = "lecture_segment";
  main.title = "42--p82.mp4";
  const paper = { ...pageAnchor, localRelPath: "测试卷/PU1-UT-U7E.pdf.pdf" };
  pkg.atoms.push({ ...main, atomId: "ab", atomType: "workbook_walkthrough", order: 2, title: "AB 83" },
    { ...quiz, workId: "peppa-1", atomId: "episode", atomType: "episode_full", sourceAnchor: paper },
    { ...quiz, workId: "peppa-1", atomId: "peppa-q", atomType: "objective_item", sourceAnchor: paper },
    { ...readerRead, atomId: "blank", atomType: "worksheet", sourceAnchor: paper });
  const forms = ["single_choice", "listen_tick_or_color", "match_pairs", "word_card_reorder", "oral_retell", "sentence_writing"];
  for (const [index, interactionFormId] of forms.entries()) pkg.atoms.push({ ...quiz,
    atomId: `test:${index}`, order: index + 3, atomType: index ? "paper_or_oral_item" : "objective_item", interactionFormId,
    sourceAnchor: { ...paper, originalItemNo: `Part1_Q${index + 1}` }, prompt: `Question ${index}`,
    answerKey: index === 2 ? "cat:猫;dog:狗" : "ride a bike" });
  const catalog = buildDefaultLessonsAndExerciseSets(pkg);
  const peers = catalog.lessons.filter(row => row.workId === main.workId);
  assert.deepEqual(peers.map(row => row.sectionGroupId), ["trail-2:p82", "trail-2:p82"]);
  assert.deepEqual(peers[0].conceptIds, peers[1].conceptIds);
  assert.equal(peers[0].practiceSetId, peers[1].practiceSetId);
  assert.equal(catalog.exerciseSets.length, 2);
  const [set, practice] = catalog.exerciseSets;
  assert.equal(practice.setId, peers[0].practiceSetId);
  assert.equal(set.title, "PU1-UT-U7E");
  assert.equal(set.paperTag, "extension");
  assert.equal(set.itemCount, 6);
  assert.deepEqual(set.modalityCounts, { objective: 1, listening: 1, matching: 1, asr_speech: 1, ai_oral_retell: 1, structured_writing: 1 });
  assert.deepEqual(validateElectronicExerciseSets(catalog.exerciseSets), { ok: true, errors: [] });
  const broken = structuredClone(set);
  delete broken.sections[0].items[1].audioScript;
  broken.modalityCounts = {};
  broken.itemCount++;
  assert.equal(validateElectronicExerciseSets([broken]).errors.length, 3);
  const file = join(testDirectory(t), "catalog.sqlite");
  writeKnowledgeGraphSqlite(file, { ...pkg, ...catalog });
  const exported = exportKnowledgeGraphPackage(file);
  assert.deepEqual(exported.lessons, JSON.parse(JSON.stringify(catalog.lessons)));
  assert.deepEqual(exported.exerciseSets, JSON.parse(JSON.stringify(catalog.exerciseSets)));
  const db = new DatabaseSync(file);
  const client = new SqliteKnowledgeGraphClient(db);
  t.after(() => client.close());
  assert.deepEqual(await client.getExerciseSet(set.setId), exported.exerciseSets![0]);
  assert.equal((await client.listLessons({ sectionGroupId: "trail-2:p82" })).length, 2);
  assert.equal((await client.listExerciseSets({ unitId: main.workId, setKind: "unit_paper" })).length, 1);
  db.exec("DROP TABLE lessons; DROP TABLE exercise_sets");
  assert.equal(exportKnowledgeGraphPackage(file).lessons, undefined);
  assert.equal((await client.listLessons({ workId: main.workId })).length, 2);
  assert.equal((await client.getExerciseSet(set.setId))?.itemCount, 6);
  assert.deepEqual(await client.listExerciseSets({ seriesId: "peppa" }), []);
});

test("single-series SDK provides ordered navigation and native graph facts", async t => {
  const client = memoryClient(t, singlePackage());
  assert.deepEqual(await client.getTaxonomies(), taxonomies);
  const { versions, ...tables } = taxonomies;
  assert.deepEqual(versions, Object.fromEntries(Object.keys(tables).map(kind => [kind, "1.0.0"])));
  assert.equal(Object.keys(tables).length, 8);
  assert.ok(tables.phonicsRules.length >= 108);
  assert.ok(tables.grammarRules.length >= 30);
  assert.ok(Object.isFrozen(taxonomies) && Object.values(tables)
    .every(table => Object.isFrozen(table) && table.every(Object.isFrozen)));
  assert.deepEqual(await client.listSeries(), [trail.series]);
  assert.deepEqual((await client.getProgression({ seriesId: "trail" })).map(item => item.workId),
    ["trail-1", "trail-2", "trail-2-side", "trail-3", "trail-4"]);
  assert.deepEqual((await client.getProgression({ seriesId: "trail", fromWorkId: "trail-2-side", limit: 2 }))
    .map(item => item.workId), ["trail-2-side", "trail-3"]);
  assert.deepEqual(await client.getProgression({ seriesId: "trail", fromWorkId: "absent" }), []);
  assert.deepEqual(await client.getProgression({ seriesId: "absent" }), []);

  const detail = await client.getWorkDetail("trail-2");
  assert.ok(detail);
  assert.equal(detail.work.workId, "trail-2");
  assert.deepEqual(detail.atoms, [lesson, quiz]);
  assert.deepEqual(detail.appearances, [rideLesson, balanceLesson, rideQuiz]);
  assert.deepEqual(detail.storyContinuations, [storyIn, storyOut]);
  assert.deepEqual(detail.themePredecessors.map(item => item.workId), ["trail-1"]);
  assert.deepEqual(detail.themeSuccessors.map(item => item.workId), ["trail-4"]);
  assert.deepEqual((await client.getWorkDetail("trail-4"))?.themePredecessors.map(item => item.workId),
    ["trail-1", "trail-2", "trail-2-side"]);
  assert.equal(await client.getWorkDetail("absent"), null);

  assert.equal(await client.resolveConceptId(ride.conceptId), ride.conceptId);
  assert.equal(await client.resolveConceptId(aliasRide.conceptId), null);
  assert.deepEqual(await client.getConceptNeighborhood(ride.conceptId), {
    concept: ride,
    aliases: [],
    edges: [incoming, prerequisite],
    appearances: [rideLesson, rideQuiz, rideLateRead],
    traps: [trap],
  });
  assert.equal(await client.getConceptNeighborhood("absent"), null);
  const empty = { conceptMatches: [], themeMatches: [] };
  assert.deepEqual(await client.getCrossSeriesMatches({ workId: "trail-2" }), empty);
  assert.deepEqual(await client.getCrossSeriesMatches({ workId: "absent" }), empty);
  assert.deepEqual(await client.getCrossSeriesMatches({ conceptIds: [ride.conceptId], excludeSeriesId: "trail" }), empty);

  assert.deepEqual(await client.getResourceAsset(trailAudio.assetId), trailAudio);
  assert.equal(await client.getResourceAsset("absent"), null);
  assert.deepEqual(await client.listResourceAssets(), [trailAudio]);
  assert.deepEqual(await client.listResourceAssets({ collection: "trail", mediaKind: "audio" }), [trailAudio]);
  assert.deepEqual(await client.listResourceAssets({ mediaKind: "pdf" }), []);
});

test("atom queries combine facets on the same appearance and apply the result limit to atoms", async t => {
  const client = memoryClient(t, singlePackage());
  assert.deepEqual((await client.findAtoms({})).map(item => item.atom.atomId),
    [lesson.atomId, quiz.atomId, lateRead.atomId]);
  assert.deepEqual(await client.findAtoms({
    conceptIds: [ride.conceptId],
    themeIds: [park, sports],
    strategyIds: ["retell"],
    pedagogicalRoles: ["clear_authentic_context"],
    origins: ["native"],
    interactionFormIds: ["story_read_aloud"],
    seriesIds: ["trail"],
    maxDurationMs: 1_200,
    minClarity: 0.9,
    trustStatuses: ["human_verified"],
  }), [{ atom: lesson, appearances: [rideLesson] }]);
  assert.deepEqual(await client.findAtoms({ conceptIds: [ride.conceptId], pedagogicalRoles: ["systematic_teach"] }), []);
  assert.deepEqual(await client.findAtoms({ conceptIds: [ride.conceptId], minClarity: 0.94 }), []);
  assert.deepEqual(await client.findAtoms({ conceptIds: ["unknown"] }), []);
  assert.deepEqual(await client.findAtoms({ origins: [] }), []);
  assert.deepEqual(await client.findAtoms({ themeIds: ["food_drinks"] }), []);
  assert.deepEqual(await client.findAtoms({ seriesIds: ["reader"] }), []);
  assert.deepEqual(await client.findAtoms({ trustStatuses: ["ai_extracted"] }), []);
  assert.deepEqual(await client.findAtoms({ interactionFormIds: ["true_false"] }), []);
  assert.deepEqual((await client.findAtoms({ strategyIds: ["sequence"], origins: ["ai_derived"], maxDurationMs: 800 }))
    .map(item => item.atom.atomId), [quiz.atomId]);
  assert.deepEqual(await client.findAtoms({ maxDurationMs: 799 }), []);
  assert.deepEqual(await client.findAtoms({ limit: 1 }), [{ atom: lesson, appearances: [rideLesson, balanceLesson] }]);
});

test("FTS handles punctuation and operator text safely and keeps terms synchronized", async t => {
  const db = writeKnowledgeGraphSqlite(":memory:", singlePackage());
  const client = new SqliteKnowledgeGraphClient(db);
  t.after(() => client.close());
  assert.deepEqual(await client.searchConcepts({ text: '"ride" (bike)' }), [ride]);
  assert.deepEqual(await client.searchConcepts({ text: "cycling", subtypes: ["lexeme"] }), [balance]);
  assert.deepEqual(await client.searchConcepts({ text: "cycling", subtypes: ["chunk"] }), [ride]);
  assert.equal((await client.searchConcepts({ text: "cycling", limit: 1 })).length, 1);
  assert.deepEqual(await client.searchConcepts({ text: '*** : () "' }), []);
  assert.deepEqual(await client.searchConcepts({ text: 'bike OR "lantern"' }), []);
  assert.deepEqual(await client.searchConcepts({ text: "lantern" }), [lantern]);

  const flashlight = { ...lantern, prototype: "flashlight" };
  db.prepare("UPDATE concepts SET prototype = ?, data = ? WHERE concept_id = ?")
    .run(flashlight.prototype, JSON.stringify(flashlight), lantern.conceptId);
  assert.deepEqual(await client.searchConcepts({ text: "flashlight" }), [flashlight]);
  db.prepare("DELETE FROM concept_atoms WHERE concept_id = ?").run(lantern.conceptId);
  db.prepare("DELETE FROM concepts WHERE concept_id = ?").run(lantern.conceptId);
  assert.deepEqual(await client.searchConcepts({ text: "flashlight" }), []);
  assert.deepEqual(await client.searchConcepts({ text: "lantern" }), []);
});

test("the shelf bridge projects aliases, merges traps and edges, and preserves downgraded cycles", async t => {
  const pkg = multiPackage();
  assert.deepEqual(pkg, assembleKnowledgeGraphPackage({
    taxonomies, seriesGraphs: [reader, trail], shelfBridge: bridge, generatedAt,
  }));
  assert.equal(pkg.resourceAssets.length, 2);
  assert.equal(pkg.concepts.length, 4);
  assert.equal(pkg.conceptAliases.length, 2);
  assert.equal(pkg.traps.length, 1);
  assert.deepEqual(new Set(pkg.traps[0].conceptIds), new Set([ride.conceptId, balance.conceptId]));
  assert.deepEqual(pkg.traps[0].evidenceAnchors, [pageAnchor, audioAnchor]);
  assert.equal(reader.appearances[0].conceptId, aliasRide.conceptId);
  assert.deepEqual(pkg.edges.filter(edge => edge.type === "related_to"), [downgraded]);
  assert.deepEqual(pkg.edges.filter(edge => edge.type === "requires"), [{ ...prerequisite, sourceSeriesIds: ["trail"] }]);

  const client = memoryClient(t, pkg);
  assert.equal(await client.resolveConceptId(aliasRide.conceptId), ride.conceptId);
  assert.equal(await client.resolveConceptId(sayingRide), ride.conceptId);
  assert.deepEqual(await client.getProgression({ seriesId: "reader", fromWorkId: "trail-2" }), []);
  const neighborhood = await client.getConceptNeighborhood(aliasRide.conceptId);
  assert.ok(neighborhood);
  assert.deepEqual(neighborhood, await client.getConceptNeighborhood(ride.conceptId));
  assert.deepEqual(neighborhood.concept, ride);
  assert.deepEqual(neighborhood.aliases.map(alias => alias.canonicalKey), [ride.conceptId, ride.conceptId]);
  assert.ok(neighborhood.edges.some(edge => edge.type === "combines_with"
    && edge.fromId === ride.conceptId && edge.toId === balance.conceptId));
  assert.ok(neighborhood.edges.some(edge => edge.type === "related_to" && edge.conflictType === "cross_series_cycle"));
  assert.deepEqual(neighborhood.appearances.map(item => item.atomId),
    [readerAudio.atomId, readerRead.atomId, lesson.atomId, quiz.atomId, lateRead.atomId]);
  assert.ok(neighborhood.appearances.every(item => item.conceptId === ride.conceptId));
  assert.deepEqual(neighborhood.traps, pkg.traps);

  const matches = await client.getCrossSeriesMatches({ workId: "trail-2" });
  assert.deepEqual(matches.conceptMatches.map(item => item.work.workId), ["reader-1", "reader-3"]);
  assert.deepEqual(matches.conceptMatches[0].appearances, [
    { ...aliasAudio, conceptId: ride.conceptId }, balanceAudio,
  ]);
  assert.deepEqual(matches.themeMatches.map(item => item.workId), ["reader-1", "reader-2"]);
  const byAlias = await client.getCrossSeriesMatches({
    conceptIds: [aliasRide.conceptId, sayingRide, "unknown"], excludeSeriesId: "trail",
  });
  assert.deepEqual(byAlias.conceptMatches.map(item => item.work.workId), ["reader-1", "reader-3"]);
  assert.deepEqual(byAlias.conceptMatches[0].appearances, [{ ...aliasAudio, conceptId: ride.conceptId }]);
  assert.deepEqual(byAlias.themeMatches, []);
  assert.deepEqual(await client.findAtoms({ conceptIds: [aliasRide.conceptId], seriesIds: ["reader"], minClarity: 0.8 }),
    [{ atom: readerAudio, appearances: [{ ...aliasAudio, conceptId: ride.conceptId }] }]);
});

test("materializes distinct work counts and projects series aliases through the shelf", async t => {
  const graph = { ...reader, conceptAliases: [{ aliasKey: "old", canonicalKey: aliasRide.conceptId }] };
  const pkg = assembleKnowledgeGraphPackage({ taxonomies, seriesGraphs: [trail, graph], shelfBridge: bridge });
  const client = memoryClient(t, pkg);
  assert.deepEqual(await client.getConceptStats(), pkg.conceptStats);
  assert.deepEqual(await client.getConceptStats(["old", sayingRide]), [{
    conceptId: ride.conceptId, corpusWorkDf: 4, focusWorkDf: 2, seriesCount: 2,
    perSeriesWorkCount: { reader: 2, trail: 2 }, contextCount: 5, corpusIdf: 1.5878, focusIdf: 2.0986,
  }]);
  assert.deepEqual(await client.getConceptStats([]), []);
  assert.deepEqual((await client.getCrossSeriesMatches({ workId: lesson.workId, themeTier: "primary" })).themeMatches, []);
  assert.deepEqual(await client.findAtoms({ themeIds: [sports], themeTier: "primary", seriesIds: ["trail"] }), []);
});

test("single series supports lemma links, primary themes and same-appearance filters", async t => {
  const sight = { ...balance, subtype: "sight_word", conceptId: "sight:balance", lemma: " Balance " };
  const audio = { ...lesson, listeningSkillId: "weak_forms" };
  const pkg = singlePackage({
    ...trail, concepts: [...trail.concepts, sight],
    appearances: [...trail.appearances, appearance(sight, lateRead, "incidental", 0.5)], atoms: [audio, quiz, lateRead],
    works: trail.works.map(w => w.workId === lesson.workId ? { ...w, primaryThemeId: sports } : w),
    conceptAliases: [{ aliasKey: "legacy", canonicalKey: balance.conceptId }],
  });
  const client = memoryClient(t, pkg);
  const links = [{ lemma: "balance", sightWordConceptId: sight.conceptId, lexemeConceptId: balance.conceptId }];
  assert.deepEqual(await client.getCrossSubtypeLemmaLinks({ conceptIds: ["legacy"] }), links);
  assert.deepEqual(await client.getCrossSubtypeLemmaLinks({ conceptIds: [sight.conceptId], lemmas: ["BALANCE"] }), links);
  assert.deepEqual(await client.getCrossSubtypeLemmaLinks({ lemmas: ["other"] }), []);
  assert.equal((await client.getConceptStats([ride.conceptId]))[0].focusWorkDf, 1);
  const query = { themeIds: [sports], themeTier: "primary" as const, listeningSkillIds: ["weak_forms"],
    taxonomyGroupIds: ["verbs"], taxonomyRuleIds: ["action_verb_collocations"] };
  assert.deepEqual(await client.findAtoms(query), [{ atom: audio, appearances: [rideLesson] }]);
  assert.deepEqual(await client.findAtoms({ ...query, conceptIds: [balance.conceptId] }), []);
});

test("direct SQLite writes compute omitted concept stats and lemma links", async t => {
  const sight = { ...balance, subtype: "sight_word", conceptId: "sight:balance" };
  const { conceptStats, crossSubtypeLemmaLinks, ...pkg } = singlePackage({
    ...trail, concepts: [...trail.concepts, sight],
    appearances: [...trail.appearances, appearance(sight, lateRead, "incidental", 0.5)],
  });
  const client = memoryClient(t, pkg);
  assert.deepEqual(await client.getConceptStats(), conceptStats);
  assert.deepEqual(await client.getCrossSubtypeLemmaLinks({}), crossSubtypeLemmaLinks);
});

test("FTS matches all tokens and tracks chunk edits, deletion and portable locators", async t => {
  const chunk = { atomId: lesson.atomId, workId: lesson.workId, seriesId: "trail", chunkId: "cue",
    text: "Ride a bike", startMs: 0, endMs: 1200, locator: "cue:1", isIntro: false };
  const pkg = singlePackage({ ...trail, textChunks: [chunk, { ...chunk, chunkId: "intro", isIntro: true }] });
  const file = join(testDirectory(t), "fts.sqlite");
  writeKnowledgeGraphSqlite(file, pkg);
  assert.deepEqual(exportKnowledgeGraphPackage(file).textChunks, pkg.textChunks);
  const db = writeKnowledgeGraphSqlite(":memory:", pkg);
  const client = new SqliteKnowledgeGraphClient(db);
  t.after(() => client.close());
  assert.deepEqual(await client.searchAtomText({ text: "!?." }), []);
  assert.deepEqual(await client.searchAtomText({ text: "   " }), []);
  const hits = await client.searchAtomText({ text: "ride bike", workIds: [lesson.workId], seriesIds: ["trail"] });
  assert.equal(hits.length, 1);
  const { rank, ...result } = hits[0];
  assert.equal(typeof rank, "number");
  assert.deepEqual(result, chunk);
  assert.equal((await client.searchAtomText({ text: "ride", excludeIntro: false })).length, 2);
  assert.equal((await client.searchAtomText({ text: "ride", excludeIntro: false, limit: 1 })).length, 1);
  assert.deepEqual(await client.searchAtomText({ text: "ride", seriesIds: ["reader"] }), []);
  assert.deepEqual(await client.searchAtomText({ text: 'ride" OR "bike' }), []);
  db.exec("UPDATE atom_text_chunks SET text = 'Pedal' WHERE chunk_id = 'cue'");
  assert.deepEqual(await client.searchAtomText({ text: "ride" }), []);
  assert.equal((await client.searchAtomText({ text: "pedal" })).length, 1);
  db.exec("DELETE FROM atom_text_chunks");
  assert.deepEqual(await client.searchAtomText({ text: "pedal" }), []);
});

test("extends cycles are checked independently before and after alias projection", () => {
  const forward = { ...prerequisite, type: "extends" as const };
  assert.throws(() => singlePackage({ ...trail, edges: [forward, { ...reversePrerequisite,
    type: "extends", toId: ride.conceptId }] }), /extends cycle/);
  assert.throws(() => singlePackage({ ...trail, edges: [forward],
    conceptAliases: [{ aliasKey: balance.conceptId, canonicalKey: ride.conceptId }] }), /extends cycle/);
  assert.doesNotThrow(() => singlePackage({ ...trail, edges: [forward, { ...reversePrerequisite, toId: ride.conceptId }] }));
});

test("requires cycles are reported in both the series and the assembled topology", () => {
  assert.throws(() => singlePackage({
    ...trail,
    edges: [...trail.edges, { type: "requires", fromId: balance.conceptId, toId: ride.conceptId }],
  }), { message: `requires cycle: ${ride.conceptId} -> ${balance.conceptId} -> ${ride.conceptId}` });
  assert.throws(() => assembleKnowledgeGraphPackage({
    taxonomies,
    seriesGraphs: [trail, reader],
    shelfBridge: { ...bridge, unifiedConceptEdges: [], cycleReviewQueue: [] },
    generatedAt,
  }), /requires cycle.*en:lexeme:balance.*en:chunk:ride-a-bike.*en:lexeme:balance/);
  assert.throws(() => assertAcyclicRequires([{ type: "requires", fromId: "self", toId: "self" }]),
    /requires cycle: self -> self/);
  assert.doesNotThrow(() => assertAcyclicRequires(Array.from({ length: 12_000 }, (_, i) => ({
    type: "requires", fromId: `c${i}`, toId: `c${i + 1}`,
  }))));
});

test("conflicted and unready media atoms have independent opt-in flags", async t => {
  const qualityAtoms: LearningAtom[] = [
    { ...lesson, order: 3, atomId: "conflict", conflictFlag: true },
    { ...lesson, order: 4, atomId: "unverified", mediaStatus: "unverified" },
    { ...lesson, order: 5, atomId: "missing", mediaStatus: "missing" },
    { ...lesson, order: 6, atomId: "both", conflictFlag: true, mediaStatus: "unverified" },
  ];
  const client = memoryClient(t, singlePackage({
    ...trail, atoms: [lesson, quiz, ...qualityAtoms], appearances: [rideLesson, balanceLesson, rideQuiz],
  }));
  const ids = async (query: Parameters<typeof client.findAtoms>[0]) =>
    (await client.findAtoms(query)).map(item => item.atom.atomId);
  const ready = [lesson.atomId, quiz.atomId];
  assert.deepEqual(await ids({}), ready);
  assert.deepEqual(await ids({ includeConflicts: true }), [...ready, "conflict"]);
  assert.deepEqual(await ids({ includeUnreadyMedia: true }), [...ready, "unverified", "missing"]);
  assert.deepEqual(await ids({ includeConflicts: true, includeUnreadyMedia: true }),
    [...ready, "conflict", "unverified", "missing", "both"]);
});

test("portable package export and import preserve the contract and query results", async t => {
  const directory = testDirectory(t);
  const original = join(directory, "knowledge-graph.sqlite");
  const imported = join(directory, "imported.sqlite");
  const pkg = multiPackage();
  writeKnowledgeGraphSqlite(original, pkg);
  const exported = exportKnowledgeGraphPackage(original);
  assert.deepEqual(validateContract("knowledgeGraphPackage", exported), { ok: true, errors: [] });
  assert.deepEqual(exported, JSON.parse(JSON.stringify(pkg)));
  importKnowledgeGraphPackage(exported, imported);
  assert.deepEqual(exportKnowledgeGraphPackage(imported), exported);

  const before = SqliteKnowledgeGraphClient.open(original);
  const after = SqliteKnowledgeGraphClient.open(imported);
  t.after(() => { before.close(); after.close(); });
  const query = (client: SqliteKnowledgeGraphClient) => Promise.all([
    client.listSeries(),
    client.getProgression({ seriesId: "trail", limit: 2 }),
    client.getWorkDetail("trail-2"),
    client.getConceptNeighborhood(aliasRide.conceptId),
    client.getCrossSeriesMatches({ workId: "trail-2" }),
    client.findAtoms({ conceptIds: [sayingRide], minClarity: 0.8 }),
    client.searchConcepts({ text: "cycling" }),
    client.getTaxonomies(),
    client.listResourceAssets(),
  ]);
  assert.deepEqual(await query(after), await query(before));
  assert.deepEqual(readdirSync(directory).sort(), ["imported.sqlite", "knowledge-graph.sqlite"]);
});

test("file clients enforce read-only mode and the graph has both edge indexes", t => {
  const dbPath = join(testDirectory(t), "knowledge-graph.sqlite");
  writeKnowledgeGraphSqlite(dbPath, singlePackage());
  const client = SqliteKnowledgeGraphClient.open(dbPath);
  t.after(() => client.close());
  const { db } = client as unknown as { db: DatabaseSync };
  assert.equal(db.prepare("PRAGMA busy_timeout").get()?.timeout, 5_000);
  for (const [index, columns] of [
    ["idx_graph_edges_forward", ["from_id", "edge_type", "to_id"]],
    ["idx_graph_edges_reverse", ["to_id", "edge_type", "from_id"]],
  ] as const) {
    assert.deepEqual(db.prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno").all(index)
      .map(row => row.name), columns);
  }
  assert.throws(() => db.exec("DELETE FROM graph_meta"), /readonly database/i);
});

test("invalid imports and failed SQLite transactions preserve the published file", t => {
  const directory = testDirectory(t);
  const path = join(directory, "knowledge-graph.sqlite");
  const pkg = singlePackage();
  writeKnowledgeGraphSqlite(path, pkg);
  assert.throws(() => importKnowledgeGraphPackage({ ...pkg, generatedAt: "invalid" }, path),
    /Invalid knowledgeGraphPackage.*generatedAt/);

  const duplicateWork = { ...pkg, works: [...pkg.works, pkg.works[0]] };
  assert.throws(() => writeKnowledgeGraphSqlite(path, duplicateWork), /UNIQUE constraint failed: works.work_id/);
  assert.deepEqual(exportKnowledgeGraphPackage(path), JSON.parse(JSON.stringify(pkg)));
  assert.deepEqual(readdirSync(directory), ["knowledge-graph.sqlite"]);

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  assert.throws(() => writeKnowledgeGraphSqlite(db, duplicateWork), /UNIQUE constraint failed/);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema").all(), []);
  writeKnowledgeGraphSqlite(db, pkg);
  assert.equal(db.prepare("SELECT count(*) AS count FROM works").get()?.count, pkg.works.length);
});

test("teacher filters distinguish lesson instructions from student targets", () => {
  for (const name of ["教案", "Lesson Plan", "lesson_plan", "指引单", "teacher_book", "Teacher’s Book", "teachers book", "PU 1 TB"]) {
    assert.ok(isTeacherOnlyAsset({ localRelPath: `books/${name}.pdf` }), name);
  }
  assert.ok(!isTeacherOnlyAsset({ localRelPath: "guide.docx" }));
  for (const prototype of ["phoneme_blending", "phoneme_segmentation", "blend_and_segment_phonemes", "alphabetical_order",
    "meaning_of_chinese_characters", "reading_strategy", "comprehension_skill", "Have students reread the story."]) {
    assert.ok(isTeacherMetaConcept({ prototype }), prototype);
  }
  for (const prototype of ["short_vowel_a", "can_permission", "please help me", "teacher"]) {
    assert.ok(!isTeacherMetaConcept({ prototype }));
  }
});

test("assembly sanitizes guide evidence and legacy client queries hide teacher material", async t => {
  const guideAsset = { ...readerPdf, assetId: "guide", localRelPath: "PU1/指引单.pdf" };
  const plan = { ...readerPdf, assetId: "plan", localRelPath: "RAZ/lesson_plan.pdf" };
  const anchor = { assetId: "guide", pdfPage: 17, quote: "look at me", originalItemNo: "A" };
  const guide = { ...readerRead, atomId: "guide", atomType: "guide", sourceAnchor: anchor, order: 0 };
  const book = { ...readerRead, atomType: "reader_text" };
  const meta = { ...pedal, prototype: "phoneme_blending" };
  const graph: SeriesGraph = {
    ...reader, resourceAssets: [readerPdf, guideAsset, plan], atoms: [guide, book],
    concepts: [{ ...ride, displayText: "look at me：看着我。例句：无。" },
      { ...balance, displayText: "their new school｜他们的新学校；例：...来源：单元指引词汇。" }, meta, lantern],
    appearances: [appearance(ride, guide, "systematic_teach", 1), appearance(meta, guide, "systematic_teach", 1),
      { ...appearance(balance, book, "systematic_teach", 1), sourceAnchor: { assetId: "plan" } }],
    traps: [{ ...trap, conceptIds: [ride.conceptId, meta.conceptId], evidenceAnchors: [anchor] },
      { ...trap, trapId: "removed", conceptIds: [meta.conceptId] }],
    textChunks: [{ atomId: guide.atomId, workId: guide.workId, seriesId: "reader", chunkId: "g", locator: "page 17", text: "Guide" }],
    edges: [incoming, prerequisite], conceptAliases: [{ aliasKey: "old", canonicalKey: meta.conceptId }],
  };
  const original = structuredClone(graph);
  const clean = singlePackage(graph);
  assert.deepEqual(graph, original);
  assert.deepEqual(sanitizeKnowledgeGraphPackage(clean), clean);
  assert.deepEqual(clean.resourceAssets, [readerPdf]);
  assert.deepEqual(clean.atoms, [book]);
  assert.deepEqual(clean.concepts.map(c => c.displayText), ["look at me", "their new school"]);
  assert.deepEqual(clean.appearances.map(a => a.atomId), [book.atomId, book.atomId]);
  assert.deepEqual(clean.appearances[0].sourceAnchor, { ...book.sourceAnchor, quote: anchor.quote, originalItemNo: "A" });
  assert.deepEqual(clean.appearances[1].sourceAnchor, book.sourceAnchor);
  assert.deepEqual(clean.traps, [{ ...trap, conceptIds: [ride.conceptId], evidenceAnchors: [clean.appearances[0].sourceAnchor] }]);
  assert.deepEqual(clean.edges, [{ ...prerequisite, sourceSeriesIds: ["reader"] }]);
  assert.deepEqual(clean.conceptAliases, []);
  assert.deepEqual(clean.textChunks, []);
  assert.deepEqual(clean.conceptStats?.map(s => s.contextCount), [1, 1]);
  const file = join(testDirectory(t), "clean.sqlite");
  writeKnowledgeGraphSqlite(file, clean);
  assert.deepEqual(exportKnowledgeGraphPackage(file), clean);

  const legacy = memoryClient(t, { ...clean, resourceAssets: graph.resourceAssets, atoms: graph.atoms,
    appearances: [graph.appearances[0], graph.appearances[2]] });
  assert.deepEqual(await legacy.listResourceAssets(), [readerPdf]);
  assert.equal(await legacy.getResourceAsset("plan"), null);
  const snapshot = legacy.readCatalogSnapshot();
  assert.deepEqual(snapshot.assets, [readerPdf]);
  assert.deepEqual(snapshot.atoms, [book]);
  assert.deepEqual(snapshot.appearances, []);
  const detail = await legacy.getWorkDetail(book.workId);
  assert.deepEqual(detail?.atoms, [book]);
  assert.deepEqual(detail?.appearances, []);
  assert.deepEqual(await legacy.findAtoms({ limit: 1 }), [{ atom: book, appearances: [] }]);
});

test("physical worksheets retain page, section, lesson and concept mappings across 128 fragments", async t => {
  const assets = ["L1 词汇1.pdf", "L1-2 听写.pdf", "teacher book.pdf"].map((name, i) => ({
    ...readerPdf, assetId: "sheet:" + i, localRelPath: "unit/" + name,
  }));
  const lessons = ["lecture_segment", "workbook_walkthrough"].map((atomType, i) => ({
    ...lesson, atomType, atomId: "lesson:" + i, title: i ? "L1-2" : "L1",
  }));
  const doc = { ...quiz, atomId: "feedback", atomType: "feedback", title: "L1 课后反馈.pdf",
    sourceAnchor: { assetId: assets[0].assetId } };
  const fragments = Array.from({ length: 128 }, (_, i): LearningAtom => ({
    ...quiz, order: i + 3, atomId: `trail-2:w:sheet:${Math.floor(i / 64)}:${1 + Math.floor(i % 64 / 8)}:${i % 8 + 1}`,
    atomType: "paper_or_oral_item", skillDimensionIds: ["decoding_reading"], prompt: "Read",
    sourceAnchor: { assetId: assets[Math.floor(i / 64)].assetId, pdfPage: 1 + Math.floor(i % 64 / 32),
      printedPage: "iv", originalItemNo: String(i % 8 + 1) },
  }));
  const atoms = [...lessons, doc, ...fragments,
    { ...doc, atomId: "teacher", sourceAnchor: { assetId: assets[2].assetId } },
    { ...doc, atomId: "guide", atomType: "guide", sourceAnchor: audioAnchor }];
  const appearances = fragments.map((atom, i) => appearance(i < 64 ? ride : pedal, atom, "deliberate_practice", 1));
  const bundles = aggregateWorksheets({ works: trail.works, atoms, appearances, assets: [...assets, trailAudio] });
  assert.deepEqual(bundles.map(b => [b.worksheetId, b.lessonLabel, b.lessonAtomId, b.itemCount, b.worksheetKind]), [
    ["trail-2:sheet:0", "L1", "lesson:0", 64, "homework_feedback"],
    ["trail-2:sheet:1", "L1-2", "lesson:1", 64, "dictation"],
  ]);
  assert.deepEqual(bundles[0].items[33], {
    atomId: fragments[33].atomId, itemKey: "p2#5.2", sectionNo: "5", itemNo: "2", pdfPage: 2,
    printedPage: "iv", prompt: "Read", conceptIds: [ride.conceptId], skillDimensionIds: ["decoding_reading"],
  });
  assert.deepEqual(bundles[1].conceptIds, [pedal.conceptId]);
  assert.equal(bundles[0].title, "L1 课后反馈");
  assert.equal(bundles[0].thumbnailRelPath, undefined);
  assert.deepEqual(validateContract("worksheetBundle", bundles[0]), { ok: true, errors: [] });

  const client = memoryClient(t, singlePackage({ ...trail, resourceAssets: [...trail.resourceAssets, ...assets],
    atoms: [...trail.atoms, ...atoms], appearances: [...trail.appearances, ...appearances] }));
  assert.deepEqual(await client.listWorksheets({ seriesId: "trail", worksheetKind: "dictation" }), [bundles[1]]);
  assert.deepEqual(await client.getWorksheet(bundles[0].worksheetId), bundles[0]);
  assert.equal(await client.getWorksheet("trail-2:missing"), null);
  assert.deepEqual(await client.listWorksheets({ workId: "trail-4" }), []);
});
