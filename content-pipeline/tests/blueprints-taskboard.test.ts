import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { validateContract, type RawInventory, type SeriesPlan, type SeriesTaskBoard } from "@education-software/contracts";
import {
  buildSeriesTaskBoard, discoverSeriesPlans, getBlueprint, listBlueprints, readSeriesPlan, registerBlueprint,
  seriesPlanPath, writeSeriesPlan,
} from "../src/index.js";

function plan(genre: SeriesPlan["genre"], ...slots: string[]): SeriesPlan {
  return {
    schemaVersion: "1.0.0", seriesId: "series:demo", seriesKey: "demo", subjectId: "english", title: "Demo",
    genre, collections: ["books"], sourceRoots: ["raw"], reviewFlags: [],
    materialSlots: Object.fromEntries(slots.map(slot => [slot, { status: "present", assetIds: [slot] }])),
    works: [{ workId: "one", title: "One", order: 1, assets: [{ role: "book", assetIds: slots, pageRange: [1, 4] }] }],
  };
}

function task(board: SeriesTaskBoard, id: string) {
  return board.tasks.find(t => t.taskId === id)!;
}

const inventory: RawInventory = {
  schemaVersion: "1.0.0", mediaRoot: "/media", scannedAt: "2026-12-18", sourceRoots: ["raw"],
  assets: [{ assetId: "reader_pdf", localRelPath: "book.pdf", sizeBytes: 100, mediaKind: "pdf", pdfTextLayer: "scanned" }],
};

test("英语四体裁按最长依赖路径分层，同层必选优先并保持声明顺序", () => {
  const blueprints = listBlueprints("english");
  assert.equal(blueprints.length, 4);
  for (const blueprint of blueprints) {
    const board = buildSeriesTaskBoard(plan(blueprint.genre));
    assert.equal(task(board, "publish_incremental").layer, blueprint.genre === "graded_reader" ? 6 : 5);
    if (blueprint.genre === "structured_textbook")
      assert.deepEqual(task(board, "digitize_assessments").dependsOn, ["step2_series_graph"]);
    for (const item of board.tasks) {
      assert.equal(item.layer, 1 + Math.max(-1, ...item.dependsOn.map(id => task(board, id).layer)));
    }
    const expected = blueprint.tasks.slice().sort((a, b) =>
      task(board, a.taskId).layer - task(board, b.taskId).layer || Number(b.required) - Number(a.required));
    assert.deepEqual(board.tasks.map(t => t.taskId), expected.map(t => t.taskId));
  }
  const base = getBlueprint("english", "chapter_book");
  registerBlueprint({ ...base, subjectId: "cycle", tasks: [
    { ...base.tasks[0], dependsOn: ["step0_materialize"] }, ...base.tasks.slice(1),
  ] });
  assert.throws(() => buildSeriesTaskBoard({ ...plan(base.genre), subjectId: "cycle" }), /cycle/);
});

test("扫描读本只对绑定的 PDF 做 OCR，教案、Quiz 与朗读缺失需显式确认", () => {
  assert.equal(validateContract("rawInventory", inventory).ok, true);
  const input = plan("graded_reader", "reader_pdf");
  const board = buildSeriesTaskBoard(input, { inventory });
  assert.deepEqual(task(board, "extract_reader_pages").plannedSteps.map(s => s.capabilityId), ["pdf_page_render", "ocr_page_text"]);
  for (const [id, slot, label] of [
    ["extract_lesson_plans", "lesson_plans", "核心词"], ["extract_reader_quizzes", "reader_quizzes", "5 题"],
    ["align_reader_audio", "reader_audio", "豆包 TTS"],
  ]) {
    const item = task(board, id);
    assert.equal(item.status, "fallback_available");
    assert.equal(item.missingMaterials[0].slot, slot);
    assert.equal(item.fallbackOption?.decision, "pending");
    assert.ok(item.fallbackOption?.label.includes(label));
  }
  assert.deepEqual(task(board, "extract_reader_quizzes").plannedSteps, []);
  input.fallbackSelections = { extract_lesson_plans: "accept", extract_reader_quizzes: "accept", align_reader_audio: "accept" };
  const accepted = buildSeriesTaskBoard(input, { inventory });
  assert.equal(task(accepted, "extract_lesson_plans").status, "ready");
  const quiz = task(accepted, "extract_reader_quizzes");
  assert.equal(quiz.status, "ready");
  assert.equal(quiz.fallbackOption?.decision, "accepted");
  assert.equal(quiz.plannedSteps[0].capabilityId, "generate_reader_quiz");
  assert.equal(task(accepted, "align_reader_audio").status, "blocked_by_dep");
  assert.deepEqual(task(accepted, "align_reader_audio").plannedSteps.map(s => s.capabilityId),
    ["extract_readers", "audio_tts_synthesize", "audio_align_known_text"]);
  input.fallbackSelections = { extract_lesson_plans: "skip", extract_reader_quizzes: "skip", align_reader_audio: "skip" };
  assert.equal(task(buildSeriesTaskBoard(input), "enrich_reader_pack").status, "blocked_by_dep");
  const skipped = buildSeriesTaskBoard(input, { runStates: {
    confirm_structure: { status: "completed" }, extract_reader_pages: { status: "completed" },
  } });
  assert.equal(task(skipped, "extract_reader_quizzes").status, "skipped");
  assert.equal(task(skipped, "step0_materialize").status, "ready");
  assert.equal(task(skipped, "enrich_reader_pack").status, "ready");
});

