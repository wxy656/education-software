import type {
  DimensionalMasteryState, MaterialPlaylist, MaterialPreference,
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

export interface PlaylistMutation {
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
  !item.status || item.status === 'pending' || item.status === 'in_progress';

// The store hands us a freshly decoded playlist. Only explicit item edits change its contents.
export function editPlaylist(list: MaterialPlaylist, patch: PlaylistMutation) {
  const removed = new Set(patch.removeWorkIds);
  list.items = list.items.filter(item => !removed.has(item.workId));
  if (list.cursorWorkId && removed.has(list.cursorWorkId)) {
    delete list.cursorWorkId;
    delete list.cursorAtomId;
  }
  const byId = new Map(list.items.map(item => [item.workId, item]));
  for (const workId of patch.addWorkIds ?? []) {
    if (byId.has(workId)) continue;
    const item = { workId, order: list.items.length, status: "pending" as const };
    list.items.push(item);
    byId.set(workId, item);
  }
  if (patch.reorderWorkIds) {
    const ids = patch.reorderWorkIds;
    if (ids.length !== list.items.length || new Set(ids).size !== ids.length || ids.some(id => !byId.has(id))) {
      throw new LocalDataError("invalid_data", "Reorder must include every scheduled work exactly once");
    }
    list.items = ids.map(id => byId.get(id)!);
  }
  if (patch.removeWorkIds || patch.reorderWorkIds || patch.addWorkIds) {
    list.items.forEach((item, order) => { item.order = order; });
  }
  if (patch.jumpToWorkId) {
    list.cursorWorkId = patch.jumpToWorkId;
    if (patch.jumpToAtomId) list.cursorAtomId = patch.jumpToAtomId;
    else delete list.cursorAtomId;
  }
  if (patch.status) list.status = patch.status;
  if (patch.nextPriority !== undefined) list.nextPriority = patch.nextPriority;
  if (patch.preferences) Object.assign(list.preferences, patch.preferences);
  return list;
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
