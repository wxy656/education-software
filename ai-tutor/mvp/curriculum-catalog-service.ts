import type { GraphSeries } from '@education-software/contracts';
import {
  DualTrackKG,
  ReferenceTrackRegistry,
  matchSeriesToReferenceTrack,
  type AlignFilter,
  type AlignmentResult,
  type InputModality,
  type MetricsMap,
  type MountedTrackBAnchor,
  type ReferenceTrackAlignmentRecord,
  type RegisteredReferenceTrack,
  type ResourceUnit,
  type SqliteKnowledgeGraphClient,
  type TrackBAnchor,
  type WorkAlignmentResult,
  type WorkBrief,
  type WorkUnit,
} from '@education-software/knowledge-graph';
import type { LearnerStateStore } from '../src/local-data/index.js';
import { requestError } from './knowledge-api.js';
import { createLearningView } from './learning-view.js';
import { subjectView } from './v2-analytics.js';

export type CatalogTrackId = 'main_course' | 'reading' | 'audiovisual';
export type StageTierFilter = 'all' | 'base' | 'plus';

export interface StageGroupDef {
  id: string;
  order: number;
  label: string;
  subLabel: string;
  shortCode: string;
  trackAAnchorIds: string[];
  trackBAnchorIds: string[];
  tierFilter: StageTierFilter;
}

export interface StageGroupPill {
  id: string;
  label: string;
  subLabel: string;
  trackAAnchorIds: string[];
  trackBAnchorIds: string[];
  localCount: number;
  referenceCount: number;
  isCurrentFocus: boolean;
}

export interface ReferenceAlignmentSummary {
  referenceNodeId: string;
  entityType: 'Resource' | 'Work';
  parentNodeId: string | null;
  stageGroupId: string;
  stageLabel: string;
  allStageGroupIds: string[];
  modality: InputModality | null;
  modalityShift: number;
  objectiveRangeLabel: string | null;
  alignedRangeLabel: string | null;
  matchedSpecificLevel: string | null;
  bandPosition: 'low' | 'mid' | 'high' | null;
  bandLevels: string[];
  nextStageGroupId: string | null;
  nextNodeId: string | null;
  nextNodeLabel: string | null;
  metricSource: string | null;
}

export interface ReferenceSubUnit {
  key: string;
  label: string;
  aliases?: string[];
  kind: 'level' | 'work';
  workId?: string;
  localSeriesId?: string;
  status: 'local' | 'missing';
  actionTarget: {
    nodeId: string;
    targetLevel?: string;
    parentNodeId?: string;
  };
}

export interface StageReferenceItem {
  nodeId: string;
  entityType: 'Resource' | 'Work';
  title: string;
  series: string;
  aliases: string[];
  category: string;
  roleTag: string;
  filterGroup: string | null;
  modality: InputModality | null;
  modalityShift: number;
  objectiveMetrics: MetricsMap | null;
  alignedMetrics: MetricsMap | null;
  objectiveRangeLabel: string | null;
  alignedRangeLabel: string | null;
  metricSource: string | null;
  levels: string[];
  mountScore: number;
  allStageGroupIds: string[];
  crossStageLabels: string[];
  localCoverage?: { matched: number; total: number };
  subUnits?: ReferenceSubUnit[];
}

export interface TrackFilterOption {
  id: string;
  label: string;
}

export type LocalSeriesCard = ReturnType<Awaited<ReturnType<typeof subjectView>>['cards']>[number];

export type StageLocalGroup =
  | {
      kind: 'family';
      familyKey: string;
      title: string;
      referenceNodeId: string;
      primarySeries: LocalSeriesCard;
      seasons: LocalSeriesCard[];
      activeCount: number;
      totalCount: number;
      catalogTotalCount: number;
      catalogCompletedCount: number;
      catalogProgressRatio: number;
      isAllCompleted: boolean;
      crossStageLabels: string[];
      alignmentSummary: ReferenceAlignmentSummary;
    }
  | {
      kind: 'series';
      series: LocalSeriesCard;
      crossStageLabels: string[];
      alignmentSummary: ReferenceAlignmentSummary;
    };

export interface StageCatalogTrack {
  trackId: CatalogTrackId;
  label: string;
  filterOptions: TrackFilterOption[];
  localGroups: StageLocalGroup[];
  nextStageLocalGroups: StageLocalGroup[];
  referenceItems: StageReferenceItem[];
  nextStageReferenceItems: StageReferenceItem[];
}

export interface StageCatalogResponse {
  supported: boolean;
  subjectId: string;
  defaultStageGroup: string;
  activeStageGroup: string;
  nextStageGroupId?: string | null;
  nextStageLabel?: string | null;
  applyModalityShift: boolean;
  stageGroups: StageGroupPill[];
  tracks: StageCatalogTrack[];
  unmappedLocal: LocalSeriesCard[];
}

export interface CurriculumSearchHit {
  nodeId: string;
  entityType: 'Resource' | 'Work';
  targetLevel?: string;
  parentNodeId?: string;
  title: string;
  series: string;
  aliases: string[];
  matchedStageGroups: string[];
  primaryStageGroup: string;
  trackId: CatalogTrackId;
  localSeriesIds: string[];
  modality: InputModality | null;
  modalityShift: number;
  objectiveMetrics: MetricsMap | null;
  alignedMetrics: MetricsMap | null;
  objectiveRangeLabel: string | null;
  alignedRangeLabel: string | null;
  metricSource: string | null;
}

export interface CurriculumSearchResponse {
  supported: boolean;
  subjectId: string;
  query: string;
  applyModalityShift: boolean;
  results: CurriculumSearchHit[];
}

export interface ModalityCalibrationResult {
  calibrated: boolean;
  sampleCount: number;
  readingMasteredRate: number | null;
  listeningMasteredRate: number | null;
  gap: number | null;
  suggestedOverride?: Partial<Record<InputModality, number>>;
  calibrationReason: string | null;
}

interface ResolvedNodeAlignment {
  nodeId: string;
  entityType: 'Resource' | 'Work';
  parentNodeId: string | null;
  track: 'A' | 'B';
  trackId: CatalogTrackId;
  category: string;
  sourceResource?: ResourceUnit;
  work?: WorkUnit;
  objectiveMetrics: MetricsMap | null;
  alignedMetrics: MetricsMap | null;
  objectiveRangeLabel: string | null;
  alignedRangeLabel: string | null;
  mountedAnchors: string[] | MountedTrackBAnchor[];
  alignedAnchors?: MountedTrackBAnchor[];
  modality: InputModality | null;
  modalityShift: number;
  metricSource: string | null;
  bandLevels: string[];
  allStageGroupIds: string[];
  primaryStageGroupId: string;
  scoreByStage?: Map<string, number>;
  nextInSeries: AlignmentResult['next_in_series'];
  terminalTransitions: AlignmentResult['terminal_transitions'];
}

type NodeAlignmentCache = Map<string, ResolvedNodeAlignment | null>;
const staticNodeCaches = new WeakMap<DualTrackKG, Map<'shifted' | 'objective', NodeAlignmentCache>>();

function normalizeAlignFilter(kg: DualTrackKG, filter: AlignFilter): AlignFilter {
  if (filter.applyModalityShift === false || !filter.modalityShiftOverride) return filter;
  const shifts = kg.rules.modality_config?.metric_shifts;
  if (!shifts) return filter;
  const override = filter.modalityShiftOverride;
  const allZero = Object.values(shifts).every(scaleShifts =>
    Object.entries(scaleShifts).every(([modality, defaultShift]) => {
      const effective = override[modality as InputModality] ?? defaultShift ?? 0;
      return effective === 0;
    }),
  );
  return allZero ? { ...filter, applyModalityShift: false, modalityShiftOverride: undefined } : filter;
}

function getNodeCache(kg: DualTrackKG, filter: AlignFilter): NodeAlignmentCache {
  const normalized = normalizeAlignFilter(kg, filter);
  if (normalized.modalityShiftOverride) return new Map();
  const mode = normalized.applyModalityShift === false ? 'objective' : 'shifted';
  let byMode = staticNodeCaches.get(kg);
  if (!byMode) {
    byMode = new Map();
    staticNodeCaches.set(kg, byMode);
  }
  let cache = byMode.get(mode);
  if (!cache) {
    cache = new Map();
    byMode.set(mode, cache);
  }
  return cache;
}

function normalizeStageGroupId(
  kg: DualTrackKG,
  stageGroups: StageGroupDef[],
  stageById: Map<string, StageGroupDef>,
  raw?: string,
): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === 'all' || trimmed === 'default' || stageById.has(trimmed)) return trimmed;
  const lower = trimmed.toLowerCase();
  const prefixed = `stage_${lower}`;
  if (stageById.has(prefixed)) return prefixed;
  const byCode = stageGroups.find(sg => sg.id.toLowerCase() === lower || sg.shortCode.toLowerCase() === lower);
  if (byCode) return byCode.id;
  const byTrackA = stageGroups.find(sg =>
    sg.trackAAnchorIds.some(aId => {
      const anchor = kg.trackAById.get(aId);
      return aId.toLowerCase() === lower || anchor?.code?.toLowerCase() === lower || anchor?.label?.toLowerCase() === lower;
    }),
  );
  return byTrackA?.id ?? trimmed;
}

interface ResolvedSeriesAlignment extends ResolvedNodeAlignment {
  seriesId: string;
  matchedSpecificLevel: string | null;
  bandPosition: 'low' | 'mid' | 'high' | null;
  summary: ReferenceAlignmentSummary;
}

const TRACK1_ROLE_META: Record<string, { tag: string; order: number }> = {
  exam: { tag: '考级标尺', order: 0 },
  efl_main: { tag: '', order: 1 },
  academic_reading: { tag: '学术综合', order: 2 },
  phonics: { tag: '自然拼读', order: 3 },
  grammar: { tag: '语法专项', order: 4 },
  writing: { tag: '写作专项', order: 5 },
};

const TRACK1_FLAGSHIP_ORDER = [
  'Power Up',
  "Kid's Box",
  'Super Minds',
  'National Geographic Look',
  'Think',
  'Cambridge English Prepare',
  'Oxford Discover',
  'New Concept English',
];

const TRACK23_FLAGSHIP_SERIES = new Set([
  'Reading A-Z',
  'Oxford Reading Tree',
  'Heinemann Leveled Readers',
  'I Can Read!',
  'Scholastic Branches',
  'Little Fox',
]);

const TRACK_CONFIGS: Record<CatalogTrackId, { label: string; filterOptions: TrackFilterOption[] }> = {
  main_course: { label: '体系主课', filterOptions: [] },
  reading: {
    label: '分级与桥梁阅读',
    filterOptions: [
      { id: 'graded_reader', label: '分级读物' },
      { id: 'bridge_and_books', label: '桥梁与原版书' },
      { id: 'ela_and_vocab', label: '语文与词汇' },
    ],
  },
  audiovisual: {
    label: '原版视听动画',
    filterOptions: [
      { id: 'graded_animation', label: '分级动画' },
      { id: 'commercial_video', label: '商业 IP 与视频' },
      { id: 'audio_only', label: '纯音频' },
    ],
  },
};

