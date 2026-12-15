import { randomUUID } from 'node:crypto';
import type { AlignmentPromptOptions } from '@education-software/ai-core';
import { Type, type Static, type TObject, type TProperties } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import {
  IndependenceSchema, ObservationPolaritySchema, type GraphProtocolClient, type GraphWork, type LearningAtom,
  type NeutralAssessmentItem, type TeachingObservation,
} from '@education-software/contracts';
import type {
  CompanionPrewarmBrief, CompanionPrewarmProgress, CompanionStageEvent, SessionInteractionPolicy,
} from '@education-software/contracts/companion';
import { buildAntiSpoilerContext } from '@education-software/curriculum-planner';
import type { LearnerStateStore } from '../src/local-data/index.js';
import { requestError } from './knowledge-api.js';

export type CompanionObservationDraft = Pick<TeachingObservation,
  'unitKey' | 'skillDimension' | 'polarity' | 'note' | 'anchor' | 'independence' | 'verificationAspect'> & { trapId?: string };

export const observationKey = ({ unitKey, skillDimension = 'general', polarity, note }: CompanionObservationDraft) =>
  JSON.stringify([unitKey, skillDimension, polarity, note]);

export interface PromptDebugTrace {
  traceId: string;
  sessionId: string;
  kind: 'companion' | 'advisor';
  timestamp: string;
  systemPrompt?: string;
  allowedExposureScope?: { exposedWorkIds: string[]; currentWorkId?: string; currentAtomId?: string };
  toolCalls: { name: string; durationMs: number; ok: boolean; argsSummary?: string }[];
  latencyMs?: number;
  redacted: true;
}

