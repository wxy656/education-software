import { Type, type Static } from '@sinclair/typebox';
import {
  MaterialPreferenceSchema, MaterialLifecycleStatusSchema, type GraphProtocolClient, type MaterialPlaylist,
} from '@education-software/contracts';
import type { LearnerStateStore } from '../src/local-data/index.js';
import { editPlaylist, pending } from '../src/local-data/v22-helpers.js';
import { requestError } from './knowledge-api.js';

const id = Type.String({ pattern: '\\S' });
const ids = Type.Array(id, { uniqueItems: true, minItems: 1 });
const count = Type.Integer({ minimum: 1 });
const priority = Type.Object({ note: Type.Optional(id), setAt: Type.Optional(id),
  expiresAfterSingleSession: Type.Optional(Type.Boolean()) }, { additionalProperties: false });
const opSchema = Type.Union([
  Type.Object({ seriesId: id, op: Type.Union([Type.Literal('add'), Type.Literal('remove')]), count }),
  Type.Object({ seriesId: id, op: Type.Union([Type.Literal('add'), Type.Literal('remove'), Type.Literal('reorder')]), workIds: ids }),
  Type.Object({ seriesId: id, op: Type.Literal('status'), status: MaterialLifecycleStatusSchema }),
  Type.Object({ seriesId: id, op: Type.Literal('priority'), nextPriority: Type.Union([priority, Type.Null()]) }),
  Type.Object({ seriesId: id, op: Type.Literal('preference'), preferences: MaterialPreferenceSchema }),
  Type.Object({ seriesId: id, op: Type.Literal('jump'), workId: id, atomId: Type.Optional(id) }),
]);
for (const variant of opSchema.anyOf) variant.additionalProperties = false;
export const playlistOpsSchema = Type.Array(opSchema, { minItems: 1 });
export type PlaylistChangeOp = Static<typeof opSchema>;
export type PlaylistDraft = { playlistOps: PlaylistChangeOp[]; basePlaylistVersions: Record<string, number> };
export type AdvisorKey = { learnerId: string; subjectId: string; sessionId: string };
type Context = AdvisorKey & { evidence: LearnerStateStore; graph: GraphProtocolClient };

export async function listMaterialPlaylists({ graph, evidence, learnerId, subjectId }: Context) {
  const catalogSeries = (await graph.listSeries()).filter(s => s.subjectId === subjectId);
  const playlists = evidence.listMaterialPlaylists(learnerId, { subjectId }).map(list => ({
    ...list, remainingCount: list.items.filter(pending).length,
    cursorIndex: list.cursorWorkId ? list.items.findIndex(i => i.workId === list.cursorWorkId) : list.items.findIndex(pending),
  }));
  return { playlists, catalogSeries };
}

async function previewSeries({ graph, evidence, learnerId, subjectId }: Context, seriesId: string,
  ops: PlaylistChangeOp[], baseVersion: number) {
  const works = await graph.getProgression({ seriesId });
  const titles = new Map(works.map(w => [w.workId, w.title]));
  const before: MaterialPlaylist = evidence.getMaterialPlaylist(learnerId, seriesId) ?? {
    learnerId, subjectId, seriesId, status: 'active', items: [], version: 0, updatedAt: '', preferences: {},
  };
  if (before.version !== baseVersion) throw requestError('Playlist version changed', 409);
  if (before.subjectId !== subjectId) throw requestError('Subject mismatch');
  const after = structuredClone(before);
  for (const op of ops) {
    const scheduled = new Set(after.items.map(i => i.workId));
    switch (op.op) {
      case 'add':
      case 'remove': {
        const add = op.op === 'add';
        const workIds = 'workIds' in op ? op.workIds : add
          ? [...titles.keys()].filter(id => !scheduled.has(id)).slice(0, op.count)
          : after.items.filter(pending).slice(-op.count).map(i => i.workId);
        if ('count' in op && workIds.length !== op.count) throw requestError('Insufficient works');
        for (const id of workIds) {
          if (!titles.has(id) || scheduled.has(id) === add) throw requestError('Invalid work: ' + id);
        }
        editPlaylist(after, add ? { addWorkIds: workIds } : { removeWorkIds: workIds });
        break;
      }
      case 'reorder': editPlaylist(after, { reorderWorkIds: op.workIds }); break;
      case 'status': after.status = op.status; break;
      case 'priority':
        if (op.nextPriority && !Number.isFinite(Date.parse(op.nextPriority.setAt!))) throw requestError('Invalid priority date');
        after.nextPriority = op.nextPriority && { expiresAfterSingleSession: true, ...op.nextPriority, setAt: op.nextPriority.setAt! };
        break;
      case 'preference': editPlaylist(after, { preferences: op.preferences }); break;
      case 'jump':
        if (!scheduled.has(op.workId) || !titles.has(op.workId) ||
          (op.atomId && !(await graph.getWorkDetail(op.workId))?.atoms.some(a => a.atomId === op.atomId))) {
          throw requestError('Invalid cursor');
        }
        editPlaylist(after, { jumpToWorkId: op.workId, jumpToAtomId: op.atomId });
    }
  }
  after.cursorWorkId ??= after.items.find(pending)?.workId;
  const difference = (a: MaterialPlaylist, b: MaterialPlaylist) => {
    const existing = new Set(b.items.map(i => i.workId));
    return a.items.filter(i => !existing.has(i.workId)).map(({ workId }) => ({ workId, title: titles.get(workId) }));
  };
  const summary = ({ items, status, nextPriority, preferences, cursorWorkId, cursorAtomId }: MaterialPlaylist) =>
    ({ itemCount: items.length, status, nextPriority: nextPriority ?? null, preferences, cursorWorkId, cursorAtomId });
  return { playlist: after, diff: { seriesId, baseVersion, before: summary(before), after: summary(after),
    added: difference(after, before), removed: difference(before, after), operations: ops } };
}

export async function previewPlaylists(ctx: Context, { playlistOps, basePlaylistVersions }: PlaylistDraft) {
  const series = (await ctx.graph.listSeries()).filter(s => s.subjectId === ctx.subjectId);
  const issues: { seriesId: string; message: string; conflict?: boolean }[] = [];
  const changes = [];
  const playlists = [];
  for (const seriesId of new Set(playlistOps.map(op => op.seriesId))) {
    const ops = playlistOps.filter(op => op.seriesId === seriesId);
    try {
      if (!series.some(s => s.seriesId === seriesId)) throw requestError('Unknown series');
      const { playlist, diff } = await previewSeries(ctx, seriesId, ops, basePlaylistVersions[seriesId]);
      changes.push(diff);
      playlists.push(playlist);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      issues.push({ seriesId, message: error.message, conflict: 'statusCode' in error && error.statusCode === 409 });
    }
  }
  return { playlists, preview: { valid: !issues.length, issues, changes, basePlaylistVersions } };
}
export type PlaylistDiffPreview = Awaited<ReturnType<typeof previewPlaylists>>['preview'];