let cachedRegistry: ReferenceTrackRegistry | undefined;

export function getReferenceTrackRegistry(): ReferenceTrackRegistry {
  return cachedRegistry ??= new ReferenceTrackRegistry().discover();
}

export function getPrimaryReferenceTrack(subjectId: string): RegisteredReferenceTrack | undefined {
  return getReferenceTrackRegistry().listBySubject(subjectId)[0];
}

function normalizeSearchKey(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '');
}

function normalizeSearchText(value: string): string {
  return value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
}

function formatAnchorSubLabel(anchor: TrackBAnchor): string {
  const lexile = anchor.metrics?.lexile;
  if (lexile) {
    if (anchor.label?.includes('+')) return `${lexile[0]}L+`;
    return `${lexile[0]}–${lexile[1]}L`;
  }
  const first = Object.entries(anchor.metrics ?? {})[0];
  if (first) return `${first[1][0]}–${first[1][1]}`;
  return anchor.basis ?? anchor.label ?? anchor.id;
}

export function formatMetricsRange(metrics?: MetricsMap | null, fallbackLabel?: string | null): string | null {
  if (metrics) {
    const lexile = metrics.lexile ?? metrics.lexile_audio;
    if (lexile) return `${lexile[0]}–${lexile[1]}L`;
    if (metrics.atos) return `ATOS ${metrics.atos[0]}–${metrics.atos[1]}`;
    if (metrics.headwords) return `${metrics.headwords[0]}–${metrics.headwords[1]}词`;
    const first = Object.values(metrics)[0];
    if (first) return `${first[0]}–${first[1]}`;
  }
  return fallbackLabel ?? null;
}

export function deriveStageGroups(kg: DualTrackKG): StageGroupDef[] {
  const trackBAnchors = [...kg.rules.track_b_anchors].sort((a, b) => a.order - b.order);
  const trackAAnchors = [...kg.rules.track_a_anchors].sort((a, b) => a.order - b.order);
  const primaryMap = kg.rules.cross_track_primary_map ?? {};

  const trackBToA = new Map<string, string[]>();
  const trackAToB = new Map<string, string[]>();
  for (const aAnchor of trackAAnchors) {
    const mapped = (primaryMap[aAnchor.id] ?? [])
      .filter(bId => kg.trackBById.has(bId))
      .sort((x, y) => (kg.trackBById.get(x)!.order) - (kg.trackBById.get(y)!.order));
    trackAToB.set(aAnchor.id, mapped);
    for (const bId of mapped) {
      const list = trackBToA.get(bId) ?? [];
      list.push(aAnchor.id);
      trackBToA.set(bId, list);
    }
  }

  return trackBAnchors.map(bAnchor => {
    const aIds = trackBToA.get(bAnchor.id) ?? [];
    let label = bAnchor.label ?? bAnchor.id;
    let tierFilter: StageTierFilter = 'all';

    if (aIds.length === 1) {
      const aAnchor = kg.trackAById.get(aIds[0])!;
      const aLabel = aAnchor.code ?? aAnchor.label;
      const mappedBs = trackAToB.get(aAnchor.id) ?? [bAnchor.id];
      if (mappedBs.length === 2) {
        const slotIndex = mappedBs.indexOf(bAnchor.id);
        const resIds = kg.trackAToResources.get(aAnchor.id) ?? [];
        const hasBase = resIds.some(id => kg.resources.get(id)?.tier === 'base');
        const hasPlus = resIds.some(id => kg.resources.get(id)?.tier === 'plus');
        if (hasBase && hasPlus) {
          tierFilter = slotIndex === 0 ? 'base' : 'plus';
          label = `${aLabel} ${slotIndex === 0 ? '基础' : '进阶'} · ${bAnchor.id}`;
        } else {
          label = `${aLabel} ${slotIndex === 0 ? '启蒙' : '进阶'} · ${bAnchor.id}`;
        }
      } else {
        label = `${aLabel} · ${bAnchor.id}`;
      }
    } else if (aIds.length > 1) {
      const first = kg.trackAById.get(aIds[0])!;
      const last = kg.trackAById.get(aIds[aIds.length - 1])!;
      label = `${first.code ?? first.label}–${last.code ?? last.label} · ${bAnchor.id}`;
    }

    return {
      id: `stage_${bAnchor.id.toLowerCase()}`,
      order: bAnchor.order,
      label,
      subLabel: formatAnchorSubLabel(bAnchor),
      shortCode: bAnchor.id,
      trackAAnchorIds: aIds,
      trackBAnchorIds: [bAnchor.id],
      tierFilter,
    };
  });
}

function matchesTierFilter(tier: string | undefined, tierFilter: StageTierFilter): boolean {
  if (tierFilter === 'all' || !tier || tier === 'full') return true;
  return tier === tierFilter;
}

function classifyTrackId(track: 'A' | 'B', modality: InputModality | null): CatalogTrackId {
  if (track === 'A') return 'main_course';
  return modality === 'audiovisual' || modality === 'audio_only' ? 'audiovisual' : 'reading';
}

function classifyFilterGroup(trackId: CatalogTrackId, category: string, modality: InputModality | null): string | null {
  if (trackId === 'main_course') return null;
  if (trackId === 'reading') {
    if (category === 'graded_reader') return 'graded_reader';
    if (category === 'vocab' || category === 'ela_main') return 'ela_and_vocab';
    return 'bridge_and_books';
  }
  if (modality === 'audio_only') return 'audio_only';
  if (category === 'graded_animation') return 'graded_animation';
  return 'commercial_video';
}

function stageIdsForTrackA(
  stageGroups: StageGroupDef[],
  anchorIds: string[],
  tier: string | undefined,
  bandPosition?: 'low' | 'mid' | 'high' | null,
): { allStageGroupIds: string[]; primaryStageGroupId: string } {
  const matched = stageGroups.filter(
    sg => sg.trackAAnchorIds.some(id => anchorIds.includes(id)) && matchesTierFilter(tier, sg.tierFilter),
  );
  const allStageGroupIds = matched.map(sg => sg.id);
  if (allStageGroupIds.length === 0) {
    return { allStageGroupIds: [], primaryStageGroupId: stageGroups[0]?.id ?? 'all' };
  }
  if (allStageGroupIds.length === 1) {
    return { allStageGroupIds, primaryStageGroupId: allStageGroupIds[0] };
  }
  if (bandPosition === 'high') {
    return { allStageGroupIds, primaryStageGroupId: allStageGroupIds[allStageGroupIds.length - 1] };
  }
  if (bandPosition === 'low') {
    return { allStageGroupIds, primaryStageGroupId: allStageGroupIds[0] };
  }
  if (tier === 'plus') {
    return { allStageGroupIds, primaryStageGroupId: allStageGroupIds[allStageGroupIds.length - 1] };
  }
  return { allStageGroupIds, primaryStageGroupId: allStageGroupIds[0] };
}

function stageIdsForTrackB(
  stageGroups: StageGroupDef[],
  anchors: MountedTrackBAnchor[],
): { allStageGroupIds: string[]; primaryStageGroupId: string; scoreByStage: Map<string, number> } {
  const byB = new Map(stageGroups.flatMap(sg => sg.trackBAnchorIds.map(bId => [bId, sg] as const)));
  const scoreByStage = new Map<string, number>();
  let bestStage: StageGroupDef | undefined;
  let bestScore = -1;

  for (const anchor of anchors) {
    const sg = byB.get(anchor.anchor_id);
    if (!sg) continue;
    const prev = scoreByStage.get(sg.id) ?? -1;
    if (anchor.score > prev) scoreByStage.set(sg.id, anchor.score);
    if (anchor.score > bestScore || (anchor.score === bestScore && bestStage && sg.order < bestStage.order)) {
      bestScore = anchor.score;
      bestStage = sg;
    }
  }

  const allStageGroupIds = stageGroups.filter(sg => scoreByStage.has(sg.id)).map(sg => sg.id);
  return {
    allStageGroupIds,
    primaryStageGroupId: bestStage?.id ?? allStageGroupIds[0] ?? stageGroups[0]?.id ?? 'all',
    scoreByStage,
  };
}

function resolveNodeAlignment(
  kg: DualTrackKG,
  stageGroups: StageGroupDef[],
  nodeId: string,
  filter: AlignFilter,
  bandPosition?: 'low' | 'mid' | 'high' | null,
  cache?: NodeAlignmentCache,
): ResolvedNodeAlignment | null {
  let base: ResolvedNodeAlignment | null | undefined = cache?.get(nodeId);
  if (base === undefined) {
    const work = kg.works.get(nodeId);
    const resource = kg.resources.get(nodeId);
    if (!work && !resource) {
      cache?.set(nodeId, null);
      return null;
    }

    const result: WorkAlignmentResult | AlignmentResult = work
      ? kg.alignWork(nodeId, normalizeAlignFilter(kg, filter))
      : kg.alignResource(nodeId, normalizeAlignFilter(kg, filter));
    const isWork = result.query_type !== 'resource';
    const sourceResource = isWork ? result.inherited_parent : result.source;
    const track: 'A' | 'B' = isWork ? 'B' : result.source.track;
    const category = isWork ? result.work.media_type : result.source.category;
    const objectiveMetrics = (isWork ? result.effective_metrics : result.source.metrics) ?? null;
    const alignedMetrics = result.aligned_metrics ?? objectiveMetrics;
    const modality = result.modality ?? null;
    const modalityShift = result.modality_shift ?? 0;
    const metricSource = (isWork ? result.effective_metric_source : result.source.metric_source) ?? null;
    const fallbackLabel = track === 'A' ? (sourceResource?.official_level ?? null) : null;
    const objectiveRangeLabel = formatMetricsRange(objectiveMetrics, fallbackLabel);
    const alignedRangeLabel = formatMetricsRange(alignedMetrics, fallbackLabel);
    const bandLevels = sourceResource?.levels ?? [];

    let allStageGroupIds: string[];
    let primaryStageGroupId: string;
    let scoreByStage: Map<string, number> | undefined;
    if (track === 'A') {
      const resolved = stageIdsForTrackA(
        stageGroups,
        result.mounted_anchors as string[],
        sourceResource?.tier,
      );
      allStageGroupIds = resolved.allStageGroupIds;
      primaryStageGroupId = resolved.primaryStageGroupId;
    } else {
      const activeAnchors = (filter.applyModalityShift === false
        ? result.mounted_anchors
        : result.aligned_anchors ?? result.mounted_anchors) as MountedTrackBAnchor[];
      const resolved = stageIdsForTrackB(stageGroups, activeAnchors);
      allStageGroupIds = resolved.allStageGroupIds;
      primaryStageGroupId = resolved.primaryStageGroupId;
      scoreByStage = resolved.scoreByStage;
    }

    base = {
      nodeId,
      entityType: isWork ? 'Work' : 'Resource',
      parentNodeId: isWork ? (result.inherited_parent?.id ?? null) : null,
      track,
      trackId: classifyTrackId(track, modality),
      category,
      sourceResource,
      work,
      objectiveMetrics,
      alignedMetrics,
      objectiveRangeLabel,
      alignedRangeLabel,
      mountedAnchors: result.mounted_anchors,
      alignedAnchors: result.aligned_anchors,
      modality,
      modalityShift,
      metricSource,
      bandLevels,
      allStageGroupIds,
      primaryStageGroupId,
      ...(scoreByStage && { scoreByStage }),
      nextInSeries: result.next_in_series,
      terminalTransitions: result.terminal_transitions,
    };
    cache?.set(nodeId, base);
  }

  if (!base) return null;
  if (bandPosition && base.track === 'A' && base.allStageGroupIds.length > 1) {
    const primaryStageGroupId = bandPosition === 'high'
      ? base.allStageGroupIds[base.allStageGroupIds.length - 1]
      : bandPosition === 'low'
        ? base.allStageGroupIds[0]
        : base.primaryStageGroupId;
    if (primaryStageGroupId !== base.primaryStageGroupId) {
      return { ...base, primaryStageGroupId };
    }
  }
  return base;
}

