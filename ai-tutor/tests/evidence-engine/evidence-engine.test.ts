import assert from "node:assert/strict";
import test from "node:test";

import {
  type LearnerModel,
  type LearningEvent,
  type LearningEvidence,
  type TutorProfile,
} from "@education-software/contracts";
import { DeterministicEvidenceEngine } from "@education-software/learner-engine";

const NOW = "2026-02-01T08:00:00Z";
const REVIEW_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

const IDS = {
  session: "session_99999999-9999-4999-8999-999999999901",
  learner: "learner_99999999-9999-4999-8999-999999999902",
  lesson: "lesson_99999999-9999-4999-8999-999999999903",
  concept: "concept_99999999-9999-4999-8999-999999999904",
  conceptB: "concept_99999999-9999-4999-8999-999999999905",
};

function event(
  suffix: string,
  sequence: number,
  kind: LearningEvent["kind"],
  payload: Record<string, unknown> = {},
  overrides: Partial<LearningEvent> = {},
): LearningEvent {
  return {
    schemaVersion: "1.0.0",
    eventId: `event_99999999-9999-4999-8999-${suffix}`,
    sessionId: IDS.session,
    learnerId: IDS.learner,
    lessonId: IDS.lesson,
    occurredAt: NOW,
    sequence,
    kind,
    actor: kind.startsWith("learner.") ? "learner" : "tutor_runtime",
    conceptIds: [IDS.concept],
    parentEventIds: [],
    payload,
    ...overrides,
  };
}

function candidate(overrides: Partial<LearningEvidence> = {}): LearningEvidence {
  return {
    schemaVersion: "1.0.0",
    evidenceId: "evidence_99999999-9999-4999-8999-0000000000aa",
    sessionId: IDS.session,
    learnerId: IDS.learner,
    conceptId: IDS.concept,
    createdAt: NOW,
    eventIds: [],
    evidenceType: "assessment_result",
    judgment: "supports_mastery",
    independence: "independent",
    confidence: 0.95,
    rationale: "Synthetic evaluation candidate",
    proposedBy: "ai_harness",
    status: "candidate",
    ...overrides,
  };
}

function resolvedEvidence(
  suffix: string,
  overrides: Partial<LearningEvidence> = {},
): LearningEvidence {
  return candidate({
    evidenceId: `evidence_99999999-9999-4999-8999-${suffix}`,
    status: "accepted",
    resolution: {
      decidedBy: "deterministic_rule",
      decidedAt: NOW,
      ruleId: "accept-traceable-evidence-v1",
      reason: "Synthetic deterministic acceptance",
    },
    ...overrides,
  });
}

function profile(overrides: Partial<TutorProfile> = {}): TutorProfile {
  return {
    schemaVersion: "1.0.0",
    tutorProfileId: "tutor_99999999-9999-4999-8999-999999999906",
    profileVersion: "1.0.0",
    title: "Synthetic generic tutor",
    scope: {
      subjectTags: ["synthetic"],
      learnerAttributes: ["synthetic-learner"],
      language: "en",
    },
    communication: {
      tone: "calm",
      responseLength: "short",
      languageComplexity: "one step",
      feedbackStyle: "confirm then correct",
    },
    teachingMethods: ["synthetic method"],
    hintLadder: [{ level: 1, strategy: "synthetic hint", preservesLearnerWork: true }],
    interventionPolicy: {
      frequency: "medium",
      allowedTriggers: ["synthetic-trigger"],
      cooldownMs: 0,
    },
    masteryPolicy: {
      minimumIndependentSuccesses: 1,
      requireTransferTask: false,
      acceptedEvidenceTypes: ["assessment_result", "observed_explanation"],
    },
    ...overrides,
  };
}

function model(overrides: Partial<LearnerModel> = {}): LearnerModel {
  return {
    schemaVersion: "1.0.0",
    learnerId: IDS.learner,
    revision: 0,
    updatedAt: NOW,
    profile: { primaryLanguage: "en", accessibilityNeeds: [] },
    conceptStates: [
      { conceptId: IDS.concept, status: "unknown", confidence: 0, evidenceIds: [] },
    ],
    observedMisconceptions: [],
    effectiveTeachingApproaches: [],
    interactionPreferences: [],
    ...overrides,
  };
}

