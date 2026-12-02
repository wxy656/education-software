const sameScope = (left, right) => Object.keys(right).every(key => left?.[key] === right[key]);
const textOf = event => event.payload.revisedText || event.payload.text || event.payload.response ||
  event.payload.content || event.payload.prompt || event.payload.strategy;
const terms = text => new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
  .flatMap(word => /[\p{Script=Han}]/u.test(word)
    ? Array.from(word).flatMap((_, i) => i + 1 < word.length ? [word.slice(i, i + 2)] : [word[i]]) : [word]));

/** @returns {Promise<import('../contracts/memory-context.js').MemoryContext>} */
export async function recallTeachingMemory({ scope, positionMs, dialogue, dialogues, events,
  sessionMemory, evidence = [], coursePackage, userInput = '', readMaterialContent, budgetChars = 24000 }) {
  if (!Number.isInteger(budgetChars) || budgetChars < 1024 || budgetChars > 100000) throw new Error('Invalid Memory budget');
  const lesson = coursePackage.lessons.find(item => item.lessonId === scope.lessonId);
  if (scope.courseId !== coursePackage.course.courseId || !lesson?.materialIds.includes(scope.videoMaterialId) ||
      !coursePackage.materials.some(item => item.materialId === scope.videoMaterialId && item.kind === 'video') ||
      (dialogue && !sameScope(dialogue.scope, scope))) throw new Error('Memory scope does not match the current video');
  const result = { scope, positionMs, items: [], gaps: [], omitted: { budget: 0, unrelated: 0, stale: 0 },
    uncoveredEvents: { count: 0, firstSequence: null, lastSequence: null }, budgetChars, usedChars: 0 };
  const gap = value => { if (!result.gaps.includes(value)) result.gaps.push(value); };
  const selected = new Set();
  const add = (item, required = false, ceiling = budgetChars - 512) => {
    if (selected.has(item.ref)) return true;
    // Reserve space for missing-content and omission metadata.
    if (JSON.stringify({ ...result, items: [...result.items, item] }).length > ceiling) {
      if (required) throw new Error('Current dialogue exceeds the Memory context budget');
      result.omitted.budget++;
      return false;
    }
    result.items.push(item); selected.add(item.ref); return true;
  };
  const scopedDialogues = dialogues.filter(item => sameScope(item.scope, scope));
  const dialogueIds = new Set(scopedDialogues.map(item => item.dialogueId));
  const singleVideo = lesson.materialIds.filter(id => coursePackage.materials.some(item => item.materialId === id && item.kind === 'video')).length === 1;
  const linkedEventIds = new Set(scopedDialogues.flatMap(item => item.sources.filter(source => source.kind === 'event').map(source => source.eventId)));
  const scopedEvents = events.filter(event => event.sessionId === scope.sessionId && event.learnerId === scope.learnerId &&
    event.lessonId === scope.lessonId && (event.dialogueId ? dialogueIds.has(event.dialogueId) : singleVideo || linkedEventIds.has(event.eventId)));
  const byId = new Map(scopedEvents.map(event => [event.eventId, event]));
  const evidenceById = new Map(evidence.filter(item => item.sessionId === scope.sessionId &&
    item.learnerId === scope.learnerId && item.status === 'accepted').map(item => [item.evidenceId, item]));
  const correctedIds = new Set(scopedEvents.map(event => event.correctsEventId).filter(Boolean));
  const segments = coursePackage.mediaSegments.filter(item => item.lessonId === scope.lessonId && item.materialId === scope.videoMaterialId);
  const currentSegments = segments.filter(item => positionMs >= item.startMs && positionMs <= item.endMs);
  const conceptIds = new Set([...currentSegments.flatMap(item => item.conceptIds), ...(dialogue?.conceptIds || [])]);
  const query = terms([userInput, dialogue?.goal, dialogue?.originalQuestion?.text,
    ...coursePackage.concepts.filter(item => conceptIds.has(item.conceptId)).map(item => item.title)].filter(Boolean).join(' '));
  const relevance = text => [...terms(text)].filter(term => query.has(term)).length;
  if (dialogue) add({ kind: 'dialogue', ref: `teaching-dialogue://${dialogue.dialogueId}?revision=${dialogue.revision}`,
    value: { goal: dialogue.goal, status: dialogue.status, originalQuestion: dialogue.originalQuestion,
      pendingIssues: dialogue.pendingIssues.filter(item => item.status !== 'resolved').map(item => ({ ...item,
        question: item.question.slice(0, 512), questionTruncated: item.question.length > 512,
        sourceCorrected: item.sources.some(source => source.kind === 'event' && correctedIds.has(source.eventId)) })), helpProgress: dialogue.helpProgress } }, true);
  const history = scopedEvents.filter(event => !correctedIds.has(event.eventId) &&
    ['learner.question', 'learner.response', 'tutor.explanation', 'tutor.prompt', 'assessment.presented', 'hint.given', 'asr.transcript_corrected'].includes(event.kind) &&
    typeof textOf(event) === 'string');
  const eventItem = event => ({ kind: 'event', ref: `learning-event://${event.eventId}`,
    value: { kind: event.kind, actor: event.actor, sequence: event.sequence, dialogueId: event.dialogueId,
      text: textOf(event), inputMode: event.payload.inputMode, speechInput: event.payload.speechInput || (event.kind.startsWith('asr.') ? event.payload : undefined),
      correctsEventId: event.correctsEventId, resultStatus: event.payload.resultStatus } });
  const recentCeiling = Math.max(JSON.stringify(result).length, budgetChars - 512 - Math.min(8000, Math.floor(budgetChars / 2)));
  for (const event of history.filter(item => item.dialogueId === dialogue?.dialogueId).slice(-6).reverse()) add(eventItem(event), false, recentCeiling);

  const materialCandidates = [];
  const materialRevisions = new Map();
  for (const material of coursePackage.materials.filter(item => lesson.materialIds.includes(item.materialId) && ['subtitle', 'handout'].includes(item.kind))) {
    if (!singleVideo && !segments.some(segment => segment.transcriptRefs.some(ref => ref.split('#')[0] === material.mediaRef))) {
      gap('ambiguous_material_video_binding'); continue;
    }
    let loaded;
    try { loaded = await readMaterialContent?.(scope.courseId, material.materialId); }
    catch { gap(`${material.kind}_unavailable_or_changed`); continue; }
    if (!loaded || loaded.ref !== material.mediaRef) { gap(`${material.kind}_unavailable_or_changed`); continue; }
    materialRevisions.set(loaded.ref, loaded.revision);
    if (material.kind === 'subtitle') {
      const rows = loaded.content?.segments;
      if (!Array.isArray(rows)) { gap('subtitle_format_invalid'); continue; }
      for (const [index, row] of rows.entries()) {
        const startMs = row?.startMs ?? row?.start * 1000;
        const endMs = row?.endMs ?? row?.end * 1000;
        const text = row?.finalText ?? row?.text;
        if (typeof text !== 'string' || !text.trim() || !Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || endMs <= startMs) {
          gap('subtitle_segments_incomplete'); continue;
        }
        if (!singleVideo && !segments.some(segment => startMs < segment.endMs && endMs > segment.startMs)) continue;
        const nearby = startMs <= positionMs + 15000 && endMs >= positionMs - 15000;
        const score = relevance(text) + (nearby ? 100 : 0);
        if (!score) { result.omitted.unrelated++; continue; }
        materialCandidates.push({ score, item: { kind: 'subtitle', ref: `${loaded.ref}#segment=${index}`,
          value: { materialId: material.materialId, revision: loaded.revision, startMs, endMs, text,
            confirmation: row.confirmation?.status || 'unknown', reviewRequired: row.reviewRequired === true || (row.reviewRequired !== false &&
              !['human_confirmed', 'learner_confirmed'].includes(row.confirmation?.status)) } } });
      }
    } else {
      const pages = Array.isArray(loaded.content) ? loaded.content : loaded.content?.pages;
      if (!Array.isArray(pages)) { gap('handout_format_invalid'); continue; }
      for (const [index, page] of pages.entries()) {
        if (typeof page?.text !== 'string' || !page.text.trim()) { gap('handout_pages_incomplete'); continue; }
        for (let offset = 0; offset < page.text.length; offset += 1200) {
          const text = page.text.slice(offset, offset + 1200);
          const score = relevance(text);
          if (!score) { result.omitted.unrelated++; continue; }
          materialCandidates.push({ score, item: { kind: 'handout', ref: `${loaded.ref}#page-index=${index}&offset=${offset}`,
            value: { materialId: material.materialId, revision: loaded.revision, page: page.page ?? index + 1,
              offset, text, extractionMethod: page.extraction_method || 'unknown', confidence: page.mean_confidence ?? null } } });
        }
      }
    }
  }
  const materialCeiling = Math.max(JSON.stringify(result).length, budgetChars - 512 - Math.min(6000, Math.floor(budgetChars / 3)));
  for (const candidate of materialCandidates.sort((a, b) => b.score - a.score)) add(candidate.item, false, materialCeiling);
  if (!result.items.some(item => item.kind === 'subtitle')) gap('no_relevant_subtitle_content');
  else if (!result.items.some(item => item.kind === 'subtitle' && item.value.startMs <= positionMs + 15000 && item.value.endMs >= positionMs - 15000)) gap('no_subtitle_near_current_position');
  if (!result.items.some(item => item.kind === 'handout')) gap('no_relevant_handout_content');
  const covered = new Set();
  if (sessionMemory && sameScope(sessionMemory.scope, scope)) {
    for (const entry of sessionMemory.entries) {
      const valid = entry.validity === 'valid' && entry.dialogueIds.every(id => dialogueIds.has(id)) &&
        entry.coveredEventIds.every(id => byId.has(id) && !correctedIds.has(id)) &&
        entry.sources.every(source => source.kind === 'event' ? byId.get(source.eventId)?.sequence === source.sequence && !correctedIds.has(source.eventId)
          : source.kind === 'material' ? materialRevisions.get(source.ref) === source.revision
            : evidenceById.has(source.evidenceId));
      if (!valid) { result.omitted.stale++; continue; }
      if (entry.coveredEventIds.some(id => selected.has(`learning-event://${id}`))) continue;
      if (!entry.conceptIds.some(id => conceptIds.has(id)) && !relevance(entry.text)) { result.omitted.unrelated++; continue; }
      if (add({ kind: 'session_memory', ref: `session-memory://${scope.sessionId}/${entry.memoryId}?revision=${entry.revision}`,
        value: { ...entry, speechSources: entry.coveredEventIds.flatMap(id => {
          const event = byId.get(id);
          return event?.payload.speechInput ? [{ eventId: id, ...event.payload.speechInput }] : [];
        }) } })) for (const id of entry.coveredEventIds) covered.add(id);
    }
  }
  for (const other of scopedDialogues.filter(item => item.dialogueId !== dialogue?.dialogueId)) {
    const issues = other.pendingIssues.filter(item => item.status !== 'resolved');
    if (issues.length && (other.conceptIds.some(id => conceptIds.has(id)) || relevance(other.goal || ''))) {
      add({ kind: 'dialogue', ref: `teaching-dialogue://${other.dialogueId}?revision=${other.revision}`,
        value: { goal: other.goal, status: other.status, pendingIssues: issues } });
    }
  }
  const eventScore = event => (event.dialogueId === dialogue?.dialogueId ? 100 : 0) +
    (event.conceptIds.some(id => conceptIds.has(id)) ? 20 : 0) + relevance(textOf(event));
  for (const event of history.slice().sort((a, b) => eventScore(b) - eventScore(a) || b.sequence - a.sequence)) {
    if (covered.has(event.eventId) || selected.has(`learning-event://${event.eventId}`)) continue;
    if (event.dialogueId !== dialogue?.dialogueId && !event.conceptIds.some(id => conceptIds.has(id)) && !relevance(textOf(event))) {
      result.omitted.unrelated++; continue;
    }
    add(eventItem(event));
  }
  if (result.omitted.budget) gap('context_budget_omissions');
  if (result.omitted.stale) gap('stale_or_unverifiable_memory_omitted');
  const uncovered = history.filter(event => !selected.has(`learning-event://${event.eventId}`) && !covered.has(event.eventId));
  result.uncoveredEvents = { count: uncovered.length,
    firstSequence: uncovered.length ? Math.min(...uncovered.map(event => event.sequence)) : null,
    lastSequence: uncovered.length ? Math.max(...uncovered.map(event => event.sequence)) : null };
  while (result.usedChars !== JSON.stringify(result).length) result.usedChars = JSON.stringify(result).length;
  return result;
}