function resolveNextStop(
  kg: DualTrackKG,
  stageGroups: StageGroupDef[],
  resolved: ResolvedNodeAlignment,
  matchedSpecificLevel: string | null,
  filter: AlignFilter,
  cache?: NodeAlignmentCache,
): { nextStageGroupId: string | null; nextNodeId: string | null; nextNodeLabel: string | null } {
  // 1. Next level within the same multi-level Resource bucket (e.g., RAZ F -> RAZ G in D-G)
  if (resolved.entityType === 'Resource' && resolved.sourceResource && matchedSpecificLevel) {
    const levels = resolved.sourceResource.levels ?? [];
    const idx = levels.indexOf(matchedSpecificLevel);
    if (idx >= 0 && idx < levels.length - 1) {
      const nextLevel = levels[idx + 1];
      return {
        nextStageGroupId: resolved.primaryStageGroupId,
        nextNodeId: resolved.sourceResource.id,
        nextNodeLabel: `${resolved.sourceResource.series} ${nextLevel}`,
      };
    }
  }

  // 2. First next_in_series node
  if (resolved.nextInSeries.length > 0) {
    const nextRef = resolved.nextInSeries[0];
    const nextResolved = resolveNodeAlignment(kg, stageGroups, nextRef.id, filter, undefined, cache);
    if (nextResolved) {
      return {
        nextStageGroupId: nextResolved.primaryStageGroupId,
        nextNodeId: nextRef.id,
        nextNodeLabel: nextRef.title,
      };
    }
  }

  // 3. First terminal_transitions target
  if (resolved.terminalTransitions.length > 0) {
    const targetId = resolved.terminalTransitions[0].to;
    const targetResolved = resolveNodeAlignment(kg, stageGroups, targetId, filter, undefined, cache);
    if (targetResolved) {
      const targetTitle = targetResolved.work?.title ?? targetResolved.sourceResource?.title ?? targetId;
      return {
        nextStageGroupId: targetResolved.primaryStageGroupId,
        nextNodeId: targetId,
        nextNodeLabel: targetTitle,
      };
    }
  }

  // 4. Next stageGroup in sequence
  const idx = stageGroups.findIndex(sg => sg.id === resolved.primaryStageGroupId);
  if (idx >= 0 && idx + 1 < stageGroups.length) {
    const nextStage = stageGroups[idx + 1];
    return {
      nextStageGroupId: nextStage.id,
      nextNodeId: null,
      nextNodeLabel: nextStage.label,
    };
  }

  return { nextStageGroupId: null, nextNodeId: null, nextNodeLabel: null };
}

function resolveAllSeriesAlignments(
  graph: SqliteKnowledgeGraphClient,
  seriesList: GraphSeries[],
  subjectId: string,
  kg: DualTrackKG,
  stageGroups: StageGroupDef[],
  filter: AlignFilter,
  cache?: NodeAlignmentCache,
): Map<string, ResolvedSeriesAlignment> {
  const nodeCache = cache ?? getNodeCache(kg, filter);
  const stageById = new Map(stageGroups.map(sg => [sg.id, sg]));
  const stored = new Map<string, ReferenceTrackAlignmentRecord>(
    (graph.listReferenceTrackAlignments?.({ subjectId, trackDomain: kg.schemaMeta.domain }) ?? []).map(r => [r.seriesId, r]),
  );
  const resolvedMap = new Map<string, ResolvedSeriesAlignment>();

  for (const series of seriesList) {
    let record = stored.get(series.seriesId) ?? null;
    if (!record || (!kg.works.has(record.referenceNodeId) && !kg.resources.has(record.referenceNodeId))) {
      record = matchSeriesToReferenceTrack(series, kg, { filter });
    }
    if (!record) continue;

    let matchedSpecificLevel = record.matchedSpecificLevel ?? null;
    let bandPosition = record.bandPosition ?? null;
    if (!matchedSpecificLevel && record.entityType !== 'Work') {
      const inferred = matchSeriesToReferenceTrack(series, kg, { filter });
      if (inferred?.referenceNodeId === record.referenceNodeId) {
        matchedSpecificLevel = inferred.matchedSpecificLevel ?? null;
        bandPosition = inferred.bandPosition ?? null;
      }
    }

    const node = resolveNodeAlignment(kg, stageGroups, record.referenceNodeId, filter, bandPosition, nodeCache);
    if (!node) continue;

    const nextStop = resolveNextStop(kg, stageGroups, node, matchedSpecificLevel, filter, nodeCache);
    const primaryStage = stageById.get(node.primaryStageGroupId);
    const summary: ReferenceAlignmentSummary = {
      referenceNodeId: node.nodeId,
      entityType: node.entityType,
      parentNodeId: node.parentNodeId,
      stageGroupId: node.primaryStageGroupId,
      stageLabel: primaryStage?.label ?? node.primaryStageGroupId,
      allStageGroupIds: node.allStageGroupIds,
      modality: node.modality,
      modalityShift: node.modalityShift,
      objectiveRangeLabel: node.objectiveRangeLabel,
      alignedRangeLabel: node.alignedRangeLabel,
      matchedSpecificLevel,
      bandPosition,
      bandLevels: node.bandLevels,
      nextStageGroupId: nextStop.nextStageGroupId,
      nextNodeId: nextStop.nextNodeId,
      nextNodeLabel: nextStop.nextNodeLabel,
      metricSource: node.metricSource,
    };

    resolvedMap.set(series.seriesId, {
      ...node,
      seriesId: series.seriesId,
      matchedSpecificLevel,
      bandPosition,
      summary,
    });
  }

  return resolvedMap;
}

export function getSeriesReferenceSummaryMap(
  graph: SqliteKnowledgeGraphClient,
  seriesList: GraphSeries[],
  subjectId: string,
  options: { applyModalityShift?: boolean; modalityShiftOverride?: Partial<Record<InputModality, number>> } = {},
): Map<string, ReferenceAlignmentSummary> {
  const track = getPrimaryReferenceTrack(subjectId);
  if (!track || !seriesList.length) return new Map();
  const stageGroups = deriveStageGroups(track.kg);
  const filter: AlignFilter = {
    applyModalityShift: options.applyModalityShift ?? true,
    ...(options.modalityShiftOverride && { modalityShiftOverride: options.modalityShiftOverride }),
  };
  const resolved = resolveAllSeriesAlignments(graph, seriesList, subjectId, track.kg, stageGroups, filter);
  return new Map(Array.from(resolved, ([seriesId, item]) => [seriesId, item.summary]));
}

function crossStageLabelsFor(allStageGroupIds: string[], stageById: Map<string, StageGroupDef>): string[] {
  if (allStageGroupIds.length <= 1) return [];
  return allStageGroupIds.map(id => stageById.get(id)?.shortCode ?? id);
}

function buildLocalGroups(
  cards: LocalSeriesCard[],
  resolvedMap: Map<string, ResolvedSeriesAlignment>,
  stageById: Map<string, StageGroupDef>,
  kg: DualTrackKG,
): Map<CatalogTrackId, StageLocalGroup[]> {
  const byTrack = new Map<CatalogTrackId, StageLocalGroup[]>([
    ['main_course', []],
    ['reading', []],
    ['audiovisual', []],
  ]);

  // Group standalone Work multi-season series (e.g., peppa_s1 + peppa_s2 -> ip_peppa_pig)
  const standaloneWorkBuckets = new Map<string, LocalSeriesCard[]>();
  for (const card of cards) {
    const align = resolvedMap.get(card.seriesId);
    if (!align) continue;
    if (align.entityType === 'Work' && !align.parentNodeId) {
      const bucket = standaloneWorkBuckets.get(align.nodeId) ?? [];
      bucket.push(card);
      standaloneWorkBuckets.set(align.nodeId, bucket);
    }
  }

  const emittedWorkFamilies = new Set<string>();
  for (const card of cards) {
    const align = resolvedMap.get(card.seriesId);
    if (!align) continue;
    const cardWithSummary: LocalSeriesCard = { ...card, referenceAlignmentSummary: align.summary };
    const crossStageLabels = crossStageLabelsFor(align.allStageGroupIds, stageById);

    if (align.entityType === 'Work' && !align.parentNodeId) {
      const bucket = standaloneWorkBuckets.get(align.nodeId)!;
      if (bucket.length > 1) {
        if (emittedWorkFamilies.has(align.nodeId)) continue;
        emittedWorkFamilies.add(align.nodeId);
        const seasons = bucket
          .map(s => ({ ...s, referenceAlignmentSummary: resolvedMap.get(s.seriesId)!.summary }))
          .sort((a, b) => a.seriesId.localeCompare(b.seriesId, undefined, { numeric: true }));
        const primarySeries =
          seasons.find(s => s.status === 'active' && !s.isArchivedCompleted) ??
          seasons.find(s => s.status === 'paused' && !s.isArchivedCompleted) ??
          seasons.find(s => !s.isArchivedCompleted) ??
          seasons[0];
        const catalogTotalCount = seasons.reduce((sum, s) => sum + s.catalogTotalCount, 0);
        const catalogCompletedCount = seasons.reduce((sum, s) => sum + s.catalogCompletedCount, 0);
        const catalogProgressRatio = catalogTotalCount > 0 ? catalogCompletedCount / catalogTotalCount : 0;
        const isAllCompleted = seasons.length > 0 && seasons.every(s => s.isArchivedCompleted);
        const activeCount = seasons.filter(s => s.status === 'active' && !s.isArchivedCompleted).length;
        const work = kg.works.get(align.nodeId);
        byTrack.get(align.trackId)!.push({
          kind: 'family',
          familyKey: align.nodeId,
          title: work?.title ?? primarySeries.familyTitle ?? primarySeries.title,
          referenceNodeId: align.nodeId,
          primarySeries,
          seasons,
          activeCount,
          totalCount: seasons.length,
          catalogTotalCount,
          catalogCompletedCount,
          catalogProgressRatio,
          isAllCompleted,
          crossStageLabels,
          alignmentSummary: align.summary,
        });
        continue;
      }
    }

    byTrack.get(align.trackId)!.push({
      kind: 'series',
      series: cardWithSummary,
      crossStageLabels,
      alignmentSummary: align.summary,
    });
  }

  return byTrack;
}

