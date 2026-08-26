import { randomUUID } from 'node:crypto';

class InSessionServiceError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = 'InSessionServiceError';
    this.statusCode = statusCode;
  }
}

function resultValue(result) {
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
  throw new InSessionServiceError(statusCode, result.error.message);
}

function integerPosition(value) {
  const position = Number(value);
  if (!Number.isFinite(position) || position < 0) {
    throw new InSessionServiceError(400, '播放位置必须是非负数');
  }
  return Math.round(position);
}

function nonEmpty(value, label, maximum = 4_000) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > maximum) {
    throw new InSessionServiceError(400, `${label}格式无效`);
  }
  return text;
}

function lastEvent(events) {
  return events.length > 0 ? events[events.length - 1] : undefined;
}

function eventId(createId) {
  return `event_${createId()}`;
}

function interactionId(createId) {
  return `interaction-${createId()}`;
}

function eventFor({ stored, events, kind, actor, conceptIds = [], payload, createId, now }) {
  const parent = lastEvent(events);
  return {
    schemaVersion: '1.0.0',
    eventId: eventId(createId),
    sessionId: stored.plan.sessionId,
    learnerId: stored.plan.learnerId,
    lessonId: stored.plan.lessonId,
    occurredAt: now(),
    sequence: stored.runtimeState.sequence,
    kind,
    actor,
    conceptIds: [...new Set(conceptIds)],
    parentEventIds: parent ? [parent.eventId] : [],
    payload,
  };
}

function requestedBefore(events, requestId) {
  return events.some(event => event.payload?.requestId === requestId);
}

function effectsForBrowser(effects) {
  return effects.flatMap(effect => {
    if (effect.kind === 'player.play' || effect.kind === 'player.pause') return [{ kind: effect.kind }];
    if (effect.kind === 'player.seek') return [{ kind: effect.kind, positionMs: effect.positionMs }];
    return [];
  });
}

function interactionSummary(stored, events) {
  const id = stored.runtimeState.activeInteractionId;
  if (!id) return null;
  const related = events.filter(event => event.payload?.interactionId === id);
  const latestText = [...related].reverse().find(
    event => event.kind === 'tutor.explanation' && typeof event.payload?.text === 'string',
  );
  const assessment = [...related].reverse().find(event => event.kind === 'assessment.presented');
  const prompt = [...related].reverse().find(event => event.kind === 'tutor.prompt');
  const answer = [...related].reverse().find(
    event => event.kind === 'learner.response' && event.payload?.phase === 'in_session',
  );
  return {
    interactionId: id,
    kind: stored.runtimeState.activeInteractionKind,
    phase: stored.runtimeState.phase,
    text: latestText?.payload?.text || prompt?.payload?.content || null,
    assessment: assessment
      ? {
          assessmentId: assessment.payload.assessmentId,
          prompt: assessment.payload.prompt,
          maximumHints: assessment.payload.maximumHints,
          hintCount: related.filter(event => event.kind === 'hint.given').length,
          answered: Boolean(answer),
        }
      : null,
    failureCode: stored.runtimeState.lastFailureCode || null,
  };
}

function publicState(stored, coursePackage, events, effects = []) {
  const segmentById = new Map(
    coursePackage.mediaSegments.map(segment => [segment.mediaSegmentId, segment]),
  );
  const triggered = new Set(events.flatMap(event =>
    event.kind === 'tutor.prompt' && event.payload?.source === 'session_plan'
      ? [event.payload.interventionId]
      : [],
  ));
  return {
    sessionId: stored.plan.sessionId,
    courseId: stored.plan.courseId,
    lessonId: stored.plan.lessonId,
    phase: stored.runtimeState.phase,
    sequence: stored.runtimeState.sequence,
    playbackPositionMs: stored.playbackPositionMs,
    activeInteraction: interactionSummary(stored, events),
    interventions: stored.plan.plannedInterventions.map(intervention => {
      const segment = segmentById.get(intervention.mediaSegmentId);
      return {
        interventionId: intervention.interventionId,
        mediaSegmentId: intervention.mediaSegmentId,
        startMs: segment?.startMs ?? 0,
        endMs: segment?.endMs ?? 0,
        condition: intervention.condition,
        action: intervention.action,
        triggered: triggered.has(intervention.interventionId),
      };
    }),
    effects,
  };
}

