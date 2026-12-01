import {
  createEntityId,
  type LearningEvent,
  type LearningEvidence,
  type SessionPlan,
  validateContract,
} from "../contracts/index.js";
import type {
  ModuleFailure,
  ModuleResult,
  ReviewSuggestion,
  ReviewSuggestionReason,
} from "../modules/index.js";
import type {
  ComposeSessionFactsRequest,
  CreateAiCompletedEventRequest,
  CreateGradedEventRequest,
  CreateHintEventRequest,
  CreatePresentedEventRequest,
  CreateResponseEventRequest,
  CreateSessionCompletedEventRequest,
  CreateSkipEventRequest,
  PostSessionFacts,
  PostSessionVerificationItem,
  PostSessionVerificationResult,
  SelectVerificationItemsRequest,
  VerificationResultRequest,
} from "./types.js";

const DEFAULT_MAXIMUM_VERIFICATIONS = 3;

const PRIORITY_ORDER = { high: 0, medium: 1, low: 2 } as const;

// The judgment key set is a contract concern, not a locale one: every locale
// labels the same set of judgments, so the Chinese record doubles as the
// canonical valid-judgment key set used by the validation checks below.
const ZH_JUDGMENT_LABELS: Record<LearningEvidence["judgment"], string> = {
  supports_mastery: "支持掌握",
  shows_partial_understanding: "部分理解",
  shows_misconception: "出现误解",
  inconclusive: "证据不足",
};

const EN_JUDGMENT_LABELS: Record<LearningEvidence["judgment"], string> = {
  supports_mastery: "supports mastery",
  shows_partial_understanding: "shows partial understanding",
  shows_misconception: "shows a misconception",
  inconclusive: "inconclusive",
};

const ZH_STATUS_LABELS: Record<ReviewSuggestion["status"], string> = {
  unknown: "未评估",
  learning: "学习中",
  unstable: "不稳定",
  mastered: "已掌握",
  review_due: "待复习",
};

const EN_STATUS_LABELS: Record<ReviewSuggestion["status"], string> = {
  unknown: "not assessed",
  learning: "learning",
  unstable: "unstable",
  mastered: "mastered",
  review_due: "due for review",
};

const ZH_REVIEW_REASON_LABELS: Record<ReviewSuggestionReason, string> = {
  mastery_review_scheduled: "按计划在后续课时复习",
  review_overdue: "复习时间已到期",
  misconception_observed: "观察到误解，需要优先讲解",
  partial_understanding: "理解还不完整，建议巩固",
  not_assessed: "尚未评估，先做一次小检测",
};

const EN_REVIEW_REASON_LABELS: Record<ReviewSuggestionReason, string> = {
  mastery_review_scheduled: "scheduled for review in a later lesson",
  review_overdue: "the review is overdue",
  misconception_observed:
    "a misconception was observed and should be addressed first",
  partial_understanding:
    "understanding is incomplete, consolidation is suggested",
  not_assessed: "not assessed yet, start with a short check",
};

/**
 * A rendering locale for the deterministic fallback session summary. Adding a
 * language is a matter of adding one more entry to SUMMARY_LOCALES; the
 * post-session state machine and module boundaries are untouched.
 */
interface SummaryLocale {
  header: string;
  intro: (count: number) => string;
  answeredJudged: (
    title: string,
    hintCount: number,
    judgmentLabel: string,
    accepted: boolean,
    ruleId: string | undefined,
  ) => string;
  answeredUnjudged: (title: string, hintCount: number) => string;
  skipped: (title: string) => string;
  pending: (title: string) => string;
  acceptedCount: (count: number) => string;
  stateChange: (title: string, fromLabel: string, toLabel: string) => string;
  noStateChange: string;
  reviewSuggestion: (title: string, reasonLabel: string) => string;
  judgmentLabel: (judgment: LearningEvidence["judgment"]) => string;
  statusLabel: (status: string) => string;
  reviewReasonLabel: (reason: ReviewSuggestionReason) => string;
}