function compareTrack1Refs(a: StageReferenceItem, b: StageReferenceItem, kg: DualTrackKG): number {
  const roleA = TRACK1_ROLE_META[a.category]?.order ?? 6;
  const roleB = TRACK1_ROLE_META[b.category]?.order ?? 6;
  if (roleA !== roleB) return roleA - roleB;

  const flagA = TRACK1_FLAGSHIP_ORDER.indexOf(a.series);
  const flagB = TRACK1_FLAGSHIP_ORDER.indexOf(b.series);
  const rankA = flagA >= 0 ? flagA : 999;
  const rankB = flagB >= 0 ? flagB : 999;
  if (rankA !== rankB) return rankA - rankB;

  const seqA = kg.resources.get(a.nodeId)?.seq ?? 999;
  const seqB = kg.resources.get(b.nodeId)?.seq ?? 999;
  if (seqA !== seqB) return seqA - seqB;

  return a.title.localeCompare(b.title);
}

function compareTrack23Refs(a: StageReferenceItem, b: StageReferenceItem, kg: DualTrackKG): number {
  const tierOf = (item: StageReferenceItem) => {
    if (item.entityType === 'Work') return 0;
    if ((kg.parentToChildren.get(item.nodeId)?.length ?? 0) > 0) return 1;
    if (TRACK23_FLAGSHIP_SERIES.has(item.series)) return 2;
    return 3;
  };
  const tierDiff = tierOf(a) - tierOf(b);
  if (tierDiff !== 0) return tierDiff;
  if (b.mountScore !== a.mountScore) return b.mountScore - a.mountScore;
  return a.title.localeCompare(b.title);
}

function indexLocalAlignments(resolvedMap: Map<string, ResolvedSeriesAlignment>) {
  const localByWorkId = new Map<string, string[]>();
  const localByResourceId = new Map<string, Array<{ seriesId: string; level: string | null }>>();
  for (const align of resolvedMap.values()) {
    if (align.entityType === 'Work') {
      const list = localByWorkId.get(align.nodeId) ?? [];
      list.push(align.seriesId);
      localByWorkId.set(align.nodeId, list);
    } else {
      const list = localByResourceId.get(align.nodeId) ?? [];
      list.push({ seriesId: align.seriesId, level: align.matchedSpecificLevel });
      localByResourceId.set(align.nodeId, list);
    }
  }
  return { localByWorkId, localByResourceId };
}

function localSeriesIdsForNode(
  resolvedMap: Map<string, ResolvedSeriesAlignment>,
  nodeId: string,
  entityType: 'Resource' | 'Work',
  targetLevel?: string,
): string[] {
  const matched: string[] = [];
  for (const align of resolvedMap.values()) {
    if (entityType === 'Work') {
      if (align.nodeId === nodeId) matched.push(align.seriesId);
    } else if (align.nodeId === nodeId) {
      if (!targetLevel || align.matchedSpecificLevel === targetLevel) matched.push(align.seriesId);
    } else if (!targetLevel && align.parentNodeId === nodeId) {
      matched.push(align.seriesId);
    }
  }
  return matched;
}

function buildNodeSubUnits(
  kg: DualTrackKG,
  node: ResolvedNodeAlignment,
  localByWorkId: Map<string, string[]>,
  localByResourceId: Map<string, Array<{ seriesId: string; level: string | null }>>,
): {
  fullyCoveredLocally: boolean;
  localCoverage?: { matched: number; total: number };
  subUnits?: ReferenceSubUnit[];
} {
  if (node.entityType === 'Work') {
    return { fullyCoveredLocally: (localByWorkId.get(node.nodeId)?.length ?? 0) > 0 };
  }

  const res = node.sourceResource!;
  const children: WorkBrief[] = kg.parentToChildren.get(node.nodeId) ?? [];
  const levels = res.levels ?? [];
  const localMatches = localByResourceId.get(node.nodeId) ?? [];

  if (children.length > 0) {
    const subUnits: ReferenceSubUnit[] = children.map(child => {
      const localSeriesId = localByWorkId.get(child.work_id)?.[0];
      return {
        key: child.work_id,
        label: child.title,
        ...(child.aliases?.length && { aliases: child.aliases }),
        kind: 'work',
        workId: child.work_id,
        ...(localSeriesId && { localSeriesId }),
        status: localSeriesId ? 'local' : 'missing',
        actionTarget: { nodeId: child.work_id, parentNodeId: res.id },
      };
    });
    const matched = subUnits.filter(u => u.status === 'local').length;
    return {
      fullyCoveredLocally: matched === subUnits.length,
      localCoverage: { matched, total: subUnits.length },
      subUnits,
    };
  }

  if (res.category !== 'exam' && levels.length > 1) {
    const subUnits: ReferenceSubUnit[] = levels.map(level => {
      const hit = localMatches.find(m => m.level === level);
      return {
        key: level,
        label: level,
        kind: 'level',
        ...(hit && { localSeriesId: hit.seriesId }),
        status: hit ? 'local' : 'missing',
        actionTarget: { nodeId: res.id, targetLevel: level },
      };
    });
    const matched = subUnits.filter(u => u.status === 'local').length;
    return {
      fullyCoveredLocally: matched === subUnits.length,
      localCoverage: { matched, total: subUnits.length },
      subUnits,
    };
  }

  return { fullyCoveredLocally: localMatches.length > 0 };
}

function buildAllStageReferences(
  kg: DualTrackKG,
  stageGroups: StageGroupDef[],
  stageById: Map<string, StageGroupDef>,
  filter: AlignFilter,
  resolvedMap: Map<string, ResolvedSeriesAlignment>,
  nodeCache: NodeAlignmentCache,
): Map<string, Map<CatalogTrackId, StageReferenceItem[]>> {
  const { localByWorkId, localByResourceId } = indexLocalAlignments(resolvedMap);
  const stageRefById = new Map<string, Map<CatalogTrackId, StageReferenceItem[]>>();
  for (const sg of stageGroups) {
    stageRefById.set(
      sg.id,
      new Map<CatalogTrackId, StageReferenceItem[]>([
        ['main_course', []],
        ['reading', []],
        ['audiovisual', []],
      ]),
    );
  }

  const candidateIds: string[] = [
    ...kg.resourcesList.map(r => r.id),
    ...kg.worksList.filter(w => w.parent_id === null).map(w => w.work_id),
  ];

  for (const nodeId of candidateIds) {
    const node = resolveNodeAlignment(kg, stageGroups, nodeId, filter, undefined, nodeCache);
    if (!node || node.allStageGroupIds.length === 0) continue;

    const { fullyCoveredLocally, localCoverage, subUnits } = buildNodeSubUnits(
      kg,
      node,
      localByWorkId,
      localByResourceId,
    );
    if (fullyCoveredLocally) continue;

    const res = node.sourceResource;
    const work = node.work;
    const title = work ? work.title : (res!.title ?? res!.id);
    const series = work ? work.title : res!.series;
    const aliases = work ? (work.aliases ?? []) : (kg.rules.series_aliases?.[res!.series] ?? []);
    const roleTag = node.trackId === 'main_course' ? (TRACK1_ROLE_META[node.category]?.tag ?? '') : '';
    const filterGroup = classifyFilterGroup(node.trackId, node.category, node.modality);
    const crossStageLabels = crossStageLabelsFor(node.allStageGroupIds, stageById);

    const baseItem = {
      nodeId,
      entityType: node.entityType,
      title,
      series,
      aliases,
      category: node.category,
      roleTag,
      filterGroup,
      modality: node.modality,
      modalityShift: node.modalityShift,
      objectiveMetrics: node.objectiveMetrics,
      alignedMetrics: node.alignedMetrics,
      objectiveRangeLabel: node.objectiveRangeLabel,
      alignedRangeLabel: node.alignedRangeLabel,
      metricSource: node.metricSource,
      levels: node.bandLevels,
      allStageGroupIds: node.allStageGroupIds,
      crossStageLabels,
      ...(localCoverage && { localCoverage }),
      ...(subUnits && { subUnits }),
    };

    for (const sgId of node.allStageGroupIds) {
      const mountScore = node.track === 'A' ? 1 : (node.scoreByStage?.get(sgId) ?? 0);
      stageRefById.get(sgId)?.get(node.trackId)?.push({ ...baseItem, mountScore });
    }
  }

  return stageRefById;
}

function sortTrackReferences(byTrack: Map<CatalogTrackId, StageReferenceItem[]>, kg: DualTrackKG) {
  byTrack.get('main_course')!.sort((a, b) => compareTrack1Refs(a, b, kg));
  byTrack.get('reading')!.sort((a, b) => compareTrack23Refs(a, b, kg));
  byTrack.get('audiovisual')!.sort((a, b) => compareTrack23Refs(a, b, kg));
}

const groupProgressRatio = (g: StageLocalGroup) =>
  g.kind === 'family' ? g.catalogProgressRatio : g.series.catalogProgressRatio;

const isCompletedGroup = (g: StageLocalGroup) =>
  g.kind === 'family' ? g.isAllCompleted : g.series.isArchivedCompleted;

function sortLocalGroups(groups: StageLocalGroup[], sinkCompleted: boolean): StageLocalGroup[] {
  return [...groups].sort((a, b) => {
    if (sinkCompleted) {
      const compDiff = Number(isCompletedGroup(a)) - Number(isCompletedGroup(b));
      if (compDiff !== 0) return compDiff;
    }
    return groupProgressRatio(b) - groupProgressRatio(a);
  });
}

function sortLocalCards(cards: LocalSeriesCard[], sinkCompleted: boolean): LocalSeriesCard[] {
  return [...cards].sort((a, b) => {
    if (sinkCompleted) {
      const compDiff = Number(a.isArchivedCompleted) - Number(b.isArchivedCompleted);
      if (compDiff !== 0) return compDiff;
    }
    return b.catalogProgressRatio - a.catalogProgressRatio;
  });
}