export function createInSessionService({
  store,
  runtime,
  aiHarness,
  courseCatalog,
  tutorProfile,
  createId = randomUUID,
  now = () => new Date().toISOString(),
}) {
  function load(sessionId) {
    const stored = store.readSession(nonEmpty(sessionId, 'Session 标识', 200));
    if (!stored?.runtimeState || stored.plan.status !== 'active') {
      throw new InSessionServiceError(404, '没有找到可恢复的课中 Session');
    }
    const coursePackage = courseCatalog.loadCourse(stored.plan.courseId);
    const events = store.listLearningEvents(stored.plan.sessionId);
    return { stored, coursePackage, events };
  }

  function persist(command, context, positionMs) {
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
      integerPosition(positionMs),
      now(),
    );
    context.stored = {
      ...context.stored,
      runtimeState: result.state,
      playbackPositionMs: integerPosition(positionMs),
      progressUpdatedAt: now(),
    };
    context.events.push(...appended);
    return result.effects;
  }

  function record(context, event, positionMs) {
    return persist({ kind: 'record_event', event }, context, positionMs);
  }

  function response(context, effects = []) {
    return publicState(
      context.stored,
      context.coursePackage,
      context.events,
      effectsForBrowser(effects),
    );
  }

  function learner() {
    const model = store.readLearner();
    if (!model) throw new InSessionServiceError(503, '本地学习者尚未初始化');
    return model;
  }

  async function runAI(context, taskType, userInput, contextRefs, signal) {
    return aiHarness.executeTeachingTask({
      taskType,
      sessionPlan: context.stored.plan,
      coursePackage: context.coursePackage,
      learnerModel: learner(),
      tutorProfile,
      contextRefs,
      ...(userInput ? { userInput } : {}),
    }, { signal });
  }

  return {
    restore(courseId) {
      const course = nonEmpty(courseId, '课程标识', 200);
      const catalogEntry = courseCatalog.listCourses().find(item => item.courseId === course);
      if (!catalogEntry) throw new InSessionServiceError(404, '课程不存在');
      const model = learner();
      const stored = store.readLatestActiveSession(model.learnerId, course, catalogEntry.lessonId);
      if (!stored?.runtimeState) return { restored: false };
      const context = {
        stored,
        coursePackage: courseCatalog.loadCourse(course),
        events: store.listLearningEvents(stored.plan.sessionId),
      };
      return { restored: true, ...response(context) };
    },

    progress({ sessionId, positionMs, playback, requestId }) {
      const context = load(sessionId);
      const position = integerPosition(positionMs);
      const id = nonEmpty(requestId, '请求标识', 200);
      if (requestedBefore(context.events, id)) return { recorded: false, ...response(context) };
      if (!['playing', 'paused', 'progress'].includes(playback)) {
        throw new InSessionServiceError(400, '播放状态无效');
      }
      if (playback === 'progress') {
        store.updateSessionProgress(
          context.stored.plan.sessionId,
          context.stored.runtimeState,
          position,
          now(),
        );
        context.stored = { ...context.stored, playbackPositionMs: position, progressUpdatedAt: now() };
        return { recorded: true, ...response(context) };
      }
      const kind = playback === 'playing' ? 'playback.started' : 'playback.paused';
      const event = eventFor({
        stored: context.stored,
        events: context.events,
        kind,
        actor: 'tutor_runtime',
        conceptIds: context.stored.plan.learningObjectives.map(item => item.conceptId),
        payload: { phase: 'in_session', positionMs: position, requestId: id },
        createId,
        now,
      });
      const effects = persist(
        playback === 'playing'
          ? { kind: 'playback_started', positionMs: position, event }
          : { kind: 'playback_paused', positionMs: position, event },
        context,
        position,
      );
      return { recorded: true, ...response(context, effects) };
    },

    listen({ sessionId, positionMs, action }) {
      const context = load(sessionId);
      const position = integerPosition(positionMs);
      if (action === 'start') {
        const id = interactionId(createId);
        const effects = persist(
          { kind: 'learner_started_speaking', interactionId: id, positionMs: position },
          context,
          position,
        );
        return response(context, effects);
      }
      if (action === 'cancel') {
        const id = context.stored.runtimeState.activeInteractionId;
        if (!id) return response(context);
        const effects = persist(
          { kind: 'learner_cancelled_speaking', interactionId: id },
          context,
          position,
        );
        return response(context, effects);
      }
      throw new InSessionServiceError(400, '倾听操作无效');
    },

    async ask({ sessionId, requestId, text, positionMs, speechInput }, { signal } = {}) {
      const context = load(sessionId);
      const id = nonEmpty(requestId, '请求标识', 200);
      const question = nonEmpty(text, '问题');
      const position = integerPosition(positionMs);
      if (requestedBefore(context.events, id)) return { recorded: false, ...response(context) };
      if (speechInput && (
        speechInput.source !== 'live_asr' ||
        speechInput.confirmationStatus !== 'learner_confirmed'
      )) {
        throw new InSessionServiceError(400, '语音候选必须由学习者确认后才能提问');
      }
      const interaction = context.stored.runtimeState.activeInteractionId || interactionId(createId);
      if (!interaction) throw new InSessionServiceError(409, '倾听状态缺少互动标识');
      const currentSegment = context.coursePackage.mediaSegments.find(segment =>
        segment.lessonId === context.stored.plan.lessonId &&
        position >= segment.startMs &&
        position <= segment.endMs,
      );
      const conceptIds = currentSegment?.conceptIds.length
        ? currentSegment.conceptIds
        : context.stored.plan.learningObjectives.map(item => item.conceptId);

      if (speechInput) {
        const created = eventFor({
          stored: context.stored,
          events: context.events,
          kind: 'asr.transcript_created',
          actor: 'speech_runtime',
          conceptIds,
          payload: {
            phase: 'in_session',
            interactionId: interaction,
            providerMode: speechInput.providerMode,
            confirmationStatus: speechInput.confirmationStatus,
            originalText: speechInput.originalText || question,
            finalText: question,
            eligibleForLearnerModelUpdate: false,
          },
          createId,
          now,
        });
        record(context, created, position);
        if (speechInput.corrected) {
          const corrected = eventFor({
            stored: context.stored,
            events: context.events,
            kind: 'asr.transcript_corrected',
            actor: 'learner',
            conceptIds,
            payload: {
              phase: 'in_session',
              interactionId: interaction,
              previousText: speechInput.originalText || question,
              revisedText: question,
              source: 'learner_confirmation',
              eligibleForLearnerModelUpdate: false,
            },
            createId,
            now,
          });
          record(context, corrected, position);
        }
      }

      const questionEvent = eventFor({
        stored: context.stored,
        events: context.events,
        kind: 'learner.question',
        actor: 'learner',
        conceptIds,
        payload: {
          phase: 'in_session',
          interactionId: interaction,
          requestId: id,
          text: question,
          positionMs: position,
          inputMode: speechInput ? 'confirmed_voice' : 'text',
          eligibleForLearnerModelUpdate: false,
        },
        createId,
        now,
      });
      let effects = persist({
        kind: 'learner_asked_question',
        interactionId: interaction,
        positionMs: position,
        event: questionEvent,
        taskRef: `in-session-question://${interaction}`,
      }, context, position);

      const ai = await runAI(
        context,
        'in_session_question',
        question,
        [
          `session-plan://${context.stored.plan.sessionId}`,
          `learning-event://${questionEvent.eventId}`,
          ...(currentSegment
            ? [`media-segment://${currentSegment.mediaSegmentId}`]
            : []),
        ],
        signal,
      );
      const aiEvent = eventFor({
        stored: context.stored,
        events: context.events,
        kind: 'ai.call_completed',
        actor: 'ai_harness',
        conceptIds,
        payload: ai.ok
          ? {
              phase: 'in_session', interactionId: interaction, taskType: 'in_session_question',
              traceId: ai.value.trace.traceId, status: 'completed', outcome: ai.value.trace.outcome,
            }
          : {
              phase: 'in_session', interactionId: interaction, taskType: 'in_session_question',
              status: 'failed', failureCode: ai.error.code, recoverable: ai.error.recoverable,
            },
        createId,
        now,
      });
      record(context, aiEvent, position);
      if (!ai.ok) {
        effects = persist(
          { kind: 'recoverable_failure', failureCode: ai.error.code },
          context,
          position,
        );
        return { recorded: true, ...response(context, effects) };
      }
      const explanation = eventFor({
        stored: context.stored,
        events: context.events,
        kind: 'tutor.explanation',
        actor: 'tutor_runtime',
        conceptIds,
        payload: {
          phase: 'in_session',
          interactionId: interaction,
          text: ai.value.content,
          resultRef: ai.value.trace.outputRef || `ai-output://${ai.value.trace.traceId}`,
          actionProposals: ai.value.actionProposals,
          eligibleForLearnerModelUpdate: false,
        },
        createId,
        now,
      });
      effects = [
        ...effects,
        ...persist({
          kind: 'ai_result_received',
          interactionId: interaction,
          resultRef: explanation.payload.resultRef,
          event: explanation,
        }, context, position),
      ];
      return { recorded: true, ...response(context, effects) };
    },

    intervene({ sessionId, interventionId: requestedId, positionMs, requestId }) {
      const context = load(sessionId);
      const id = nonEmpty(requestId, '请求标识', 200);
      if (requestedBefore(context.events, id)) return { triggered: false, ...response(context) };
      const intervention = context.stored.plan.plannedInterventions.find(
        item => item.interventionId === requestedId,
      );
      if (!intervention) throw new InSessionServiceError(400, '介入不属于本次 Session Plan');
      const alreadyTriggered = context.events.some(event =>
        event.kind === 'tutor.prompt' && event.payload?.interventionId === requestedId,
      );
      if (alreadyTriggered) return { triggered: false, ...response(context) };
      const segment = context.coursePackage.mediaSegments.find(
        item => item.mediaSegmentId === intervention.mediaSegmentId,
      );
      const position = integerPosition(positionMs);
      if (!segment || position < segment.startMs || position > segment.endMs) {
        throw new InSessionServiceError(409, '当前播放位置尚未满足计划介入范围');
      }
      const interaction = interactionId(createId);
      const event = eventFor({
        stored: context.stored,
        events: context.events,
        kind: 'tutor.prompt',
        actor: 'tutor_runtime',
        conceptIds: segment.conceptIds,
        payload: {
          phase: 'in_session', interactionId: interaction, requestId: id,
          source: 'session_plan', interventionId: requestedId,
          mediaSegmentId: segment.mediaSegmentId, positionMs: position,
          condition: intervention.condition, content: intervention.action,
        },
        createId,
        now,
      });
      const effects = persist({
        kind: 'planned_intervention_started',
        interactionId: interaction,
        interventionId: requestedId,
        positionMs: position,
        event,
      }, context, position);
      return { triggered: true, ...response(context, effects) };
    },

    async practice({ sessionId, requestId, assessmentId, positionMs }, { signal } = {}) {
      const context = load(sessionId);
      const id = nonEmpty(requestId, '请求标识', 200);
      const position = integerPosition(positionMs);
      if (requestedBefore(context.events, id)) return { recorded: false, ...response(context) };
      let interaction = context.stored.runtimeState.activeInteractionId;
      let effects = [];
      if (context.stored.runtimeState.phase === 'playing') {
        interaction = interactionId(createId);
        const requestEvent = eventFor({
          stored: context.stored, events: context.events, kind: 'learner.question', actor: 'learner',
          conceptIds: context.stored.plan.learningObjectives.map(item => item.conceptId),
          payload: { phase: 'in_session', interactionId: interaction, requestId: id, text: 'request_practice', positionMs: position, eligibleForLearnerModelUpdate: false },
          createId, now,
        });
        effects.push(...persist({
          kind: 'learner_asked_question', interactionId: interaction, positionMs: position,
          event: requestEvent, taskRef: `practice-generation://${interaction}`,
        }, context, position));
      }
      if (!interaction || context.stored.runtimeState.phase !== 'learner_question' && context.stored.runtimeState.phase !== 'tutor_intervention') {
        throw new InSessionServiceError(409, '当前互动不能开始练习');
      }
      const assessment = context.stored.plan.assessmentPlan.find(
        item => !assessmentId || item.assessmentId === assessmentId,
      );
      if (!assessment) throw new InSessionServiceError(400, '练习不属于本次 Session Plan');
      if (context.stored.runtimeState.phase === 'learner_question') {
        const ai = await runAI(context, 'practice_generation', undefined, [
          `session-plan://${context.stored.plan.sessionId}`,
          `learning-event://${lastEvent(context.events).eventId}`,
        ], signal);
        const aiEvent = eventFor({
          stored: context.stored, events: context.events, kind: 'ai.call_completed', actor: 'ai_harness',
          conceptIds: [assessment.conceptId],
          payload: ai.ok
            ? { phase: 'in_session', interactionId: interaction, taskType: 'practice_generation', traceId: ai.value.trace.traceId, status: 'completed', outcome: ai.value.trace.outcome }
            : { phase: 'in_session', interactionId: interaction, taskType: 'practice_generation', status: 'failed', failureCode: ai.error.code, recoverable: ai.error.recoverable },
          createId, now,
        });
        record(context, aiEvent, position);
        if (!ai.ok) {
          effects = persist({ kind: 'recoverable_failure', failureCode: ai.error.code }, context, position);
          return { recorded: true, ...response(context, effects) };
        }
        const promptEvent = eventFor({
          stored: context.stored, events: context.events, kind: 'tutor.prompt', actor: 'tutor_runtime',
          conceptIds: [assessment.conceptId],
          payload: { phase: 'in_session', interactionId: interaction, source: 'practice_generation', content: assessment.purpose, resultRef: ai.value.trace.outputRef || `ai-output://${ai.value.trace.traceId}` },
          createId, now,
        });
        effects.push(...persist({
          kind: 'ai_result_received', interactionId: interaction,
          resultRef: promptEvent.payload.resultRef, event: promptEvent,
        }, context, position));
      }
      const presented = eventFor({
        stored: context.stored, events: context.events, kind: 'assessment.presented', actor: 'tutor_runtime',
        conceptIds: [assessment.conceptId],
        payload: {
          phase: 'in_session', interactionId: interaction, requestId: id,
          assessmentId: assessment.assessmentId, prompt: assessment.purpose,
          successCriteria: assessment.successCriteria, maximumHints: assessment.maximumHints,
          eligibleForLearnerModelUpdate: false,
        },
        createId, now,
      });
      effects.push(...persist({
        kind: 'practice_started', interactionId: interaction,
        assessmentId: assessment.assessmentId, event: presented,
      }, context, position));
      return { recorded: true, ...response(context, effects) };
    },

    hint({ sessionId, requestId, positionMs }) {
      const context = load(sessionId);
      const id = nonEmpty(requestId, '请求标识', 200);
      const interaction = context.stored.runtimeState.activeInteractionId;
      if (!interaction) throw new InSessionServiceError(409, '当前没有练习');
      if (requestedBefore(context.events, id)) return { recorded: false, ...response(context) };
      const related = context.events.filter(event => event.payload?.interactionId === interaction);
      const presented = related.find(event => event.kind === 'assessment.presented');
      if (!presented) throw new InSessionServiceError(409, '当前没有已展示的练习');
      const hintCount = related.filter(event => event.kind === 'hint.given').length;
      if (hintCount >= Number(presented.payload.maximumHints || 0)) {
        throw new InSessionServiceError(409, '本题提示次数已达到计划上限');
      }
      const event = eventFor({
        stored: context.stored, events: context.events, kind: 'hint.given', actor: 'tutor_runtime',
        conceptIds: presented.conceptIds,
        payload: {
          phase: 'in_session', interactionId: interaction, requestId: id,
          assessmentId: presented.payload.assessmentId, hintNumber: hintCount + 1,
          strategy: tutorProfile.hintLadder[hintCount]?.strategy || tutorProfile.hintLadder.at(-1)?.strategy,
          eligibleForLearnerModelUpdate: false,
        },
        createId, now,
      });
      const effects = persist({ kind: 'hint_recorded', interactionId: interaction, event }, context, positionMs);
      return { recorded: true, ...response(context, effects) };
    },

    respond({ sessionId, requestId, response: rawResponse, positionMs }) {
      const context = load(sessionId);
      const id = nonEmpty(requestId, '请求标识', 200);
      const text = nonEmpty(rawResponse, '练习回答');
      const interaction = context.stored.runtimeState.activeInteractionId;
      if (!interaction) throw new InSessionServiceError(409, '当前没有练习');
      if (requestedBefore(context.events, id)) return { recorded: false, ...response(context) };
      const related = context.events.filter(event => event.payload?.interactionId === interaction);
      const presented = related.find(event => event.kind === 'assessment.presented');
      if (!presented) throw new InSessionServiceError(409, '当前没有已展示的练习');
      const answer = eventFor({
        stored: context.stored, events: context.events, kind: 'learner.response', actor: 'learner',
        conceptIds: presented.conceptIds,
        payload: {
          phase: 'in_session', interactionId: interaction, requestId: id,
          assessmentId: presented.payload.assessmentId, response: text,
          hintCount: related.filter(event => event.kind === 'hint.given').length,
          resultStatus: 'ungraded', eligibleForLearnerModelUpdate: false,
        },
        createId, now,
      });
      let effects = persist({ kind: 'practice_response_recorded', interactionId: interaction, event: answer }, context, positionMs);
      const graded = eventFor({
        stored: context.stored, events: context.events, kind: 'assessment.graded', actor: 'tutor_runtime',
        conceptIds: presented.conceptIds,
        payload: {
          phase: 'in_session', interactionId: interaction,
          assessmentId: presented.payload.assessmentId, resultStatus: 'not_evaluated',
          reason: 'evidence_engine_deferred_to_phase_4_4', eligibleForLearnerModelUpdate: false,
        },
        createId, now,
      });
      effects = [...effects, ...record(context, graded, positionMs)];
      return { recorded: true, ...response(context, effects) };
    },

    review({ sessionId, requestId, mediaSegmentId, positionMs }) {
      const context = load(sessionId);
      const id = nonEmpty(requestId, '请求标识', 200);
      const interaction = context.stored.runtimeState.activeInteractionId;
      if (!interaction) throw new InSessionServiceError(409, '当前没有可回看的互动');
      if (requestedBefore(context.events, id)) return { recorded: false, ...response(context) };
      const segment = context.coursePackage.mediaSegments.find(item => item.mediaSegmentId === mediaSegmentId);
      if (!segment) throw new InSessionServiceError(400, '回看片段不存在');
      const resumePosition = context.stored.runtimeState.resumePositionMs ?? integerPosition(positionMs);
      const event = eventFor({
        stored: context.stored, events: context.events, kind: 'playback.seeked', actor: 'tutor_runtime',
        conceptIds: segment.conceptIds,
        payload: {
          phase: 'in_session', interactionId: interaction, requestId: id,
          reason: 'review', mediaSegmentId, fromPositionMs: integerPosition(positionMs),
          toPositionMs: segment.startMs, resumePositionMs: resumePosition,
        },
        createId, now,
      });
      const effects = persist({
        kind: 'review_requested', interactionId: interaction,
        mediaSegmentId, positionMs: segment.startMs, event,
      }, context, segment.startMs);
      return { recorded: true, ...response(context, effects) };
    },

    resume({ sessionId, requestId, positionMs }) {
      const context = load(sessionId);
      const id = nonEmpty(requestId, '请求标识', 200);
      if (requestedBefore(context.events, id)) return { resumed: false, ...response(context) };
      let effects = [];
      if (context.stored.runtimeState.phase === 'recoverable_failure') {
        effects.push(...persist({ kind: 'resume_after_failure' }, context, positionMs));
      }
      const interaction = context.stored.runtimeState.activeInteractionId;
      if (!interaction) return { resumed: false, ...response(context, effects) };
      const target = context.stored.runtimeState.resumePositionMs ?? integerPosition(positionMs);
      const event = eventFor({
        stored: context.stored, events: context.events, kind: 'playback.started', actor: 'tutor_runtime',
        conceptIds: context.stored.plan.learningObjectives.map(item => item.conceptId),
        payload: {
          phase: 'in_session', interactionId: interaction, requestId: id,
          positionMs: target, reason: 'interaction_completed',
        },
        createId, now,
      });
      effects.push(...persist({
        kind: 'resume_playback', interactionId: interaction, positionMs: target, event,
      }, context, target));
      return { resumed: true, ...response(context, effects) };
    },
  };
}

export { InSessionServiceError };
