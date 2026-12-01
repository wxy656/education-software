export function currentDialogue(store, context) {
  const interaction = context.stored.runtimeState.activeInteractionId;
  if (!interaction) return undefined;
  const action = context.events.findLast(event =>
    event.kind === 'dialogue.action_accepted' && event.payload.interactionId === interaction);
  return action ? store.readTeachingDialogue(context.stored.plan.sessionId, action.dialogueId) : undefined;
}

export function latestUnfinishedDialogue(store, context) {
  const dialogues = new Map(store.listTeachingDialogues(context.stored.plan.sessionId)
    .filter(item => item.status !== 'resolved').map(item => [item.dialogueId, item]));
  return [...context.events].reverse().map(event => dialogues.get(event.dialogueId)).find(Boolean);
}

export function dialogueScope(context, position) {
  const { plan } = context.stored;
  const lesson = context.coursePackage.lessons.find(item => item.lessonId === plan.lessonId);
  const segment = context.coursePackage.mediaSegments.find(item => item.lessonId === plan.lessonId &&
    position >= item.startMs && position <= item.endMs);
  const videos = context.coursePackage.materials.filter(item => item.kind === 'video' && lesson.materialIds.includes(item.materialId));
  const video = videos.find(item => item.materialId === segment?.materialId) || (videos.length === 1 ? videos[0] : undefined);
  if (!video) throw new Error('无法确定当前对话所属视频');
  return { sessionId: plan.sessionId, learnerId: plan.learnerId, courseId: plan.courseId,
    lessonId: plan.lessonId, videoMaterialId: video.materialId };
}

export function acceptedDialogueEvent({ context, dialogue, current, action, createId, now, requestId }) {
  const occurredAt = now();
  return {
    schemaVersion: '1.0.0', eventId: `event_${createId()}`,
    sessionId: context.stored.plan.sessionId, learnerId: context.stored.plan.learnerId,
    lessonId: context.stored.plan.lessonId, dialogueId: dialogue.dialogueId,
    occurredAt, sequence: context.stored.runtimeState.sequence,
    kind: 'dialogue.action_accepted', actor: 'tutor_runtime', conceptIds: dialogue.conceptIds,
    parentEventIds: context.events.length ? [context.events.at(-1).eventId] : [],
    payload: { action, expectedRevision: current?.revision ?? null,
      interactionId: context.stored.runtimeState.activeInteractionId || dialogue.dialogueId,
      ...(requestId ? { requestId } : {}),
      nextDialogue: { ...dialogue, revision: current ? current.revision + 1 : 0, updatedAt: occurredAt } },
  };
}