const traces = new Map<string, PromptDebugTrace[]>();
const redact = (text: string) => text
  .replace(/(["']?api[_-]?key["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,}]+)/gi, '$1[redacted]')
  .replace(/Bearer\s+[^\s"',}]+|\bsk-[\w.-]+/gi, '[redacted]');

export function recordDebugTrace(input: Pick<PromptDebugTrace, 'kind' | 'sessionId' | 'systemPrompt' | 'allowedExposureScope' | 'latencyMs'>) {
  const scope = input.allowedExposureScope;
  const trace: PromptDebugTrace = {
    kind: input.kind, sessionId: redact(input.sessionId), latencyMs: input.latencyMs,
    traceId: randomUUID(), timestamp: new Date().toISOString(), redacted: true, toolCalls: [],
    systemPrompt: input.systemPrompt && redact(input.systemPrompt).slice(0, 8192),
    allowedExposureScope: scope && { exposedWorkIds: scope.exposedWorkIds.slice(0, 128).map(redact),
      currentWorkId: scope.currentWorkId && redact(scope.currentWorkId), currentAtomId: scope.currentAtomId && redact(scope.currentAtomId) },
  };
  const rows = traces.get(input.sessionId) ?? [];
  rows.push(trace);
  if (rows.length > 16) rows.shift();
  traces.delete(input.sessionId);
  traces.set(input.sessionId, rows);
  if (traces.size > 128) traces.delete(traces.keys().next().value!);
  return trace;
}

export const listDebugTraces = (sessionId: string) => structuredClone(traces.get(sessionId) ?? []);

export async function traceTool<T>(trace: PromptDebugTrace, name: string, args: unknown, run: () => T) {
  const start = performance.now();
  let ok = false;
  try {
    const result = await run();
    ok = true;
    return result;
  } finally {
    const argsSummary = redact(Object.keys(args ?? {}).join(', ')).slice(0, 200);
    trace.toolCalls.push({ name: redact(name).slice(0, 100), durationMs: Math.round(performance.now() - start), ok, argsSummary });
    if (trace.toolCalls.length > 32) trace.toolCalls.shift();
  }
}

export interface CompanionControlSession {
  sessionKind: 'lesson_bound' | 'free_ask' | 'homework_photo';
  debugTrace: PromptDebugTrace;
  sessionId: string;
  learnerId: string;
  mode: 'planned' | 'adhoc';
  workId?: string;
  atomId?: string;
  slotId?: string;
  planId?: string;
  genre?: string;
  title: string;
  interactionPolicy: SessionInteractionPolicy;
  briefSummary: string;
  memoryBrief?: string;
  lessonBrief?: AlignmentPromptOptions['lessonBrief'];
  dynamicInterventionNotes?: string[];
  subjectId?: string;
  curriculumId?: string;
  checkinId?: string;
  sessionVersion: number;
  prewarmState?: CompanionPrewarmProgress;
  prewarmedBrief?: CompanionPrewarmBrief;
  allowedPracticeItems: Map<string, NeutralAssessmentItem>;
  allowedAudioClips: Map<string, { atom: LearningAtom; workTitle: string }>;
  latestFrame?: { imageDataUrl: string; capturedAt: string; note?: string };
  observationDrafts: CompanionObservationDraft[];
  stageSubscribers: Set<(event: CompanionStageEvent) => void>;
}

const text = Type.String({ pattern: '\\S' });
const optional = Type.Optional(text);
const list = Type.Optional(Type.Array(text));
const board = { title: optional, body: Type.String({ pattern: '\\S', maxLength: 1200 }) };
const lookup = Type.Object({ conceptId: optional, workId: optional, query: optional, ftsQuery: optional },
  { additionalProperties: false, minProperties: 1 });

function emit(session: CompanionControlSession, event: CompanionStageEvent) {
  for (const send of session.stageSubscribers) send(event);
}

function tool<P extends TProperties>(name: string, description: string, properties: P,
  execute: (session: CompanionControlSession, args: Static<TObject<P>>) => object) {
  const inputSchema = Type.Object(properties, { additionalProperties: false });
  return {
    definition: { name, description, inputSchema },
    run(session: CompanionControlSession, args: unknown) {
      if (!Value.Check(inputSchema, args)) throw requestError('Invalid arguments for ' + name);
      return execute(session, args);
    },
  };
}

export function createCompanionControlPlane({ getGraph, getStore, preparedMediaPrefix = '/api/companion/prepared-media/' }: {
  getGraph: () => GraphProtocolClient | undefined;
  getStore: () => { learnerState: Pick<LearnerStateStore, 'queryLearnerSnapshot'> };
  preparedMediaPrefix?: string;
}) {
  const sessions = new Map<string, CompanionControlSession>();
  function requireSession(id: string) {
    const session = sessions.get(id);
    if (!session) throw requestError('Companion session not found', 404);
    return session;
  }
  const media = (path: string) => preparedMediaPrefix + path.replace(/^prepared-media\//, '').split('/').map(encodeURIComponent).join('/');
  const urls = ({ audioRelPath, imageRelPath }: { audioRelPath?: string; imageRelPath?: string }) => ({
    audioUrl: audioRelPath && media(audioRelPath), imageUrl: imageRelPath && media(imageRelPath),
  });

  async function lookupGraphOrFts({ learnerId, sessionWorkId, sessionAtomId, ...args }: Static<typeof lookup> & {
    learnerId: string; sessionWorkId?: string; sessionAtomId?: string;
  }) {
    if (!Value.Check(lookup, args)) throw requestError('Invalid graph query');
    const { workId, conceptId, query, ftsQuery } = args;
    const graph = getGraph();
    if (!graph) throw requestError('Knowledge graph is not mounted', 503);
    const snapshot = await getStore().learnerState.queryLearnerSnapshot({ learnerId });
    const { exposedWorks: pool, isAtomSafelyExposed } = buildAntiSpoilerContext(snapshot);
    const exposedWorks = new Set(pool);
    if (sessionWorkId) exposedWorks.add(sessionWorkId);
    if (workId && !exposedWorks.has(workId)) throw requestError('Work not exposed', 403);
    const [neighborhood, results, hits, matches] = await Promise.all([
      conceptId ? graph.getConceptNeighborhood(conceptId) : undefined,
      query ? graph.searchConcepts({ text: query, limit: 5 }) : undefined,
      ftsQuery && exposedWorks.size ? graph.searchAtomText({ text: ftsQuery, workIds: [...exposedWorks], excludeIntro: true, limit: 5 }) : [],
      workId ? graph.getCrossSeriesMatches({ workId }) : undefined,
    ]);
    const ids = new Set(hits.map(hit => hit.workId).filter(id => exposedWorks.has(id)));
    if (workId) ids.add(workId);
    if (neighborhood) for (const id of exposedWorks) ids.add(id);
    const details = await Promise.all([...ids].map(id => graph.getWorkDetail(id)));
    const safe = new Set<string>();
    for (const detail of details) {
      if (!detail) continue;
      const currentWork = detail.work.workId === sessionWorkId && sessionAtomId === undefined &&
        !detail.atoms.some(atom => atom.atomType === 'chapter_reading');
      for (const atom of detail.atoms) {
        if (currentWork || atom.atomId === sessionAtomId || isAtomSafelyExposed(atom.workId, atom.atomId, detail.atoms)) safe.add(atom.atomId);
      }
    }
    const readable = ({ atomId }: { atomId: string }) => safe.has(atomId);
    const detail = details.find(row => row?.work.workId === workId);
    const label = ({ workId, title }: GraphWork) => ({ workId, title });
    const stripExamples = <T extends { examples?: unknown }>(concept: T) => {
      const { examples: _examples, ...safeConcept } = concept;
      return safeConcept;
    };
    return {
      concept: neighborhood && {
        ...stripExamples(neighborhood.concept), aliases: neighborhood.aliases.map(row => row.aliasKey),
        traps: neighborhood.traps.map(row => row.description),
        appearances: neighborhood.appearances.filter(readable).slice(0, 5),
      },
      work: detail && {
        ...label(detail.work), characters: detail.work.characters,
        synopsis: detail.atoms.every(readable) ? detail.work.synopsis : undefined,
        atoms: detail.atoms.filter(readable), appearances: detail.appearances.filter(readable),
        storyContinuations: detail.storyContinuations.filter(edge => exposedWorks.has(edge.fromId) && exposedWorks.has(edge.toId))
          .map(({ fromId, toId, note }) => ({ fromId, toId, note })),
        crossSeriesMatches: matches && {
          conceptMatches: matches.conceptMatches.filter(({ work }) => exposedWorks.has(work.workId)).slice(0, 5).map(({ work }) => label(work)),
          themeMatches: matches.themeMatches.filter(work => exposedWorks.has(work.workId)).slice(0, 5).map(label),
        },
      },
      results: results?.map(stripExamples), ftsResults: hits.filter(readable),
    };
  }

  const toolkit = [
    tool('get_session_brief', 'Read session policy, brief and available materials.', {}, session => {
      const { sessionId, learnerId, mode, workId, atomId, slotId, planId, genre, title, interactionPolicy, briefSummary, prewarmedBrief } = session;
      return { sessionKind: session.sessionKind, sessionId, learnerId, mode, workId, atomId, slotId, planId, genre, title, interactionPolicy, briefSummary, prewarmedBrief,
        lessonBrief: session.lessonBrief, dynamicInterventionNotes: session.dynamicInterventionNotes,
        practiceItemIds: [...session.allowedPracticeItems.keys()], audioClipAtomIds: [...session.allowedAudioClips.keys()],
        practiceItems: [...session.allowedPracticeItems.values()].map(({ itemId, prompt, skillDimension, conceptIds }) =>
          ({ itemId, prompt, skillDimension, conceptIds })),
        audioClips: [...session.allowedAudioClips.values()].map(({ atom, workTitle }) => {
          const { atomId, workId, title, sceneSummary, listeningFocusNote, durationMs } = atom;
          return { atomId, workId, title: title ?? workTitle, sceneSummary, listeningFocusNote, durationMs };
        }) };
    }),
    tool('save_prewarm_brief', 'Prepare the opening and prioritize available materials.', {
      summary: optional, openingLine: optional, blackboardNotes: Type.Optional(Type.Array(Type.Object(board, { additionalProperties: false }))),
      prioritizedCheckItemIds: list, prioritizedClipAtomIds: list, backupTactics: list,
      sessionVersion: Type.Optional(Type.Integer({ minimum: 1 })),
    }, (session, args) => {
      if (args.sessionVersion !== undefined && args.sessionVersion < session.sessionVersion) {
        return { ignored: true, stale: true, currentVersion: session.sessionVersion };
      }
      if (args.prioritizedCheckItemIds?.some(id => !session.allowedPracticeItems.has(id))
        || args.prioritizedClipAtomIds?.some(id => !session.allowedAudioClips.has(id))) throw requestError('Unknown prewarm material');
      const { sessionVersion } = session;
      const brief = session.prewarmedBrief = { ...args, sessionVersion, updatedAt: new Date().toISOString() };
      emitPrewarmProgress(session.sessionId, {
        runId: session.prewarmState?.runId ?? randomUUID(), sessionVersion, stage: 'ready', label: '备课完成', percent: 100, etaSec: 0,
      });
      emit(session, { type: 'prewarm_ready', brief });
      return brief;
    }),
    tool('lookup_graph_or_fts', 'Find concepts, exposed works or transcript passages.', lookup.properties,
      (session, args) => lookupGraphOrFts({ ...args, learnerId: session.learnerId, sessionWorkId: session.workId, sessionAtomId: session.atomId })),
    tool('write_blackboard', 'Display a concise note.', board, (session, args) => {
      const card = { ...args, cardId: randomUUID(), kind: 'visual_note' as const, allowSkip: true };
      emit(session, { type: 'blackboard', card });
      return { card };
    }),
    tool('show_practice_item', 'Display an available practice item.', { itemId: text }, (session, { itemId }) => {
      const row = session.allowedPracticeItems.get(itemId);
      if (!row) throw requestError('Practice item not allowed');
      const slice = row.preparedMediaSlices?.[0];
      const { atomId, workId, conceptIds, skillDimension, interactionFormId, verificationAspect, prompt, passage } = row;
      const item = { itemId, atomId, workId, conceptIds, skillDimension, interactionFormId, verificationAspect, prompt, passage,
        ...urls({ audioRelPath: row.audioRelPath ?? slice?.audioRelPath, imageRelPath: row.imageRelPath ?? slice?.keyframeRelPath }),
        quote: row.sourceAnchor.quote, sourceAnchor: row.sourceAnchor,
        ...(row.assessmentWeight && { assessmentWeight: row.assessmentWeight }),
        ...(row.trapIds?.length && { trapIds: row.trapIds }),
        correctOptionIds: row.correctOptionIds ?? [],
        options: (row.options ?? []).map(option => ({ optionId: option.optionId, text: option.text, ...urls(option) })) };
      emit(session, { type: 'practice_item', item });
      return { item };
    }),
    tool('play_audio_clip', 'Play an available offline clip.', { atomId: text }, (session, { atomId }) => {
      const row = session.allowedAudioClips.get(atomId);
      const slice = row?.atom.preparedMediaSlices?.[0];
      if (row?.atom.mediaStatus !== 'ready' || !slice?.audioRelPath) throw requestError('Audio clip not available');
      const { workId, title, sceneSummary, listeningFocusNote, durationMs, sourceAnchor } = row.atom;
      const clip = { atomId, workId, title: title ?? row.workTitle, sceneSummary, listeningFocusNote, durationMs,
        audioUrl: media(slice.audioRelPath), keyframeUrl: slice.keyframeRelPath && media(slice.keyframeRelPath), quote: sourceAnchor.quote };
      emit(session, { type: 'audio_clip', clip });
      return { clip };
    }),
    tool('get_current_frame', 'Read the latest captured frame.', {}, ({ latestFrame }) =>
      latestFrame ? { available: true, ...latestFrame } : { available: false }),
    tool('record_observation', 'Draft evidence for wrap-up.', {
      conceptId: text, skillDimension: optional, polarity: ObservationPolaritySchema, independence: Type.Optional(IndependenceSchema),
      verificationAspect: optional, note: text, trapId: optional,
    }, async (session, { conceptId, ...fields }) => {
      const unitKey = conceptId.startsWith('custom:') ? conceptId : await getGraph()?.resolveConceptId(conceptId);
      if (!unitKey) throw requestError('Unknown concept');
      const draft = { unitKey, ...fields };
      const key = observationKey(draft);
      if (!session.observationDrafts.some(row => observationKey(row) === key)) {
        session.observationDrafts.push(draft);
        const { skillDimension, polarity, note } = fields;
        emit(session, { type: 'observation_recorded', observation: { conceptId: unitKey, skillDimension, polarity, note } });
      }
      return { recorded: true, conceptId: unitKey };
    }),
    tool('suggest_resume', 'Suggest resuming playback.', { reason: optional }, (session, args) => {
      emit(session, { type: 'suggest_resume', ...args });
      return { suggested: true };
    }),
    tool('stay_silent', 'Wait without speaking.', { reason: optional }, (session, args) => {
      if (!session.interactionPolicy.allowStaySilent) throw requestError('stay_silent is not allowed for this session', 403);
      emit(session, { type: 'stay_silent', ...args });
      return { silent: true };
    }),
  ];
  function emitPrewarmProgress(id: string, progress: CompanionPrewarmProgress) {
    const session = sessions.get(id);
    if (!session || progress.sessionVersion < session.sessionVersion) return;
    session.prewarmState = progress;
    emit(session, { type: 'prewarm_progress', progress });
  }
  return {
    emitPrewarmProgress,
    registerSession(input: Omit<CompanionControlSession, 'observationDrafts' | 'stageSubscribers' | 'sessionVersion' | 'sessionKind' | 'debugTrace'> & {
      sessionVersion?: number; sessionKind?: CompanionControlSession['sessionKind']; debugTrace?: PromptDebugTrace;
    }) {
      const session: CompanionControlSession = { sessionVersion: 1, sessionKind: 'lesson_bound', ...input,
        debugTrace: input.debugTrace ?? recordDebugTrace({ sessionId: input.sessionId, kind: 'companion' }), observationDrafts: [], stageSubscribers: new Set() };
      sessions.set(input.sessionId, session);
      if (sessions.size > 64) sessions.delete(sessions.keys().next().value!);
      return session;
    },
    getSession: (id: string) => sessions.get(id),
    closeSession: (id: string) => sessions.delete(id),
    updateFrame(id: string, frame: { imageDataUrl: string; note?: string }) {
      requireSession(id).latestFrame = { ...frame, capturedAt: new Date().toISOString() };
    },
    subscribeStage(id: string, send: (event: CompanionStageEvent) => void) {
      const subscribers = requireSession(id).stageSubscribers;
      subscribers.add(send);
      return () => subscribers.delete(send);
    },
    peekObservations: (id: string) => [...requireSession(id).observationDrafts],
    clearObservations: (id: string, count?: number) => {
      const drafts = requireSession(id).observationDrafts;
      drafts.splice(0, count ?? drafts.length);
    },
    drainObservations: (id: string) => requireSession(id).observationDrafts.splice(0),
    listToolDefinitions: () => toolkit.map(tool => tool.definition),
    getOpenAiTools: () => toolkit.map(({ definition: { name, description, inputSchema } }) =>
      ({ type: 'function' as const, function: { name, description, parameters: inputSchema } })),
    async callTool(id: string, name: string, args: unknown) {
      const session = requireSession(id);
      return traceTool(session.debugTrace, name, args, () => {
        const entry = toolkit.find(tool => tool.definition.name === name);
        if (!entry) throw requestError('Unknown companion tool');
        return entry.run(session, args);
      });
    },
    lookupGraphOrFts,
  };
}

export type CompanionControlPlane = ReturnType<typeof createCompanionControlPlane>;
export type CompanionToolkit = Pick<CompanionControlPlane, 'listToolDefinitions' | 'getOpenAiTools' | 'callTool'>;
