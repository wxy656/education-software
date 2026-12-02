import { randomUUID } from 'node:crypto';
import type { CoursePackage, LearningEvent, MemoryContext, MemorySource, TeachingDialogue, TutorProfile } from '@education-software/contracts';
import type { CourseCatalog } from '../src/course-catalog/catalog.js';
import type { LocalDataStore } from '../src/local-data/index.js';
import type { AIHarnessPort, InvocationOptions, ModuleResult, RuntimeEffect, TeachingTaskRequest, TutorRuntimeCommand } from '../src/modules/index.js';
import type { DeterministicTutorRuntime } from '../src/tutor-runtime/index.js';
import { normalizeSpeechInput } from './speech-input.js';
import { consolidateTeachingMemory } from '../src/memory/consolidate.js';
import { recallTeachingMemory } from '../src/memory/recall.js';
import { currentDialogue, latestUnfinishedDialogue, dialogueScope, acceptedDialogueEvent, projectTeachingEvent, legacyDialogueEvent, type SessionContext, type DialogueAction } from './teaching-dialogue.js';

interface InSessionRequest {
  sessionId?: unknown;
  requestId?: unknown;
  positionMs?: unknown;
  text?: unknown;
  response?: unknown;
  speechInput?: unknown;
  intent?: unknown;
  action?: unknown;
  dialogueId?: unknown;
  assessmentId?: unknown;
  interventionId?: unknown;
  mediaSegmentId?: unknown;
  playback?: unknown;
  skipped?: unknown;
}

type SpeechInput = ReturnType<typeof normalizeSpeechInput>;
type AssessmentBasis = NonNullable<TeachingDialogue['originalQuestion']>['assessmentBasis'];
type PreparedBasis = NonNullable<CoursePackage['mediaSegments'][number]['questionCue']>['assessmentBasis'];
type BrowserEffect = Extract<RuntimeEffect, { kind: 'player.play' | 'player.pause' | 'player.seek' }>;
interface InSessionContext extends SessionContext {
  memoryOrganizationFailed?: boolean;
  memoryRecall?: Pick<MemoryContext, 'gaps' | 'omitted' | 'uncoveredEvents' | 'budgetChars' | 'usedChars'> & {
    selectedRefs: string[];
    materialSources: { ref: string; revision: string }[];
  };
}

class InSessionServiceError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = 'InSessionServiceError';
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
  throw new InSessionServiceError(statusCode, result.error.message);
}

function integerPosition(value: unknown) {
  const position = Number(value);
  if (!Number.isFinite(position) || position < 0) {
    throw new InSessionServiceError(400, '播放位置必须是非负数');
  }
  return Math.round(position);
}

function nonEmpty(value: unknown, label: string, maximum = 4_000) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > maximum) {
    throw new InSessionServiceError(400, `${label}格式无效`);
  }
  return text;
}

function lastEvent(events: LearningEvent[]) {
  return events.length > 0 ? events[events.length - 1] : undefined;
}

function eventId(createId: () => string) {
  return `event_${createId()}`;
}

function interactionId(createId: () => string) {
  return `interaction-${createId()}`;
}

