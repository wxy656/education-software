import type { CoursePackage, LearningEvent, MemoryScope, MemorySource, TeachingDialogue } from '@education-software/contracts';
import type { LocalDataStore, StoredSession } from '../src/local-data/index.js';
import type { TeachingTaskResult, TutorRuntimeState } from '../src/modules/index.js';
export interface SessionContext {
  stored: StoredSession & { runtimeState: TutorRuntimeState };
  coursePackage: CoursePackage;
  events: LearningEvent[];
}

export type DialogueAction = 'created' | 'updated' | 'resumed' | 'resolved' | 'deferred' | 'paused';
type DialogueDraft = Omit<TeachingDialogue, 'revision' | 'updatedAt'>;
type EventSource = Extract<MemorySource, { kind: 'event' }>;
type AssessmentBasis = NonNullable<TeachingDialogue['originalQuestion']>['assessmentBasis'];

function eventSource(event: LearningEvent): EventSource {
  return { kind: 'event', eventId: event.eventId, sequence: event.sequence };
}

function payloadText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function currentDialogue(store: LocalDataStore, context: SessionContext) {
  const interaction = context.stored.runtimeState.activeInteractionId;
  if (!interaction) return undefined;
  const action = context.events.findLast(event =>
    event.kind === 'dialogue.action_accepted' && event.payload.interactionId === interaction);
  return action?.dialogueId ? store.readTeachingDialogue(context.stored.plan.sessionId, action.dialogueId) : undefined;
}

export function latestUnfinishedDialogue(store: LocalDataStore, context: SessionContext) {
  const dialogues = new Map(store.listTeachingDialogues(context.stored.plan.sessionId)
    .filter(item => item.status !== 'resolved').map(item => [item.dialogueId, item]));
  return [...context.events].reverse().map(event => event.dialogueId ? dialogues.get(event.dialogueId) : undefined).find(Boolean);
}

export function dialogueScope(context: SessionContext, position: number): MemoryScope | undefined {
  const { plan } = context.stored;
  const lesson = context.coursePackage.lessons.find(item => item.lessonId === plan.lessonId);
  const segment = context.coursePackage.mediaSegments.find(item => item.lessonId === plan.lessonId &&
    position >= item.startMs && position <= item.endMs);
  const videos = context.coursePackage.materials.filter(item => item.kind === 'video' && lesson?.materialIds.includes(item.materialId));
  const video = videos.find(item => item.materialId === segment?.materialId) || (videos.length === 1 ? videos[0] : undefined);
  if (!video) return undefined;
  return { sessionId: plan.sessionId, learnerId: plan.learnerId, courseId: plan.courseId,
    lessonId: plan.lessonId, videoMaterialId: video.materialId };
}

export function acceptedDialogueEvent({ context, dialogue, current, action, createId, now, requestId }: {
  context: SessionContext; dialogue: DialogueDraft; current?: TeachingDialogue; action: DialogueAction;
  createId: () => string; now: () => string; requestId?: string;
}): LearningEvent & { payload: { nextDialogue: TeachingDialogue } } {
  const occurredAt = now();
  return {
    schemaVersion: '1.0.0', eventId: `event_${createId()}`,
    sessionId: context.stored.plan.sessionId, learnerId: context.stored.plan.learnerId,
    lessonId: context.stored.plan.lessonId, dialogueId: dialogue.dialogueId,
    occurredAt, sequence: context.stored.runtimeState.sequence,
    kind: 'dialogue.action_accepted', actor: 'tutor_runtime', conceptIds: dialogue.conceptIds,
    parentEventIds: context.events.slice(-1).map(event => event.eventId),
    payload: { action, expectedRevision: current?.revision ?? null,
      interactionId: context.stored.runtimeState.activeInteractionId || dialogue.dialogueId,
      ...(requestId ? { requestId } : {}),
      nextDialogue: { ...dialogue, revision: current ? current.revision + 1 : 0, updatedAt: occurredAt } },
  };
}

