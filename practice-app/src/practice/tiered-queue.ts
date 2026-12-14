import type { Question } from '@education-software/contracts/practice';
import type { Bank as LoadedBank } from '../banks/index';
import type { BankQueueHints } from '../sync/index';

export interface TieredQueue {
  positions: number[];
  reserveByConcept: Map<string, number[]>;
}

export function canJumpToPosition(queue: TieredQueue | null, position: number): boolean {
  return !queue || queue.positions.includes(position);
}

export function buildTieredQueue(bank: LoadedBank, hints?: BankQueueHints | null): TieredQueue | null {
  const { questions, positionById } = bank;
  if (!hints?.activeQuestionIds && !questions.some(q => q.taskTier)) return null;

  const mapIds = (ids: string[]) => [...new Set(ids)].flatMap(id => positionById.get(id) ?? []);
  let positions = hints ? mapIds(hints.activeQuestionIds) : [];
  if (!hints || (hints.version !== bank.version && !positions.length)) {
    positions = questions.flatMap((q, i) => !q.taskTier || q.taskTier === 'primary' ? [i] : []);
  }

  const active = new Set(positions);
  const reserveByConcept = new Map<string, number[]>();
  if (hints?.reserveQuestionIdsByConcept) {
    for (const [concept, ids] of Object.entries(hints.reserveQuestionIdsByConcept)) {
      const remaining = mapIds(ids).filter(i => !active.has(i));
      if (remaining.length) reserveByConcept.set(concept, remaining);
    }
  } else {
    questions.forEach((q, i) => {
      if (q.taskTier !== 'reserve' || active.has(i)) return;
      for (const concept of q.conceptIds ?? q.canonicalUnitKeys ?? []) {
        const group = reserveByConcept.get(concept) ?? [];
        group.push(i);
        reserveByConcept.set(concept, group);
      }
    });
  }
  return { positions, reserveByConcept };
}

export function injectReserveOnWrong(queue: TieredQueue, question: Question): number | null {
  for (const concept of question.conceptIds ?? question.canonicalUnitKeys ?? []) {
    const position = queue.reserveByConcept.get(concept)?.find(i => !queue.positions.includes(i));
    if (position !== undefined) {
      queue.positions.push(position);
      return position;
    }
  }
  return null;
}