function eventFor<T extends LearningEvent['payload']>({ stored, events, kind, actor, conceptIds = [], payload, createId, now }: {
  stored: SessionContext['stored']; events: LearningEvent[]; kind: LearningEvent['kind']; actor: LearningEvent['actor'];
  conceptIds?: string[]; payload: T; createId: () => string; now: () => string;
}): LearningEvent & { payload: T & LearningEvent['payload'] } {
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

function requestedBefore(events: LearningEvent[], requestId: string) {
  return events.some(event => event.payload?.requestId === requestId);
}

function effectsForBrowser(effects: RuntimeEffect[]) {
  return effects.filter((effect): effect is BrowserEffect =>
    effect.kind === 'player.play' || effect.kind === 'player.pause' || effect.kind === 'player.seek');
}

function interactionSummary(stored: SessionContext['stored'], events: LearningEvent[]) {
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

function publicState(stored: SessionContext['stored'], coursePackage: CoursePackage, events: LearningEvent[], effects: BrowserEffect[]) {
  const segmentById = new Map(
    coursePackage.mediaSegments.map(segment => [segment.mediaSegmentId, segment]),
  );
  return {
    sessionId: stored.plan.sessionId,
    courseId: stored.plan.courseId,
    lessonId: stored.plan.lessonId,
    phase: stored.runtimeState.phase,
    sequence: stored.runtimeState.sequence,
    playbackPositionMs: stored.playbackPositionMs,
    activeInteraction: interactionSummary(stored, events),
    interventions: stored.plan.plannedInterventions.flatMap(intervention => {
      const segment = segmentById.get(intervention.mediaSegmentId);
      if (!segment?.questionCue) return [];
      const startMs = segment.questionCue.atMs;
      const endMs = startMs + 10000;
      const lastPrompt = events.findLastIndex(event => event.kind === 'tutor.prompt' && event.payload?.interventionId === intervention.interventionId);
      const leftWindow = events.slice(lastPrompt + 1).some(event => {
        const position = event.payload?.positionMs;
        return typeof position === 'number' && (position < startMs || position >= endMs);
      });
      return [{
        interventionId: intervention.interventionId,
        mediaSegmentId: intervention.mediaSegmentId,
        atMs: segment.questionCue.atMs,
        startMs,
        endMs,
        condition: intervention.condition,
        action: segment.questionCue.question,
        triggered: lastPrompt >= 0 && !leftWindow,
      }];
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
}: {
  store: LocalDataStore;
  runtime: DeterministicTutorRuntime;
  aiHarness: AIHarnessPort;
  courseCatalog: Pick<CourseCatalog, 'listCourses' | 'loadCourse'> & Partial<Pick<CourseCatalog, 'readMaterialContent'>>;
  tutorProfile: TutorProfile;
  createId?: () => string;
  now?: () => string;
}) {
  function load(sessionId: unknown): InSessionContext {
    const stored = store.readSession(nonEmpty(sessionId, 'Session 标识', 200));
    if (!stored?.runtimeState || stored.plan.status !== 'active') {
      throw new InSessionServiceError(404, '没有找到可恢复的课中 Session');
    }
    const coursePackage = courseCatalog.loadCourse(stored.plan.courseId);
    const events = store.listLearningEvents(stored.plan.sessionId);
    const context: InSessionContext = { stored: { ...stored, runtimeState: stored.runtimeState }, coursePackage, events };
    if (stored.runtimeState.activeInteractionId && !currentDialogue(store, context)) {
      const event = legacyDialogueEvent({ context, createId, now });
      if (event) record(context, event, stored.playbackPositionMs);
    }
    organize(context);
    return context;
  }

  function organize(context: InSessionContext) {
    const scope = dialogueScope(context, context.stored.playbackPositionMs);
    if (!scope) return;
    try {
      consolidateTeachingMemory({ store, scope, createId, now });
      context.memoryOrganizationFailed = false;
    } catch {
      context.memoryOrganizationFailed = true;
    }
  }

  function persist(command: TutorRuntimeCommand, context: InSessionContext, positionMs: unknown) {
    let result = resultValue(runtime.advance({
      state: context.stored.runtimeState,
      sessionPlan: context.stored.plan,
      command,
    }));
    const appended = result.effects.flatMap(effect =>
      effect.kind === 'event.append' ? [effect.event] : [],
    );
    const nextContext = { ...context, events: [...context.events, ...appended], stored: {
      ...context.stored,
      runtimeState: result.state,
      playbackPositionMs: integerPosition(positionMs),
      progressUpdatedAt: now(),
    } };
    const dialogue = currentDialogue(store, context);
    for (const event of appended) {
      if (dialogue && event.kind !== 'dialogue.action_accepted') event.dialogueId = dialogue.dialogueId;
      const action = projectTeachingEvent({ store, context: nextContext, event, createId, now });
      if (action) {
        const projected = resultValue(runtime.advance({ state: result.state, sessionPlan: context.stored.plan,
          command: { kind: 'record_event', event: action } }));
        result = { state: projected.state, effects: [...result.effects, ...projected.effects] };
        appended.push(action);
        nextContext.events.push(action);
      }
    }
    store.commitTeachingMemory({ events: appended, progress: {
      sessionId: context.stored.plan.sessionId, runtimeState: result.state,
      positionMs: integerPosition(positionMs), updatedAt: now(),
    } });
    context.stored = { ...nextContext.stored, runtimeState: result.state };
    context.events = nextContext.events;
    organize(context);
    return result.effects;
  }

  function questionBasis(context: InSessionContext, basis: PreparedBasis): AssessmentBasis {
    if (!basis) return { status: 'insufficient' };
    const lesson = context.coursePackage.lessons.find(item => item.lessonId === context.stored.plan.lessonId);
    const sources = basis.sourceRefs.flatMap((ref): MemorySource[] => {
      const material = context.coursePackage.materials.find(item => lesson?.materialIds.includes(item.materialId) &&
        (item.mediaRef === ref || item.source?.ref === ref));
      const revision = material?.source?.revision || material?.source?.contentHash;
      return material && revision ? [{ kind: 'material', materialId: material.materialId, ref, revision }] : [];
    });
    return sources.length > 0 && sources.length === basis.sourceRefs.length
      ? { status: 'available', criteria: basis.criteria, sources }
      : { status: 'insufficient' };
  }

  function record(context: InSessionContext, event: LearningEvent, positionMs: unknown) {
    return persist({ kind: 'record_event', event }, context, positionMs);
  }

  function response(context: InSessionContext, effects: RuntimeEffect[] = []) {
    const state = publicState(
      context.stored,
      context.coursePackage,
      context.events,
      effectsForBrowser(effects),
    );
    const dialogue = currentDialogue(store, context);
    if (dialogue && state.activeInteraction) {
      const related = context.events.filter(event => event.dialogueId === dialogue.dialogueId);
      const text = related.findLast(event => ['tutor.explanation', 'tutor.prompt'].includes(event.kind));
      state.activeInteraction.text = text?.payload.text || text?.payload.content || dialogue.originalQuestion?.text || null;
      const original = dialogue.originalQuestion;
      if (original) {
        const presented = context.events.find(event => event.eventId === original.presentedEventId);
        state.activeInteraction.assessment = { assessmentId: original.questionId,
          prompt: original.text, maximumHints: presented?.payload.maximumHints || 0,
          hintCount: dialogue.helpProgress.presentationEventIds.length,
          answered: original.status === 'answered' };
      }
    }
    return {
      ...state,
      memoryOrganizationFailed: Boolean(context.memoryOrganizationFailed),
      dialogue: dialogue ?? null,
      resumableDialogue: latestUnfinishedDialogue(store, context) ?? null,
      dialogues: store.listTeachingDialogues(context.stored.plan.sessionId)
        .map(({ dialogueId, goal, status }) => ({ dialogueId, goal, status })),
    };
  }

  function saveDialogue(context: InSessionContext, dialogue: TeachingDialogue, action: DialogueAction, requestId?: string) {
    const current = store.readTeachingDialogue(context.stored.plan.sessionId, dialogue.dialogueId);
    const event = acceptedDialogueEvent({ context, dialogue, current, action, createId, now, requestId });
    record(context, event, context.stored.playbackPositionMs);
  }

  function openDialogue(context: InSessionContext, position: number, selectedDialogue?: TeachingDialogue) {
    if (!['playing', 'listening'].includes(context.stored.runtimeState.phase)) return [];
    const current = selectedDialogue || latestUnfinishedDialogue(store, context);
    if (!current) return [];
    const dialogue = { ...current, status: 'active' as const };
    const event = acceptedDialogueEvent({ context, dialogue, current,
      action: current.status === 'active' ? 'updated' : 'resumed', createId, now });
    event.payload.interactionId = dialogue.dialogueId;
    return persist({ kind: 'dialogue_opened', interactionId: dialogue.dialogueId, positionMs: position, event }, context, position);
  }

  function recordSpeech(context: InSessionContext, speechInput: SpeechInput, text: string, conceptIds: string[], interaction: string, position: number) {
    if (!speechInput) return;
    const sourceEventIds = [];
    const created = eventFor({ stored: context.stored, events: context.events,
      kind: 'asr.transcript_created', actor: 'speech_runtime', conceptIds,
      payload: { phase: 'in_session', interactionId: interaction,
        ...speechInput,
        eligibleForHighWeightEvidence: false, eligibleForLearnerModelUpdate: false }, createId, now });
    record(context, created, position);
    sourceEventIds.push(created.eventId);
    if (speechInput.corrected) {
      const corrected = eventFor({ stored: context.stored, events: context.events,
        kind: 'asr.transcript_corrected', actor: 'learner', conceptIds,
        payload: { ...speechInput, phase: 'in_session', interactionId: interaction, previousText: speechInput.originalText,
          revisedText: text, source: 'learner_confirmation', eligibleForLearnerModelUpdate: false }, createId, now });
      corrected.correctsEventId = created.eventId;
      record(context, corrected, position);
      sourceEventIds.push(corrected.eventId);
    }
    return { ...speechInput, sourceEventIds };
  }

  function learner() {
    const model = store.readLearner();
    if (!model) throw new InSessionServiceError(503, '本地学习者尚未初始化');
    return model;
  }

  async function runAI(context: InSessionContext, taskType: TeachingTaskRequest['taskType'],
    userInput: string | undefined, contextRefs: string[], signal?: AbortSignal,
    stream: InvocationOptions = {}, answerContext?: TeachingTaskRequest['answerContext']) {
    const dialogue = currentDialogue(store, context);
    const scope = dialogue?.scope ?? dialogueScope(context, context.stored.playbackPositionMs);
    const memoryContext = scope ? await recallTeachingMemory({
      scope,
      positionMs: context.stored.playbackPositionMs, dialogue,
      dialogues: store.listTeachingDialogues(context.stored.plan.sessionId),
      events: context.events, sessionMemory: store.readSessionMemory(context.stored.plan.sessionId),
      evidence: store.listLearningEvidence(context.stored.plan.sessionId),
      coursePackage: context.coursePackage, userInput,
      readMaterialContent: courseCatalog.readMaterialContent?.bind(courseCatalog),
    }) : undefined;
    signal?.throwIfAborted();
    const selectedRefs = memoryContext?.items.map(item => item.ref) ?? [];
    if (memoryContext) context.memoryRecall = { selectedRefs, materialSources: memoryContext.items
      .flatMap(item => item.kind === 'subtitle' || item.kind === 'handout'
        ? [{ ref: item.ref, revision: item.value.revision }] : []),
      gaps: memoryContext.gaps, omitted: memoryContext.omitted, uncoveredEvents: memoryContext.uncoveredEvents,
      budgetChars: memoryContext.budgetChars, usedChars: memoryContext.usedChars };
    return aiHarness.executeTeachingTask({
      taskType,
      sessionPlan: context.stored.plan,
      coursePackage: context.coursePackage,
      learnerModel: learner(),
      tutorProfile,
      contextRefs: [...new Set([...contextRefs, ...selectedRefs])],
      memoryContext,
      ...(answerContext ? { answerContext } : {}),
      ...(userInput ? { userInput } : {}),
    }, { signal, ...stream });
  }

  return {
    restore(courseId: unknown) {
      const course = nonEmpty(courseId, '课程标识', 200);
      const catalogEntry = courseCatalog.listCourses().find(item => item.courseId === course);
      if (!catalogEntry) throw new InSessionServiceError(404, '课程不存在');
      const model = learner();
      const stored = store.readLatestActiveSession(model.learnerId, course, catalogEntry.lessonId);
      if (!stored?.runtimeState) return { restored: false };
      const context = load(stored.plan.sessionId);
      return { restored: true, ...response(context) };
    },

    dialogue({ sessionId, positionMs, requestId, action, dialogueId }: InSessionRequest) {
      let context = load(sessionId);
      const position = integerPosition(positionMs);
      const id = nonEmpty(requestId, '请求标识', 200);
      if (requestedBefore(context.events, id)) return response(context);
      if (action === 'open') {
        const selected = typeof dialogueId === 'string' ? store.readTeachingDialogue(context.stored.plan.sessionId, dialogueId) : undefined;
        if (dialogueId && (!selected || selected.status === 'resolved')) {
          throw new InSessionServiceError(409, '该讨论不存在或已经解决');
        }
        if (selected && context.stored.runtimeState.activeInteractionId &&
            currentDialogue(store, context)?.dialogueId !== selected.dialogueId) {
          this.resume({ sessionId, positionMs: position, requestId: `${id}:pause`, playback: false });
          context = load(sessionId);
        }
        return response(context, openDialogue(context, position, selected));
      }
      if (action === 'new_topic') {
        const previous = currentDialogue(store, context) || latestUnfinishedDialogue(store, context);
        if (context.stored.runtimeState.activeInteractionId) {
          this.resume({ sessionId, positionMs: position, requestId: `${id}:pause`, playback: false });
          context = load(sessionId);
        }
        const scope = previous?.scope ?? dialogueScope(context, position);
        if (!scope) throw new InSessionServiceError(409, '无法确定当前对话所属视频');
        const next = { schemaVersion: '1.0.0', dialogueId: `dialogue_${createId()}`,
          scope, status: 'active', origin: 'explicit_topic_change',
          goal: null, conceptIds: [], videoPositionMs: position, pendingIssues: [],
          helpProgress: { presentationEventIds: [], completedHintLevels: [], presentationUncertain: false },
          sources: [], ...(previous ? { relatedDialogueId: previous.dialogueId } : {}) } satisfies Omit<TeachingDialogue, 'revision' | 'updatedAt'>;
        const event = acceptedDialogueEvent({ context, dialogue: next, action: 'created', createId, now, requestId: id });
        event.payload.nextDialogue.sources = [{ kind: 'event', eventId: event.eventId, sequence: event.sequence }];
        return response(context, persist({ kind: 'dialogue_opened', interactionId: next.dialogueId,
          positionMs: position, event }, context, position));
      }
      const dialogue = currentDialogue(store, context);
      if (!dialogue) throw new InSessionServiceError(409, '当前没有教学讨论');
      if (action === 'return_to_question') {
        if (!dialogue.originalQuestion) throw new InSessionServiceError(409, '当前讨论没有原题');
        const event = eventFor({ stored: context.stored, events: context.events,
          kind: 'tutor.prompt', actor: 'tutor_runtime', conceptIds: dialogue.conceptIds,
          payload: { interactionId: context.stored.runtimeState.activeInteractionId, requestId: id,
            source: 'return_to_question', content: dialogue.originalQuestion.text,
            questionId: dialogue.originalQuestion.questionId }, createId, now });
        const interactionId = context.stored.runtimeState.activeInteractionId;
        if (!interactionId) throw new InSessionServiceError(409, '当前没有进行中的互动');
        const question = dialogue.originalQuestion;
        const presented = context.events.find(item => item.eventId === question.presentedEventId);
        const effects = persist({ kind: 'return_to_question', interactionId, event,
          ...(presented?.kind === 'assessment.presented' ? { assessmentId: dialogue.originalQuestion.questionId } : {}) }, context, position);
        return response(context, effects);
      }
      if (action === 'resolve' || action === 'defer') {
        const status = action === 'resolve' ? 'resolved' : 'deferred';
        saveDialogue(context, { ...dialogue, status,
          pendingIssues: dialogue.pendingIssues.map(issue => ({ ...issue,
            status: action === 'resolve' ? 'resolved' : issue.status === 'resolved' ? 'resolved' : 'deferred' })) }, status, id);
        return this.resume({ sessionId, positionMs: position, requestId: `${id}:close`, playback: false });
      }
      throw new InSessionServiceError(400, '讨论操作无效');
    },

    progress({ sessionId, positionMs, playback, requestId }: InSessionRequest) {
      const context = load(sessionId);
      const position = integerPosition(positionMs);
      const id = nonEmpty(requestId, '请求标识', 200);
      if (requestedBefore(context.events, id)) return { recorded: false, ...response(context) };
      if (playback !== 'playing' && playback !== 'paused' && playback !== 'progress') {
        throw new InSessionServiceError(400, '播放状态无效');
      }
      if (context.stored.runtimeState.phase !== 'playing') {
        return { recorded: false, ...response(context) };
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

    listen({ sessionId, positionMs, action }: InSessionRequest) {
      const context = load(sessionId);
      const position = integerPosition(positionMs);
      if (action === 'start') {
        openDialogue(context, position);
        const id = context.stored.runtimeState.activeInteractionId || interactionId(createId);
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

    async ask({ sessionId, requestId, text, positionMs, speechInput: rawSpeech }: InSessionRequest, { signal, onTextDelta, onStreamReset }: InvocationOptions = {}) {
      signal?.throwIfAborted();
      const context = load(sessionId);
      const id = nonEmpty(requestId, '请求标识', 200);
      const question = nonEmpty(text, '问题');
      const position = integerPosition(positionMs);
      if (requestedBefore(context.events, id)) return { recorded: false, ...response(context) };
      const speech = normalizeSpeechInput(rawSpeech, question);
      openDialogue(context, position);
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

      const speechInput = recordSpeech(context, speech, question, conceptIds, interaction, position);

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
          inputIntent: 'message',
          ...(speechInput ? { speechInput } : {}),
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

      const dialogueRevision = currentDialogue(store, context)?.revision;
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
        { onTextDelta, onStreamReset },
      );
      const current = load(sessionId);
      if (signal?.aborted || current.stored.runtimeState.activeInteractionId !== interaction ||
          current.stored.runtimeState.phase !== 'learner_question' ||
          currentDialogue(store, current)?.revision !== dialogueRevision) return response(current);
      context.stored = current.stored;
      context.events = current.events;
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
      aiEvent.payload.memoryRecall = context.memoryRecall;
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

    intervene({ sessionId, interventionId: requestedId, positionMs, requestId }: InSessionRequest) {
      const context = load(sessionId);
      const id = nonEmpty(requestId, '请求标识', 200);
      if (requestedBefore(context.events, id)) return { triggered: false, ...response(context) };
      const intervention = context.stored.plan.plannedInterventions.find(
        item => item.interventionId === requestedId,
      );
      if (!intervention) throw new InSessionServiceError(400, '介入不属于本次 Session Plan');
      if (context.stored.runtimeState.phase !== 'playing') return { triggered: false, ...response(context) };
      const segment = context.coursePackage.mediaSegments.find(
        item => item.mediaSegmentId === intervention.mediaSegmentId,
      );
      const position = integerPosition(positionMs);
      if (!segment?.questionCue || position < segment.questionCue.atMs || position >= segment.questionCue.atMs + 10000) {
        throw new InSessionServiceError(409, '当前播放位置未经过已对齐的提问点');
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
          source: 'session_plan', interventionId: intervention.interventionId,
          mediaSegmentId: segment.mediaSegmentId, positionMs: position,
          condition: intervention.condition, content: segment.questionCue.question,
          questionRevision: segment.questionCue.assessmentBasis?.revision || context.coursePackage.generatedAt,
          assessmentBasis: questionBasis(context, segment.questionCue.assessmentBasis),
        },
        createId,
        now,
      });
      const effects = persist({
        kind: 'planned_intervention_started',
        interactionId: interaction,
        interventionId: intervention.interventionId,
        positionMs: position,
        event,
      }, context, position);
      return { triggered: true, ...response(context, effects) };
    },

    async practice({ sessionId, requestId, assessmentId, positionMs }: InSessionRequest, { signal }: InvocationOptions = {}) {
      signal?.throwIfAborted();
      const context = load(sessionId);
      const id = nonEmpty(requestId, '请求标识', 200);
      const position = integerPosition(positionMs);
      if (requestedBefore(context.events, id)) return { recorded: false, ...response(context) };
      const assessment = context.stored.plan.assessmentPlan.find(item => !assessmentId || item.assessmentId === assessmentId);
      if (!assessment?.preparedQuestion) throw new InSessionServiceError(409, '当前练习尚未准备具体题目，请先使用课程已准备的问题');
      const original = currentDialogue(store, context)?.originalQuestion;
      if (original && original.questionId !== assessment.assessmentId) {
        this.resume({ sessionId, requestId: `${id}:new-goal`, positionMs: position, playback: false });
        Object.assign(context, load(sessionId));
      }
      let interaction = context.stored.runtimeState.activeInteractionId;
      let effects: RuntimeEffect[] = [];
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
      if (context.stored.runtimeState.phase === 'learner_question') {
        const ai = await runAI(context, 'practice_generation', undefined, [
          `session-plan://${context.stored.plan.sessionId}`,
          ...context.events.slice(-1).map(event => `learning-event://${event.eventId}`),
        ], signal);
        const current = load(sessionId);
        if (signal?.aborted || current.stored.runtimeState.activeInteractionId !== interaction || current.stored.runtimeState.phase !== 'learner_question') {
          return { recorded: false, ...response(current) };
        }
        const aiEvent = eventFor({
          stored: context.stored, events: context.events, kind: 'ai.call_completed', actor: 'ai_harness',
          conceptIds: [assessment.conceptId],
          payload: ai.ok
            ? { phase: 'in_session', interactionId: interaction, taskType: 'practice_generation', traceId: ai.value.trace.traceId, status: 'completed', outcome: ai.value.trace.outcome }
            : { phase: 'in_session', interactionId: interaction, taskType: 'practice_generation', status: 'failed', failureCode: ai.error.code, recoverable: ai.error.recoverable },
          createId, now,
        });
        aiEvent.payload.memoryRecall = context.memoryRecall;
        record(context, aiEvent, position);
        if (!ai.ok) {
          effects = persist({ kind: 'recoverable_failure', failureCode: ai.error.code }, context, position);
          return { recorded: true, ...response(context, effects) };
        }
        const promptEvent = eventFor({
          stored: context.stored, events: context.events, kind: 'tutor.prompt', actor: 'tutor_runtime',
          conceptIds: [assessment.conceptId],
          payload: { phase: 'in_session', interactionId: interaction, source: 'practice_generation', content: assessment.preparedQuestion.text, resultRef: ai.value.trace.outputRef || `ai-output://${ai.value.trace.traceId}` },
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
          assessmentId: assessment.assessmentId, prompt: assessment.preparedQuestion.text,
          questionRevision: assessment.preparedQuestion.basis.revision,
          assessmentBasis: questionBasis(context, assessment.preparedQuestion.basis),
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

    hint({ sessionId, requestId, positionMs }: InSessionRequest) {
      const context = load(sessionId);
      const id = nonEmpty(requestId, '请求标识', 200);
      const interaction = context.stored.runtimeState.activeInteractionId;
      if (!interaction) throw new InSessionServiceError(409, '当前没有练习');
      if (requestedBefore(context.events, id)) return { recorded: false, ...response(context) };
      const dialogue = currentDialogue(store, context);
      const related = context.events.filter(event => event.payload?.interactionId === interaction ||
        (dialogue && event.dialogueId === dialogue.dialogueId));
      const presented = dialogue?.originalQuestion
        ? context.events.find(event => event.eventId === dialogue.originalQuestion?.presentedEventId)
        : related.findLast(event => event.kind === 'assessment.presented');
      if (!presented) throw new InSessionServiceError(409, '当前没有已展示的练习');
      const hintCount = dialogue?.helpProgress.presentationEventIds.length ?? related.filter(event => event.kind === 'hint.given').length;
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

    async respond({ sessionId, requestId, response: rawResponse, text: rawText, positionMs, speechInput: rawSpeech }: InSessionRequest, { signal, onTextDelta, onStreamReset }: InvocationOptions = {}) {
      signal?.throwIfAborted();
      const context = load(sessionId);
      const id = nonEmpty(requestId, '请求标识', 200);
      const text = nonEmpty(rawText || rawResponse, '回答');
      const position = integerPosition(positionMs);
      const speech = normalizeSpeechInput(rawSpeech, text);
      if (requestedBefore(context.events, id)) return { recorded: false, ...response(context) };
      openDialogue(context, position);
      const dialogue = currentDialogue(store, context);
      if (!['tutor_intervention', 'practice', 'reviewing'].includes(context.stored.runtimeState.phase)) {
        throw new InSessionServiceError(409, '请先结束或取消当前请求，再回答原题');
      }
      const original = dialogue?.originalQuestion;
      if (!dialogue || !original) throw new InSessionServiceError(409, '当前没有待回答的原题，可以直接和老师讨论');
      const interaction = context.stored.runtimeState.activeInteractionId;
      if (!interaction) throw new InSessionServiceError(409, '当前没有进行中的互动');
      const speechInput = recordSpeech(context, speech, text, dialogue.conceptIds, interaction, position);
      const answer = eventFor({ stored: context.stored, events: context.events,
        kind: 'learner.response', actor: 'learner', conceptIds: dialogue.conceptIds,
        payload: { phase: 'in_session', interactionId: interaction, requestId: id,
          assessmentId: original.questionId, responseOpportunityId: original.responseOpportunityId,
          response: text, inputIntent: 'answer', inputMode: speechInput ? 'confirmed_voice' : 'text',
          ...(speechInput ? { speechInput } : {}),
          resultStatus: 'ungraded', eligibleForLearnerModelUpdate: false }, createId, now });
      let effects = persist({ kind: 'learner_answered', interactionId: interaction, positionMs: position,
        event: answer, taskRef: `answer-review://${answer.eventId}` }, context, position);
      const dialogueRevision = currentDialogue(store, context)?.revision;
      const basis = original.assessmentBasis;
      const supported = basis.status === 'available' && basis.sources.every(source => {
        if (source.kind !== 'material') return false;
        const material = context.coursePackage.materials.find(item => item.materialId === source.materialId);
        return material && (material.source?.revision || material.source?.contentHash) === source.revision &&
          (material.mediaRef === source.ref || material.source?.ref === source.ref);
      });
      const ai = await runAI(context, 'answer_review', text,
        [`learning-event://${answer.eventId}`, `learning-event://${original.presentedEventId}`], signal, { onTextDelta, onStreamReset },
        { question: { ...original, assessmentBasis: supported ? basis : { status: 'insufficient' } },
          answerEventId: answer.eventId, conceptIds: dialogue.conceptIds });
      const current = load(sessionId);
      if (signal?.aborted || current.stored.runtimeState.activeInteractionId !== interaction ||
          current.stored.runtimeState.phase !== 'learner_question' ||
          currentDialogue(store, current)?.revision !== dialogueRevision) return response(current);
      context.stored = current.stored;
      context.events = current.events;
      record(context, eventFor({ stored: context.stored, events: context.events,
        kind: 'ai.call_completed', actor: 'ai_harness', conceptIds: dialogue.conceptIds,
        payload: { phase: 'in_session', interactionId: interaction, taskType: 'answer_review',
          memoryRecall: context.memoryRecall,
          ...(ai.ok ? { status: 'completed', traceId: ai.value.trace.traceId, outcome: ai.value.trace.outcome }
            : { status: 'failed', failureCode: ai.error.code }) }, createId, now }), position);
      if (!ai.ok) {
        effects = persist({ kind: 'recoverable_failure', failureCode: ai.error.code }, context, position);
        return { recorded: true, ...response(context, effects) };
      }
      const followUps = ai.value.actionProposals.filter(item => item.kind === 'present_prompt').map(item => item.content);
      const feedback = eventFor({ stored: context.stored, events: context.events,
        kind: 'tutor.explanation', actor: 'tutor_runtime', conceptIds: dialogue.conceptIds,
        payload: { phase: 'in_session', interactionId: interaction, source: 'answer_review',
          text: [ai.value.content, ...followUps].join('\n'), answerReview: ai.value.answerReview,
          learnerInput: text, answerEventId: answer.eventId, questionId: original.questionId,
          questionRevision: original.revision, responseOpportunityId: original.responseOpportunityId,
          candidateEvidence: ai.value.candidateEvidence, actionProposals: ai.value.actionProposals,
          resultRef: ai.value.trace.outputRef || `ai-output://${ai.value.trace.traceId}`,
          eligibleForLearnerModelUpdate: false }, createId, now });
      effects.push(...persist({ kind: 'ai_result_received', interactionId: interaction,
        resultRef: feedback.payload.resultRef, event: feedback }, context, position));
      return { recorded: true, ...response(context, effects) };
    },

    input(body: InSessionRequest, options: InvocationOptions = {}) {
      if (body.intent === 'answer') return this.respond(body, options);
      if (body.intent && body.intent !== 'message') throw new InSessionServiceError(400, '输入类型无效');
      return this.ask(body, options);
    },

    review({ sessionId, requestId, mediaSegmentId, positionMs }: InSessionRequest) {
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
        mediaSegmentId: segment.mediaSegmentId, positionMs: segment.startMs, event,
      }, context, segment.startMs);
      return { recorded: true, ...response(context, effects) };
    },

    resume({ sessionId, requestId, positionMs, skipped = false, playback = true }: InSessionRequest) {
      const context = load(sessionId);
      const id = nonEmpty(requestId, '请求标识', 200);
      if (requestedBefore(context.events, id)) return { resumed: false, ...response(context) };
      let effects: RuntimeEffect[] = [];
      if (context.stored.runtimeState.phase === 'listening' && context.stored.runtimeState.activeInteractionId) {
        effects.push(...persist({ kind: 'learner_cancelled_speaking', interactionId: context.stored.runtimeState.activeInteractionId }, context, positionMs));
        return { resumed: true, ...response(context, playback ? effects : effects.filter(effect => effect.kind !== 'player.play')) };
      }
      if (context.stored.runtimeState.phase === 'recoverable_failure') {
        effects.push(...persist({ kind: 'resume_after_failure' }, context, positionMs));
      }
      const interaction = context.stored.runtimeState.activeInteractionId;
      if (!interaction) return { resumed: false, ...response(context, effects) };
      let dialogue = currentDialogue(store, context);
      if (dialogue && dialogue.status === 'active') {
        if (skipped) {
          const skippedEvent = eventFor({ stored: context.stored, events: context.events,
            kind: 'learner.skipped', actor: 'learner', conceptIds: dialogue.conceptIds,
            payload: { phase: 'in_session', interactionId: interaction, eligibleForLearnerModelUpdate: false }, createId, now });
          record(context, skippedEvent, positionMs);
          dialogue = currentDialogue(store, context) ?? dialogue;
        }
        saveDialogue(context, { ...dialogue, status: skipped ? 'deferred' : 'paused' }, skipped ? 'deferred' : 'paused');
      }
      const target = context.stored.runtimeState.resumePositionMs ?? integerPosition(positionMs);
      const event = eventFor({
        stored: context.stored, events: context.events, kind: playback ? 'playback.started' : 'playback.paused', actor: 'tutor_runtime',
        conceptIds: context.stored.plan.learningObjectives.map(item => item.conceptId),
        payload: {
          phase: 'in_session', interactionId: interaction, requestId: id,
          positionMs: target, reason: skipped ? 'interaction_skipped' : 'interaction_paused',
        },
        createId, now,
      });
      effects.push(...persist({
        kind: 'resume_playback', interactionId: interaction, positionMs: target, event,
      }, context, target));
      return { resumed: true, ...response(context, playback ? effects : effects.filter(effect => effect.kind !== 'player.play')) };
    },
  };
}

export { InSessionServiceError };
