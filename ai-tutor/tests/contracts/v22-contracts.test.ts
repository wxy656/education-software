import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_SUBJECT_PROFILES, getSubjectProfile, validateContract, type ContractName,
} from "@education-software/contracts";

const now = "2026-12-15T12:00:00Z";
function valid(name: ContractName, value: unknown) {
  const result = validateContract(name, value);
  assert.ok(result.ok, result.errors.join("\n"));
}

test("subject presets provide ordered tracks, four skills, tags and source defaults", () => {
  for (const [id, profile] of Object.entries(DEFAULT_SUBJECT_PROFILES)) {
    valid("subjectProfile", profile);
    assert.equal(getSubjectProfile(id)?.subjectId, id);
    assert.deepEqual(profile.tracks.map(t => t.order), profile.tracks.map((_, i) => i));
    assert.equal(profile.skillDimensions.length, 4);
    assert.ok(profile.offlineCheckinTags.length);
  }
  assert.equal(getSubjectProfile("english")?.tracks.length, 5);
  assert.equal(getSubjectProfile("math")?.stagePluginId, "primary_math_board");
  assert.equal(getSubjectProfile("classical_poetry")?.tracks.length, 2);
  assert.equal(getSubjectProfile("unknown"), undefined);
});

test("single-layer playlists and typed advisor operations reject mismatched payloads", () => {
  const item = { workId: "w", order: 1, status: "external_completed", addedAt: now };
  const preferences = { autoPlayAudio: true, showChineseGloss: false, videoPlaybackMode: "episode_intensive" };
  const playlist = {
    learnerId: "l", subjectId: "english", seriesId: "raz", items: [item], cursorWorkId: "w",
    nextPriority: { setAt: now, expiresAfterSingleSession: true }, preferences, version: 1, updatedAt: now,
  };
  for (const status of ["active", "available", "paused"]) valid("materialPlaylist", { ...playlist, status });
  assert.equal(validateContract("materialPlaylist", { ...playlist, status: "active", sessionEnd: "w" }).ok, false);
  valid("playlistExtensionSuggestion", { seriesId: "raz", suggestedWorkIds: ["w"], count: 1, reason: "next" });
  valid("playlistDiffPreview", {
    seriesId: "raz", baseVersion: 1, reason: "resume", operations: [
      { op: "add", item }, { op: "reorder", workId: "w", order: 2 }, { op: "remove", workId: "w" },
      { op: "status", status: "active" }, { op: "priority", nextPriority: null }, { op: "preference", preferences },
    ],
  });
  assert.equal(validateContract("playlistChangeOp", { op: "remove", item }).ok, false);
});

test("evidence sources, lookup levels and worksheet grades remain distinct", () => {
  const fields = { sense: "animal", materialCategory: "math_curriculum", errorKind: "concept_or_modeling" };
  for (const evidenceSource of ["self_rating", "unprompted_recall", "human_verified", "validated_quiz",
    "assisted_correct", "tutor_followup", "parent_offline_graded"]) {
    valid("evidenceReport", {
      ...fields, evidenceSource, kind: "practice_attempt", bankId: "b", questionId: "q", attemptId: "a",
      isCorrect: false, submittedAt: now, skillDimension: "modeling", conceptIds: ["c"],
    });
  }
  valid("teachingObservation", {
    ...fields, learnerId: "l", observationId: "o", unitKey: "u", channel: "paper_homework",
    polarity: "confirmed_gap", evidenceSource: "parent_offline_graded", note: "gap", createdAt: now,
  });
  for (const signalLevel of ["quick_lookup", "lookup_weak_signal", "explicit_stuck"]) {
    valid("wordLookupEvent", { lookupId: "i", learnerId: "l", workId: "w", surfaceText: "bat", signalLevel, createdAt: now });
  }
  for (const status of ["completed_ungraded", "graded_with_errors", "human_graded_all_correct"]) {
    valid("worksheetGradingRecord", {
      gradingId: "g", worksheetId: "s", workId: "w", learnerId: "l", status, gradedAt: now, updatedAt: now,
    });
  }
  assert.equal(validateContract("reviewEvidenceSource", "quick_lookup").ok, false);
  assert.equal(validateContract("worksheetGradingStatus", "skipped").ok, false);
});
