import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdtemp } from "node:fs/promises";
import test from "node:test";

import {
  type CoursePackage,
  type LearnerModel,
  type LearningEvent,
  type LearningEvidence,
  type SessionPlan,
  type TutorProfile,
  validateContract,
} from "@education-software/contracts";
import { LocalDataStore } from "../../src/local-data/index.js";
import {
  buildCoursePlanDraft,
  DeterministicSessionPlanner,
} from "../../src/session-planner/index.js";

interface FixtureBundle {
  coursePackage: CoursePackage;
  learnerBefore: LearnerModel;
  learnerAfter: LearnerModel;
  tutorProfile: TutorProfile;
  sessionPlan: SessionPlan;
  learningEvents: LearningEvent[];
  learningEvidence: LearningEvidence[];
}

const SESSION_ID = "session_11111111-1111-4111-8111-111111111108";
const SECOND_SESSION_ID = "session_11111111-1111-4111-8111-111111111120";
const PREREQUISITE_ID = "concept_11111111-1111-4111-8111-111111111121";
const MISCONCEPTION_EVIDENCE_ID =
  "evidence_11111111-1111-4111-8111-111111111122";
const FIXED_TIME = "2026-01-01T08:01:00Z";

async function loadFixture(
  name = "primary-math.session.json",
): Promise<FixtureBundle> {
  return JSON.parse(
    await readFile(path.resolve("contracts/examples", name), "utf8"),
  ) as FixtureBundle;
}

function planner(sessionId = SESSION_ID): DeterministicSessionPlanner {
  return new DeterministicSessionPlanner({
    createSessionId: () => sessionId,
    now: () => FIXED_TIME,
  });
}

function requestFor(
  fixture: FixtureBundle,
  learnerModel = fixture.learnerBefore,
) {
  return {
    coursePackage: fixture.coursePackage,
    lessonId: fixture.coursePackage.lessons[0]!.lessonId,
    learnerModel,
    tutorProfile: fixture.tutorProfile,
    plannerPolicyVersion: "deterministic-v1",
  };
}

function valueOf<T>(result: { ok: true; value: T } | { ok: false }): T {
  assert.equal(result.ok, true);
  return (result as { ok: true; value: T }).value;
}

test("a reusable course draft produces different explainable plans for different learner revisions", async () => {
  const fixture = await loadFixture();
  const draft = valueOf(
    buildCoursePlanDraft(
      fixture.coursePackage,
      fixture.coursePackage.lessons[0]!.lessonId,
    ),
  );
  const serializedDraft = JSON.stringify(draft);
  assert.doesNotMatch(serializedDraft, /learnerId|tutorProfileId/);
  assert.equal(draft.courseId, fixture.coursePackage.course.courseId);
  assert.equal(draft.concepts[0]!.conceptId, fixture.coursePackage.concepts[0]!.conceptId);

  const sessionPlanner = planner();
  const unknownPlan = valueOf(
    await sessionPlanner.createPlan({
      ...requestFor(fixture),
      coursePlanDraft: draft,
    }),
  );
  const masteredPlan = valueOf(
    await sessionPlanner.createPlan({
      ...requestFor(fixture, fixture.learnerAfter),
      coursePlanDraft: draft,
    }),
  );

  assert.equal(validateContract("sessionPlan", unknownPlan).ok, true);
  assert.equal(validateContract("sessionPlan", masteredPlan).ok, true);
  assert.equal(unknownPlan.inputs.learnerRevision, fixture.learnerBefore.revision);
  assert.equal(masteredPlan.inputs.learnerRevision, fixture.learnerAfter.revision);
  assert.equal(unknownPlan.inputs.coursePackageSchemaVersion, "1.0.0");
  assert.equal(unknownPlan.inputs.plannerPolicyVersion, "deterministic-v1");
  assert.equal(unknownPlan.learningObjectives[0]!.priority, "medium");
  assert.equal(masteredPlan.learningObjectives[0]!.priority, "low");
  assert.ok(unknownPlan.assessmentPlan[0]!.maximumHints > 0);
  assert.equal(masteredPlan.assessmentPlan[0]!.maximumHints, 0);
  assert.ok(unknownPlan.plannedInterventions.length > 0);
  assert.equal(masteredPlan.plannedInterventions.length, 0);
  assert.notDeepEqual(unknownPlan, masteredPlan);

  const differentDomain = await loadFixture("adult-english.session.json");
  const differentDraft = buildCoursePlanDraft(
    differentDomain.coursePackage,
    differentDomain.coursePackage.lessons[0]!.lessonId,
  );
  assert.equal(differentDraft.ok, true);
});