const engine = new DeterministicEvidenceEngine({ now: () => NOW });

const presentedA = event("0000000000a1", 1, "assessment.presented", {
  assessmentId: "assessment-a",
});
const responseA = event("0000000000a2", 2, "learner.response", {
  assessmentId: "assessment-a",
  response: "synthetic answer",
  hintCount: 0,
});

test("evaluate accepts a fully chained, independent assessment result", async () => {
  const events = [presentedA, responseA];
  const result = await engine.evaluate({
    candidate: candidate({ eventIds: events.map(({ eventId }) => eventId) }),
    sourceEvents: events,
    learnerModel: model(),
    tutorProfile: profile(),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.decision, "accepted");
  assert.equal(result.value.ruleId, "accept-traceable-evidence-v1");
  assert.equal(result.value.evidence.status, "accepted");
  assert.equal(result.value.evidence.resolution?.decidedBy, "deterministic_rule");
  assert.equal(result.value.evidence.resolution?.ruleId, "accept-traceable-evidence-v1");

  const cancelled = new AbortController();
  cancelled.abort();
  const aborted = await engine.evaluate(
    { candidate: candidate({ eventIds: [presentedA.eventId] }), sourceEvents: events, learnerModel: model(), tutorProfile: profile() },
    { signal: cancelled.signal },
  );
  assert.equal(aborted.ok, false);
  if (!aborted.ok) assert.equal(aborted.error.code, "cancelled");
});

test("evaluate rejects candidates that are not unresolved AI proposals for this learner", async () => {
  const events = [presentedA, responseA];
  const base = {
    sourceEvents: events,
    learnerModel: model(),
    tutorProfile: profile(),
    eventIds: events.map(({ eventId }) => eventId),
  };
  for (const overrides of [
    { status: "accepted" as const },
    { learnerId: "learner_99999999-9999-4999-8999-9999999999ff" },
  ]) {
    const result = await engine.evaluate({
      ...base,
      candidate: candidate(overrides),
    });
    assert.equal(result.ok, true);
    if (!result.ok) continue;
    assert.equal(result.value.decision, "rejected");
    assert.equal(result.value.ruleId, "evidence-type-not-accepted-v1");
  }
});

test("evaluate rejects incomplete or foreign source events", async () => {
  const events = [presentedA, responseA];
  const referenced = events.map(({ eventId }) => eventId);
  const foreignSession = event("0000000000b1", 9, "assessment.presented", {
    assessmentId: "assessment-elsewhere",
  }, { sessionId: "session_99999999-9999-4999-8999-9999999999ff" });
  const uncoveredConcept = event("0000000000b2", 9, "hint.given", {}, {
    conceptIds: [],
  });
  const cases: { eventIds: string[]; sourceEvents: LearningEvent[] }[] = [
    {
      eventIds: [...referenced, "event_99999999-9999-4999-8999-0000000000ff"],
      sourceEvents: events,
    },
    {
      eventIds: [...referenced, foreignSession.eventId],
      sourceEvents: [...events, foreignSession],
    },
    {
      eventIds: [...referenced, uncoveredConcept.eventId],
      sourceEvents: [...events, uncoveredConcept],
    },
  ];
  for (const item of cases) {
    const result = await engine.evaluate({
      candidate: candidate({ eventIds: item.eventIds }),
      sourceEvents: item.sourceEvents,
      learnerModel: model(),
      tutorProfile: profile(),
    });
    assert.equal(result.ok, true);
    if (!result.ok) continue;
    assert.equal(result.value.decision, "rejected");
    assert.equal(result.value.ruleId, "source-events-incomplete-v1");
  }
});

test("evaluate rejects evidence types the Tutor Profile does not accept", async () => {
  const events = [
    presentedA,
    event("0000000000c1", 2, "learner.question", { question: "synthetic" }),
  ];
  const result = await engine.evaluate({
    candidate: candidate({
      evidenceType: "practice_response",
      independence: "not_observable",
      eventIds: events.map(({ eventId }) => eventId),
    }),
    sourceEvents: events,
    learnerModel: model(),
    tutorProfile: profile({
      masteryPolicy: {
        minimumIndependentSuccesses: 1,
        requireTransferTask: false,
        acceptedEvidenceTypes: ["assessment_result"],
      },
    }),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.decision, "rejected");
  assert.equal(result.value.ruleId, "evidence-type-not-accepted-v1");
});

test("evaluate rejects evidence chains this version does not support", async () => {
  const events = [
    presentedA,
    event("0000000000d1", 2, "learner.response", {
      assessmentId: "assessment-a",
      response: "synthetic",
      hintCount: 0,
    }),
  ];
  const result = await engine.evaluate({
    candidate: candidate({
      evidenceType: "practice_response",
      independence: "not_observable",
      eventIds: events.map(({ eventId }) => eventId),
    }),
    sourceEvents: events,
    learnerModel: model(),
    tutorProfile: profile({
      masteryPolicy: {
        minimumIndependentSuccesses: 1,
        requireTransferTask: false,
        acceptedEvidenceTypes: ["practice_response"],
      },
    }),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.decision, "rejected");
  assert.equal(result.value.ruleId, "evidence-chain-unsupported-v1");
});

test("evaluate rejects inconclusive judgments before chain checks", async () => {
  const result = await engine.evaluate({
    candidate: candidate({
      judgment: "inconclusive",
      confidence: 0,
      eventIds: [presentedA.eventId],
    }),
    sourceEvents: [presentedA],
    learnerModel: model(),
    tutorProfile: profile(),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.decision, "rejected");
  assert.equal(result.value.ruleId, "judgment-inconclusive-v1");
});

test("evaluate requires a presented task and a later learner response", async () => {
  const laterPresented = event("0000000000e1", 5, "assessment.presented", {
    assessmentId: "assessment-a",
  });
  const otherResponse = event("0000000000e2", 3, "learner.response", {
    assessmentId: "assessment-other",
    response: "synthetic",
    hintCount: 0,
  });
  const cases: { candidate: LearningEvidence; sourceEvents: LearningEvent[] }[] = [
    {
      candidate: candidate({ eventIds: [presentedA.eventId] }),
      sourceEvents: [presentedA],
    },
    {
      candidate: candidate({
        eventIds: [responseA.eventId, laterPresented.eventId],
      }),
      sourceEvents: [responseA, laterPresented],
    },
    {
      candidate: candidate({
        eventIds: [presentedA.eventId, otherResponse.eventId],
      }),
      sourceEvents: [presentedA, otherResponse],
    },
  ];
  for (const item of cases) {
    const result = await engine.evaluate({
      candidate: item.candidate,
      sourceEvents: item.sourceEvents,
      learnerModel: model(),
      tutorProfile: profile(),
    });
    assert.equal(result.ok, true);
    if (!result.ok) continue;
    assert.equal(result.value.decision, "rejected");
    assert.equal(result.value.ruleId, "assessment-chain-incomplete-v1");
  }
});

test("evaluate enforces independence against recorded hints", async () => {
  const hinted = [
    presentedA,
    event("0000000000f1", 2, "hint.given", { assessmentId: "assessment-a" }),
    event("0000000000f2", 3, "learner.response", {
      assessmentId: "assessment-a",
      response: "synthetic",
      hintCount: 1,
    }),
  ];
  const helped = await engine.evaluate({
    candidate: candidate({
      independence: "independent",
      eventIds: hinted.map(({ eventId }) => eventId),
    }),
    sourceEvents: hinted,
    learnerModel: model(),
    tutorProfile: profile(),
  });
  assert.equal(helped.ok, true);
  if (helped.ok) {
    assert.equal(helped.value.decision, "rejected");
    assert.equal(helped.value.ruleId, "independence-inconsistent-v1");
  }

  const consistentHelped = await engine.evaluate({
    candidate: candidate({
      independence: "after_hint",
      eventIds: hinted.map(({ eventId }) => eventId),
    }),
    sourceEvents: hinted,
    learnerModel: model(),
    tutorProfile: profile(),
  });
  assert.equal(consistentHelped.ok, true);
  if (consistentHelped.ok) assert.equal(consistentHelped.value.decision, "accepted");

  const claimedHelped = await engine.evaluate({
    candidate: candidate({
      independence: "after_hint",
      eventIds: [presentedA.eventId, responseA.eventId],
    }),
    sourceEvents: [presentedA, responseA],
    learnerModel: model(),
    tutorProfile: profile(),
  });
  assert.equal(claimedHelped.ok, true);
  if (claimedHelped.ok) {
    assert.equal(claimedHelped.value.decision, "rejected");
    assert.equal(claimedHelped.value.ruleId, "independence-inconsistent-v1");
  }
});

test("evaluate requires learner words for observed explanations", async () => {
  const withoutLearnerWords = await engine.evaluate({
    candidate: candidate({
      evidenceType: "observed_explanation",
      independence: "not_observable",
      eventIds: [presentedA.eventId],
    }),
    sourceEvents: [presentedA],
    learnerModel: model(),
    tutorProfile: profile(),
  });
  assert.equal(withoutLearnerWords.ok, true);
  if (withoutLearnerWords.ok) {
    assert.equal(withoutLearnerWords.value.decision, "rejected");
    assert.equal(withoutLearnerWords.value.ruleId, "explanation-source-incomplete-v1");
  }

  const notObservable = await engine.evaluate({
    candidate: candidate({
      evidenceType: "observed_explanation",
      independence: "not_observable",
      eventIds: [responseA.eventId],
    }),
    sourceEvents: [responseA],
    learnerModel: model(),
    tutorProfile: profile(),
  });
  assert.equal(notObservable.ok, true);
  if (notObservable.ok) {
    assert.equal(notObservable.value.decision, "rejected");
    assert.equal(notObservable.value.ruleId, "independence-inconsistent-v1");
  }

  const observed = await engine.evaluate({
    candidate: candidate({
      evidenceType: "observed_explanation",
      independence: "independent",
      eventIds: [responseA.eventId],
    }),
    sourceEvents: [responseA],
    learnerModel: model(),
    tutorProfile: profile(),
  });
  assert.equal(observed.ok, true);
  if (observed.ok) assert.equal(observed.value.decision, "accepted");
});

test("buildLearnerRevision returns the model unchanged without accepted evidence", async () => {
  const before = model();
  const result = await engine.buildLearnerRevision({
    learnerModel: before,
    acceptedEvidence: [],
    sourceEvents: [presentedA],
    tutorProfile: profile(),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value, before);
  assert.equal(result.value.revision, 0);
});

test("buildLearnerRevision masters a concept from independent high-confidence mastery", async () => {
  const evidence = resolvedEvidence("1111111111a1", {
    eventIds: [presentedA.eventId, responseA.eventId],
  });
  const result = await engine.buildLearnerRevision({
    learnerModel: model(),
    acceptedEvidence: [evidence],
    sourceEvents: [presentedA, responseA],
    tutorProfile: profile(),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const next = result.value;
  assert.equal(next.revision, 1);
  const state = next.conceptStates.find(({ conceptId }) => conceptId === IDS.concept)!;
  assert.equal(state.status, "mastered");
  assert.equal(state.confidence, 0.95);
  assert.deepEqual(state.evidenceIds, [evidence.evidenceId]);
  assert.deepEqual(state.lastTransition, {
    from: "unknown",
    to: "mastered",
    changedAt: NOW,
    evidenceIds: [evidence.evidenceId],
  });
  assert.equal(
    state.reviewDueAt,
    new Date(Date.parse(NOW) + REVIEW_INTERVAL_MS).toISOString(),
  );
});

test("buildLearnerRevision requires distinct transfer tasks when the profile demands them", async () => {
  const presentedB = event("0000000000g1", 3, "assessment.presented", {
    assessmentId: "assessment-b",
  });
  const responseB = event("0000000000g2", 4, "learner.response", {
    assessmentId: "assessment-b",
    response: "synthetic second answer",
    hintCount: 0,
  });
  const transferProfile = profile({
    masteryPolicy: {
      minimumIndependentSuccesses: 1,
      requireTransferTask: true,
      acceptedEvidenceTypes: ["assessment_result"],
    },
  });
  const sameTaskEvidence = [
    resolvedEvidence("1111111111b1", {
      eventIds: [presentedA.eventId, responseA.eventId],
    }),
    resolvedEvidence("1111111111b2", {
      eventIds: [presentedA.eventId, responseA.eventId],
    }),
  ];
  const repeated = await engine.buildLearnerRevision({
    learnerModel: model(),
    acceptedEvidence: sameTaskEvidence,
    sourceEvents: [presentedA, responseA, presentedB, responseB],
    tutorProfile: transferProfile,
  });
  assert.equal(repeated.ok, true);
  if (repeated.ok) {
    const state = repeated.value.conceptStates.find(
      ({ conceptId }) => conceptId === IDS.concept,
    )!;
    assert.equal(state.status, "learning");
    assert.equal(state.confidence, 0.5);
    assert.equal(state.lastTransition?.to, "learning");
  }

  const distinct = await engine.buildLearnerRevision({
    learnerModel: model(),
    acceptedEvidence: [
      resolvedEvidence("1111111111c1", {
        eventIds: [presentedA.eventId, responseA.eventId],
      }),
      resolvedEvidence("1111111111c2", {
        eventIds: [presentedB.eventId, responseB.eventId],
      }),
    ],
    sourceEvents: [presentedA, responseA, presentedB, responseB],
    tutorProfile: transferProfile,
  });
  assert.equal(distinct.ok, true);
  if (distinct.ok) {
    const state = distinct.value.conceptStates.find(
      ({ conceptId }) => conceptId === IDS.concept,
    )!;
    assert.equal(state.status, "mastered");
  }
});

test("buildLearnerRevision records misconceptions as unstable state and observations", async () => {
  const evidence = resolvedEvidence("1111111111d1", {
    judgment: "shows_misconception",
    independence: "after_hint",
    confidence: 0.9,
    rationale: "Synthetic misconception wording",
    eventIds: [presentedA.eventId, responseA.eventId],
  });
  const result = await engine.buildLearnerRevision({
    learnerModel: model(),
    acceptedEvidence: [evidence],
    sourceEvents: [presentedA, responseA],
    tutorProfile: profile(),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const state = result.value.conceptStates.find(
    ({ conceptId }) => conceptId === IDS.concept,
  )!;
  assert.equal(state.status, "unstable");
  assert.equal(state.confidence, 0.3);
  assert.equal(state.lastTransition?.from, "unknown");
  assert.equal(state.lastTransition?.to, "unstable");
  assert.deepEqual(result.value.observedMisconceptions, [
    { value: "Synthetic misconception wording", evidenceIds: [evidence.evidenceId] },
  ]);
});

test("buildLearnerRevision demotes mastered concepts with partial understanding to review", async () => {
  const previousId = "evidence_99999999-9999-4999-8999-111111111100";
  const previous = model({
    revision: 3,
    conceptStates: [
      {
        conceptId: IDS.concept,
        status: "mastered",
        confidence: 0.9,
        evidenceIds: [previousId],
        reviewDueAt: "2026-01-01T08:00:00.000Z",
        lastTransition: {
          from: "learning",
          to: "mastered",
          changedAt: "2026-01-01T08:00:00Z",
          evidenceIds: [previousId],
        },
      },
    ],
  });
  const evidence = resolvedEvidence("1111111111e1", {
    judgment: "shows_partial_understanding",
    independence: "independent",
    confidence: 0.6,
    eventIds: [presentedA.eventId, responseA.eventId],
  });
  const result = await engine.buildLearnerRevision({
    learnerModel: previous,
    acceptedEvidence: [evidence],
    sourceEvents: [presentedA, responseA],
    tutorProfile: profile(),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.revision, 4);
  const state = result.value.conceptStates.find(
    ({ conceptId }) => conceptId === IDS.concept,
  )!;
  assert.equal(state.status, "review_due");
  assert.equal(state.confidence, 0.9);
  assert.equal(state.reviewDueAt, NOW);
  assert.deepEqual(state.evidenceIds, [previousId, evidence.evidenceId]);
  assert.deepEqual(state.lastTransition, {
    from: "mastered",
    to: "review_due",
    changedAt: NOW,
    evidenceIds: [evidence.evidenceId],
  });
});

test("buildLearnerRevision keeps helped or below-threshold mastery in learning state", async () => {
  const cases = [
    { independence: "after_hint" as const, confidence: 0.95 },
    { independence: "independent" as const, confidence: 0.5 },
  ];
  for (const [index, item] of cases.entries()) {
    const evidence = resolvedEvidence(`1111111111f${index + 1}`, {
      independence: item.independence,
      confidence: item.confidence,
      eventIds: [presentedA.eventId, responseA.eventId],
    });
    const result = await engine.buildLearnerRevision({
      learnerModel: model(),
      acceptedEvidence: [evidence],
      sourceEvents: [presentedA, responseA],
      tutorProfile: profile(),
    });
    assert.equal(result.ok, true);
    if (!result.ok) continue;
    const state = result.value.conceptStates.find(
      ({ conceptId }) => conceptId === IDS.concept,
    )!;
    assert.equal(state.status, "learning");
    assert.equal(state.confidence, 0.5);
  }
});

test("buildReviewSuggestions ranks concepts by status and explains each reason", async () => {
  const concept = (suffix: string) =>
    `concept_99999999-9999-4999-8999-${suffix}`;
  const learner = model({
    conceptStates: [
      { conceptId: concept("222222222201"), status: "mastered", confidence: 0.9, evidenceIds: [], reviewDueAt: "2026-02-02T08:00:00.000Z" },
      { conceptId: concept("222222222202"), status: "learning", confidence: 0.5, evidenceIds: [] },
      { conceptId: concept("222222222203"), status: "unstable", confidence: 0.3, evidenceIds: [] },
      { conceptId: concept("222222222204"), status: "unknown", confidence: 0, evidenceIds: [] },
      { conceptId: concept("222222222205"), status: "review_due", confidence: 0.8, evidenceIds: [], reviewDueAt: "2026-01-20T08:00:00.000Z" },
      { conceptId: concept("222222222206"), status: "mastered", confidence: 0.9, evidenceIds: [], reviewDueAt: "2026-01-15T08:00:00.000Z" },
    ],
  });
  const result = await engine.buildReviewSuggestions({
    learnerModel: learner,
    now: NOW,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(
    result.value.map(({ conceptId, status, reason }) => ({ conceptId, status, reason })),
    [
      { conceptId: concept("222222222203"), status: "unstable", reason: "misconception_observed" },
      { conceptId: concept("222222222205"), status: "review_due", reason: "review_overdue" },
      { conceptId: concept("222222222202"), status: "learning", reason: "partial_understanding" },
      { conceptId: concept("222222222201"), status: "mastered", reason: "mastery_review_scheduled" },
      { conceptId: concept("222222222206"), status: "mastered", reason: "review_overdue" },
      { conceptId: concept("222222222204"), status: "unknown", reason: "not_assessed" },
    ],
  );
  const overdue = result.value.find(
    ({ conceptId }) => conceptId === concept("222222222206"),
  )!;
  assert.equal(overdue.reviewDueAt, "2026-01-15T08:00:00.000Z");
  assert.equal(
    result.value.find(({ conceptId }) => conceptId === concept("222222222201"))!.reviewDueAt,
    "2026-02-02T08:00:00.000Z",
  );
});

test("buildReviewSuggestions filters to requested concepts", async () => {
  const concept = (suffix: string) =>
    `concept_99999999-9999-4999-8999-${suffix}`;
  const learner = model({
    conceptStates: [
      { conceptId: concept("222222222201"), status: "mastered", confidence: 0.9, evidenceIds: [], reviewDueAt: "2026-02-02T08:00:00.000Z" },
      { conceptId: concept("222222222202"), status: "learning", confidence: 0.5, evidenceIds: [] },
    ],
  });
  const result = await engine.buildReviewSuggestions({
    learnerModel: learner,
    conceptIds: [concept("222222222202")],
    now: NOW,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value, [
    { conceptId: concept("222222222202"), status: "learning", reason: "partial_understanding" },
  ]);
});
