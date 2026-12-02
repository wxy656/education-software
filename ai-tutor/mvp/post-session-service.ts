import { randomUUID } from 'node:crypto';
import type { CoursePackage, LearnerModel, LearningEvent, SessionPlan, TutorProfile } from '@education-software/contracts';
import type { CourseCatalog } from '../src/course-catalog/catalog.js';
import type { DeterministicEvidenceEngine } from '@education-software/learner-engine';
import type { LocalDataStore, SessionSummaryRecord } from '../src/local-data/index.js';
import type { AIHarnessPort, InvocationOptions, ModuleResult, TeachingTaskRequest, TutorRuntimeCommand } from '../src/modules/index.js';
import type { PostSessionCoordinator } from '../src/post-session/index.js';
import type { DeterministicTutorRuntime } from '../src/tutor-runtime/index.js';
import type { SessionContext } from './teaching-dialogue.js';
import { normalizeSpeechInput } from './speech-input.js';

interface PostSessionRequest {
  sessionId?: unknown;
  requestId?: unknown;
  response?: unknown;
  speechInput?: unknown;
  action?: unknown;
}

class PostSessionServiceError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = 'PostSessionServiceError';
  }
}

function resultValue<T>(result: ModuleResult<T>): T {
  if (result.ok) return result.value;
  const statusCode = result.error.code === 'not_found'
    ? 404
    : result.error.code === 'conflict'
      ? 409
      : result.error.code === 'cancelled'
        ? 499
        : result.error.code === 'invalid_input'
          ? 400
          : 503;
  throw new PostSessionServiceError(statusCode, result.error.message);
}

function nonEmpty(value: unknown, label: string, maximum = 4_000) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > maximum) {
    throw new PostSessionServiceError(400, `${label}格式无效`);
  }
  return text;
}

function lastEvent(events: LearningEvent[]) {
  return events.length > 0 ? events[events.length - 1] : undefined;
}

function interactionId(createId: () => string) {
  return `interaction-${createId()}`;
}

function requestedBefore(events: LearningEvent[], requestId: string) {
  return events.some(event => event.payload?.requestId === requestId);
}

function referencedEvidenceIds(model: LearnerModel) {
  const ids = new Set<string>();
  for (const state of model.conceptStates) {
    for (const id of state.evidenceIds) ids.add(id);
    for (const id of state.lastTransition?.evidenceIds ?? []) ids.add(id);
  }
  for (const observation of [
    ...model.observedMisconceptions,
    ...model.effectiveTeachingApproaches,
    ...model.interactionPreferences,
  ]) {
    for (const id of observation.evidenceIds) ids.add(id);
  }
  return ids;
}

function diffStates(before: LearnerModel, after: LearnerModel) {
  const previous = new Map(before.conceptStates.map(state => [state.conceptId, state]));
  return after.conceptStates
    .filter(state => previous.get(state.conceptId)?.status !== state.status)
    .map(state => ({
      conceptId: state.conceptId,
      from: previous.get(state.conceptId)?.status ?? 'unknown',
      to: state.status,
    }));
}

