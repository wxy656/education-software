import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DiagnosisTrigger } from '@education-software/curriculum-planner';
import type { ConceptAtomAppearance, GraphProtocolClient, GraphWork, LearnerSnapshot, WeeklyDeliveryBundle } from '@education-software/contracts';
import { type createKnowledgeApi, isText, isTextList, requestError } from './knowledge-api.js';
import { saveObservation, unique } from './learning-view.js';

const roleRank = { systematic_teach: 0, deliberate_practice: 1, clear_authentic_context: 2, unit_assessment: 3, incidental: 4 };

const WORD_BUBBLE_SUBTYPES = new Set(['lexeme', 'sight_word', 'chunk']);

function quickCheckUrl(
  { workId, title, seriesId }: GraphWork,
  atomId: string | undefined,
  delivery: WeeklyDeliveryBundle | null,
  checkinId?: string,
) {
  const slotId = delivery?.plan.slots.find(slot => slot.workId === workId && (!atomId || slot.atomId === atomId))?.slotId;
  return '/companion.html?' + new URLSearchParams({
    mode: 'planned', inputKind: 'camera', workId,
    ...(atomId && { atomId }), ...(slotId && { slotId }), ...(checkinId && { checkinId }),
    title, seriesId,
  });
}

async function conceptBubbles(graph: GraphProtocolClient, appearances: ConceptAtomAppearance[], snapshot: LearnerSnapshot) {
  const best = new Map<string, ConceptAtomAppearance>();
  for (const row of appearances) {
    const previous = best.get(row.conceptId);
    const preferred = !previous || roleRank[row.pedagogicalRole] < roleRank[previous.pedagogicalRole] ? row : previous;
    best.set(row.conceptId, previous?.evidenceOrigin === 'official_syllabus' || row.evidenceOrigin === 'official_syllabus'
      ? { ...preferred, evidenceOrigin: 'official_syllabus' } : preferred);
  }
  const bubbles = await Promise.all([...best.values()].map(async ({ conceptId, pedagogicalRole, evidenceOrigin }) => {
    const { concept } = (await graph.getConceptNeighborhood(conceptId))!;
    const mastery = snapshot.mastery.filter(item => item.conceptId === conceptId);
    return {
      conceptId, displayText: concept.displayText ?? concept.prototype, meaningBrief: concept.meaningBrief,
      subtype: concept.subtype, pedagogicalRole,
      source: evidenceOrigin === 'official_syllabus' || !('source' in concept) ? evidenceOrigin : concept.source,
      masteryStatus: mastery.find(item => item.skillDimension === 'decoding_reading')?.status ?? mastery[0]?.status ?? 'unknown',
    };
  }));
  const wordBubbles = bubbles.filter(bubble => WORD_BUBBLE_SUBTYPES.has(bubble.subtype));
  const selectedBubbles = wordBubbles.length ? wordBubbles : bubbles;
  return selectedBubbles.sort((a, b) => Number(b.source === 'official_syllabus') - Number(a.source === 'official_syllabus')
    || roleRank[a.pedagogicalRole] - roleRank[b.pedagogicalRole]).slice(0, 24);
}