export async function getStageCatalog({
  graph,
  state,
  learnerId,
  subjectId,
  stageGroup,
  applyModalityShift = true,
  includeNext = false,
  localOnly = false,
  modalityShiftOverride,
  preloadedView,
}: {
  graph: SqliteKnowledgeGraphClient;
  state: LearnerStateStore;
  learnerId: string;
  subjectId: string;
  stageGroup?: string;
  applyModalityShift?: boolean;
  includeNext?: boolean;
  localOnly?: boolean;
  modalityShiftOverride?: Partial<Record<InputModality, number>>;
  preloadedView?: Awaited<ReturnType<typeof subjectView>>;
}): Promise<StageCatalogResponse> {
  const view = preloadedView ?? await subjectView(graph, state, learnerId, subjectId);
  const cards = view.cards();
  const track = getPrimaryReferenceTrack(subjectId);

  if (!track) {
    return {
      supported: false,
      subjectId,
      defaultStageGroup: 'all',
      activeStageGroup: 'all',
      applyModalityShift,
      stageGroups: [],
      tracks: [],
      unmappedLocal: sortLocalCards(cards.filter(c => !c.isArchivedCompleted), false),
    };
  }

  const { kg } = track;
  const stageGroups = deriveStageGroups(kg);
  const stageById = new Map(stageGroups.map(sg => [sg.id, sg]));
  const filter: AlignFilter = {
    applyModalityShift,
    ...(modalityShiftOverride && { modalityShiftOverride }),
  };
  const nodeCache = getNodeCache(kg, filter);

  const resolvedMap = resolveAllSeriesAlignments(graph, view.series, subjectId, kg, stageGroups, filter, nodeCache);
  const unmappedLocal = cards.filter(c => !resolvedMap.has(c.seriesId));

  // Single pass over all KG nodes for referenceItems; group local cards per stageGroup
  const stageLocalById = new Map<string, Map<CatalogTrackId, StageLocalGroup[]>>();
  for (const sg of stageGroups) {
    const stageCards = cards.filter(c => resolvedMap.get(c.seriesId)?.allStageGroupIds.includes(sg.id));
    stageLocalById.set(sg.id, buildLocalGroups(stageCards, resolvedMap, stageById, kg));
  }
  const stageRefById = buildAllStageReferences(kg, stageGroups, stageById, filter, resolvedMap, nodeCache);

  const countGroups = (map: Map<CatalogTrackId, StageLocalGroup[]>) =>
    (map.get('main_course')?.length ?? 0) + (map.get('reading')?.length ?? 0) + (map.get('audiovisual')?.length ?? 0);
  const countRefs = (map: Map<CatalogTrackId, StageReferenceItem[]>) =>
    (map.get('main_course')?.length ?? 0) + (map.get('reading')?.length ?? 0) + (map.get('audiovisual')?.length ?? 0);

  // Compute defaultStageGroup: focusMaterial -> first mapped active card -> first stage with localCount > 0 -> 'all'
  const activeMaterials = cards.filter(c => c.status === 'active' && !c.isArchivedCompleted);
  const focusMaterial = activeMaterials.find(c => c.remainingCount) ?? activeMaterials[0] ?? null;
  const focusStage = focusMaterial ? resolvedMap.get(focusMaterial.seriesId)?.primaryStageGroupId : undefined;
  const firstActiveStage = activeMaterials.map(c => resolvedMap.get(c.seriesId)?.primaryStageGroupId).find(Boolean);
  const firstLocalStage = stageGroups.find(sg => countGroups(stageLocalById.get(sg.id)!) > 0)?.id;
  const defaultStageGroup = focusStage ?? firstActiveStage ?? firstLocalStage ?? 'all';

  const normalizedStage = normalizeStageGroupId(kg, stageGroups, stageById, stageGroup);
  const activeStageGroup = !normalizedStage || normalizedStage === 'default' ? defaultStageGroup : normalizedStage;
  if (activeStageGroup !== 'all' && !stageById.has(activeStageGroup)) {
    throw requestError(`Unknown stageGroup: ${activeStageGroup}`, 400);
  }

  const stagePills: StageGroupPill[] = stageGroups.map(sg => ({
    id: sg.id,
    label: sg.label,
    subLabel: sg.subLabel,
    trackAAnchorIds: sg.trackAAnchorIds,
    trackBAnchorIds: sg.trackBAnchorIds,
    localCount: countGroups(stageLocalById.get(sg.id)!),
    referenceCount: countRefs(stageRefById.get(sg.id)!),
    isCurrentFocus: sg.id === defaultStageGroup,
  }));

  const trackIds: CatalogTrackId[] = ['main_course', 'reading', 'audiovisual'];

  if (activeStageGroup === 'all') {
    const mappedCards = cards.filter(c => !c.isArchivedCompleted && resolvedMap.has(c.seriesId));
    const allLocal = buildLocalGroups(mappedCards, resolvedMap, stageById, kg);
    return {
      supported: true,
      subjectId,
      defaultStageGroup,
      activeStageGroup: 'all',
      nextStageGroupId: null,
      nextStageLabel: null,
      applyModalityShift,
      stageGroups: stagePills,
      tracks: trackIds.map(trackId => ({
        trackId,
        label: TRACK_CONFIGS[trackId].label,
        filterOptions: TRACK_CONFIGS[trackId].filterOptions,
        localGroups: sortLocalGroups(allLocal.get(trackId)!, false),
        nextStageLocalGroups: [],
        referenceItems: [],
        nextStageReferenceItems: [],
      })),
      unmappedLocal: sortLocalCards(unmappedLocal.filter(c => !c.isArchivedCompleted), false),
    };
  }

  const activeLocal = stageLocalById.get(activeStageGroup)!;
  const activeRefs = stageRefById.get(activeStageGroup)!;
  if (!localOnly) sortTrackReferences(activeRefs, kg);

  let nextStageDef: StageGroupDef | undefined;
  let nextLocalByTrack: Map<CatalogTrackId, StageLocalGroup[]> | undefined;
  let nextRefsByTrack: Map<CatalogTrackId, StageReferenceItem[]> | undefined;

  if (includeNext) {
    const activeIdx = stageGroups.findIndex(sg => sg.id === activeStageGroup);
    if (activeIdx >= 0 && activeIdx + 1 < stageGroups.length) {
      nextStageDef = stageGroups[activeIdx + 1];
      const activeSeriesIds = new Set<string>();
      const activeFamilyKeys = new Set<string>();
      const activeRefNodeIds = new Set<string>();

      for (const tid of trackIds) {
        for (const group of activeLocal.get(tid)!) {
          if (group.kind === 'family') {
            activeFamilyKeys.add(group.familyKey);
            activeRefNodeIds.add(group.referenceNodeId);
            for (const s of group.seasons) activeSeriesIds.add(s.seriesId);
          } else {
            activeSeriesIds.add(group.series.seriesId);
            if (group.alignmentSummary.entityType === 'Work' && !group.alignmentSummary.parentNodeId) {
              activeRefNodeIds.add(group.alignmentSummary.referenceNodeId);
            }
          }
        }
        for (const ref of activeRefs.get(tid)!) {
          activeRefNodeIds.add(ref.nodeId);
        }
      }

      const rawNextLocal = stageLocalById.get(nextStageDef.id)!;
      const rawNextRefs = stageRefById.get(nextStageDef.id)!;
      if (!localOnly) sortTrackReferences(rawNextRefs, kg);
      nextLocalByTrack = new Map(trackIds.map(tid => [
        tid,
        sortLocalGroups(
          rawNextLocal.get(tid)!.filter(group =>
            group.kind === 'family'
              ? !activeFamilyKeys.has(group.familyKey)
              : !activeSeriesIds.has(group.series.seriesId),
          ),
          true,
        ),
      ]));
      nextRefsByTrack = new Map(trackIds.map(tid => [
        tid,
        localOnly ? [] : rawNextRefs.get(tid)!.filter(ref => !activeRefNodeIds.has(ref.nodeId)),
      ]));
    }
  }

  return {
    supported: true,
    subjectId,
    defaultStageGroup,
    activeStageGroup,
    nextStageGroupId: nextStageDef?.id ?? null,
    nextStageLabel: nextStageDef?.label ?? null,
    applyModalityShift,
    stageGroups: stagePills,
    tracks: trackIds.map(trackId => ({
      trackId,
      label: TRACK_CONFIGS[trackId].label,
      filterOptions: TRACK_CONFIGS[trackId].filterOptions,
      localGroups: sortLocalGroups(activeLocal.get(trackId)!, true),
      nextStageLocalGroups: nextLocalByTrack?.get(trackId) ?? [],
      referenceItems: localOnly ? [] : activeRefs.get(trackId)!,
      nextStageReferenceItems: nextRefsByTrack?.get(trackId) ?? [],
    })),
    unmappedLocal: sortLocalCards(unmappedLocal, true),
  };
}

function resolveCanonicalLevel(levels: readonly string[], candidate: string): string | undefined {
  const cleaned = candidate.normalize('NFKC').trim().replace(/^第/, '').replace(/[级册阶]$/, '').trim();
  if (!cleaned) return undefined;
  const raw = cleaned.toLowerCase();
  const norm = DualTrackKG.normalizeLevel(cleaned);
  const key = normalizeSearchKey(norm);
  return levels.find(lv => {
    const lvRaw = lv.trim().toLowerCase();
    const lvNorm = DualTrackKG.normalizeLevel(lv);
    return lvRaw === raw || lvNorm === norm || normalizeSearchKey(lvNorm) === key;
  });
}

function scoreTextMatch(target: string, qNorm: string, qCompact: string): number {
  const tNorm = normalizeSearchText(target);
  const tCompact = normalizeSearchKey(target);
  if (!tCompact) return 0;
  if (tNorm === qNorm || tCompact === qCompact) return 900;
  if (tNorm.startsWith(qNorm) || tCompact.startsWith(qCompact)) return 750;
  if (tNorm.includes(qNorm) || tCompact.includes(qCompact)) return 650;
  return 0;
}