const SUMMARY_LOCALES: Record<"zh" | "en", SummaryLocale> = {
  zh: {
    header: "本课学习总结",
    intro: (count) => `本课课后复盘围绕学习目标完成了 ${count} 项验证。`,
    answeredJudged: (title, hintCount, judgmentLabel, accepted, ruleId) =>
      `「${title}」：学习者回答了验证题（提示 ${hintCount} 次），判定为${judgmentLabel}，` +
      (accepted
        ? "证据已被确定性规则采纳。"
        : `证据未通过确定性规则（${ruleId}）。`),
    answeredUnjudged: (title, hintCount) =>
      `「${title}」：学习者回答了验证题（提示 ${hintCount} 次），但本次未能完成证据判定。`,
    skipped: (title) => `「${title}」：学习者选择了跳过。`,
    pending: (title) => `「${title}」：本次未完成验证。`,
    acceptedCount: (count) =>
      `共 ${count} 条学习证据被确定性规则采纳，均可追溯到本课事件。`,
    stateChange: (title, fromLabel, toLabel) =>
      `「${title}」的知识状态由「${fromLabel}」更新为「${toLabel}」。`,
    noStateChange: "本次课后没有知识状态变化。",
    reviewSuggestion: (title, reasonLabel) => `复习建议：「${title}」（${reasonLabel}）。`,
    judgmentLabel: (judgment) => ZH_JUDGMENT_LABELS[judgment],
    statusLabel: (status) =>
      ZH_STATUS_LABELS[status as ReviewSuggestion["status"]] ?? status,
    reviewReasonLabel: (reason) => ZH_REVIEW_REASON_LABELS[reason],
  },
  en: {
    header: "Learning summary for this lesson",
    intro: (count) =>
      `Post-session review completed ${count} verification(s) around the lesson objectives.`,
    answeredJudged: (title, hintCount, judgmentLabel, accepted, ruleId) =>
      `"${title}": the learner answered the verification (hints used: ${hintCount}); judged ${judgmentLabel}; ` +
      (accepted
        ? "the evidence was accepted by the deterministic rule."
        : `the evidence did not pass the deterministic rule (${ruleId}).`),
    answeredUnjudged: (title, hintCount) =>
      `"${title}": the learner answered the verification (hints used: ${hintCount}), but no evidence judgment was completed this time.`,
    skipped: (title) => `"${title}": the learner chose to skip.`,
    pending: (title) => `"${title}": verification was not completed this time.`,
    acceptedCount: (count) =>
      `${count} piece(s) of learning evidence were accepted by the deterministic rule and are all traceable to this lesson's events.`,
    stateChange: (title, fromLabel, toLabel) =>
      `The knowledge state of "${title}" changed from "${fromLabel}" to "${toLabel}".`,
    noStateChange: "No knowledge-state changes after this lesson.",
    reviewSuggestion: (title, reasonLabel) => `Review suggestion: "${title}" (${reasonLabel}).`,
    judgmentLabel: (judgment) => EN_JUDGMENT_LABELS[judgment],
    statusLabel: (status) =>
      EN_STATUS_LABELS[status as ReviewSuggestion["status"]] ?? status,
    reviewReasonLabel: (reason) => EN_REVIEW_REASON_LABELS[reason],
  },
};

/**
 * Pick the summary locale from the course language tag. English tags (e.g.
 * "en", "en-US", "en_US") use the English locale; anything else — including an
 * absent tag, which keeps existing callers and synthetic fixtures on their
 * current output — falls back to the Chinese default.
 */
function resolveSummaryLocale(language: string | undefined): SummaryLocale {
  if (typeof language === "string" && /^en([-_].+)?$/i.test(language.trim())) {
    return SUMMARY_LOCALES.en;
  }
  return SUMMARY_LOCALES.zh;
}

function failure(
  code: ModuleFailure["code"],
  message: string,
  recoverable = false,
  details?: Record<string, unknown>,
): ModuleResult<never> {
  return {
    ok: false,
    error: {
      code,
      message,
      recoverable,
      ...(details ? { details } : {}),
    },
  };
}

function assertSequence(sequence: number): ModuleResult<never> | undefined {
  return Number.isInteger(sequence) && sequence >= 0
    ? undefined
    : failure("invalid_input", "Event sequence must be a non-negative integer");
}

