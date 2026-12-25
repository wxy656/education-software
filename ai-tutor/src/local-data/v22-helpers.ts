import type {
  DimensionalMasteryState, LessonNode, MaterialPlaylist, MaterialPreference,
} from "@education-software/contracts";
import { LocalDataError } from "./errors.js";

export interface LearnerProfile {
  learnerId: string;
  displayName: string;
  role?: string;
  enabledSubjects: string[];
  createdAt: string;
  updatedAt: string;
}

export interface AdvisorSession {
  learnerId: string;
  subjectId: string;
  sessionId: string;
  baseVersion?: string;
  updatedAt: string;
  [field: string]: unknown;
}

type QueueItem = { workId: string; atomId?: string };
export const itemKey = ({ workId, atomId }: QueueItem) => atomId ? workId + "::" + atomId : workId;

export interface PlaylistMutation {
  addItems?: QueueItem[];
  removeItems?: QueueItem[];
  reorderItems?: QueueItem[];
  addWorkIds?: readonly string[];
  removeWorkIds?: readonly string[];
  reorderWorkIds?: readonly string[];
  jumpToWorkId?: string;
  jumpToAtomId?: string;
  status?: MaterialPlaylist["status"];
  nextPriority?: MaterialPlaylist["nextPriority"];
  preferences?: MaterialPreference;
  expectedVersion?: number;
}

export const pending = (item: MaterialPlaylist['items'][number]) =>
  !item.status || item.status === 'pending' || item.status === 'not_started' || item.status === 'in_progress';

// The store hands us a freshly decoded playlist. Only explicit item edits change its contents.
export function editPlaylist(list: MaterialPlaylist, patch: PlaylistMutation) {
  const removed = new Set([...patch.removeWorkIds ?? [], ...patch.removeItems?.map(itemKey) ?? []]);
  list.items = list.items.filter(item => {
    if (!removed.has(itemKey(item))) return true;
    if (item.workId === list.cursorWorkId && (!item.atomId || item.atomId === list.cursorAtomId)) {
      delete list.cursorWorkId;
      delete list.cursorAtomId;
    }
    return false;
  });
  const byId = new Map(list.items.map(item => [itemKey(item), item]));
  const additions = [...patch.addWorkIds?.map(workId => ({ workId })) ?? [], ...patch.addItems ?? []];
  for (const ref of additions) {
    const key = itemKey(ref);
    const existing = byId.get(key);
    if (existing) {
      if (!pending(existing)) existing.status = "pending";
      continue;
    }
    const item = { ...ref, order: list.items.length, status: "pending" as const };
    list.items.push(item);
    byId.set(key, item);
  }
  const ids = patch.reorderItems?.map(itemKey) ?? patch.reorderWorkIds;
  if (ids) {
    if (ids.length !== list.items.length || new Set(ids).size !== ids.length || ids.some(id => !byId.has(id))) {
      throw new LocalDataError("invalid_data", "Reorder must include every scheduled item exactly once");
    }
    list.items = ids.map(id => byId.get(id)!);
  }
  list.items.forEach((item, order) => { item.order = order; });
  if (patch.jumpToWorkId) {
    if (!byId.has(itemKey({ workId: patch.jumpToWorkId, atomId: patch.jumpToAtomId })) && !byId.has(patch.jumpToWorkId))
      throw new LocalDataError("invalid_data", "Unscheduled item");
    list.cursorWorkId = patch.jumpToWorkId;
    if (patch.jumpToAtomId) list.cursorAtomId = patch.jumpToAtomId;
    else delete list.cursorAtomId;
  } else if (additions.length) {
    const cursorItem = list.cursorWorkId
      ? byId.get(itemKey({ workId: list.cursorWorkId, atomId: list.cursorAtomId })) ?? byId.get(list.cursorWorkId)
      : undefined;
    if (!cursorItem || !pending(cursorItem)) {
      const firstPending = list.items.find(pending);
      if (firstPending) {
        list.cursorWorkId = firstPending.workId;
        if (firstPending.atomId) list.cursorAtomId = firstPending.atomId;
        else delete list.cursorAtomId;
      }
    }
  }
  if (patch.status) list.status = patch.status;
  if (patch.nextPriority !== undefined) list.nextPriority = patch.nextPriority;
  if (patch.preferences) Object.assign(list.preferences, patch.preferences);
  return list;
}

export function lessonExtension(list: MaterialPlaylist | null, lessons: LessonNode[], batchSize = 5) {
  if (!list?.items.length || list.items.some(pending)) return null;
  const scheduled = new Set(list.items.map(itemKey));
  const suggestedItems = lessons.map(({ workId, primaryAtomId: atomId }) => ({ workId, atomId }))
    .filter(i => !scheduled.has(itemKey(i))).slice(0, batchSize);
  return suggestedItems.length ? { seriesId: list.seriesId, suggestedWorkIds: [], suggestedItems, count: suggestedItems.length, reason: "playlist_exhausted" } : null;
}

export interface GapOptions {
  conceptIds?: readonly string[];
  strongSkillDimension?: string;
  weakSkillDimension?: string;
  exposedConceptIds?: readonly string[];
  conceptLabels?: ReadonlyMap<string, string>;
}

function stable(status: DimensionalMasteryState["status"]) {
  return status === "mastered" || status === "cross_day_extracted_stable";
}

export function materialGaps(states: DimensionalMasteryState[], {
  strongSkillDimension = "decoding_reading", weakSkillDimension = "listening_comprehension",
  exposedConceptIds, conceptLabels,
}: GapOptions) {
  const exposed = new Set(exposedConceptIds);
  const weak = new Map(states.filter(s => s.skillDimension === weakSkillDimension).map(s => [s.unitKey, s.status]));
  const strong = states.filter(s => s.skillDimension === strongSkillDimension && stable(s.status));
  const strongConceptIds = strong.map(s => s.unitKey);
  const items = strong.flatMap(({ unitKey: conceptId, status: strongStatus }) => {
    const weakStatus = weak.get(conceptId) ?? "unknown";
    return stable(weakStatus) ? [] : [{
      conceptId, displayText: conceptLabels?.get(conceptId), strongStatus, weakStatus, inExposedPool: exposed.has(conceptId),
    }];
  }).sort((a, b) => Number(b.inExposedPool) - Number(a.inExposedPool));
  return {
    strongSkillDimension, weakSkillDimension, strongConceptIds, strongCount: strong.length,
    gapConceptIds: items.map(item => item.conceptId), gapCount: items.length, items,
  };
}
