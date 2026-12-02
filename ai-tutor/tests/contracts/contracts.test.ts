import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import {
  ContractSchemas,
  createEntityId,
  isEntityId,
  validateContract,
} from "@education-software/contracts";

import { validateSessionExampleBundle } from "./session-example.js";

const examplePaths = [
  "contracts/examples/primary-math.session.json",
  "contracts/examples/adult-english.session.json",
];

async function loadJson(filePath: string): Promise<unknown> {
  return JSON.parse(await readFile(path.resolve(filePath), "utf8"));
}

test("both domain examples describe a valid, evidence-backed Session", async () => {
  for (const examplePath of examplePaths) {
    const result = validateSessionExampleBundle(await loadJson(examplePath));
    assert.equal(result.ok, true, `${examplePath}:\n${result.errors.join("\n")}`);
  }
});

test("external contract objects accept extra fields at nested levels", async () => {
  const bundle = await loadJson(examplePaths[0]!) as { coursePackage: Record<string, unknown> & { course: object } };
  const { coursePackage } = bundle;
  assert.equal(validateContract("coursePackage", {
    ...coursePackage,
    futureMetadata: {},
    course: { ...coursePackage.course, externalLabel: "added by a newer writer" },
  }).ok, true);
});

test("stable entity IDs include a type prefix and a UUID", () => {
  const courseId = createEntityId("course");
  assert.equal(isEntityId(courseId, "course"), true);
  assert.equal(isEntityId(courseId, "lesson"), false);
  assert.equal(isEntityId("course_title-derived-id", "course"), false);
});

test("contracts reject unsupported schema versions and absolute media paths", async () => {
  const bundle = (await loadJson(examplePaths[0]!)) as Record<string, any>;
  const unsupportedVersion = structuredClone(bundle.coursePackage);
  unsupportedVersion.schemaVersion = "2.0.0";
  assert.equal(validateContract("coursePackage", unsupportedVersion).ok, false);

  const absolutePath = structuredClone(bundle.coursePackage);
  absolutePath.materials[0].mediaRef = "/private/course/video.mp4";
  assert.equal(validateContract("coursePackage", absolutePath).ok, false);
});

test("a Learner Model transition cannot use missing or candidate evidence", async () => {
  const missingEvent = (await loadJson(examplePaths[0]!)) as Record<string, any>;
  missingEvent.learningEvidence[0].eventIds = [
    "event_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  ];
  const missingEventResult = validateSessionExampleBundle(missingEvent);
  assert.equal(missingEventResult.ok, false);
  assert.match(missingEventResult.errors.join("\n"), /missing event/);

  const candidateEvidence = (await loadJson(examplePaths[0]!)) as Record<
    string,
    any
  >;
  candidateEvidence.learningEvidence[0].status = "candidate";
  delete candidateEvidence.learningEvidence[0].resolution;
  const candidateResult = validateSessionExampleBundle(candidateEvidence);
  assert.equal(candidateResult.ok, false);
  assert.match(candidateResult.errors.join("\n"), /was not accepted/);
});

test("resolved evidence requires deterministic or human application", async () => {
  const bundle = (await loadJson(examplePaths[1]!)) as Record<string, any>;
  delete bundle.learningEvidence[0].resolution;
  const result = validateSessionExampleBundle(bundle);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /requires a deterministic or human resolution/);
});

test("ASR review flags require reasons and cannot remain after confirmation", async () => {
  const valid = (await loadJson(examplePaths[0]!)) as Record<string, any>;
  const segment = valid.asrTranscripts[0].segments[0];
  segment.reviewRequired = true;
  segment.reviewReasons = ["low_confidence"];
  segment.confirmation = { status: "unconfirmed" };
  assert.equal(validateSessionExampleBundle(valid).ok, true);

  const missingReason = structuredClone(valid);
  missingReason.asrTranscripts[0].segments[0].reviewReasons = [];
  const missingReasonResult = validateSessionExampleBundle(missingReason);
  assert.equal(missingReasonResult.ok, false);
  assert.match(missingReasonResult.errors.join("\n"), /at least one review reason/);

  const confirmed = structuredClone(valid);
  confirmed.asrTranscripts[0].segments[0].confirmation = {
    status: "human_confirmed",
    confirmedAt: "2026-01-01T08:05:14Z",
  };
  const confirmedResult = validateSessionExampleBundle(confirmed);
  assert.equal(confirmedResult.ok, false);
  assert.match(confirmedResult.errors.join("\n"), /cannot remain review-required/);
});

test("generic schemas contain no MVP-only Chinese domain constants", () => {
  const schemaText = JSON.stringify(ContractSchemas);
  assert.doesNotMatch(schemaText, /小学|儿童|数学/);
});
