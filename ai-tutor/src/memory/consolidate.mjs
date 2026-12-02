import { randomUUID } from 'node:crypto';

const textOf = event => event.payload.revisedText || event.payload.text || event.payload.response ||
  event.payload.content || event.payload.prompt || event.payload.strategy;
const teachingKinds = new Set(['learner.question', 'learner.response', 'tutor.prompt',
  'assessment.presented', 'tutor.explanation', 'hint.given', 'learner.skipped']);

export function consolidateTeachingMemory({ store, scope, force = false,
  createId = randomUUID, now = () => new Date().toISOString() }) {
  const current = store.readSessionMemory(scope.sessionId);
  const dialogues = store.listTeachingDialogues(scope.sessionId)
    .filter(item => Object.keys(scope).every(key => item.scope[key] === scope[key]));
  if (!dialogues.length) return;
  const events = store.listLearningEvents(scope.sessionId);
  const byId = new Map(events.map(event => [event.eventId, event]));
  const corrections = new Map(events.filter(event => event.correctsEventId)
    .map(event => [event.correctsEventId, event]));
  const latest = event => {
    while (corrections.has(event.eventId)) event = corrections.get(event.eventId);
    return event;
  };
  const timestamp = now();
  const entries = structuredClone(current?.entries || []);
  for (const entry of entries) {
    if (entry.validity === 'valid' && entry.coveredEventIds.some(id => corrections.has(id))) {
      entry.validity = 'stale';
      entry.revision++;
    }
  }
  const covered = new Set(entries.filter(entry => entry.validity === 'valid').flatMap(entry => entry.coveredEventIds));
  const replaced = new Set(entries.flatMap(entry => entry.supersedes ? [entry.supersedes.memoryId] : []));
  function summarize(group, supersedes) {
    const selected = [...new Map(group.map(event => [event.eventId, event])).values()];
    if (!selected.length) return;
    entries.push({ memoryId: `memory_${createId()}`, revision: 0,
      kind: 'discussion_summary', certainty: 'reported', validity: 'valid',
      text: selected.map(event => {
        const text = String(textOf(event) || event.kind);
        return `${event.actor} / ${event.kind}${event.payload.speechInput ? ' [语音确认/修正文本；质量资格见来源事件，不等于可信学习证据]' : ''}: ${text.slice(0, 800)}${text.length > 800 ? ' [摘录截断，完整内容见来源事件]' : ''}`;
      }).join('\n'),
      dialogueIds: [...new Set(selected.map(event => event.dialogueId).filter(Boolean))],
      conceptIds: [...new Set(selected.flatMap(event => event.conceptIds))],
      sources: selected.map(event => ({ kind: 'event', eventId: event.eventId, sequence: event.sequence })),
      coveredEventIds: selected.map(event => event.eventId), createdAt: timestamp,
      ...(supersedes ? { supersedes } : {}),
    });
    selected.forEach(event => covered.add(event.eventId));
  }
  for (const entry of [...entries]) {
    if (entry.validity !== 'stale' || replaced.has(entry.memoryId) || entry.kind === 'tentative_observation') continue;
    if (!entry.sources.every(source => source.kind === 'event')) continue;
    const group = entry.coveredEventIds.map(id => byId.get(id)).filter(Boolean).map(latest)
      .map(event => ({ ...event, dialogueId: event.dialogueId || entry.dialogueIds[0] }));
    summarize(group, { memoryId: entry.memoryId, revision: entry.revision });
  }
  for (const dialogue of dialogues) {
    const group = events.filter(event => event.dialogueId === dialogue.dialogueId && teachingKinds.has(event.kind))
      .map(latest).map(event => ({ ...event, dialogueId: dialogue.dialogueId }))
      .filter(event => !covered.has(event.eventId));
    if (!force && dialogue.status === 'active' && group.length < 8 &&
      group.reduce((size, event) => size + String(textOf(event) || '').length, 0) < 6000) continue;
    for (let index = 0; index < group.length; index += 8) summarize(group.slice(index, index + 8));
  }
  const unresolvedIssues = dialogues.flatMap(dialogue => dialogue.pendingIssues
    .filter(issue => issue.status !== 'resolved')
    .map(issue => ({ dialogueId: dialogue.dialogueId, issueId: issue.issueId })));
  if (current && JSON.stringify(entries) === JSON.stringify(current.entries) &&
    JSON.stringify(unresolvedIssues) === JSON.stringify(current.unresolvedIssues)) return current;
  const snapshot = { schemaVersion: '1.0.0', scope, revision: current ? current.revision + 1 : 0,
    updatedAt: timestamp, entries, unresolvedIssues, evidenceIds: current?.evidenceIds || [],
    learnerModelRevision: current?.learnerModelRevision ?? store.readLearner().revision };
  store.saveSessionMemory(snapshot, current?.revision ?? null);
  return snapshot;
}