test("教材缺 Home Booklet 与视频时可跳过缺件，缺学生书则阻断", () => {
  const input = plan("structured_textbook", "student_book", "activity_book", "guides", "assessments", "answer_keys", "listening_audio");
  const board = buildSeriesTaskBoard(input);
  const core = task(board, "extract_core_books");
  assert.equal(core.status, "fallback_available");
  assert.equal(core.missingMaterials[0].label, "Home Booklet");
  assert.equal(task(board, "prepare_videos").status, "fallback_available");
  input.fallbackSelections = { extract_core_books: "accept", prepare_videos: "skip" };
  assert.equal(task(buildSeriesTaskBoard(input), "extract_core_books").status, "ready");
  const next = buildSeriesTaskBoard(input, { runStates: {
    confirm_structure: { status: "completed" }, extract_core_books: { status: "completed" },
    extract_guides: { status: "completed" }, extract_assessments: { status: "completed" },
  } });
  assert.equal(task(next, "prepare_videos").status, "skipped");
  assert.equal(task(next, "step0_materialize").status, "ready");
  delete input.materialSlots.student_book;
  assert.equal(task(buildSeriesTaskBoard(input), "extract_core_books").status, "missing_required");
});

test("章节书按文字层提取后切章，整本音频无需合成", () => {
  const input = plan("chapter_book", "chapter_pdf", "chapter_audio");
  const board = buildSeriesTaskBoard(input, { inventory: { ...inventory, assets: [
    ...inventory.assets, { ...inventory.assets[0], assetId: "chapter_pdf", pdfTextLayer: "text" },
  ] } });
  assert.deepEqual(task(board, "extract_chapters").plannedSteps.map(s => s.capabilityId), ["pdf_text_extract", "split_chapters"]);
  assert.deepEqual(task(board, "align_chapter_audio").plannedSteps.map(s => s.capabilityId),
    ["extract_readers", "audio_align_known_text"]);
});

test("逐集区分内嵌、外挂与缺字幕，只转码不兼容视频", () => {
  const input = plan("authentic_video", "videos");
  input.materialSlots.videos.assetIds = ["a", "b", "c"];
  const media: RawInventory = { ...inventory, assets: ["a", "b", "c"].map(id => ({
    assetId: id, localRelPath: id + ".mp4", mediaKind: "video", sizeBytes: 10,
    videoCompatible: id !== "b", hasEmbeddedSubtitles: id === "a", siblingSubtitleRelPath: id === "b" ? "b.srt" : undefined,
  })) };
  const board = buildSeriesTaskBoard(input, { inventory: media });
  assert.equal(task(board, "prepare_videos").plannedSteps[0].scopeCount, 1);
  assert.equal(task(board, "prepare_subtitles").status, "fallback_available");
  input.fallbackSelections = { prepare_subtitles: "accept" };
  const accepted = buildSeriesTaskBoard(input, { inventory: media });
  assert.deepEqual(task(accepted, "prepare_subtitles").plannedSteps.map(s => [s.capabilityId, s.scopeCount]),
    [["extract_embedded_subtitles", 1], ["srt_clean", 2], ["audio_asr_transcribe", 1]]);
});

test("存量适配默认完成 L0，保留运行记录，审核阻断优先", () => {
  const input = plan("authentic_video");
  input.legacyAdapter = { kind: "peppa_prepared", preparedRelDir: "s1", requiredFiles: [], season: 1 };
  const board = buildSeriesTaskBoard(input);
  assert.ok(board.tasks.filter(t => !t.layer).every(t => t.status === "completed"));
  assert.equal(task(board, "step0_materialize").status, "ready");
  const failed = buildSeriesTaskBoard(input, { runStates: { prepare_videos: { status: "failed", lastRun: { jobId: "j" } } } });
  assert.equal(task(failed, "prepare_videos").lastRun?.jobId, "j");
  assert.equal(task(failed, "step0_materialize").status, "blocked_by_dep");
  const runStates = Object.fromEntries(board.tasks.filter(t => t.layer < 5).map(t => [t.taskId, { status: "completed" as const }]));
  assert.equal(buildSeriesTaskBoard(input, { runStates }).publishReady, true);
  input.reviewFlags.push({ severity: "block", message: "请先拆分系列" });
  const blocked = buildSeriesTaskBoard(input, { runStates });
  assert.equal(task(blocked, "confirm_structure").status, "missing_required");
  assert.equal(task(blocked, "step0_materialize").status, "blocked_by_dep");
  assert.equal(blocked.blockingReason, "请先拆分系列");
  assert.equal(blocked.publishReady, false);
});

test("计划原子替换、稳定发现，拒绝写入或读取契约外数据", t => {
  const root = mkdtempSync(join(tmpdir(), "plans-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(discoverSeriesPlans(root), []);
  const input = plan("chapter_book", "chapter_pdf");
  const path = seriesPlanPath(root, "demo");
  assert.equal(path, join(root, "series", "demo", "series-plan.json"));
  writeSeriesPlan(root, input);
  writeSeriesPlan(root, { ...input, seriesKey: "abc" });
  input.title = "Updated";
  writeSeriesPlan(root, input);
  mkdirSync(join(root, "series", "empty"));
  assert.deepEqual(discoverSeriesPlans(root).map(p => p.seriesKey), ["abc", "demo"]);
  assert.throws(() => writeSeriesPlan(root, { ...input, collections: [] }), /collections/);
  assert.deepEqual(readSeriesPlan(root, "demo"), input);
  writeFileSync(path, JSON.stringify({ ...input, unexpected: true }));
  assert.throws(() => discoverSeriesPlans(root), /additional properties/);
});