export function createPostSessionService({
  store,
  runtime,
  aiHarness,
  evidenceEngine,
  coordinator,
  courseCatalog,
  tutorProfile,
  createId = randomUUID,
  now = () => new Date().toISOString(),
}: {
  store: LocalDataStore;
  runtime: DeterministicTutorRuntime;
  aiHarness: AIHarnessPort;
  evidenceEngine: DeterministicEvidenceEngine;
  coordinator: PostSessionCoordinator;
  courseCatalog: Pick<CourseCatalog, 'listCourses' | 'loadCourse'>;
  tutorProfile: TutorProfile;
  createId?: () => string;
  now?: () => string;
}) {
  function learner() {
    const model = store.readLearner();
    if (!model) throw new PostSessionServiceError(503, '本地学习者尚未初始化');
    return model;
  }

  function load(sessionId: unknown): SessionContext {
    const stored = store.readSession(nonEmpty(sessionId, 'Session 标识', 200));
    if (!stored?.runtimeState || stored.plan.status !== 'active') {
      throw new PostSessionServiceError(404, '没有找到可恢复的课后 Session');
    }
    return {
      stored: { ...stored, runtimeState: stored.runtimeState },
      coursePackage: courseCatalog.loadCourse(stored.plan.courseId),
      events: store.listLearningEvents(stored.plan.sessionId),
    };
  }

  function persist(command: TutorRuntimeCommand, context: SessionContext) {
    const result = resultValue(runtime.advance({
      state: context.stored.runtimeState,
      sessionPlan: context.stored.plan,
      command,
    }));
    const appended = result.effects.flatMap(effect =>
      effect.kind === 'event.append' ? [effect.event] : [],
    );
    for (const event of appended) store.appendLearningEvent(event);
    store.updateSessionProgress(
      context.stored.plan.sessionId,
      result.state,
      context.stored.playbackPositionMs,
      now(),
    );
    context.stored = {
      ...context.stored,
      runtimeState: result.state,
      progressUpdatedAt: now(),
    };
    context.events.push(...appended);
    return result.effects;
  }

  function items(context: SessionContext) {
    return coordinator.selectVerificationItems({ sessionPlan: context.stored.plan });
  }

  function results(context: SessionContext) {
    return coordinator.verificationResults({
      sessionPlan: context.stored.plan,
      items: items(context),
      events: context.events,
    });
  }

  function activeVerification(context: SessionContext, resultsList: ReturnType<typeof results>) {
    const runtimeState = context.stored.runtimeState;
    if (runtimeState.phase !== 'practice' || !runtimeState.activeInteractionId) return null;
    const related = context.events.filter(
      event => event.payload?.interactionId === runtimeState.activeInteractionId,
    );
    const presented = related.find(event => event.kind === 'assessment.presented');
    if (!presented) return null;
    const item = items(context).find(
      candidate => candidate.assessmentId === presented.payload.assessmentId,
    );
    const result = resultsList.find(candidate =>
      item ? candidate.item.assessmentId === item.assessmentId : false,
    );
    if (!item || !result) return null;
    return {
      item,
      result,
      hintCount: related.filter(event => event.kind === 'hint.given').length,
      answered: related.some(
        event => event.kind === 'learner.response' && typeof event.payload?.response === 'string',
      ),
    };
  }

  function publicState(context: SessionContext, extra: { completed?: boolean; summary?: ReturnType<typeof summaryObject> } = {}) {
    const resultsList = results(context);
    const active = activeVerification(context, resultsList);
    return {
      sessionId: context.stored.plan.sessionId,
      courseId: context.stored.plan.courseId,
      lessonId: context.stored.plan.lessonId,
      phase: context.stored.runtimeState.phase,
      sequence: context.stored.runtimeState.sequence,
      completed: extra.completed ?? false,
      ...(extra.summary ? { summary: extra.summary } : {}),
      verification: {
        items: resultsList.map(result => ({
          assessmentId: result.item.assessmentId,
          conceptId: result.item.conceptId,
          prompt: result.item.prompt,
          successCriteria: result.item.successCriteria,
          maximumHints: result.item.maximumHints,
          status: result.status,
          ...(result.judgment
            ? {
                judgment: result.judgment,
                decision: result.decision,
                ruleId: result.ruleId,
                evidenceId: result.evidenceId,
              }
            : {}),
        })),
        current: active
          ? {
              assessmentId: active.item.assessmentId,
              prompt: active.item.prompt,
              successCriteria: active.item.successCriteria,
              maximumHints: active.item.maximumHints,
              hintCount: active.hintCount,
              answered: active.answered,
            }
          : null,
      },
    };
  }

  function summaryObject(coursePackage: CoursePackage, summary: SessionSummaryRecord) {
    const conceptTitles = Object.fromEntries(
      coursePackage.concepts.map(concept => [concept.conceptId, concept.title]),
    );
    return {
      mode: summary.mode,
      summaryText: summary.summaryText,
      reviewSuggestions: summary.reviewSuggestions,
      suggestions: summary.reviewSuggestions.map(suggestion => ({
        title: conceptTitles[suggestion.conceptId] ?? suggestion.conceptId,
        status: suggestion.status,
        reason: suggestion.reason,
        ...(suggestion.reviewDueAt ? { reviewDueAt: suggestion.reviewDueAt } : {}),
      })),
      generatedAt: summary.generatedAt,
      ...(summary.aiTraceId ? { aiTraceId: summary.aiTraceId } : {}),
    };
  }

  function summaryView(context: SessionContext, summary: SessionSummaryRecord) {
    return publicState(context, {
      completed: true,
      summary: summaryObject(context.coursePackage, summary),
    });
  }

  async function runAI(context: SessionContext, taskType: TeachingTaskRequest['taskType'], userInput: string, contextRefs: string[], signal?: AbortSignal, learnerModel = learner()) {
    return aiHarness.executeTeachingTask({
      taskType,
      sessionPlan: context.stored.plan,
      coursePackage: context.coursePackage,
      learnerModel,
      tutorProfile,
      contextRefs,
      ...(userInput ? { userInput } : {}),
    }, { signal });
  }

  function presentNext(context: SessionContext, requestId: string) {
    const resultsList = results(context);
    const pending = items(context).find(candidate => {
      const result = resultsList.find(item => item.item.assessmentId === candidate.assessmentId);
      return result?.status === 'pending';
    });
    if (!pending) return { advanced: false, ...publicState(context) };
    const interaction = interactionId(createId);
    const presented = resultValue(coordinator.createPresentedEvent({
      sessionPlan: context.stored.plan,
      sequence: context.stored.runtimeState.sequence,
      parentEventId: lastEvent(context.events)?.eventId,
      item: pending,
      interactionId: interaction,
      requestId,
    }));
    persist({
      kind: 'practice_started',
      interactionId: interaction,
      assessmentId: pending.assessmentId,
      event: presented,
    }, context);
    return { advanced: true, ...publicState(context) };
  }

  function currentInteraction(context: SessionContext) {
    const runtimeState = context.stored.runtimeState;
    if (runtimeState.phase !== 'practice' || !runtimeState.activeInteractionId) {
      throw new PostSessionServiceError(409, '当前没有进行中的验证题');
    }
    const related = context.events.filter(
      event => event.payload?.interactionId === runtimeState.activeInteractionId,
    );
    const presented = related.find(event => event.kind === 'assessment.presented');
    if (!presented) throw new PostSessionServiceError(409, '当前没有已展示的验证题');
    const item = items(context).find(
      candidate => candidate.assessmentId === presented.payload.assessmentId,
    );
    if (!item) throw new PostSessionServiceError(400, '验证题不属于本次课后计划');
    return { interaction: runtimeState.activeInteractionId, related, presented, item };
  }

  function resumeFromFailureIfNeeded(context: SessionContext) {
    if (context.stored.runtimeState.phase === 'recoverable_failure') {
      persist({ kind: 'resume_after_failure' }, context);
    }
  }

  function completedEventExists(context: SessionContext) {
    return context.events.some(
      event => event.kind === 'session.completed' && event.payload?.phase === 'post_session',
    );
  }

  function appendCompletedEvent(context: SessionContext, mode: SessionSummaryRecord['mode'], resultsList: ReturnType<typeof results>, acceptedCount: number) {
    const event = resultValue(coordinator.createSessionCompletedEvent({
      sessionPlan: context.stored.plan,
      sequence: context.stored.runtimeState.sequence,
      parentEventId: lastEvent(context.events)?.eventId,
      summaryMode: mode,
      verifiedCount: resultsList.filter(result => result.status === 'answered').length,
      skippedCount: resultsList.filter(result => result.status === 'skipped').length,
      acceptedEvidenceCount: acceptedCount,
    }));
    persist({ kind: 'record_event', event }, context);
    return event;
  }

  function completePlan(context: SessionContext) {
    const result = resultValue(runtime.advance({
      state: context.stored.runtimeState,
      sessionPlan: context.stored.plan,
      command: { kind: 'session_completed' },
    }));
    const plan: SessionPlan = { ...context.stored.plan, status: 'completed' };
    store.saveSession({
      plan,
      runtimeState: result.state,
      playbackPositionMs: context.stored.playbackPositionMs,
      progressUpdatedAt: now(),
    });
    context.stored = {
      ...context.stored,
      plan,
      runtimeState: result.state,
      progressUpdatedAt: now(),
    };
  }

  return {
    restore(courseId: unknown) {
      const course = nonEmpty(courseId, '课程标识', 200);
      const catalogEntry = courseCatalog.listCourses().find(item => item.courseId === course);
      if (!catalogEntry) throw new PostSessionServiceError(404, '课程不存在');
      const model = learner();
      const active = store.readLatestActiveSession(model.learnerId, course, catalogEntry.lessonId);
      if (active?.runtimeState) {
        const phase = active.runtimeState.phase;
        if (!['post_session', 'practice', 'recoverable_failure'].includes(phase)) {
          return {
            restored: true,
            completed: false,
            sessionId: active.plan.sessionId,
            courseId: course,
            phase,
            readyToStart: phase === 'playing',
          };
        }
        const context = {
          stored: { ...active, runtimeState: active.runtimeState },
          coursePackage: courseCatalog.loadCourse(course),
          events: store.listLearningEvents(active.plan.sessionId),
        };
        return { restored: true, ...publicState(context) };
      }
      const completed = store.readLatestCompletedSession(model.learnerId, course, catalogEntry.lessonId);
      if (completed) {
        const summary = store.readSessionSummary(completed.plan.sessionId);
        if (!summary) return { restored: false };
        return {
          restored: true,
          completed: true,
          sessionId: completed.plan.sessionId,
          courseId: course,
          phase: completed.runtimeState?.phase ?? 'completed',
          summary: summaryObject(courseCatalog.loadCourse(course), summary),
        };
      }
      return { restored: false };
    },

    start({ sessionId }: PostSessionRequest) {
      const context = load(sessionId);
      resumeFromFailureIfNeeded(context);
      const phase = context.stored.runtimeState.phase;
      if (phase === 'practice') return { started: false, ...publicState(context) };
      if (phase === 'post_session') return presentNext(context, `post-start-${createId()}`);
      if (phase === 'playing') {
        persist({ kind: 'post_session_started' }, context);
        return presentNext(context, `post-start-${createId()}`);
      }
      throw new PostSessionServiceError(409, '当前阶段不能开始课后复盘');
    },

    hint({ sessionId, requestId }: PostSessionRequest) {
      const context = load(sessionId);
      const id = nonEmpty(requestId, '请求标识', 200);
      if (requestedBefore(context.events, id)) return { recorded: false, ...publicState(context) };
      resumeFromFailureIfNeeded(context);
      const { interaction, related, presented, item } = currentInteraction(context);
      const hintCount = related.filter(event => event.kind === 'hint.given').length;
      if (hintCount >= Number(presented.payload.maximumHints || 0)) {
        throw new PostSessionServiceError(409, '本题提示次数已达到计划上限');
      }
      const event = resultValue(coordinator.createHintEvent({
        sessionPlan: context.stored.plan,
        sequence: context.stored.runtimeState.sequence,
        parentEventId: lastEvent(context.events)?.eventId,
        item,
        interactionId: interaction,
        requestId: id,
        hintNumber: hintCount + 1,
        strategy: tutorProfile.hintLadder[hintCount]?.strategy || tutorProfile.hintLadder.at(-1)?.strategy || item.prompt,
      }));
      persist({ kind: 'hint_recorded', interactionId: interaction, event }, context);
      return { recorded: true, ...publicState(context) };
    },

    async respond({ sessionId, requestId, response: rawResponse, speechInput: rawSpeech }: PostSessionRequest, { signal }: InvocationOptions = {}) {
      const context = load(sessionId);
      const id = nonEmpty(requestId, '请求标识', 200);
      const text = nonEmpty(rawResponse, '验证回答');
      const speechInput = normalizeSpeechInput(rawSpeech, text);
      if (requestedBefore(context.events, id)) return { recorded: false, ...publicState(context) };
      resumeFromFailureIfNeeded(context);
      const { interaction, related, presented, item } = currentInteraction(context);
      if (related.some(
        event => event.kind === 'learner.response' && typeof event.payload?.response === 'string',
      )) {
        throw new PostSessionServiceError(409, '本题已作答');
      }
      const hintCount = related.filter(event => event.kind === 'hint.given').length;
      const answer = resultValue(coordinator.createResponseEvent({
        sessionPlan: context.stored.plan,
        sequence: context.stored.runtimeState.sequence,
        parentEventId: lastEvent(context.events)?.eventId,
        item,
        interactionId: interaction,
        requestId: id,
        response: text,
        hintCount,
      }));
      if (speechInput) {
        const created: LearningEvent = { ...answer, eventId: `event_${createId()}`, kind: 'asr.transcript_created', actor: 'speech_runtime',
          payload: { ...speechInput, interactionId: interaction, eligibleForLearnerModelUpdate: false } };
        persist({ kind: 'record_event', event: created }, context);
        const sourceEventIds = [created.eventId];
        if (speechInput.corrected) {
          const corrected: LearningEvent = { ...created, eventId: `event_${createId()}`, kind: 'asr.transcript_corrected', actor: 'learner',
            sequence: context.stored.runtimeState.sequence, parentEventIds: [created.eventId], correctsEventId: created.eventId,
            payload: { ...created.payload, previousText: speechInput.originalText, revisedText: text } };
          persist({ kind: 'record_event', event: corrected }, context);
          sourceEventIds.push(corrected.eventId);
        }
        answer.sequence = context.stored.runtimeState.sequence;
        answer.parentEventIds = sourceEventIds.slice(-1);
        answer.payload.inputMode = 'confirmed_voice';
        answer.payload.speechInput = { ...speechInput, sourceEventIds };
      }
      persist({ kind: 'practice_response_recorded', interactionId: interaction, event: answer }, context);

      const ai = await runAI(
        {
          ...context,
          stored: {
            ...context.stored,
            plan: {
              ...context.stored.plan,
              learningObjectives: context.stored.plan.learningObjectives.filter(
                objective => objective.conceptId === item.conceptId,
              ),
              assessmentPlan: context.stored.plan.assessmentPlan.filter(
                assessment => assessment.assessmentId === item.assessmentId,
              ),
            },
          },
        },
        'evidence_proposal',
        JSON.stringify({ assessment: item, sourceEvents: [...related, answer] }),
        [
          `session-plan://${context.stored.plan.sessionId}`,
          `learning-event://${presented.eventId}`,
          `learning-event://${answer.eventId}`,
        ],
        signal,
      );
      const aiEvent = resultValue(coordinator.createAiCompletedEvent({
        sessionPlan: context.stored.plan,
        sequence: context.stored.runtimeState.sequence,
        parentEventId: lastEvent(context.events)?.eventId,
        interactionId: interaction,
        taskType: 'evidence_proposal',
        completion: ai.ok
          ? { status: 'completed', traceId: ai.value.trace.traceId, outcome: ai.value.trace.outcome }
          : { status: 'failed', failureCode: ai.error.code, recoverable: ai.error.recoverable },
      }));
      persist({ kind: 'record_event', event: aiEvent }, context);
      if (!ai.ok) {
        persist({ kind: 'recoverable_failure', failureCode: ai.error.code }, context);
        return { recorded: true, ...publicState(context) };
      }

      const learnerModel = learner();
      const sourceEventIds = new Set([...related, answer].map(event => event.eventId));
      if (ai.value.candidateEvidence.some(candidate =>
        candidate.conceptId !== item.conceptId ||
        candidate.sessionId !== context.stored.plan.sessionId ||
        candidate.learnerId !== learnerModel.learnerId ||
        candidate.eventIds.some(eventId => !sourceEventIds.has(eventId))
      )) {
        persist({ kind: 'recoverable_failure', failureCode: 'invalid_evidence_source' }, context);
        return { recorded: true, ...publicState(context) };
      }
      const evaluations = [];
      for (const candidate of ai.value.candidateEvidence) {
        store.saveLearningEvidence(candidate);
        const evaluation = resultValue(await evidenceEngine.evaluate(
          { candidate, sourceEvents: context.events, learnerModel, tutorProfile },
          { signal },
        ));
        store.saveLearningEvidence(evaluation.evidence);
        evaluations.push(evaluation);
      }
      const primary = evaluations.find(
        evaluation => evaluation.decision === 'accepted',
      ) ?? evaluations[0];
      if (!primary) throw new PostSessionServiceError(503, '证据判定没有产生结果');
      const graded = resultValue(coordinator.createGradedEvent({
        sessionPlan: context.stored.plan,
        sequence: context.stored.runtimeState.sequence,
        parentEventId: lastEvent(context.events)?.eventId,
        item,
        interactionId: interaction,
        grading: {
          judgment: primary.evidence.judgment,
          independence: primary.evidence.independence,
          confidence: primary.evidence.confidence,
          decision: primary.decision,
          evidenceId: primary.evidence.evidenceId,
          ruleId: primary.ruleId ?? 'unresolved-rule',
        },
      }));
      persist({ kind: 'record_event', event: graded }, context);
      return { recorded: true, ...publicState(context) };
    },

    next({ sessionId, requestId, action }: PostSessionRequest) {
      const context = load(sessionId);
      const id = nonEmpty(requestId, '请求标识', 200);
      const actionValue = action === 'skip' ? 'skip' : action === 'continue' ? 'continue' : undefined;
      if (!actionValue) throw new PostSessionServiceError(400, '课后操作无效');
      if (requestedBefore(context.events, id)) return { advanced: false, ...publicState(context) };
      resumeFromFailureIfNeeded(context);
      if (context.stored.runtimeState.phase === 'post_session') {
        return presentNext(context, id);
      }
      if (context.stored.runtimeState.phase !== 'practice') {
        throw new PostSessionServiceError(409, '当前阶段不能继续课后验证');
      }
      const { interaction, related, item } = currentInteraction(context);
      if (actionValue === 'skip') {
        if (related.some(
          event => event.kind === 'learner.response' && typeof event.payload?.response === 'string',
        )) {
          throw new PostSessionServiceError(409, '本题已作答，不能跳过');
        }
        const skip = resultValue(coordinator.createSkipEvent({
          sessionPlan: context.stored.plan,
          sequence: context.stored.runtimeState.sequence,
          parentEventId: lastEvent(context.events)?.eventId,
          item,
          interactionId: interaction,
          requestId: id,
        }));
        persist({ kind: 'record_event', event: skip }, context);
      }
      persist({ kind: 'return_to_post_session', interactionId: interaction }, context);
      return presentNext(context, `${id}-next`);
    },

    async finish({ sessionId, requestId }: PostSessionRequest, { signal }: InvocationOptions = {}) {
      const sid = nonEmpty(sessionId, 'Session 标识', 200);
      const id = nonEmpty(requestId, '请求标识', 200);
      const stored = store.readSession(sid);
      if (!stored) throw new PostSessionServiceError(404, '没有找到课后 Session');
      const events = store.listLearningEvents(sid);
      const coursePackage = courseCatalog.loadCourse(stored.plan.courseId);
      const alreadyFinished = requestedBefore(events, id) || stored.plan.status === 'completed' ||
        stored.runtimeState?.phase === 'completed';
      if (!stored.runtimeState && !alreadyFinished) {
        throw new PostSessionServiceError(404, '没有找到可恢复的课后 Session');
      }
      const context: SessionContext = { coursePackage, events, stored: {
        ...stored,
        runtimeState: stored.runtimeState ?? { sessionId: sid, phase: 'completed', sequence: (lastEvent(events)?.sequence ?? -1) + 1 },
      } };
      if (alreadyFinished) {
        const summary = store.readSessionSummary(sid);
        if (!summary) throw new PostSessionServiceError(503, '课后总结尚未生成');
        return { finished: true, ...summaryView(context, summary) };
      }
      resumeFromFailureIfNeeded(context);
      if (
        context.stored.runtimeState.phase === 'practice' &&
        context.stored.runtimeState.activeInteractionId
      ) {
        persist({
          kind: 'return_to_post_session',
          interactionId: context.stored.runtimeState.activeInteractionId,
        }, context);
      }
      if (context.stored.runtimeState.phase !== 'post_session') {
        throw new PostSessionServiceError(409, '只有课后阶段可以结束 Session');
      }

      const existing = store.readSessionSummary(sid);
      if (existing) {
        if (!completedEventExists(context)) {
          appendCompletedEvent(context, existing.mode, results(context),
            store.listLearningEvidence(sid).filter(evidence => evidence.status === 'accepted').length);
        }
        completePlan(context);
        return { finished: true, ...summaryView(context, existing) };
      }

      const resultsList = results(context);
      const accepted = store
        .listLearningEvidence(sid)
        .filter(evidence => evidence.status === 'accepted');
      const before = learner();
      let afterModel = before;
      if (accepted.length > 0) {
        const referenced = referencedEvidenceIds(before);
        if (accepted.some(evidence => !referenced.has(evidence.evidenceId))) {
          const built = resultValue(await evidenceEngine.buildLearnerRevision(
            {
              learnerModel: before,
              acceptedEvidence: accepted,
              sourceEvents: context.events,
              tutorProfile,
            },
            { signal },
          ));
          afterModel = built.revision === before.revision
            ? before
            : store.applyLearnerRevision(before.revision, built, accepted);
        }
      }

      const lesson = context.coursePackage.lessons.find(
        candidate => candidate.lessonId === stored.plan.lessonId,
      );
      const suggestions = resultValue(await evidenceEngine.buildReviewSuggestions(
        {
          learnerModel: afterModel,
          ...(lesson && lesson.conceptIds.length > 0 ? { conceptIds: lesson.conceptIds } : {}),
          now: now(),
        },
        { signal },
      ));
      const conceptTitles = Object.fromEntries(
        context.coursePackage.concepts.map(concept => [concept.conceptId, concept.title]),
      );
      const facts = coordinator.composeSessionFacts({
        sessionPlan: stored.plan,
        items: items(context),
        conceptTitles,
        results: resultsList,
        acceptedEvidence: accepted,
        stateChanges: diffStates(before, afterModel),
        reviewSuggestions: suggestions,
        language: context.coursePackage.course.profile.primaryLanguage,
      });
      const ai = await runAI(
        context,
        'session_summary',
        facts.summaryText,
        [
          `session-plan://${sid}`,
          `learner-model://${stored.plan.learnerId}/revisions/${before.revision}`,
        ],
        signal,
        before,
      );
      const aiEvent = resultValue(coordinator.createAiCompletedEvent({
        sessionPlan: stored.plan,
        sequence: context.stored.runtimeState.sequence,
        parentEventId: lastEvent(context.events)?.eventId,
        taskType: 'session_summary',
        completion: ai.ok
          ? { status: 'completed', traceId: ai.value.trace.traceId, outcome: ai.value.trace.outcome }
          : { status: 'failed', failureCode: ai.error.code, recoverable: ai.error.recoverable },
      }));
      persist({ kind: 'record_event', event: aiEvent }, context);
      const mode = ai.ok && ai.value.content ? 'ai_augmented' : 'deterministic_fallback';
      const summaryText = ai.ok && ai.value.content
        ? `${ai.value.content}\n\n${facts.summaryText}`
        : facts.summaryText;
      if (!completedEventExists(context)) {
        appendCompletedEvent(context, mode, resultsList, accepted.length);
      }
      const summary: SessionSummaryRecord = {
        sessionId: sid,
        learnerId: stored.plan.learnerId,
        mode,
        summaryText,
        reviewSuggestions: suggestions,
        generatedAt: now(),
        ...(ai.ok ? { aiTraceId: ai.value.trace.traceId } : {}),
      };
      store.saveSessionSummary(summary);
      completePlan(context);
      return { finished: true, ...summaryView(context, summary) };
    },
  };
}

export { PostSessionServiceError };