test("prerequisite checks are selected from learner state without changing the course draft", async () => {
  const fixture = await loadFixture();
  const coursePackage = structuredClone(fixture.coursePackage);
  const targetConcept = coursePackage.concepts[0]!;
  targetConcept.prerequisiteConceptIds = [PREREQUISITE_ID];
  coursePackage.concepts.push({
    conceptId: PREREQUISITE_ID,
    title: "Synthetic prerequisite",
    learningObjectives: ["Demonstrate the prerequisite independently"],
    prerequisiteConceptIds: [],
    sourceRefs: ["manual-annotation://session-planner/prerequisite"],
  });
  const learner = structuredClone(fixture.learnerBefore);
  learner.conceptStates.push({
    conceptId: PREREQUISITE_ID,
    status: "unknown",
    confidence: 0,
    evidenceIds: [],
  });

  const draft = valueOf(
    buildCoursePlanDraft(coursePackage, coursePackage.lessons[0]!.lessonId),
  );
  assert.deepEqual(draft.concepts[0]!.prerequisiteConceptIds, [PREREQUISITE_ID]);
  const unknownPlan = valueOf(
    await planner().createPlan({
      coursePackage,
      lessonId: coursePackage.lessons[0]!.lessonId,
      learnerModel: learner,
      tutorProfile: fixture.tutorProfile,
      plannerPolicyVersion: "deterministic-v1",
      coursePlanDraft: draft,
    }),
  );
  assert.equal(unknownPlan.prerequisiteChecks[0]!.conceptId, PREREQUISITE_ID);

  learner.revision += 1;
  learner.conceptStates.at(-1)!.status = "mastered";
  learner.conceptStates.at(-1)!.confidence = 0.95;
  const masteredPlan = valueOf(
    await planner(SECOND_SESSION_ID).createPlan({
      coursePackage,
      lessonId: coursePackage.lessons[0]!.lessonId,
      learnerModel: learner,
      tutorProfile: fixture.tutorProfile,
      plannerPolicyVersion: "deterministic-v1",
      coursePlanDraft: draft,
    }),
  );
  assert.deepEqual(masteredPlan.prerequisiteChecks, []);
});

test("accepted evidence adjusts a plan once and keeps an auditable event chain", async () => {
  const fixture = await loadFixture();
  const sessionPlanner = planner();
  const plan = valueOf(await sessionPlanner.createPlan(requestFor(fixture)));
  const evidence = fixture.learningEvidence[0]!;

  const adjusted = valueOf(
    await sessionPlanner.adjustPlan({
      currentPlan: plan,
      newEvents: fixture.learningEvents,
      acceptedEvidence: [evidence],
    }),
  );
  assert.equal(adjusted.learningObjectives[0]!.priority, "low");
  assert.equal(adjusted.adjustments.length, 1);
  assert.deepEqual(adjusted.adjustments[0]!.reasonEventIds, evidence.eventIds);
  assert.deepEqual(JSON.parse(adjusted.adjustments[0]!.change), {
    policyVersion: "deterministic-v1",
    evidenceId: evidence.evidenceId,
    judgment: "supports_mastery",
    actions: ["lower_objective_priority"],
  });

  const replayed = valueOf(
    await sessionPlanner.adjustPlan({
      currentPlan: adjusted,
      newEvents: fixture.learningEvents,
      acceptedEvidence: [evidence],
    }),
  );
  assert.deepEqual(replayed, adjusted);

  const misconception = structuredClone(evidence);
  misconception.evidenceId = MISCONCEPTION_EVIDENCE_ID;
  misconception.judgment = "shows_misconception";
  misconception.confidence = 0.9;
  const redirected = valueOf(
    await sessionPlanner.adjustPlan({
      currentPlan: plan,
      newEvents: fixture.learningEvents,
      acceptedEvidence: [misconception],
    }),
  );
  assert.equal(redirected.learningObjectives[0]!.priority, "high");
  assert.ok(
    redirected.assessmentPlan.some(
      ({ assessmentId }) =>
        assessmentId === `reassessment-${MISCONCEPTION_EVIDENCE_ID}`,
    ),
  );
});