export async function searchCurriculum({
  graph,
  subjectId,
  q,
  applyModalityShift = true,
  modalityShiftOverride,
}: {
  graph: SqliteKnowledgeGraphClient;
  subjectId: string;
  q: string;
  applyModalityShift?: boolean;
  modalityShiftOverride?: Partial<Record<InputModality, number>>;
}): Promise<CurriculumSearchResponse> {
  const track = getPrimaryReferenceTrack(subjectId);
  const query = q.trim();
  if (!track || !query) {
    return { supported: Boolean(track), subjectId, query, applyModalityShift, results: [] };
  }

  const { kg } = track;
  const stageGroups = deriveStageGroups(kg);
  const filter: AlignFilter = {
    applyModalityShift,
    ...(modalityShiftOverride && { modalityShiftOverride }),
  };
  const nodeCache = getNodeCache(kg, filter);

  const seriesList = (await createLearningView(graph).listSeries()).filter(s => s.subjectId === subjectId);
  const resolvedLocal = resolveAllSeriesAlignments(graph, seriesList, subjectId, kg, stageGroups, filter, nodeCache);

  const qNorm = normalizeSearchText(query);
  const qCompact = normalizeSearchKey(query);
  const tokens = qNorm.split(/\s+/).filter(Boolean).map(normalizeSearchKey).filter(Boolean);

  interface ScoredCandidate {
    nodeId: string;
    entityType: 'Resource' | 'Work';
    targetLevel?: string;
    score: number;
    sortLength: number;
    seq: number;
  }

  const bestByKey = new Map<string, ScoredCandidate>();
  const recordCandidate = (cand: ScoredCandidate) => {
    const key = `${cand.nodeId}:${cand.targetLevel ?? ''}`;
    const prev = bestByKey.get(key);
    if (!prev || cand.score > prev.score || (cand.score === prev.score && cand.sortLength < prev.sortLength)) {
      bestByKey.set(key, cand);
    }
  };

  // 1. "series + level" combo parsing (e.g., "RAZ K", "PU 2", "LF 5", "小狐狸 5")
  const aliasEntries = Array.from(kg.aliasToSeries, ([alias, official]) => ({
    key: normalizeSearchKey(alias),
    official,
  }))
    .filter(e => e.key.length > 0)
    .sort((a, b) => b.key.length - a.key.length);

  for (const { key, official } of aliasEntries) {
    if (!qCompact.startsWith(key)) continue;
    const remainder = qCompact.slice(key.length);
    if (remainder) {
      const cleanedRemainder = remainder.replace(/^第/, '').replace(/[级册阶]$/, '');
      const resId = kg.lookupLevel(official, cleanedRemainder) ?? kg.lookupLevel(official, remainder);
      if (resId) {
        const res = kg.resources.get(resId)!;
        const targetLevel = resolveCanonicalLevel(res.levels ?? [], cleanedRemainder);
        recordCandidate({
          nodeId: resId,
          entityType: 'Resource',
          ...(targetLevel && { targetLevel }),
          score: 1000,
          sortLength: key.length,
          seq: res.seq ?? 0,
        });
      }
    } else {
      for (const res of kg.seriesResources.get(official) ?? []) {
        recordCandidate({
          nodeId: res.id,
          entityType: 'Resource',
          score: 600,
          sortLength: res.series.length,
          seq: res.seq ?? 0,
        });
      }
    }
  }

  // 2. Fuzzy substring search over Works (standalone + child works)
  for (const work of kg.worksList) {
    const aliases = work.aliases ?? [];
    const parent = work.parent_id ? kg.resources.get(work.parent_id) : undefined;
    let best = 0;
    let bestLen = work.title.length;

    for (const candidateText of [work.title, ...aliases, work.work_id]) {
      const score = scoreTextMatch(candidateText, qNorm, qCompact);
      if (score > best) {
        best = score;
        bestLen = candidateText.length;
      }
    }

    if (best === 0 && tokens.length > 1) {
      const haystack = normalizeSearchKey(
        [work.title, ...aliases, work.work_id, work.parent_id ? parent?.series ?? '' : ''].join(' '),
      );
      if (tokens.every(t => haystack.includes(t))) {
        best = 460;
        bestLen = work.title.length;
      }
    }

    if (best > 0) {
      recordCandidate({
        nodeId: work.work_id,
        entityType: 'Work',
        score: best + 5, // Slight preference for direct work hits over broad bucket hits at identical match tier
        sortLength: bestLen,
        seq: parent?.seq ?? 0,
      });
    }
  }

  // 3. Fuzzy substring search over Resources
  for (const res of kg.resourcesList) {
    const title = res.title ?? res.id;
    const aliases = kg.rules.series_aliases?.[res.series] ?? [];
    let best = 0;
    let bestLen = title.length;
    let matchedLevel: string | undefined;

    for (const candidateText of [title, res.id]) {
      const score = scoreTextMatch(candidateText, qNorm, qCompact);
      if (score > best) {
        best = score;
        bestLen = candidateText.length;
      }
    }

    for (const candidateText of [res.series, ...aliases]) {
      const score = scoreTextMatch(candidateText, qNorm, qCompact);
      const adjusted = score === 900 ? 600 : score > 0 ? 500 : 0;
      if (adjusted > best) {
        best = adjusted;
        bestLen = candidateText.length;
      }
    }

    for (const lv of res.levels ?? []) {
      const score = scoreTextMatch(lv, qNorm, qCompact);
      if (score >= 900 && score - 350 > best) {
        best = score - 350;
        bestLen = lv.length;
        matchedLevel = lv;
      }
    }

    if (best === 0 && tokens.length > 1) {
      const haystack = normalizeSearchKey([title, res.series, ...aliases, ...(res.levels ?? []), res.id].join(' '));
      if (tokens.every(t => haystack.includes(t))) {
        best = 450;
        bestLen = title.length;
        matchedLevel = (res.levels ?? []).find(lv => tokens.includes(normalizeSearchKey(lv)));
      }
    }

    if (best > 0) {
      recordCandidate({
        nodeId: res.id,
        entityType: 'Resource',
        ...(matchedLevel && { targetLevel: matchedLevel }),
        score: best,
        sortLength: bestLen,
        seq: res.seq ?? 0,
      });
    }
  }

  const ranked = [...bestByKey.values()]
    .sort((a, b) =>
      b.score - a.score ||
      a.sortLength - b.sortLength ||
      a.seq - b.seq ||
      a.nodeId.localeCompare(b.nodeId),
    )
    .slice(0, 20);

  const results: CurriculumSearchHit[] = [];
  for (const cand of ranked) {
    const res = kg.resources.get(cand.nodeId);
    let bandPosition: 'low' | 'mid' | 'high' | null = null;
    if (res && cand.targetLevel && (res.levels?.length ?? 0) >= 2) {
      const idx = res.levels!.indexOf(cand.targetLevel);
      if (idx === 0) bandPosition = 'low';
      else if (idx === res.levels!.length - 1) bandPosition = 'high';
      else if (idx > 0) bandPosition = 'mid';
    }

    const node = resolveNodeAlignment(kg, stageGroups, cand.nodeId, filter, bandPosition, nodeCache);
    if (!node) continue;

    const work = node.work;
    const title = work ? work.title : (node.sourceResource!.title ?? node.nodeId);
    const series = work
      ? (work.parent_id ? kg.resources.get(work.parent_id)!.series : work.title)
      : node.sourceResource!.series;
    const aliases = work ? (work.aliases ?? []) : (kg.rules.series_aliases?.[node.sourceResource!.series] ?? []);

    results.push({
      nodeId: node.nodeId,
      entityType: node.entityType,
      ...(cand.targetLevel && { targetLevel: cand.targetLevel }),
      ...(node.parentNodeId && { parentNodeId: node.parentNodeId }),
      title,
      series,
      aliases,
      matchedStageGroups: node.allStageGroupIds,
      primaryStageGroup: node.primaryStageGroupId,
      trackId: node.trackId,
      localSeriesIds: localSeriesIdsForNode(resolvedLocal, node.nodeId, node.entityType, cand.targetLevel),
      modality: node.modality,
      modalityShift: node.modalityShift,
      objectiveMetrics: node.objectiveMetrics,
      alignedMetrics: node.alignedMetrics,
      objectiveRangeLabel: node.objectiveRangeLabel,
      alignedRangeLabel: node.alignedRangeLabel,
      metricSource: node.metricSource,
    });
  }

  return { supported: true, subjectId, query, applyModalityShift, results };
}

export function computeModalityCalibration(analytics: {
  conceptMatrix: { rows: Array<{ dimStates: Record<string, 'mastered' | 'unstable' | 'unknown' | 'na'> }> };
}): ModalityCalibrationResult {
  const evaluated = analytics.conceptMatrix.rows.filter(({ dimStates }) => {
    const read = dimStates.decoding_reading;
    const listen = dimStates.listening_comprehension;
    return (read === 'mastered' || read === 'unstable') && (listen === 'mastered' || listen === 'unstable');
  });

  const sampleCount = evaluated.length;
  if (sampleCount === 0) {
    return {
      calibrated: false,
      sampleCount: 0,
      readingMasteredRate: null,
      listeningMasteredRate: null,
      gap: null,
      calibrationReason: null,
    };
  }

  const readingMastered = evaluated.filter(r => r.dimStates.decoding_reading === 'mastered').length;
  const listeningMastered = evaluated.filter(r => r.dimStates.listening_comprehension === 'mastered').length;
  const readingMasteredRate = readingMastered / sampleCount;
  const listeningMasteredRate = listeningMastered / sampleCount;
  const gap = readingMasteredRate - listeningMasteredRate;

  if (sampleCount >= 5 && gap + 1e-9 >= 0.20) {
    const readPct = Math.round(readingMasteredRate * 100);
    const listenPct = Math.round(listeningMasteredRate * 100);
    const gapPct = Math.round(gap * 100);
    return {
      calibrated: true,
      sampleCount,
      readingMasteredRate,
      listeningMasteredRate,
      gap: Number(gap.toFixed(4)),
      suggestedOverride: { audiovisual: 0, audio_only: 0 },
      calibrationReason: `近期共 ${sampleCount} 个词块同时具备认读与原声听辨评估，认读稳定率（${readPct}%）高于原声听辨（${listenPct}%）${gapPct} 个百分点，已按与阅读平齐（0L 偏移）校准视听与音频难度。`,
    };
  }

  return {
    calibrated: false,
    sampleCount,
    readingMasteredRate,
    listeningMasteredRate,
    gap: Number(gap.toFixed(4)),
    calibrationReason: null,
  };
}

export interface AlignedPeerSummary {
  nodeId: string;
  entityType: 'Resource' | 'Work';
  title: string;
  series: string;
  category: string;
  levels: string[];
  offset: number;
  weight: number;
  viaAnchor?: string;
  modality: InputModality | null;
  objectiveMetrics: MetricsMap | null;
  alignedMetrics: MetricsMap | null;
  metricSource: string | null;
  isEstimated: boolean;
  isLocal: boolean;
  localSeriesIds: string[];
}

export interface CurriculumAlignmentQueryResponse {
  supported: boolean;
  subjectId: string;
  keyword: string;
  level: string | null;
  applyModalityShift: boolean;
  matched: {
    nodeId: string;
    entityType: 'Resource' | 'Work';
    parentNodeId: string | null;
    targetLevel: string | null;
    title: string;
    series: string;
    aliases: string[];
    category: string;
    trackId: CatalogTrackId;
    levels: string[];
    objectiveMetrics: MetricsMap | null;
    objectiveRangeLabel: string | null;
    mountedAnchors: string[] | MountedTrackBAnchor[];
    modality: InputModality | null;
    modalityShift: number;
    alignedMetrics: MetricsMap | null;
    alignedRangeLabel: string | null;
    alignedAnchors: MountedTrackBAnchor[] | null;
    matchedStageGroups: string[];
    primaryStageGroup: string;
    primaryStageLabel: string;
    metricSource: string | null;
    isEstimated: boolean;
  } | null;
  localStatus: {
    isLocal: boolean;
    localSeriesIds: string[];
    localSeries: Array<{
      seriesId: string;
      title: string;
      status: string;
      remainingCount: number;
      completedCount: number;
      matchedSpecificLevel: string | null;
    }>;
    localCoverage?: { matched: number; total: number };
    subUnits?: ReferenceSubUnit[];
  } | null;
  sameTrackPeers: AlignedPeerSummary[];
  crossTrackAligned: AlignedPeerSummary[];
  nextInSeries: Array<{
    id: string;
    title: string;
    levels: string[];
    primaryStageGroup: string | null;
    isLocal: boolean;
    localSeriesIds: string[];
  }>;
  terminalTransitions: Array<{
    from: string;
    to: string;
    note?: string;
    toTitle: string;
    primaryStageGroup: string | null;
    isLocal: boolean;
    localSeriesIds: string[];
  }>;
  candidates: Array<{
    nodeId: string;
    entityType: 'Resource' | 'Work';
    targetLevel?: string;
    title: string;
    series: string;
    primaryStageGroup: string;
    trackId: CatalogTrackId;
    localSeriesIds: string[];
  }>;
}