export function projectTeachingEvent({ store, context, event, createId, now }: {
  store: LocalDataStore; context: SessionContext; event: LearningEvent; createId: () => string; now: () => string;
}) {
  if (!['learner.question', 'learner.response', 'tutor.prompt', 'assessment.presented', 'tutor.explanation', 'hint.given', 'learner.skipped'].includes(event.kind)) return;
  if (!event.payload.interactionId) return;
  const current = currentDialogue(store, context);
  if (!current && !['learner.question', 'tutor.prompt', 'assessment.presented'].includes(event.kind)) return;
  const scope = current?.scope ?? dialogueScope(context, context.stored.playbackPositionMs);
  if (!scope) return;
  const source = eventSource(event);
  const text = payloadText(event.payload.text);
  const previous = !current ? latestUnfinishedDialogue(store, context) : undefined;
  const next: TeachingDialogue = current ? structuredClone(current) : {
    schemaVersion: '1.0.0', dialogueId: `dialogue_${createId()}`,
    scope, revision: 0, updatedAt: now(), status: 'active',
    origin: event.kind === 'learner.question' ? 'learner_question' : 'planned_question',
    goal: text === 'request_practice' ? null : text || payloadText(event.payload.content) || payloadText(event.payload.prompt) || null,
    conceptIds: event.conceptIds, videoPositionMs: context.stored.playbackPositionMs,
    pendingIssues: [], helpProgress: { presentationEventIds: [], completedHintLevels: [], presentationUncertain: false },
    sources: [source], ...(previous ? { relatedDialogueId: previous.dialogueId } : {}),
  };
  event.dialogueId = next.dialogueId;
  if (current) next.sources.push(source);
  next.videoPositionMs = context.stored.playbackPositionMs;
  if (event.kind === 'learner.question' && text && text !== 'request_practice') {
    next.goal ||= text;
    next.conceptIds = [...new Set([...next.conceptIds, ...event.conceptIds])];
    const correctedIssue = event.correctsEventId && next.pendingIssues.find(issue =>
      issue.sources.some(item => item.kind === 'event' && item.eventId === event.correctsEventId));
    if (correctedIssue) {
      if (next.goal === correctedIssue.question) next.goal = payloadText(event.payload.revisedText) || text;
      correctedIssue.question = payloadText(event.payload.revisedText) || text;
      correctedIssue.status = 'open';
      correctedIssue.sources.push(source);
    } else {
      next.pendingIssues.push({ issueId: event.eventId, question: text, status: 'open', sources: [source] });
    }
  }
  if ((event.kind === 'tutor.prompt' && event.payload.source === 'session_plan') || event.kind === 'assessment.presented') {
    const questionId = payloadText(event.payload.assessmentId ?? event.payload.interventionId);
    const question = payloadText(event.payload.prompt ?? event.payload.content);
    if (questionId && question) next.originalQuestion = {
      questionId,
      revision: payloadText(event.payload.questionRevision) ?? context.coursePackage.generatedAt,
      presentedEventId: event.eventId, responseOpportunityId: event.eventId, text: question,
      assessmentBasis: event.payload.assessmentBasis as AssessmentBasis | undefined ?? { status: 'insufficient' },
      status: 'awaiting_response',
    };
  }
  if (event.kind === 'learner.response' && next.originalQuestion) next.originalQuestion.status = 'answered';
  if (event.kind === 'learner.skipped' && next.originalQuestion) next.originalQuestion.status = 'skipped';
  if (event.kind === 'tutor.explanation') {
    if (event.payload.answerReview && next.originalQuestion) {
      const review = event.payload.answerReview as NonNullable<TeachingTaskResult['answerReview']>;
      if (review.intent === 'question') next.originalQuestion.status = 'awaiting_response';
      const answerEventId = payloadText(event.payload.answerEventId);
      const learnerInput = payloadText(event.payload.learnerInput);
      if ((review.intent === 'question' || review.intent === 'mixed') && answerEventId && learnerInput) {
        next.pendingIssues.push({ issueId: answerEventId, question: learnerInput,
          status: 'explained', sources: [source] });
      }
    }
    const issue = !event.payload.answerReview && next.pendingIssues.findLast(item => item.status === 'open');
    if (issue) { issue.status = 'explained'; issue.sources.push(source); }
    next.helpProgress.presentationUncertain = true;
  }
  if (event.kind === 'hint.given') {
    next.helpProgress.presentationEventIds.push(event.eventId);
    next.helpProgress.presentationUncertain = true;
  }
  return acceptedDialogueEvent({ context, dialogue: next, current,
    action: current ? 'updated' : 'created', createId, now });
}

export function legacyDialogueEvent({ context, createId, now }: {
  context: SessionContext; createId: () => string; now: () => string;
}) {
  const scope = dialogueScope(context, context.stored.playbackPositionMs);
  if (!scope) return;
  const interaction = context.stored.runtimeState.activeInteractionId;
  const related = context.events.filter(event => event.payload.interactionId === interaction);
  const presented = related.findLast(event => event.kind === 'assessment.presented' ||
    (event.kind === 'tutor.prompt' && event.payload.source === 'session_plan'));
  const questions = related.flatMap(event => {
    const question = payloadText(event.payload.text);
    return event.kind === 'learner.question' && question && question !== 'request_practice'
      ? [{ issueId: event.eventId, question, status: 'open' as const, sources: [eventSource(event)] }] : [];
  });
  if (!presented && !questions.length) return;
  const text = payloadText(presented?.payload.prompt ?? presented?.payload.content);
  const questionId = payloadText(presented?.payload.assessmentId ?? presented?.payload.interventionId);
  const dialogue: DialogueDraft = {
    schemaVersion: '1.0.0', dialogueId: `dialogue_${createId()}`,
    scope, status: 'active', origin: 'legacy_recovery',
    goal: text || questions[0]?.question || null,
    conceptIds: [...new Set(related.flatMap(event => event.conceptIds))],
    videoPositionMs: context.stored.playbackPositionMs,
    sources: related.map(eventSource),
    pendingIssues: questions,
    helpProgress: { presentationEventIds: related.filter(event => event.kind === 'hint.given').map(event => event.eventId),
      completedHintLevels: [], presentationUncertain: true },
    ...(presented && questionId && text ? { originalQuestion: {
      questionId,
      revision: `legacy-event:${presented.eventId}`, presentedEventId: presented.eventId,
      responseOpportunityId: presented.eventId, text, assessmentBasis: { status: 'insufficient' },
      status: related.some(event => event.kind === 'learner.response' && event.sequence > presented.sequence) ? 'answered' : 'awaiting_response',
    } } : {}),
  };
  return acceptedDialogueEvent({ context, dialogue, action: 'created', createId, now });
}
