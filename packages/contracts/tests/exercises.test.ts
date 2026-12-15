import assert from "node:assert/strict";
import { test } from "node:test";
import { compileJsonSchema, ReviewEvidenceSourceSchema, validateContract } from "../src/index.js";

const updatedAt = "2026-12-15T10:00:00Z";
const unit = { workId: "u1", seriesId: "pu1", unitId: "u1", title: "Hello" };
const item = { itemId: "q", atomId: "a", itemKey: "1.1", sectionNo: "1", itemNo: "1", order: 1,
  modality: "structured_writing", interactionFormId: "sentence_writing", prompt: "Say hello.", acceptedAnswers: ["Hello!"],
  conceptIds: [], skillDimensionIds: [], sourceAnchor: { assetId: "test" } };

test("lesson and exercise contracts constrain roles, interactive modalities and media paths", () => {
  const lesson = { ...unit, lessonId: "l", order: 0, lessonRole: "main_lecture", sectionGroupId: "p1", primaryAtomId: "v", conceptIds: [] };
  const set = { ...unit, subjectId: "en", unitTitle: "Hello", setId: "s", setKind: "unit_paper", conceptIds: [], skillDimensionIds: [],
    modalityCounts: { structured_writing: 1 }, itemCount: 1, sections: [{ sectionNo: "1", title: "Writing", items: [item] }] };
  assert.ok(validateContract("lessonNode", lesson).ok);
  assert.ok(!validateContract("lessonNode", { ...lesson, lessonRole: "unknown" }).ok);
  assert.ok(validateContract("exerciseItem", item).ok);
  assert.ok(!validateContract("exerciseItem", { ...item, imageRelPath: "../image.webp" }).ok);
  assert.ok(validateContract("exerciseSet", set).ok);
  assert.ok(!validateContract("exerciseSet", { ...set, sections: [] }).ok);
  assert.ok(!validateContract("exerciseSet", { ...set, sections: [{ ...set.sections[0], items: [{ ...item, modality: "print" }] }] }).ok);
});

test("attempt and photo draft contracts validate evidence, confidence and modes", () => {
  const source = compileJsonSchema(ReviewEvidenceSourceSchema);
  assert.ok(source("ai_oral_evaluated") && source("offline_photo_graded"));
  const outcome = { itemId: "q", itemKey: "1.1", source: "ai_oral_evaluated", isCorrect: true, conceptIds: [],
    skillDimension: "speech", submittedAt: updatedAt };
  const attempt = { attemptId: "a", learnerId: "l", setId: "s", setKind: "unit_paper", seriesId: "pu1", workId: "u1",
    status: "completed", modesUsed: ["online", "photo_grade"], itemOutcomes: { "1.1": outcome },
    totalItems: 1, answeredItems: 1, correctItems: 1, updatedAt };
  assert.ok(validateContract("exerciseSetAttempt", attempt).ok);
  assert.ok(!validateContract("exerciseSetAttempt", { ...attempt, modesUsed: ["online", "online"] }).ok);
  assert.ok(!validateContract("exerciseSetAttempt", { ...attempt, accuracy: 2 }).ok);
  const draft = { setId: "s", analyzedAt: updatedAt, photoRefs: ["photo"], items: [{ itemKey: "1.1", status: "wrong" }] };
  assert.ok(validateContract("photoGradeDraft", draft).ok);
  assert.ok(!validateContract("photoGradeDraft", { ...draft, items: [{ ...draft.items[0], confidence: -1 }] }).ok);
});