export async function queryCurriculumAlignment({
  graph,
  state,
  learnerId,
  subjectId,
  keyword,
  level,
  applyModalityShift = true,
  modalityShiftOverride,
}: {
  graph: SqliteKnowledgeGraphClient;
  state: LearnerStateStore;
  learnerId: string;
  subjectId: string;
  keyword: string;
  level?: string;
  applyModalityShift?: boolean;
  modalityShiftOverride?: Partial<Record<InputModality, number>>;
}): Promise<CurriculumAlignmentQueryResponse> {
  const track = getPrimaryReferenceTrack(subjectId);
  const trimmedKeyword = keyword.trim();
  const trimmedLevel = level?.trim() || null;
  const empty = (supported: boolean): CurriculumAlignmentQueryResponse => ({
    supported,
    subjectId,
    keyword: trimmedKeyword,
    level: trimmedLevel,
    applyModalityShift,
    matched: null,
    localStatus: null,
    sameTrackPeers: [],
    crossTrackAligned: [],
    nextInSeries: [],
    terminalTransitions: [],
    candidates: [],
  });

  if (!track || !trimmedKeyword) return empty(Boolean(track));

  const { kg } = track;
  const stageGroups = deriveStageGroups(kg);
  const stageById = new Map(stageGroups.map(sg => [sg.id, sg]));
  const filter: AlignFilter = {
    applyModalityShift,
    ...(modalityShiftOverride && { modalityShiftOverride }),
  };
  const nodeCache = getNodeCache(kg, filter);

  const combinedQuery = trimmedLevel ? `${trimmedKeyword} ${trimmedLevel}` : trimmedKeyword;
  const searchRes = await searchCurriculum({
    graph,
    subjectId,
    q: combinedQuery,
    applyModalityShift,
    modalityShiftOverride,
  });

  let topNodeId: string | undefined;
  let topEntityType: 'Resource' | 'Work' | undefined;
  let topTargetLevel: string | undefined;

  if (trimmedLevel) {
    try {
      const resId = kg.findResourceId(trimmedKeyword, trimmedLevel);
      const res = kg.resources.get(resId);
      if (res) {
        topNodeId = resId;
        topEntityType = 'Resource';
        topTargetLevel = resolveCanonicalLevel(res.levels ?? [], trimmedLevel) ?? trimmedLevel;
      }
    } catch {
      // Fallback to fuzzy search result below
    }
  }

  if (!topNodeId && searchRes.results.length > 0) {
    const first = searchRes.results[0];
    topNodeId = first.nodeId;
    topEntityType = first.entityType;
    topTargetLevel = first.targetLevel;
  }

  if (!topNodeId || !topEntityType) return empty(true);

  const resObj = kg.resources.get(topNodeId);
  let bandPosition: 'low' | 'mid' | 'high' | null = null;
  if (resObj && topTargetLevel && (resObj.levels?.length ?? 0) >= 2) {
    const idx = resObj.levels!.indexOf(topTargetLevel);
    if (idx === 0) bandPosition = 'low';
    else if (idx === resObj.levels!.length - 1) bandPosition = 'high';
    else if (idx > 0) bandPosition = 'mid';
  }

  const node = resolveNodeAlignment(kg, stageGroups, topNodeId, filter, bandPosition, nodeCache);
  if (!node) return empty(true);

  const rawAlignment: WorkAlignmentResult | AlignmentResult = topEntityType === 'Work'
    ? kg.alignWork(topNodeId, filter)
    : kg.alignResource(topNodeId, filter);

  const view = await subjectView(graph, state, learnerId, subjectId);
  const cards = view.cards();
  const cardBySeriesId = new Map(cards.map(c => [c.seriesId, c]));
  const resolvedLocal = resolveAllSeriesAlignments(graph, view.series, subjectId, kg, stageGroups, filter, nodeCache);
  const { localByWorkId, localByResourceId } = indexLocalAlignments(resolvedLocal);

  const localSeriesIds = localSeriesIdsForNode(resolvedLocal, node.nodeId, node.entityType, topTargetLevel);
  const localSeries = localSeriesIds
    .map(seriesId => {
      const card = cardBySeriesId.get(seriesId);
      const align = resolvedLocal.get(seriesId);
      if (!card) return null;
      return {
        seriesId,
        title: card.title,
        status: card.status,
        remainingCount: card.remainingCount,
        completedCount: card.completedCount,
        matchedSpecificLevel: align?.matchedSpecificLevel ?? null,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const { localCoverage, subUnits } = buildNodeSubUnits(kg, node, localByWorkId, localByResourceId);

  const mapPeer = (
    item: (AlignmentResult['same_track_peers'][number] | AlignmentResult['cross_track_aligned'][number]),
  ): AlignedPeerSummary => {
    const entityType: 'Resource' | 'Work' = item.entity_type ?? (kg.works.has(item.id) ? 'Work' : 'Resource');
    const peerLocalIds = localSeriesIdsForNode(resolvedLocal, item.id, entityType);
    const metricSource = item.metric_source ?? null;
    return {
      nodeId: item.id,
      entityType,
      title: item.title,
      series: item.series,
      category: item.category,
      levels: item.levels,
      offset: item.offset,
      weight: item.weight,
      ...('via_anchor' in item && { viaAnchor: item.via_anchor }),
      modality: 'modality' in item && item.modality ? item.modality : null,
      objectiveMetrics: 'metrics' in item && item.metrics ? item.metrics : null,
      alignedMetrics: 'aligned_metrics' in item && item.aligned_metrics ? item.aligned_metrics : null,
      metricSource,
      isEstimated: metricSource === 'estimated_media',
      isLocal: peerLocalIds.length > 0,
      localSeriesIds: peerLocalIds,
    };
  };

  const nextInSeries = rawAlignment.next_in_series.map(ref => {
    const entityType: 'Resource' | 'Work' = kg.works.has(ref.id) ? 'Work' : 'Resource';
    const nextNode = resolveNodeAlignment(kg, stageGroups, ref.id, filter, undefined, nodeCache);
    const ids = localSeriesIdsForNode(resolvedLocal, ref.id, entityType);
    return {
      id: ref.id,
      title: ref.title,
      levels: ref.levels,
      primaryStageGroup: nextNode?.primaryStageGroupId ?? null,
      isLocal: ids.length > 0,
      localSeriesIds: ids,
    };
  });

  const terminalTransitions = rawAlignment.terminal_transitions.map(tr => {
    const entityType: 'Resource' | 'Work' = kg.works.has(tr.to) ? 'Work' : 'Resource';
    const targetNode = resolveNodeAlignment(kg, stageGroups, tr.to, filter, undefined, nodeCache);
    const toTitle = targetNode?.work?.title ?? targetNode?.sourceResource?.title ?? tr.to;
    const ids = localSeriesIdsForNode(resolvedLocal, tr.to, entityType);
    return {
      ...tr,
      toTitle,
      primaryStageGroup: targetNode?.primaryStageGroupId ?? null,
      isLocal: ids.length > 0,
      localSeriesIds: ids,
    };
  });

  const work = node.work;
  const res = node.sourceResource;
  const title = work ? work.title : (res!.title ?? node.nodeId);
  const series = work
    ? (work.parent_id ? kg.resources.get(work.parent_id)!.series : work.title)
    : res!.series;
  const aliases = work ? (work.aliases ?? []) : (kg.rules.series_aliases?.[res!.series] ?? []);
  const primaryStageLabel = stageById.get(node.primaryStageGroupId)?.label ?? node.primaryStageGroupId;

  const matchedKey = `${topNodeId}:${topTargetLevel ?? ''}`;
  const candidates = searchRes.results
    .filter(hit => `${hit.nodeId}:${hit.targetLevel ?? ''}` !== matchedKey)
    .slice(0, 5)
    .map(hit => ({
      nodeId: hit.nodeId,
      entityType: hit.entityType,
      ...(hit.targetLevel && { targetLevel: hit.targetLevel }),
      title: hit.title,
      series: hit.series,
      primaryStageGroup: hit.primaryStageGroup,
      trackId: hit.trackId,
      localSeriesIds: hit.localSeriesIds,
    }));

  return {
    supported: true,
    subjectId,
    keyword: trimmedKeyword,
    level: trimmedLevel,
    applyModalityShift,
    matched: {
      nodeId: node.nodeId,
      entityType: node.entityType,
      parentNodeId: node.parentNodeId,
      targetLevel: topTargetLevel ?? null,
      title,
      series,
      aliases,
      category: node.category,
      trackId: node.trackId,
      levels: node.bandLevels,
      objectiveMetrics: node.objectiveMetrics,
      objectiveRangeLabel: node.objectiveRangeLabel,
      mountedAnchors: node.mountedAnchors,
      modality: node.modality,
      modalityShift: node.modalityShift,
      alignedMetrics: node.alignedMetrics,
      alignedRangeLabel: node.alignedRangeLabel,
      alignedAnchors: node.alignedAnchors ?? null,
      matchedStageGroups: node.allStageGroupIds,
      primaryStageGroup: node.primaryStageGroupId,
      primaryStageLabel,
      metricSource: node.metricSource,
      isEstimated: node.metricSource === 'estimated_media',
    },
    localStatus: {
      isLocal: localSeries.length > 0,
      localSeriesIds,
      localSeries,
      ...(localCoverage && { localCoverage }),
      ...(subUnits && { subUnits }),
    },
    sameTrackPeers: rawAlignment.same_track_peers.slice(0, 8).map(mapPeer),
    crossTrackAligned: rawAlignment.cross_track_aligned.slice(0, 8).map(mapPeer),
    nextInSeries,
    terminalTransitions,
    candidates,
  };
}

export interface LocalReadyRecommendation {
  seriesId: string;
  title: string;
  trackId: CatalogTrackId | null;
  stageScope: 'current' | 'next';
  status: string;
  remainingCount: number;
  completedCount: number;
  periodCompletions: number;
  independentAccuracy: number | null;
  quizzedWorks: number;
  activeGapCount: number;
  alignmentSummary: ReferenceAlignmentSummary | null;
}

export interface ExternalReferenceRecommendation {
  nodeId: string;
  entityType: 'Resource' | 'Work';
  title: string;
  series: string;
  category: string;
  roleTag: string;
  modality: InputModality | null;
  modalityShift: number;
  objectiveRangeLabel: string | null;
  alignedRangeLabel: string | null;
  metricSource: string | null;
  isEstimated: boolean;
  allStageGroupIds: string[];
  localCoverage?: { matched: number; total: number };
  subUnits?: ReferenceSubUnit[];
}

export interface StageRecommendationResponse {
  supported: boolean;
  subjectId: string;
  stageGroupId: string;
  stageLabel: string;
  nextStageGroupId: string | null;
  nextStageLabel: string | null;
  applyModalityShift: boolean;
  seriesTransition: {
    seriesId: string;
    title: string;
    referenceNodeId: string;
    currentStageGroupId: string;
    currentStageLabel: string;
    nextStageGroupId: string | null;
    nextStageLabel: string | null;
    nextNodeId: string | null;
    nextNodeLabel: string | null;
    nextInSeries: Array<{ id: string; title: string; levels: string[]; isLocal: boolean; localSeriesIds: string[] }>;
    terminalTransitions: Array<{ from: string; to: string; note?: string; toTitle: string; isLocal: boolean; localSeriesIds: string[] }>;
  } | null;
  localReady: LocalReadyRecommendation[];
  externalReference: Record<CatalogTrackId, ExternalReferenceRecommendation[]>;
  nextStageExternalReference?: Record<CatalogTrackId, ExternalReferenceRecommendation[]>;
  learnerSignals: {
    independentAccuracy: number | null;
    activeMaterialCount: number;
    modalityCalibration: ModalityCalibrationResult & {
      appliedOverride: Partial<Record<InputModality, number>> | null;
      effectiveApplyModalityShift: boolean;
      viewDifferenceNote: string | null;
    };
  };
}

export async function recommendStageMaterials({
  graph,
  state,
  learnerId,
  subjectId,
  stageGroupId,
  seriesId,
  includeNextStage,
  applyModalityShift,
  modalityShiftOverride,
}: {
  graph: SqliteKnowledgeGraphClient;
  state: LearnerStateStore;
  learnerId: string;
  subjectId: string;
  stageGroupId?: string;
  seriesId?: string;
  includeNextStage?: boolean;
  applyModalityShift?: boolean;
  modalityShiftOverride?: Partial<Record<InputModality, number>>;
}): Promise<StageRecommendationResponse> {
  const view = await subjectView(graph, state, learnerId, subjectId);
  const analytics = await view.analytics('30d');
  const calibration = computeModalityCalibration(analytics);

  let effectiveApplyShift = applyModalityShift ?? true;
  let effectiveOverride = modalityShiftOverride;
  let calibrationApplied = false;

  if (!effectiveOverride && applyModalityShift !== false && calibration.calibrated && calibration.suggestedOverride) {
    effectiveOverride = calibration.suggestedOverride;
    calibrationApplied = true;
  }

  let viewDifferenceNote: string | null = null;
  if (calibrationApplied) {
    viewDifferenceNote =
      '当前推荐已根据孩子近期原声听辨表现自动校准为 0L 偏移（视听/音频与裸眼阅读平齐），与选课台默认开启的「动画高半档 -100L / 纯音频 -60L」坐标不同：同一部动画在此评估中会比默认选课台高半档～一档，请向家长明确说明此差异。';
  } else if (effectiveApplyShift === false) {
    viewDifferenceNote =
      '当前已关闭视听高半档偏移（按 0L 客观文本难度平齐评估），与选课台默认开启的 -100L/-60L 视听偏移视图存在半档～一档坐标差异。';
  } else if (effectiveOverride) {
    viewDifferenceNote =
      `当前使用了自定义模态偏移覆盖（${JSON.stringify(effectiveOverride)}），与选课台默认 -100L/-60L 视图坐标可能存在差异。`;
  }

  const summaryBySeriesId = new Map(analytics.seriesSummary.map(s => [s.seriesId, s]));
  const learnerSignals: StageRecommendationResponse['learnerSignals'] = {
    independentAccuracy: analytics.independentAccuracy,
    activeMaterialCount: analytics.activeMaterialCount,
    modalityCalibration: {
      ...calibration,
      appliedOverride: effectiveOverride ?? null,
      effectiveApplyModalityShift: effectiveApplyShift,
      viewDifferenceNote,
    },
  };

  const track = getPrimaryReferenceTrack(subjectId);
  if (!track) {
    return {
      supported: false,
      subjectId,
      stageGroupId: 'all',
      stageLabel: '全部',
      nextStageGroupId: null,
      nextStageLabel: null,
      applyModalityShift: effectiveApplyShift,
      seriesTransition: null,
      localReady: view.cards().map(card => {
        const stats = summaryBySeriesId.get(card.seriesId);
        return {
          seriesId: card.seriesId,
          title: card.title,
          trackId: null,
          stageScope: 'current',
          status: card.status,
          remainingCount: card.remainingCount,
          completedCount: card.completedCount,
          periodCompletions: stats?.periodCompletions ?? 0,
          independentAccuracy: stats?.independentAccuracy ?? null,
          quizzedWorks: stats?.quizzedWorks ?? 0,
          activeGapCount: stats?.activeGapCount ?? 0,
          alignmentSummary: null,
        };
      }),
      externalReference: { main_course: [], reading: [], audiovisual: [] },
      learnerSignals,
    };
  }

  const { kg } = track;
  const stageGroups = deriveStageGroups(kg);
  const stageById = new Map(stageGroups.map(sg => [sg.id, sg]));
  const effectiveFilter: AlignFilter = {
    applyModalityShift: effectiveApplyShift,
    ...(effectiveOverride && { modalityShiftOverride: effectiveOverride }),
  };
  const nodeCache = getNodeCache(kg, effectiveFilter);

  let targetStageGroupId = normalizeStageGroupId(kg, stageGroups, stageById, stageGroupId);
  let effectiveIncludeNext = includeNextStage;
  let seriesTransition: StageRecommendationResponse['seriesTransition'] = null;

  if (seriesId) {
    const resolvedLocal = resolveAllSeriesAlignments(graph, view.series, subjectId, kg, stageGroups, effectiveFilter, nodeCache);
    const seriesAlign = resolvedLocal.get(seriesId);
    const seriesCard = view.cards().find(c => c.seriesId === seriesId);
    if (seriesAlign) {
      seriesTransition = {
        seriesId,
        title: seriesCard?.title ?? seriesId,
        referenceNodeId: seriesAlign.nodeId,
        currentStageGroupId: seriesAlign.primaryStageGroupId,
        currentStageLabel: stageById.get(seriesAlign.primaryStageGroupId)?.label ?? seriesAlign.primaryStageGroupId,
        nextStageGroupId: seriesAlign.summary.nextStageGroupId,
        nextStageLabel: seriesAlign.summary.nextStageGroupId
          ? (stageById.get(seriesAlign.summary.nextStageGroupId)?.label ?? null)
          : null,
        nextNodeId: seriesAlign.summary.nextNodeId,
        nextNodeLabel: seriesAlign.summary.nextNodeLabel,
        nextInSeries: seriesAlign.nextInSeries.map(ref => {
          const entityType: 'Resource' | 'Work' = kg.works.has(ref.id) ? 'Work' : 'Resource';
          const ids = localSeriesIdsForNode(resolvedLocal, ref.id, entityType);
          return { id: ref.id, title: ref.title, levels: ref.levels, isLocal: ids.length > 0, localSeriesIds: ids };
        }),
        terminalTransitions: seriesAlign.terminalTransitions.map(tr => {
          const entityType: 'Resource' | 'Work' = kg.works.has(tr.to) ? 'Work' : 'Resource';
          const targetNode = resolveNodeAlignment(kg, stageGroups, tr.to, effectiveFilter, undefined, nodeCache);
          const toTitle = targetNode?.work?.title ?? targetNode?.sourceResource?.title ?? tr.to;
          const ids = localSeriesIdsForNode(resolvedLocal, tr.to, entityType);
          return { ...tr, toTitle, isLocal: ids.length > 0, localSeriesIds: ids };
        }),
      };
      if (!targetStageGroupId) {
        targetStageGroupId = seriesAlign.primaryStageGroupId;
      }
      if (effectiveIncludeNext === undefined && seriesAlign.summary.nextStageGroupId && seriesAlign.summary.nextStageGroupId !== targetStageGroupId) {
        effectiveIncludeNext = true;
      }
    }
  }

  const catalog = await getStageCatalog({
    graph,
    state,
    learnerId,
    subjectId,
    stageGroup: targetStageGroupId,
    applyModalityShift: effectiveApplyShift,
    modalityShiftOverride: effectiveOverride,
    includeNext: effectiveIncludeNext ?? false,
    preloadedView: view,
  });

  const localReady: LocalReadyRecommendation[] = [];
  const seenLocal = new Set<string>();
  const pushLocalCard = (card: LocalSeriesCard, trackId: CatalogTrackId, stageScope: 'current' | 'next', alignmentSummary: ReferenceAlignmentSummary) => {
    if (seenLocal.has(card.seriesId)) return;
    seenLocal.add(card.seriesId);
    const stats = summaryBySeriesId.get(card.seriesId);
    localReady.push({
      seriesId: card.seriesId,
      title: card.title,
      trackId,
      stageScope,
      status: card.status,
      remainingCount: card.remainingCount,
      completedCount: card.completedCount,
      periodCompletions: stats?.periodCompletions ?? 0,
      independentAccuracy: stats?.independentAccuracy ?? null,
      quizzedWorks: stats?.quizzedWorks ?? 0,
      activeGapCount: stats?.activeGapCount ?? 0,
      alignmentSummary,
    });
  };

  const toExternalItem = (item: StageReferenceItem): ExternalReferenceRecommendation => ({
    nodeId: item.nodeId,
    entityType: item.entityType,
    title: item.title,
    series: item.series,
    category: item.category,
    roleTag: item.roleTag,
    modality: item.modality,
    modalityShift: item.modalityShift,
    objectiveRangeLabel: item.objectiveRangeLabel,
    alignedRangeLabel: item.alignedRangeLabel,
    metricSource: item.metricSource,
    isEstimated: item.metricSource === 'estimated_media',
    allStageGroupIds: item.allStageGroupIds,
    ...(item.localCoverage && { localCoverage: item.localCoverage }),
    ...(item.subUnits && { subUnits: item.subUnits }),
  });

  const externalReference: Record<CatalogTrackId, ExternalReferenceRecommendation[]> = {
    main_course: [],
    reading: [],
    audiovisual: [],
  };
  const nextStageExternalReference: Record<CatalogTrackId, ExternalReferenceRecommendation[]> = {
    main_course: [],
    reading: [],
    audiovisual: [],
  };

  const selectTopRefs = (items: StageReferenceItem[], limit: number) => {
    const partial = items.filter(i => (i.localCoverage?.matched ?? 0) > 0);
    const rest = items.filter(i => (i.localCoverage?.matched ?? 0) === 0);
    return [...partial, ...rest].slice(0, limit).map(toExternalItem);
  };

  for (const tr of catalog.tracks) {
    for (const group of tr.localGroups) {
      if (group.kind === 'family') {
        for (const season of group.seasons) {
          pushLocalCard(season, tr.trackId, 'current', season.referenceAlignmentSummary ?? group.alignmentSummary);
        }
      } else {
        pushLocalCard(group.series, tr.trackId, 'current', group.alignmentSummary);
      }
    }
    for (const group of tr.nextStageLocalGroups) {
      if (group.kind === 'family') {
        for (const season of group.seasons) {
          pushLocalCard(season, tr.trackId, 'next', season.referenceAlignmentSummary ?? group.alignmentSummary);
        }
      } else {
        pushLocalCard(group.series, tr.trackId, 'next', group.alignmentSummary);
      }
    }
    externalReference[tr.trackId] = selectTopRefs(tr.referenceItems, 6);
    if (effectiveIncludeNext) {
      nextStageExternalReference[tr.trackId] = selectTopRefs(tr.nextStageReferenceItems, 4);
    }
  }

  const activeStageLabel = catalog.activeStageGroup === 'all'
    ? '全部'
    : (stageById.get(catalog.activeStageGroup)?.label ?? catalog.activeStageGroup);

  return {
    supported: true,
    subjectId,
    stageGroupId: catalog.activeStageGroup,
    stageLabel: activeStageLabel,
    nextStageGroupId: catalog.nextStageGroupId ?? null,
    nextStageLabel: catalog.nextStageLabel ?? null,
    applyModalityShift: effectiveApplyShift,
    seriesTransition,
    localReady,
    externalReference,
    ...(effectiveIncludeNext && { nextStageExternalReference }),
    learnerSignals,
  };
}