export function createOfflineCheckinApi({ diagnosisDispatcher, getStore, getGraph, jsonBody, send }:
  Omit<Parameters<typeof createKnowledgeApi>[0], 'practiceBanksDir' | 'graphClient'>) {
  return async (req: IncomingMessage, res: ServerResponse, { pathname, searchParams }: URL) => {
    const checkin = req.method === 'POST' && ['/api/offline/paper-read-checkin', '/api/v2/offline/paper-checkin'].includes(pathname);
    if (!checkin && !(req.method === 'GET' && pathname === '/api/offline/work-bubble-sheet')) return false;
    const graph = getGraph?.();
    if (!graph) throw requestError('Knowledge graph is not loaded', 503);
    const store = getStore();
    const { learnerState } = store;
    const input = checkin ? await jsonBody(req) : Object.fromEntries(searchParams);
    const learnerId = isText(input.learnerId) ? input.learnerId : store.readLearner()!.learnerId;
    const { workId, atomId } = input;
    if ((checkin || workId !== undefined) && !isText(workId)) throw requestError('Invalid workId');
    const detail = workId ? await graph.getWorkDetail(workId) : null;
    if (workId && !detail) throw requestError('Work not found', 404);
    if (atomId !== undefined && (!isText(atomId) || !detail?.atoms.some(atom => atom.atomId === atomId))) {
      throw requestError('Invalid atomId');
    }
    const [series, delivery] = await Promise.all([graph.listSeries(), learnerState.getActiveWeeklyDelivery(learnerId)]);
    if (!detail) {
      const paperSeries = series.filter(s => s.genre === 'graded_reader' || s.genre === 'chapter_book');
      const selected = paperSeries.filter(s => !input.seriesId || s.seriesId === input.seriesId);
      const [snapshot, lists] = await Promise.all([
        learnerState.queryLearnerSnapshot({ learnerId }),
        Promise.all(selected.map(({ seriesId }) => graph.getProgression({ seriesId }))),
      ]);
      const active = new Set(delivery?.plan.slots.map(slot => slot.workId));
      const exposed = new Set(snapshot.exposedWorks.map(row => row.workId));
      const counts = new Map<string, number>();
      for (const row of snapshot.atomProgress) {
        if (row.workId && (row.status === 'completed' || row.status === 'external_completed')) {
          counts.set(row.workId, (counts.get(row.workId) ?? 0) + 1);
        }
      }
      const q = searchParams.get('q')?.toLowerCase();
      const works = lists.flatMap((list, i) => list.filter(work => !q || work.title.toLowerCase().includes(q)
        || work.workId.toLowerCase().includes(q)).map(({ workId, seriesId, title, order, difficultyBand }) => ({
        workId, seriesId, seriesTitle: selected[i].title, genre: selected[i].genre, title, order, difficultyBand,
        inActiveStage: active.has(workId), exposed: exposed.has(workId), completedAtomCount: counts.get(workId) ?? 0,
      }))).sort((a, b) => Number(b.inActiveStage) - Number(a.inActiveStage) || a.seriesId.localeCompare(b.seriesId) || a.order - b.order);
      send(res, 200, { series: paperSeries, works });
      return true;
    }

    const { work, atoms, appearances } = detail;
    const { seriesId, title } = work;
    const { genre, title: seriesTitle } = series.find(s => s.seriesId === seriesId)!;
    const chapter = genre === 'chapter_book';
    const chapterReadings = chapter ? atoms.filter(a => a.atomType === 'chapter_reading') : [];
    const preferred = chapterReadings.length
      ? chapterReadings
      : atoms.filter(a => a.atomType === 'reader_text' || (chapter && a.atomType === 'chapter'));
    const readable = (preferred.length ? preferred : atoms).sort((a, b) => a.order - b.order);
    if (!checkin) {
      const snapshot = await learnerState.queryLearnerSnapshot({ learnerId });
      const completed = new Set(snapshot.atomProgress.filter(row => row.workId === workId
        && (row.status === 'completed' || row.status === 'external_completed')).map(row => row.atomId));
      const selectedAtomId = atomId ?? (chapter ? readable.find(a => !completed.has(a.atomId))?.atomId : undefined) ?? readable[0]?.atomId;
      const local = chapter ? appearances.filter(row => row.atomId === selectedAtomId) : [];
      send(res, 200, {
        work: { workId, seriesId, seriesTitle, genre, title, exposed: snapshot.exposedWorks.some(row => row.workId === workId) },
        atoms: readable.map(a => ({ atomId: a.atomId, title: a.title ?? a.atomId, atomType: a.atomType,
          order: a.order, completed: completed.has(a.atomId) })),
        selectedAtomId, bubbles: await conceptBubbles(graph, local.length ? local : appearances, snapshot),
        companionQuickCheckUrl: quickCheckUrl(work, selectedAtomId, delivery),
      });
      return true;
    }

    const { stuckConceptIds = [], stuckPolarity: polarity = 'hesitation_or_hint', note, completedAt } = input;
    if (!isTextList(stuckConceptIds)) throw requestError('Invalid stuckConceptIds');
    if (polarity !== 'hesitation_or_hint' && polarity !== 'confirmed_gap') throw requestError('Invalid stuckPolarity');
    if (note !== undefined && typeof note !== 'string') throw requestError('Invalid note');
    if (completedAt !== undefined && (!isText(completedAt) || !Number.isFinite(Date.parse(completedAt)))) {
      throw requestError('Invalid completedAt');
    }
    const targetAtomId = atomId ?? readable[0]?.atomId;
    if (!targetAtomId) throw requestError('Work has no readable atom');
    const ids = await Promise.all(unique(stuckConceptIds).map(async id => {
      const canonical = await graph.resolveConceptId(id);
      if (!canonical) throw requestError(`Unknown conceptId: ${id}`);
      return canonical;
    }));
    const timestamp = completedAt ? new Date(completedAt).toISOString() : new Date().toISOString();
    const cleanNote = note?.trim();
    const target = { learnerId, workId: work.workId, seriesId };
    await learnerState.recordCompletion({
      ...target, atomId: targetAtomId, status: 'completed', ...(cleanNote && { note: cleanNote }), updatedAt: timestamp,
    }, { ...target, source: 'offline_checkin', exposedAt: timestamp });
    const targetAtom = readable.find(a => a.atomId === targetAtomId) ?? atoms.find(a => a.atomId === targetAtomId);
    const anchor = targetAtom?.sourceAnchor ? { ...targetAtom.sourceAnchor, unitOrBookId: targetAtom.sourceAnchor.unitOrBookId ?? work.workId } : undefined;
    const checkinId = `paper-checkin:${randomUUID()}`;
    const triggers: DiagnosisTrigger[] = [];
    const observationIds = [];
    for (const conceptId of unique(ids)) {
      const fields = { skillDimension: 'decoding_reading', polarity, independence: 'hinted', atomId: targetAtomId,
        note: cleanNote || `纸书《${title}》卡壳点选` } as const;
      const observation = await saveObservation(learnerState, {
        learnerId, unitKey: conceptId, verificationAspect: 'decoding', channel: 'paper_homework', sessionId: checkinId,
        ...(anchor && { anchor }), ...fields,
      });
      observationIds.push(observation.observationId);
      triggers.push({ conceptId, ...fields });
    }
    if (triggers.length) diagnosisDispatcher?.enqueueIfNeeded(learnerId, triggers);
    send(res, 201, { ok: true, checkinId, workId, atomId: targetAtomId, recordedStuckCount: observationIds.length, observationIds,
      companionQuickCheckUrl: quickCheckUrl(work, targetAtomId, delivery, checkinId) });
    return true;
  };
}