function assertNonEmpty(value: string | undefined, message: string): ModuleResult<never> | undefined {
  return typeof value === "string" && value.length > 0
    ? undefined
    : failure("invalid_input", message);
}

function eventValidation(event: LearningEvent): ModuleResult<LearningEvent> {
  const validation = validateContract("learningEvent", event);
  return validation.ok
    ? { ok: true, value: event }
    : failure("internal_error", "Post-session event failed contract validation", true, {
        errors: validation.errors,
      });
}

export class PostSessionCoordinator {
  readonly #createEventId: () => string;
  readonly #now: () => string;

  constructor(options: { createEventId?: () => string; now?: () => string } = {}) {
    this.#createEventId = options.createEventId ?? (() => createEntityId("event"));
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  selectVerificationItems(
    request: SelectVerificationItemsRequest,
  ): PostSessionVerificationItem[] {
    const maximum =
      request.maximumVerifications ?? DEFAULT_MAXIMUM_VERIFICATIONS;
    if (!Number.isInteger(maximum) || maximum < 1 || maximum > 5) {
      throw new TypeError("Post-session verification must contain between one and five items");
    }
    const plan = request.sessionPlan;
    const priority = new Map(
      plan.learningObjectives.map((objective) => [objective.conceptId, objective.priority]),
    );
    return plan.assessmentPlan
      .map((assessment, index) => ({
        assessment,
        index,
        rank: PRIORITY_ORDER[priority.get(assessment.conceptId) ?? "low"] + 3,
      }))
      .sort((left, right) => left.rank - right.rank || left.index - right.index)
      .slice(0, maximum)
      .map(({ assessment }) => ({
        assessmentId: assessment.assessmentId,
        conceptId: assessment.conceptId,
        prompt: assessment.purpose,
        successCriteria: assessment.successCriteria,
        maximumHints: assessment.maximumHints,
      }));
  }

  verificationResults(
    request: VerificationResultRequest,
  ): PostSessionVerificationResult[] {
    const postSession = request.events.filter(
      (event) => event.payload?.phase === "post_session",
    );
    return request.items.map((item) => {
      const related = postSession.filter(
        (event) => event.payload?.assessmentId === item.assessmentId,
      );
      const answered = related.some(
        (event) =>
          event.kind === "learner.response" &&
          typeof event.payload?.response === "string",
      );
      const skipped = related.some(
        (event) =>
          event.kind === "learner.response" &&
          event.payload?.responseStatus === "skipped",
      );
      const hintCount = related.filter(
        (event) => event.kind === "hint.given",
      ).length;
      const gradedEvents = related.filter(
        (event) => event.kind === "assessment.graded",
      );
      const graded =
        gradedEvents.find((event) => event.payload?.decision === "accepted") ??
        gradedEvents[0];
      const result: PostSessionVerificationResult = {
        item,
        status: answered ? "answered" : skipped ? "skipped" : "pending",
        hintCount,
      };
      const payload = graded?.payload;
      if (graded && payload) {
        const judgment = payload.judgment;
        const decision = payload.decision;
        const ruleId = payload.ruleId;
        const evidenceId = payload.evidenceId;
        if (
          typeof judgment === "string" &&
          judgment in ZH_JUDGMENT_LABELS &&
          (decision === "accepted" || decision === "rejected") &&
          typeof ruleId === "string" &&
          typeof evidenceId === "string"
        ) {
          result.judgment = judgment as LearningEvidence["judgment"];
          result.decision = decision;
          result.ruleId = ruleId;
          result.evidenceId = evidenceId;
        }
      }
      return result;
    });
  }

  createPresentedEvent(
    request: CreatePresentedEventRequest,
  ): ModuleResult<LearningEvent> {
    const sequenceFailure = assertSequence(request.sequence);
    if (sequenceFailure) return sequenceFailure;
    return this.#event({
      ...request,
      kind: "assessment.presented",
      actor: "tutor_runtime",
      conceptIds: [request.item.conceptId],
      payload: {
        phase: "post_session",
        interactionId: request.interactionId,
        requestId: request.requestId,
        assessmentId: request.item.assessmentId,
        prompt: request.item.prompt,
        successCriteria: request.item.successCriteria,
        maximumHints: request.item.maximumHints,
        eligibleForLearnerModelUpdate: false,
      },
    });
  }

  createHintEvent(request: CreateHintEventRequest): ModuleResult<LearningEvent> {
    const sequenceFailure = assertSequence(request.sequence);
    if (sequenceFailure) return sequenceFailure;
    if (!Number.isInteger(request.hintNumber) || request.hintNumber < 1) {
      return failure("invalid_input", "Hint number must be a positive integer");
    }
    return this.#event({
      ...request,
      kind: "hint.given",
      actor: "tutor_runtime",
      conceptIds: [request.item.conceptId],
      payload: {
        phase: "post_session",
        interactionId: request.interactionId,
        requestId: request.requestId,
        assessmentId: request.item.assessmentId,
        hintNumber: request.hintNumber,
        strategy: request.strategy,
        eligibleForLearnerModelUpdate: false,
      },
    });
  }

  createResponseEvent(
    request: CreateResponseEventRequest,
  ): ModuleResult<LearningEvent> {
    const sequenceFailure = assertSequence(request.sequence);
    if (sequenceFailure) return sequenceFailure;
    const response = request.response.trim();
    if (response.length === 0 || response.length > 2_000) {
      return failure(
        "invalid_input",
        "Verification response must contain between 1 and 2000 characters",
      );
    }
    if (!Number.isInteger(request.hintCount) || request.hintCount < 0) {
      return failure("invalid_input", "Hint count must be a non-negative integer");
    }
    return this.#event({
      ...request,
      kind: "learner.response",
      actor: "learner",
      conceptIds: [request.item.conceptId],
      payload: {
        phase: "post_session",
        interactionId: request.interactionId,
        requestId: request.requestId,
        assessmentId: request.item.assessmentId,
        response,
        hintCount: request.hintCount,
        resultStatus: "ungraded",
        eligibleForLearnerModelUpdate: false,
      },
    });
  }

  createSkipEvent(request: CreateSkipEventRequest): ModuleResult<LearningEvent> {
    const sequenceFailure = assertSequence(request.sequence);
    if (sequenceFailure) return sequenceFailure;
    return this.#event({
      ...request,
      kind: "learner.response",
      actor: "learner",
      conceptIds: [request.item.conceptId],
      payload: {
        phase: "post_session",
        interactionId: request.interactionId,
        requestId: request.requestId,
        assessmentId: request.item.assessmentId,
        responseStatus: "skipped",
        eligibleForLearnerModelUpdate: false,
      },
    });
  }

  createAiCompletedEvent(
    request: CreateAiCompletedEventRequest,
  ): ModuleResult<LearningEvent> {
    const sequenceFailure = assertSequence(request.sequence);
    if (sequenceFailure) return sequenceFailure;
    return this.#event({
      ...request,
      kind: "ai.call_completed",
      actor: "ai_harness",
      conceptIds: unique(request.sessionPlan.learningObjectives.map(
        ({ conceptId }) => conceptId,
      )),
      payload: {
        phase: "post_session",
        ...(request.interactionId ? { interactionId: request.interactionId } : {}),
        taskType: request.taskType,
        ...request.completion,
      },
    });
  }

  createGradedEvent(
    request: CreateGradedEventRequest,
  ): ModuleResult<LearningEvent> {
    const sequenceFailure = assertSequence(request.sequence);
    if (sequenceFailure) return sequenceFailure;
    const { grading } = request;
    if (
      !(grading.judgment in ZH_JUDGMENT_LABELS) ||
      (grading.decision !== "accepted" && grading.decision !== "rejected") ||
      !Number.isFinite(grading.confidence) ||
      grading.confidence < 0 ||
      grading.confidence > 1
    ) {
      return failure("invalid_input", "Grading record is invalid");
    }
    const ruleIdFailure = assertNonEmpty(grading.ruleId, "Grading requires a rule identifier");
    if (ruleIdFailure) return ruleIdFailure;
    const evidenceIdFailure = assertNonEmpty(
      grading.evidenceId,
      "Grading requires an evidence identifier",
    );
    if (evidenceIdFailure) return evidenceIdFailure;
    return this.#event({
      ...request,
      kind: "assessment.graded",
      actor: "tutor_runtime",
      conceptIds: [request.item.conceptId],
      payload: {
        phase: "post_session",
        interactionId: request.interactionId,
        assessmentId: request.item.assessmentId,
        resultStatus: "evaluated",
        judgment: grading.judgment,
        independence: grading.independence,
        confidence: grading.confidence,
        decision: grading.decision,
        evidenceId: grading.evidenceId,
        ruleId: grading.ruleId,
        eligibleForLearnerModelUpdate: false,
      },
    });
  }

  createSessionCompletedEvent(
    request: CreateSessionCompletedEventRequest,
  ): ModuleResult<LearningEvent> {
    const sequenceFailure = assertSequence(request.sequence);
    if (sequenceFailure) return sequenceFailure;
    return this.#event({
      ...request,
      kind: "session.completed",
      actor: "tutor_runtime",
      conceptIds: unique(request.sessionPlan.learningObjectives.map(
        ({ conceptId }) => conceptId,
      )),
      payload: {
        phase: "post_session",
        result: "completed",
        summaryMode: request.summaryMode,
        verifiedCount: request.verifiedCount,
        skippedCount: request.skippedCount,
        acceptedEvidenceCount: request.acceptedEvidenceCount,
      },
    });
  }

  composeSessionFacts(request: ComposeSessionFactsRequest): PostSessionFacts {
    const locale = resolveSummaryLocale(request.language);
    const lines: string[] = [locale.intro(request.items.length)];
    for (const result of request.results) {
      const title = request.conceptTitles[result.item.conceptId] ?? result.item.conceptId;
      if (result.status === "answered" && result.judgment && result.decision) {
        lines.push(
          locale.answeredJudged(
            title,
            result.hintCount,
            locale.judgmentLabel(result.judgment),
            result.decision === "accepted",
            result.ruleId,
          ),
        );
      } else if (result.status === "answered") {
        lines.push(locale.answeredUnjudged(title, result.hintCount));
      } else if (result.status === "skipped") {
        lines.push(locale.skipped(title));
      } else {
        lines.push(locale.pending(title));
      }
    }

    if (request.acceptedEvidence.length > 0) {
      lines.push(locale.acceptedCount(request.acceptedEvidence.length));
    }

    if (request.stateChanges.length > 0) {
      for (const change of request.stateChanges) {
        const title = request.conceptTitles[change.conceptId] ?? change.conceptId;
        lines.push(
          locale.stateChange(
            title,
            locale.statusLabel(change.from),
            locale.statusLabel(change.to),
          ),
        );
      }
    } else {
      lines.push(locale.noStateChange);
    }

    for (const suggestion of request.reviewSuggestions) {
      const title = request.conceptTitles[suggestion.conceptId] ?? suggestion.conceptId;
      lines.push(locale.reviewSuggestion(title, locale.reviewReasonLabel(suggestion.reason)));
    }

    return {
      factLines: lines,
      summaryText: [locale.header, ...lines].join("\n"),
    };
  }

  #event(
    request: {
      sessionPlan: SessionPlan;
      sequence: number;
      parentEventId?: string;
      kind: LearningEvent["kind"];
      actor: LearningEvent["actor"];
      conceptIds: string[];
      payload: Record<string, unknown>;
    } & Record<string, unknown>,
  ): ModuleResult<LearningEvent> {
    const event = {
      schemaVersion: "1.0.0" as const,
      eventId: this.#createEventId(),
      sessionId: request.sessionPlan.sessionId,
      learnerId: request.sessionPlan.learnerId,
      lessonId: request.sessionPlan.lessonId,
      occurredAt: this.#now(),
      sequence: request.sequence,
      kind: request.kind,
      actor: request.actor,
      conceptIds: unique(request.conceptIds),
      parentEventIds: request.parentEventId ? [request.parentEventId] : [],
      payload: request.payload,
    };
    return eventValidation(event);
  }
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