test("candidate, cross-session, and untraceable evidence cannot adjust a plan", async () => {
  const fixture = await loadFixture();
  const sessionPlanner = planner();
  const plan = valueOf(await sessionPlanner.createPlan(requestFor(fixture)));
  const accepted = fixture.learningEvidence[0]!;

  const candidate = structuredClone(accepted);
  candidate.status = "candidate";
  delete candidate.resolution;
  const candidateResult = await sessionPlanner.adjustPlan({
    currentPlan: plan,
    newEvents: fixture.learningEvents,
    acceptedEvidence: [candidate],
  });
  assert.equal(candidateResult.ok, false);
  if (!candidateResult.ok) assert.equal(candidateResult.error.code, "invalid_input");

  const crossSession = structuredClone(accepted);
  crossSession.sessionId = SECOND_SESSION_ID;
  const crossSessionResult = await sessionPlanner.adjustPlan({
    currentPlan: plan,
    newEvents: fixture.learningEvents,
    acceptedEvidence: [crossSession],
  });
  assert.equal(crossSessionResult.ok, false);

  const missingSourceResult = await sessionPlanner.adjustPlan({
    currentPlan: plan,
    newEvents: fixture.learningEvents.filter(
      ({ eventId }) => eventId !== accepted.eventIds[0],
    ),
    acceptedEvidence: [accepted],
  });
  assert.equal(missingSourceResult.ok, false);
  if (!missingSourceResult.ok) {
    assert.match(missingSourceResult.error.message, /source event/);
  }
});

test("creation and adjustment reject stale drafts, completed plans, and cancellation", async () => {
  const fixture = await loadFixture();
  const sessionPlanner = planner();
  const draft = valueOf(
    buildCoursePlanDraft(
      fixture.coursePackage,
      fixture.coursePackage.lessons[0]!.lessonId,
    ),
  );
  const staleDraft = structuredClone(draft);
  staleDraft.lessonTitle = "Changed after draft creation";
  const staleResult = await sessionPlanner.createPlan({
    ...requestFor(fixture),
    coursePlanDraft: staleDraft,
  });
  assert.equal(staleResult.ok, false);

  const controller = new AbortController();
  controller.abort();
  const createCancelled = await sessionPlanner.createPlan(requestFor(fixture), {
    signal: controller.signal,
  });
  assert.equal(createCancelled.ok, false);
  if (!createCancelled.ok) assert.equal(createCancelled.error.code, "cancelled");

  const completed = valueOf(await sessionPlanner.createPlan(requestFor(fixture)));
  completed.status = "completed";
  const completedResult = await sessionPlanner.adjustPlan({
    currentPlan: completed,
    newEvents: [],
    acceptedEvidence: [],
  });
  assert.equal(completedResult.ok, false);
  if (!completedResult.ok) assert.equal(completedResult.error.code, "conflict");

  const adjustCancelled = await sessionPlanner.adjustPlan(
    { currentPlan: completed, newEvents: [], acceptedEvidence: [] },
    { signal: controller.signal },
  );
  assert.equal(adjustCancelled.ok, false);
  if (!adjustCancelled.ok) assert.equal(adjustCancelled.error.code, "cancelled");
});

test("an adjusted plan survives the existing local Session storage boundary", async (context) => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "interactive-learning-planner-"),
  );
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const fixture = await loadFixture();
  const sessionPlanner = planner();
  const plan = valueOf(await sessionPlanner.createPlan(requestFor(fixture)));
  const store = LocalDataStore.open(path.join(directory, "learner.sqlite"));
  context.after(() => store.close());

  store.initializeLearner(fixture.learnerBefore);
  store.saveCoursePackage(fixture.coursePackage);
  store.saveTutorProfile(fixture.tutorProfile);
  store.saveSession({ plan });
  for (const event of fixture.learningEvents) store.appendLearningEvent(event);

  const adjusted = valueOf(
    await sessionPlanner.adjustPlan({
      currentPlan: plan,
      newEvents: fixture.learningEvents,
      acceptedEvidence: fixture.learningEvidence,
    }),
  );
  store.saveSession({ plan: adjusted });
  assert.deepEqual(store.readSession(plan.sessionId)?.plan, adjusted);
});