export function projectTeachingEvent({ store, context, event, createId, now }) {
  if (!['learner.question', 'learner.response', 'tutor.prompt', 'assessment.presented', 'tutor.explanation', 'hint.given', 'learner.skipped'].includes(event.kind)) return;
  if (!event.payload.interactionId) return;
  const current = currentDialogue(store, context);
  if (!current && !['learner.question', 'tutor.prompt', 'assessment.presented'].includes(event.kind)) return;
  const source = { kind: 'event', eventId: event.eventId, sequence: event.sequence };
  const previous = !current ? latestUnfinishedDialogue(store, context) : undefined;
  const next = current ? structuredClone(current) : {
    schemaVersion: '1.0.0', dialogueId: `dialogue_${createId()}`,
    scope: dialogueScope(context, context.stored.playbackPositionMs), revision: 0, updatedAt: now(), status: 'active',
    origin: event.kind === 'learner.question' ? 'learner_question' : 'planned_question',
    goal: event.payload.text === 'request_practice' ? null : event.payload.text || event.payload.content || event.payload.prompt || null,
    conceptIds: event.conceptIds, videoPositionMs: context.stored.playbackPositionMs,
    pendingIssues: [], helpProgress: { presentationEventIds: [], completedHintLevels: [], presentationUncertain: false },
    sources: [source], ...(previous ? { relatedDialogueId: previous.dialogueId } : {}),
  };
  event.dialogueId = next.dialogueId;
  if (current) next.sources.push(source);
  next.videoPositionMs = context.stored.playbackPositionMs;
  if (event.kind === 'learner.question' && event.payload.text !== 'request_practice') {
    next.goal ||= event.payload.text;
    next.conceptIds = [...new Set([...next.conceptIds, ...event.conceptIds])];
    const correctedIssue = event.correctsEventId && next.pendingIssues.find(issue =>
      issue.sources.some(item => item.kind === 'event' && item.eventId === event.correctsEventId));
    if (correctedIssue) {
      if (next.goal === correctedIssue.question) next.goal = event.payload.revisedText || event.payload.text;
      correctedIssue.question = event.payload.revisedText || event.payload.text;
      correctedIssue.status = 'open';
      correctedIssue.sources.push(source);
    } else {
      next.pendingIssues.push({ issueId: event.eventId, question: event.payload.text, status: 'open', sources: [source] });
    }
  }
  if ((event.kind === 'tutor.prompt' && event.payload.source === 'session_plan') || event.kind === 'assessment.presented') {
    next.originalQuestion = {
      questionId: event.payload.assessmentId || event.payload.interventionId,
      revision: event.payload.questionRevision || context.coursePackage.generatedAt, presentedEventId: event.eventId,
      responseOpportunityId: event.eventId, text: event.payload.prompt || event.payload.content,
      assessmentBasis: event.payload.assessmentBasis || { status: 'insufficient' }, status: 'awaiting_response',
    };
  }
  if (event.kind === 'learner.response' && next.originalQuestion) next.originalQuestion.status = 'answered';
  if (event.kind === 'learner.skipped' && next.originalQuestion) next.originalQuestion.status = 'skipped';
  if (event.kind === 'tutor.explanation') {
    if (event.payload.answerReview && next.originalQuestion) {
      const review = event.payload.answerReview;
      if (review.intent === 'question') next.originalQuestion.status = 'awaiting_response';
      if (review.intent === 'question' || review.intent === 'mixed') {
        next.pendingIssues.push({ issueId: event.payload.answerEventId, question: event.payload.learnerInput,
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

export function legacyDialogueEvent({ context, createId, now }) {
  const interaction = context.stored.runtimeState.activeInteractionId;
  const related = context.events.filter(event => event.payload.interactionId === interaction);
  const presented = related.findLast(event => event.kind === 'assessment.presented' ||
    (event.kind === 'tutor.prompt' && event.payload.source === 'session_plan'));
  const questions = related.filter(event => event.kind === 'learner.question' && event.payload.text && event.payload.text !== 'request_practice');
  if (!presented && !questions.length) return;
  const source = event => ({ kind: 'event', eventId: event.eventId, sequence: event.sequence });
  const text = presented?.payload.prompt || presented?.payload.content;
  const dialogue = {
    schemaVersion: '1.0.0', dialogueId: `dialogue_${createId()}`,
    scope: dialogueScope(context, context.stored.playbackPositionMs), status: 'active', origin: 'legacy_recovery',
    goal: text || questions[0]?.payload.text || null,
    conceptIds: [...new Set(related.flatMap(event => event.conceptIds))],
    videoPositionMs: context.stored.playbackPositionMs,
    sources: related.map(source),
    pendingIssues: questions.map(event => ({ issueId: event.eventId, question: event.payload.text,
      status: 'open', sources: [source(event)] })),
    helpProgress: { presentationEventIds: related.filter(event => event.kind === 'hint.given').map(event => event.eventId),
      completedHintLevels: [], presentationUncertain: true },
    ...(presented && text ? { originalQuestion: {
      questionId: presented.payload.assessmentId || presented.payload.interventionId,
      revision: `legacy-event:${presented.eventId}`, presentedEventId: presented.eventId,
      responseOpportunityId: presented.eventId, text, assessmentBasis: { status: 'insufficient' },
      status: related.some(event => event.kind === 'learner.response' && event.sequence > presented.sequence) ? 'answered' : 'awaiting_response',
    } } : {}),
  };
  return acceptedDialogueEvent({ context, dialogue, action: 'created', createId, now });
}
