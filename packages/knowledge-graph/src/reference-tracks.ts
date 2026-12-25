import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type MetricInterval = readonly [number, number];
export type MetricsMap = Record<string, MetricInterval>;
export type TrackId = "A" | "B";
export type TrackATier = "base" | "plus" | "full";
export type CrossTrackSlot = "single" | "low" | "high" | "adjacent";

export interface SchemaMeta {
  version?: string;
  domain: string;
  subject?: string;
  track_a_standard: string;
  track_b_standard: string;
  metric_priority?: string[];
  metric_aliases?: Record<string, string>;
}

export interface TrackAAnchor {
  id: string;
  order: number;
  label: string;
  code?: string;
  standard?: string;
  exams?: string[];
}

export interface TrackBAnchor {
  id: string;
  order: number;
  label?: string;
  legacy_id?: string;
  metrics?: MetricsMap;
  basis?: string;
}

export interface CrossTrackEdgeInput {
  from: string;
  to: string;
  type?: string;
  offset: number;
  weight: number;
  slot?: CrossTrackSlot;
}

export interface CrossTrackEdge {
  track_a_id: string;
  track_b_id: string;
  type: string;
  offset: number;
  slot: CrossTrackSlot;
  weight: number;
}

export interface EdgeWeights {
  next_level: number;
  same_stage_same_tier: number;
  same_stage_diff_tier: number;
  adjacent_stage_up: number;
  adjacent_stage_down: number;
  cross_track_primary: number;
  cross_track_primary_tier_secondary: number;
  cross_track_adjacent: number;
  terminal_transition: number;
  child_of?: number;
}

export interface EdgeConfig {
  allow_adjacent_offset: number;
  track_b_mount_overlap_threshold: number;
  track_b_peer_iou_threshold: number;
  weights: EdgeWeights;
}

export interface TerminalTransition {
  from: string;
  to: string;
  note?: string;
}

export interface ResourceUnit {
  id: string;
  series: string;
  title?: string;
  levels?: string[];
  track: TrackId;
  category: string;
  seq?: number;
  anchor_id?: string;
  anchor_ids?: string[];
  official_level?: string;
  metric_source?: string;
  official_band?: string;
  tier?: TrackATier;
  metrics?: MetricsMap;
  next_id?: string | null;
  next_ids?: string[];
  tags?: string[];
  domain?: string;
}

export interface WorkBrief {
  work_id: string;
  title: string;
  aliases?: string[];
  media_type: string;
  genre?: string[];
}

export type WorkUnit = WorkBrief & { tags?: string[]; domain?: string } & (
  | { parent_id: string; umbrella_series?: string }
  | { parent_id: null; metrics?: MetricsMap; anchor_id?: string; anchor_ids?: string[]; metric_source?: string }
);

export type InputModality = "reading" | "audio_only" | "audiovisual";

export interface ModalityConfig {
  metric_shifts: Record<string, Partial<Record<InputModality, number>>>;
  category_to_modality: Record<string, InputModality>;
}

export interface MappingRules {
  modality_config?: ModalityConfig;
  schema_meta: SchemaMeta;
  series_aliases?: Record<string, string[]>;
  track_a_anchors: TrackAAnchor[];
  track_b_anchors: TrackBAnchor[];
  cross_track_primary_map?: Record<string, string[]>;
  cross_track_edges?: CrossTrackEdgeInput[];
  edge_config?: Partial<Omit<EdgeConfig, "weights">> & { weights?: Partial<EdgeWeights> };
  terminal_transitions?: TerminalTransition[];
}

export interface DualTrackBundle extends MappingRules {
  resources: ResourceUnit[];
  works?: WorkUnit[];
}

export interface AlignFilter {
  applyModalityShift?: boolean;
  modalityShiftOverride?: Partial<Record<InputModality, number>>;
  domains?: readonly string[];
  tags?: readonly string[];
  categories?: readonly string[];
}

export interface MountedTrackBAnchor {
  anchor_id: string;
  score: number;
  metric?: string;
}

export interface NextResourceRef {
  id: string;
  title: string;
  levels: string[];
}

export interface TrackAPeerItem {
  entity_type?: "Resource" | "Work";
  metric_source?: string;
  id: string;
  series: string;
  title: string;
  levels: string[];
  category: string;
  official_level?: string;
  offset: number;
  weight: number;
  tags?: string[];
}

interface ModalityMetrics {
  modality?: InputModality;
  modality_shift?: number;
  aligned_metrics?: MetricsMap;
}

interface ModalityAlignment extends ModalityMetrics {
  aligned_anchors?: MountedTrackBAnchor[];
}

interface TrackBIndex {
  alignedMetrics?: Map<string, ModalityMetrics>;
  alignedTrackB: Map<string, MountedTrackBAnchor[]>;
  trackBToAligned: Map<string, Array<{ id: string; score: number; metric?: string }>>;
}

export interface TrackBPeerItem extends ModalityMetrics {
  entity_type?: "Resource" | "Work";
  metric_source?: string;
  id: string;
  series: string;
  title: string;
  levels: string[];
  category: string;
  metrics?: MetricsMap;
  offset: number;
  weight: number;
  tags?: string[];
}

export interface CrossTrackAlignedItem extends ModalityMetrics {
  metrics?: MetricsMap;
  entity_type?: "Resource" | "Work";
  metric_source?: string;
  id: string;
  series: string;
  title: string;
  levels: string[];
  category: string;
  via_anchor: string;
  offset: number;
  weight: number;
  tags?: string[];
}

export interface AlignmentResult extends ModalityAlignment {
  query_type: "resource";
  children_works?: WorkBrief[];
  source: ResourceUnit;
  mounted_anchors: string[] | MountedTrackBAnchor[];
  next_in_series: NextResourceRef[];
  terminal_transitions: TerminalTransition[];
  same_track_peers: TrackAPeerItem[] | TrackBPeerItem[];
  cross_track_aligned: CrossTrackAlignedItem[];
  query_matched?: {
    input_series: string;
    official_series: string;
    input_level?: string;
    matched_node_id: string;
    node_levels: string[];
  };
}

export interface WorkAlignmentResult extends ModalityAlignment {
  query_type: "child_work" | "standalone_work";
  work: WorkUnit;
  inherited_parent?: ResourceUnit;
  effective_metrics?: MetricsMap;
  effective_metric_source?: string;
  mounted_anchors: MountedTrackBAnchor[];
  next_in_series: NextResourceRef[];
  sibling_works: WorkBrief[];
  next_level_works: WorkBrief[];
  terminal_transitions: TerminalTransition[];
  same_track_peers: TrackBPeerItem[];
  cross_track_aligned: CrossTrackAlignedItem[];
}

export interface SeriesOverviewResult {
  query_type: "series_overview";
  official_series: string;
  nodes: Array<NextResourceRef & { track: TrackId; children_count: number }>;
}

export type QueryResult = AlignmentResult | WorkAlignmentResult | SeriesOverviewResult;

export interface ExportedGraph {
  meta: SchemaMeta & {
    node_count: number;
    edge_count: number;
    counts_by_node_type: Record<string, number>;
    counts_by_edge_type: Record<string, number>;
  };
  nodes: Array<Record<string, unknown>>;
  edges: Array<Record<string, unknown>>;
}

const DEFAULT_WEIGHTS: EdgeWeights = {
  next_level: 1.0,
  same_stage_same_tier: 1.0,
  same_stage_diff_tier: 0.85,
  adjacent_stage_up: 0.6,
  adjacent_stage_down: 0.45,
  cross_track_primary: 1.0,
  cross_track_primary_tier_secondary: 0.85,
  cross_track_adjacent: 0.5,
  terminal_transition: 0.9,
  child_of: 1,
};

const DEFAULT_EDGE_CONFIG: EdgeConfig = {
  allow_adjacent_offset: 1,
  track_b_mount_overlap_threshold: 0.25,
  track_b_peer_iou_threshold: 0.2,
  weights: DEFAULT_WEIGHTS,
};

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function intervalOverlap(a: MetricInterval, b: MetricInterval): number {
  return Math.max(0, Math.min(a[1], b[1]) - Math.max(a[0], b[0]));
}

export function intervalIoU(a: MetricInterval, b: MetricInterval): number {
  const ov = intervalOverlap(a, b);
  if (ov <= 0) return 0;
  const union = Math.max(a[1], b[1]) - Math.min(a[0], b[0]);
  return union > 0 ? roundTo(ov / union, 4) : 0;
}

function isValidInterval(value: unknown): value is MetricInterval {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === "number" &&
    typeof value[1] === "number" &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1]) &&
    value[0] <= value[1]
  );
}

function resourceTitle(res: ResourceUnit): string {
  return res.title ?? res.id;
}

function resourceLevels(res: ResourceUnit): string[] {
  return res.levels ?? [];
}

function resourceAnchorRefs(res: ResourceUnit): string[] {
  if (res.anchor_ids && res.anchor_ids.length > 0) return res.anchor_ids;
  if (res.anchor_id) return [res.anchor_id];
  return [];
}

function resourceNextRefs(res: ResourceUnit): string[] | undefined {
  if (res.next_ids !== undefined) return res.next_ids;
  if (res.next_id === null) return [];
  if (res.next_id !== undefined) return [res.next_id];
  return undefined;
}

function compareByWeightOffsetTitle(
  a: { weight: number; offset: number; title: string },
  b: { weight: number; offset: number; title: string },
): number {
  if (b.weight !== a.weight) return b.weight - a.weight;
  if (a.offset !== b.offset) return a.offset - b.offset;
  return a.title < b.title ? -1 : a.title > b.title ? 1 : 0;
}

function shiftInterval(interval: MetricInterval, shift: number): MetricInterval {
  if (shift === 0) return interval;
  const [lo, hi] = interval;
  const nextLo = Math.max(0, lo - shift);
  return [nextLo, Math.max(nextLo + 1, hi - shift)];
}

export class DualTrackKG {
  readonly schemaMeta: SchemaMeta;
  readonly rules: MappingRules;
  readonly resourcesList: ResourceUnit[];
  readonly resources = new Map<string, ResourceUnit>();
  readonly worksList: WorkUnit[];
  readonly works = new Map<string, WorkUnit>();
  readonly parentToChildren = new Map<string, WorkBrief[]>();
  private readonly entities = new Map<string, ResourceUnit>();
  private readonly workIndex = new Map<string, string>();
  readonly cfg: EdgeConfig;

  readonly trackAById = new Map<string, TrackAAnchor>();
  readonly trackAByKey = new Map<string, TrackAAnchor>();
  readonly trackAByOrder = new Map<number, TrackAAnchor>();
  readonly trackBById = new Map<string, TrackBAnchor>();
  readonly trackBByOrder = new Map<number, TrackBAnchor>();

  readonly trackAToResources = new Map<string, string[]>();
  readonly resourceToTrackA = new Map<string, string[]>();
  readonly trackBToResources: TrackBIndex["trackBToAligned"] = new Map();
  readonly resourceToTrackB = new Map<string, MountedTrackBAnchor[]>();
  private readonly objectiveIndex: TrackBIndex = {
    alignedTrackB: this.resourceToTrackB, trackBToAligned: this.trackBToResources,
  };
  private readonly defaultAlignedIndex: TrackBIndex;
  readonly crossTrackEdges: CrossTrackEdge[] = [];
  readonly nextLevelMap = new Map<string, string[]>();
  readonly terminalMap = new Map<string, TerminalTransition[]>();
  readonly aliasToSeries = new Map<string, string>();
  readonly seriesLevelIndex = new Map<string, string>();
  readonly seriesResources = new Map<string, ResourceUnit[]>();

  private readonly metricPriority: string[];

  static fromFiles(rulesPath: string, resourcesPath: string, worksPath?: string): DualTrackKG {
    const rules = JSON.parse(readFileSync(rulesPath, "utf-8")) as MappingRules;
    const resources = JSON.parse(readFileSync(resourcesPath, "utf-8")) as ResourceUnit[];
    const works = worksPath ? JSON.parse(readFileSync(worksPath, "utf-8")) as WorkUnit[] : undefined;
    return new DualTrackKG({ ...rules, resources, works });
  }

  static fromBundleFile(bundlePath: string): DualTrackKG {
    const bundle = JSON.parse(readFileSync(bundlePath, "utf-8")) as DualTrackBundle;
    return new DualTrackKG(bundle);
  }

  constructor(bundle: DualTrackBundle) {
    this.schemaMeta = bundle.schema_meta;
    this.rules = bundle;
    this.resourcesList = bundle.resources;
    this.cfg = {
      ...DEFAULT_EDGE_CONFIG,
      ...bundle.edge_config,
      weights: {
        ...DEFAULT_WEIGHTS,
        ...bundle.edge_config?.weights,
      },
    };
    this.metricPriority = bundle.schema_meta.metric_priority ?? [];

    for (const r of this.resourcesList) {
      this.resources.set(r.id, r);
      this.entities.set(r.id, r);
      const list = this.seriesResources.get(r.series) ?? [];
      list.push(r);
      this.seriesResources.set(r.series, list);
    }

    this.worksList = bundle.works ?? [];
    for (const work of this.worksList) {
      const { work_id, title, aliases, media_type, genre, parent_id } = work;
      this.works.set(work_id, work);
      for (const name of [work_id, title, ...(aliases ?? [])]) this.workIndex.set(matchKey(name), work_id);
      if (parent_id === null) {
        this.entities.set(work_id, { ...work, id: work_id, track: "B", series: title, category: media_type });
      } else {
        const children = this.parentToChildren.get(parent_id) ?? [];
        children.push({ work_id, title, aliases, media_type, genre });
        this.parentToChildren.set(parent_id, children);
      }
    }

    for (const anchor of bundle.track_a_anchors) {
      this.trackAById.set(anchor.id, anchor);
      this.trackAByKey.set(anchor.id, anchor);
      if (anchor.code) this.trackAByKey.set(anchor.code, anchor);
      this.trackAByKey.set(anchor.label, anchor);
      this.trackAByOrder.set(anchor.order, anchor);
    }

    for (const anchor of bundle.track_b_anchors) {
      this.trackBById.set(anchor.id, anchor);
      this.trackBByOrder.set(anchor.order, anchor);
    }

    this.buildLookupIndex();
    this.mountResources();
    this.defaultAlignedIndex = bundle.modality_config ? this.buildAlignedIndex() : this.objectiveIndex;
    this.buildCrossTrackEdges();
    this.buildSeriesChains();
    this.buildTerminalTransitions();
  }

  private resolveTrackAAnchorId(ref: string): string | undefined {
    return this.trackAByKey.get(ref)?.id;
  }

  private getMetricOrder(metrics: MetricsMap): string[] {
    const keys = Object.keys(metrics).filter(key => metrics[key] != null);
    const prioritized = this.metricPriority.filter((k) => keys.includes(k));
    const remaining = keys.filter((k) => !prioritized.includes(k));
    return [...prioritized, ...remaining];
  }

  private canonicalMetricScale(key: string): string {
    return this.schemaMeta.metric_aliases?.[key] ?? key;
  }

  private metricKey(metrics: MetricsMap | undefined, key: string): string | undefined {
    if (!metrics) return undefined;
    if (!this.schemaMeta.metric_aliases) return metrics[key] == null ? undefined : key;
    const scale = this.canonicalMetricScale(key);
    return this.getMetricOrder(metrics).find(k => this.canonicalMetricScale(k) === scale);
  }

  private resolveModality(category: string) {
    return this.rules.modality_config?.category_to_modality[category];
  }

  private getMetricShift(key: string, modality?: InputModality, filter?: AlignFilter): number {
    if (!modality || filter?.applyModalityShift === false) return 0;
    const shifts = this.rules.modality_config!.metric_shifts[this.canonicalMetricScale(key)];
    return shifts ? filter?.modalityShiftOverride?.[modality] ?? shifts[modality] ?? 0 : 0;
  }

  private primaryMetric(metrics: MetricsMap) {
    return this.getMetricOrder(metrics).find(key =>
      this.rules.track_b_anchors.some(anchor => this.metricKey(anchor.metrics, key) !== undefined),
    );
  }

  private computeAlignedMetrics(metrics: MetricsMap | undefined, modality?: InputModality, filter?: AlignFilter): ModalityMetrics {
    if (!modality) return {};
    if (!metrics) return { modality, modality_shift: 0 };
    const primary = this.primaryMetric(metrics);
    const aligned_metrics = Object.fromEntries(Object.entries(metrics).map(([key, interval]) =>
      [key, shiftInterval(interval, this.getMetricShift(key, modality, filter))],
    ));
    return { modality, modality_shift: primary ? this.getMetricShift(primary, modality, filter) : 0, aligned_metrics };
  }

  private sharedIoU(a?: MetricsMap, b?: MetricsMap): number | undefined {
    if (!a || !b) return undefined;
    for (const key of this.getMetricOrder(a)) {
      const other = this.metricKey(b, key);
      if (other) return intervalIoU(a[key], b[other]);
    }
    return undefined;
  }

  // ------------------------------------------------------------------
  // 0. Data integrity validation (allows sparse anchors & single-book series)
  // ------------------------------------------------------------------
  validateData(): string[] {
    const errors: string[] = [];
    const seenIds = new Set<string>();
    const config = this.rules.modality_config;
    if (config) {
      const checkModality = (id: string, category: string) => {
        if (!["reading", "audio_only", "audiovisual"].includes(config.category_to_modality[category])) {
          errors.push(`${id} 的 category_to_modality 映射缺失或非法: ${category}`);
        }
      };
      for (const r of this.entities.values()) if (r.track === "B") checkModality(r.id, r.category);
      for (const w of this.worksList) if (w.parent_id !== null) checkModality(w.work_id, w.media_type);
      for (const [scale, shifts] of Object.entries(config.metric_shifts)) {
        for (const [key, shift] of Object.entries(shifts)) {
          if (!Number.isFinite(shift)) errors.push(`metric_shifts.${scale}.${key} 必须为有限数字`);
        }
      }
    }

    for (const id of [
      ...this.rules.track_a_anchors.map(a => a.id), ...this.rules.track_b_anchors.map(a => a.id),
      ...this.resourcesList.map(r => r.id), ...this.worksList.map(w => w.work_id),
    ]) {
      if (!id) errors.push("存在缺失 id 的节点");
      else if (seenIds.has(id)) errors.push(`重复的节点 id: ${id}`);
      seenIds.add(id);
    }
    for (const work of this.worksList) {
      if (work.parent_id !== null && this.resources.get(work.parent_id)?.track !== "B") {
        errors.push(`作品 ${work.work_id} 的 parent_id 必须指向轨道 B 资源: ${work.parent_id}`);
      }
    }

    for (const r of this.entities.values()) {
      if (r.track === "A") {
        const refs = resourceAnchorRefs(r);
        if (refs.length === 0) {
          errors.push(`轨道 A 资源 ${r.id} 缺少 anchor_id / anchor_ids`);
        }
        for (const ref of refs) {
          if (!this.resolveTrackAAnchorId(ref)) {
            errors.push(`资源 ${r.id} 引用了未知轨道 A 锚点: ${ref}`);
          }
        }
      } else if (r.track === "B") {
        const explicitAnchors = resourceAnchorRefs(r);
        for (const ref of explicitAnchors) {
          if (!this.trackBById.has(ref)) {
            errors.push(`资源 ${r.id} 引用了未知轨道 B 锚点: ${ref}`);
          }
        }
        const metricEntries = Object.entries(r.metrics ?? {});
        for (const [metricName, interval] of metricEntries) {
          if (!isValidInterval(interval)) {
            errors.push(`资源 ${r.id} 的指标 ${metricName} 区间非法: ${JSON.stringify(interval)}`);
          }
        }
        if (explicitAnchors.length === 0 && metricEntries.length === 0) {
          errors.push(`轨道 B 资源 ${r.id} 至少需要提供 anchor_id/anchor_ids 或 metrics 之一`);
        }
      } else {
        errors.push(`资源 ${r.id} 的 track 必须为 'A' 或 'B'，实际为: ${String(r.track)}`);
      }

      const nextRefs = resourceNextRefs(r);
      if (nextRefs) {
        for (const nextId of nextRefs) {
          if (!this.resources.has(nextId)) {
            errors.push(`资源 ${r.id} 的 next_id 指向不存在的资源: ${nextId}`);
          }
        }
      }
    }

    for (const anchor of this.rules.track_b_anchors) {
      for (const [metricName, interval] of Object.entries(anchor.metrics ?? {})) {
        if (!isValidInterval(interval)) {
          errors.push(`轨道 B 锚点 ${anchor.id} 的指标 ${metricName} 区间非法: ${JSON.stringify(interval)}`);
        }
      }
    }

    for (const [trackARef, bands] of Object.entries(this.rules.cross_track_primary_map ?? {})) {
      if (!this.resolveTrackAAnchorId(trackARef)) {
        errors.push(`cross_track_primary_map 包含未知轨道 A 锚点: ${trackARef}`);
      }
      for (const bandId of bands) {
        if (!this.trackBById.has(bandId)) {
          errors.push(`cross_track_primary_map 引用了未知轨道 B 锚点: ${bandId}`);
        }
      }
    }

    for (const edge of this.rules.cross_track_edges ?? []) {
      if (!this.resolveTrackAAnchorId(edge.from)) {
        errors.push(`cross_track_edges 起点轨道 A 锚点不存在: ${edge.from}`);
      }
      if (!this.trackBById.has(edge.to)) {
        errors.push(`cross_track_edges 终点轨道 B 锚点不存在: ${edge.to}`);
      }
    }

    for (const t of this.rules.terminal_transitions ?? []) {
      if (!this.resources.has(t.from) && !this.works.has(t.from)) {
        errors.push(`terminal_transitions 起点 ID 不存在: ${t.from}`);
      }
      if (!this.resources.has(t.to) && !this.works.has(t.to)) {
        errors.push(`terminal_transitions 终点 ID 不存在: ${t.to}`);
      }
    }

    return errors;
  }

  // ------------------------------------------------------------------
  // 1. Series + level lookup index
  // ------------------------------------------------------------------
  static normalizeLevel(text: string): string {
    let normalized = text.trim().toLowerCase();
    normalized = normalized.replace(/^(levels?|stages?|grades?|books?)\s*[-:]?\s*/, "");
    normalized = normalized.replace(/^l(?=\s*[-:]?\s*\d)/, "").replace(/^[\s-:]+/, "");
    return normalized;
  }

  private static indexKey(series: string, level: string): string {
    return `${series}\0${level}`;
  }

  private buildLookupIndex(): void {
    for (const [official, aliases] of Object.entries(this.rules.series_aliases ?? {})) {
      this.aliasToSeries.set(official.toLowerCase(), official);
      for (const alias of aliases) {
        this.aliasToSeries.set(alias.toLowerCase(), official);
      }
    }

    for (const r of this.resourcesList) {
      if (!this.aliasToSeries.has(r.series.toLowerCase())) {
        this.aliasToSeries.set(r.series.toLowerCase(), r.series);
      }
      const levels = resourceLevels(r);
      const keys = levels.length > 0 ? levels : [resourceTitle(r), r.id];
      for (const lv of keys) {
        const raw = lv.trim().toLowerCase();
        const norm = DualTrackKG.normalizeLevel(lv);
        this.seriesLevelIndex.set(DualTrackKG.indexKey(r.series, raw), r.id);
        this.seriesLevelIndex.set(DualTrackKG.indexKey(r.series, norm), r.id);
        this.seriesLevelIndex.set(DualTrackKG.indexKey(r.series, matchKey(norm)), r.id);
      }
    }
  }

  findResourceId(seriesQuery: string, levelQuery?: string): string {
    const officialSeries = this.aliasToSeries.get(seriesQuery.trim().toLowerCase());
    if (!officialSeries) {
      throw new Error(`Unknown series: '${seriesQuery}'`);
    }

    if (levelQuery === undefined || levelQuery.trim() === "") {
      const items = this.seriesResources.get(officialSeries) ?? [];
      if (items.length === 1) return items[0].id;
      throw new Error(`Level is required for multi-unit series '${officialSeries}'`);
    }

    const resId = this.lookupLevel(officialSeries, levelQuery);
    if (!resId) {
      throw new Error(`Level '${levelQuery}' not found in series '${officialSeries}'`);
    }
    return resId;
  }

  lookupLevel(officialSeries: string, level: string): string | undefined {
    return this.seriesLevelIndex.get(DualTrackKG.indexKey(officialSeries, level.trim().toLowerCase())) ??
      this.seriesLevelIndex.get(DualTrackKG.indexKey(officialSeries, DualTrackKG.normalizeLevel(level)));
  }

  // ------------------------------------------------------------------
  // 2. Dynamic mounting onto Track A / Track B anchors
  // ------------------------------------------------------------------
  private mountResources(): void {
    for (const r of this.entities.values()) {
      if (r.track === "A") {
        const resolvedIds: string[] = [];
        for (const ref of resourceAnchorRefs(r)) {
          const anchorId = this.resolveTrackAAnchorId(ref);
          if (!anchorId) continue;
          resolvedIds.push(anchorId);
          const list = this.trackAToResources.get(anchorId) ?? [];
          list.push(r.id);
          this.trackAToResources.set(anchorId, list);
        }
        this.resourceToTrackA.set(r.id, resolvedIds);
      } else {
        const mounted = this.mountTrackBMetrics(r, r.metrics);
        this.recordTrackBMounts(this.objectiveIndex, r.id, mounted);
      }
    }
  }

  private mountTrackBMetrics(res: ResourceUnit, metrics?: MetricsMap): MountedTrackBAnchor[] | undefined {
    const explicit = resourceAnchorRefs(res).filter(id => this.trackBById.has(id));
    if (explicit.length) return explicit.map(anchor_id => ({ anchor_id, score: 1 }));
    if (!metrics) return;
    const metricKey = this.primaryMetric(metrics);
    if (!metricKey) return;

    const threshold = this.cfg.track_b_mount_overlap_threshold;
    const resInterval = metrics[metricKey];
    const resSpan = Math.max(1.0, resInterval[1] - resInterval[0]);
    const candidates: MountedTrackBAnchor[] = [];

    for (const anchor of this.rules.track_b_anchors) {
      const key = this.metricKey(anchor.metrics, metricKey);
      if (!key) continue;
      const bandInterval = anchor.metrics![key];
      const ov = intervalOverlap(resInterval, bandInterval);
      const bandSpan = Math.max(1.0, bandInterval[1] - bandInterval[0]);
      const score = Math.max(ov / resSpan, ov / bandSpan);
      if (score > 0) {
        candidates.push({ anchor_id: anchor.id, score: roundTo(score, 3), metric: metricKey });
      }
    }

    let mounted = candidates.filter((c) => c.score >= threshold);
    if (mounted.length === 0 && candidates.length > 0) {
      mounted = [candidates.reduce((best, cur) => (cur.score > best.score ? cur : best))];
    }
    return mounted;
  }

  private recordTrackBMounts(index: TrackBIndex, resId: string, mounted?: MountedTrackBAnchor[]): void {
    if (!mounted) return;
    index.alignedTrackB.set(resId, mounted);
    for (const m of mounted) {
      const list = index.trackBToAligned.get(m.anchor_id) ?? [];
      list.push({ id: resId, score: m.score, metric: m.metric });
      index.trackBToAligned.set(m.anchor_id, list);
    }
  }

  private buildAlignedIndex(filter?: AlignFilter): TrackBIndex {
    const alignedMetrics = new Map<string, ModalityMetrics>();
    const index: TrackBIndex = { alignedMetrics, alignedTrackB: new Map(), trackBToAligned: new Map() };
    for (const res of this.entities.values()) {
      if (res.track !== "B") continue;
      const aligned = this.computeAlignedMetrics(res.metrics, this.resolveModality(res.category), filter);
      alignedMetrics.set(res.id, aligned);
      this.recordTrackBMounts(index, res.id, this.mountTrackBMetrics(res, aligned.aligned_metrics));
    }
    return index;
  }

  private trackBIndex(filter?: AlignFilter): TrackBIndex {
    if (!this.rules.modality_config || filter?.applyModalityShift === false) return this.objectiveIndex;
    return filter?.modalityShiftOverride ? this.buildAlignedIndex(filter) : this.defaultAlignedIndex;
  }

  // ------------------------------------------------------------------
  // 3. Cross-track edges (explicit or derived with offset 0 & ±N)
  // ------------------------------------------------------------------
  private buildCrossTrackEdges(): void {
    if (this.rules.cross_track_edges && this.rules.cross_track_edges.length > 0) {
      const primaryCounts = new Map<string, number>();
      for (const e of this.rules.cross_track_edges) {
        if (e.offset === 0) {
          const aId = this.resolveTrackAAnchorId(e.from);
          if (aId) primaryCounts.set(aId, (primaryCounts.get(aId) ?? 0) + 1);
        }
      }
      const primarySeen = new Map<string, number>();

      for (const e of this.rules.cross_track_edges) {
        const trackAId = this.resolveTrackAAnchorId(e.from);
        if (!trackAId || !this.trackBById.has(e.to)) continue;
        let slot: CrossTrackSlot = e.slot ?? (e.offset === 0 ? "single" : "adjacent");
        if (!e.slot && e.offset === 0 && (primaryCounts.get(trackAId) ?? 0) > 1) {
          const idx = primarySeen.get(trackAId) ?? 0;
          primarySeen.set(trackAId, idx + 1);
          slot = idx === 0 ? "low" : "high";
        }
        this.crossTrackEdges.push({
          track_a_id: trackAId,
          track_b_id: e.to,
          type: e.type ?? "MAPS_TO_READING",
          offset: e.offset,
          slot,
          weight: e.weight,
        });
      }
      return;
    }

    const trackBOrders = [...this.trackBByOrder.keys()];
    if (trackBOrders.length === 0) return;
    const minTrackBOrder = Math.min(...trackBOrders);
    const maxTrackBOrder = Math.max(...trackBOrders);
    const allowOff = this.cfg.allow_adjacent_offset;

    for (const [trackARef, primaryBands] of Object.entries(this.rules.cross_track_primary_map ?? {})) {
      const trackAId = this.resolveTrackAAnchorId(trackARef);
      if (!trackAId || primaryBands.length === 0) continue;

      const orders = primaryBands
        .map((id) => this.trackBById.get(id)?.order)
        .filter((o): o is number => o !== undefined)
        .sort((a, b) => a - b);
      if (orders.length === 0) continue;

      const minO = orders[0];
      const maxO = orders[orders.length - 1];

      orders.forEach((bOrder, idx) => {
        const band = this.trackBByOrder.get(bOrder);
        if (!band) return;
        const slot: CrossTrackSlot = orders.length === 1 ? "single" : idx === 0 ? "low" : "high";
        this.crossTrackEdges.push({
          track_a_id: trackAId,
          track_b_id: band.id,
          type: "MAPS_TO_READING",
          offset: 0,
          slot,
          weight: this.cfg.weights.cross_track_primary,
        });
      });

      for (let step = 1; step <= allowOff; step++) {
        const lowBand = minO - step >= minTrackBOrder ? this.trackBByOrder.get(minO - step) : undefined;
        if (lowBand) {
          this.crossTrackEdges.push({
            track_a_id: trackAId,
            track_b_id: lowBand.id,
            type: "MAPS_TO_READING",
            offset: -step,
            slot: "adjacent",
            weight: this.cfg.weights.cross_track_adjacent,
          });
        }
        const highBand = maxO + step <= maxTrackBOrder ? this.trackBByOrder.get(maxO + step) : undefined;
        if (highBand) {
          this.crossTrackEdges.push({
            track_a_id: trackAId,
            track_b_id: highBand.id,
            type: "MAPS_TO_READING",
            offset: step,
            slot: "adjacent",
            weight: this.cfg.weights.cross_track_adjacent,
          });
        }
      }
    }
  }

  // ------------------------------------------------------------------
  // 4. Series NEXT_LEVEL chains (supports explicit next_id, seq, & single-book)
  // ------------------------------------------------------------------
  private buildSeriesChains(): void {
    for (const items of this.seriesResources.values()) {
      const explicitSet = new Set<string>();
      for (const item of items) {
        const refs = resourceNextRefs(item);
        if (refs !== undefined) {
          explicitSet.add(item.id);
          if (refs.length > 0) {
            this.nextLevelMap.set(item.id, [...refs]);
          }
        }
      }

      const ordered = items
        .filter((item) => item.seq !== undefined)
        .sort((a, b) => (a.seq as number) - (b.seq as number));
      for (let i = 0; i < ordered.length - 1; i++) {
        const cur = ordered[i];
        if (explicitSet.has(cur.id)) continue;
        const nextList = this.nextLevelMap.get(cur.id) ?? [];
        nextList.push(ordered[i + 1].id);
        this.nextLevelMap.set(cur.id, nextList);
      }
    }
  }

  private buildTerminalTransitions(): void {
    for (const t of this.rules.terminal_transitions ?? []) {
      const list = this.terminalMap.get(t.from) ?? [];
      list.push(t);
      this.terminalMap.set(t.from, list);
    }
  }

  // ------------------------------------------------------------------
  // 5. Core dynamic alignment queries
  // ------------------------------------------------------------------
  private matchesFilter(res: ResourceUnit, filter?: AlignFilter): boolean {
    if (!filter) return true;
    if (filter.domains && filter.domains.length > 0) {
      const domain = res.domain ?? this.schemaMeta.domain;
      if (!filter.domains.includes(domain)) return false;
    }
    if (filter.categories && filter.categories.length > 0) {
      if (!filter.categories.includes(res.category)) return false;
    }
    if (filter.tags && filter.tags.length > 0) {
      const resTags = res.tags ?? [];
      if (!filter.tags.some((t) => resTags.includes(t))) return false;
    }
    return true;
  }

  alignResource(resId: string, filter?: AlignFilter): AlignmentResult {
    const res = this.resources.get(resId);
    if (!res) {
      throw new Error(`Resource not found: '${resId}'`);
    }

    if (res.track === "A") {
      return {
        query_type: "resource",
        source: res,
        mounted_anchors: this.resourceToTrackA.get(resId) ?? [],
        next_in_series: this.nextResources(resId),
        terminal_transitions: this.terminalMap.get(resId) ?? [],
        same_track_peers: this.queryTrackAPeers(res, filter),
        cross_track_aligned: this.queryAToB(res, filter),
      };
    }

    return {
      query_type: "resource",
      source: res,
      children_works: this.parentToChildren.get(resId) ?? [],
      ...this.alignTrackB(res, filter),
    };
  }

  private nextResources(id: string): NextResourceRef[] {
    return (this.nextLevelMap.get(id) ?? []).map(nextId => {
      const next = this.resources.get(nextId)!;
      return { id: nextId, title: resourceTitle(next), levels: resourceLevels(next) };
    });
  }

  private alignedInfo(res: ResourceUnit, index: TrackBIndex): ModalityMetrics {
    if (index.alignedMetrics) return index.alignedMetrics.get(res.id)!;
    const modality = this.resolveModality(res.category);
    return modality ? { modality, modality_shift: 0, ...(res.metrics && { aligned_metrics: res.metrics }) } : {};
  }

  private alignTrackB(res: ResourceUnit, filter?: AlignFilter, category = res.category) {
    const resId = res.id;
    const index = this.trackBIndex(filter);
    const modality = this.resolveModality(category);
    const sameModality = modality === this.resolveModality(res.category);
    const aligned = sameModality ? this.alignedInfo(res, index) : this.computeAlignedMetrics(res.metrics, modality, filter);
    const mounted = sameModality || index === this.objectiveIndex
      ? index.alignedTrackB.get(resId) ?? []
      : this.mountTrackBMetrics(res, aligned.aligned_metrics) ?? [];
    return {
      ...(modality && { ...aligned, aligned_anchors: mounted }),
      next_in_series: this.nextResources(resId),
      mounted_anchors: this.resourceToTrackB.get(resId) ?? [],
      terminal_transitions: this.terminalMap.get(resId) ?? [],
      same_track_peers: this.queryTrackBPeers(res, aligned.aligned_metrics ?? res.metrics, mounted, index, filter),
      cross_track_aligned: this.queryBToA(mounted, filter),
    };
  }

  alignWork(workId: string, filter?: AlignFilter): WorkAlignmentResult {
    const work = this.works.get(workId);
    if (!work) throw new Error(`Work not found: '${workId}'`);
    const res = this.entities.get(work.parent_id ?? workId)!;
    const alignment = this.alignTrackB(res, filter, work.media_type);
    return {
      ...alignment,
      query_type: work.parent_id === null ? "standalone_work" : "child_work",
      work,
      ...(work.parent_id !== null && { inherited_parent: res }),
      effective_metrics: res.metrics,
      effective_metric_source: res.metric_source,
      sibling_works: (this.parentToChildren.get(res.id) ?? []).filter(w => w.work_id !== workId),
      next_level_works: alignment.next_in_series.flatMap(({ id }) => this.parentToChildren.get(id) ?? []),
      terminal_transitions: work.parent_id === null ? alignment.terminal_transitions :
        [...alignment.terminal_transitions, ...(this.terminalMap.get(workId) ?? [])],
    };
  }

  findWorkId(name: string): string | undefined {
    return this.works.has(name) ? name : this.workIndex.get(matchKey(name));
  }

  query(keyword: string, level?: string, filter?: AlignFilter): QueryResult {
    if (level?.trim()) return this.alignByLevel(keyword, level, filter);
    const key = keyword.trim();
    if (this.resources.has(key)) return this.alignResource(key, filter);
    const workId = this.findWorkId(key);
    if (workId) return this.alignWork(workId, filter);
    const series = this.aliasToSeries.get(key.toLowerCase());
    if (!series) throw new Error(`Unknown work, resource or series: '${keyword}'`);
    const nodes = [...this.seriesResources.get(series)!]
      .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
      .map(r => ({
        id: r.id, title: resourceTitle(r), levels: resourceLevels(r), track: r.track,
        children_count: this.parentToChildren.get(r.id)?.length ?? 0,
      }));
    return { query_type: "series_overview", official_series: series, nodes };
  }

  alignByLevel(seriesQuery: string, levelQuery?: string, filter?: AlignFilter): AlignmentResult {
    const resId = this.findResourceId(seriesQuery, levelQuery);
    const result = this.alignResource(resId, filter);
    const matched = this.resources.get(resId)!;
    result.query_matched = {
      input_series: seriesQuery,
      official_series: matched.series,
      ...(levelQuery !== undefined ? { input_level: levelQuery } : {}),
      matched_node_id: resId,
      node_levels: resourceLevels(matched),
    };
    return result;
  }

  private peerInfo(res: ResourceUnit) {
    const entity_type: "Work" | "Resource" = this.works.has(res.id) ? "Work" : "Resource";
    return {
      id: res.id, entity_type, series: res.series, title: resourceTitle(res),
      levels: resourceLevels(res), category: res.category,
      ...(res.metric_source && { metric_source: res.metric_source }),
      ...(res.tags && { tags: res.tags }),
    };
  }

  private queryTrackAPeers(res: ResourceUnit, filter?: AlignFilter): TrackAPeerItem[] {
    const mountedIds = this.resourceToTrackA.get(res.id) ?? [];
    if (mountedIds.length === 0) return [];

    const orders = mountedIds
      .map((id) => this.trackAById.get(id)?.order)
      .filter((o): o is number => o !== undefined);
    if (orders.length === 0) return [];

    const allOrders = [...this.trackAByOrder.keys()];
    const minStageOrder = Math.min(...allOrders);
    const maxStageOrder = Math.max(...allOrders);
    const minO = Math.min(...orders);
    const maxO = Math.max(...orders);

    const targets: Array<{ order: number; offset: number }> = orders.map((order) => ({ order, offset: 0 }));
    if (minO - 1 >= minStageOrder) targets.push({ order: minO - 1, offset: -1 });
    if (maxO + 1 <= maxStageOrder) targets.push({ order: maxO + 1, offset: 1 });

    const resTier = res.tier ?? "full";
    const peers = new Map<string, TrackAPeerItem>();

    for (const { order, offset } of targets) {
      const anchor = this.trackAByOrder.get(order);
      if (!anchor) continue;
      for (const pid of this.trackAToResources.get(anchor.id) ?? []) {
        const p = this.resources.get(pid);
        if (!p || p.series === res.series || !this.matchesFilter(p, filter)) continue;

        const pTier = p.tier ?? "full";
        let weight: number;
        if (offset === 0) {
          const sameTier = resTier === pTier || resTier === "full" || pTier === "full";
          weight = sameTier ? this.cfg.weights.same_stage_same_tier : this.cfg.weights.same_stage_diff_tier;
        } else {
          weight = offset > 0 ? this.cfg.weights.adjacent_stage_up : this.cfg.weights.adjacent_stage_down;
        }

        const existing = peers.get(pid);
        if (!existing || weight > existing.weight) {
          peers.set(pid, {
            ...this.peerInfo(p),
            official_level: p.official_level,
            offset,
            weight,
          });
        }
      }
    }

    return [...peers.values()].sort(compareByWeightOffsetTitle);
  }

  private queryAToB(res: ResourceUnit, filter?: AlignFilter): CrossTrackAlignedItem[] {
    const index = this.trackBIndex(filter);
    const mountedIds = this.resourceToTrackA.get(res.id) ?? [];
    const resTier = res.tier ?? "full";
    const aligned = new Map<string, CrossTrackAlignedItem>();

    for (const anchorId of mountedIds) {
      for (const edge of this.crossTrackEdges) {
        if (edge.track_a_id !== anchorId) continue;

        let baseWeight = edge.weight;
        if (edge.offset === 0 && edge.slot !== "single") {
          if ((resTier === "base" && edge.slot === "high") || (resTier === "plus" && edge.slot === "low")) {
            baseWeight = this.cfg.weights.cross_track_primary_tier_secondary;
          }
        }

        for (const { id: bid, score: mountScore } of index.trackBToAligned.get(edge.track_b_id) ?? []) {
          const bRes = this.entities.get(bid)!;
          if (!this.matchesFilter(bRes, filter)) continue;
          const finalWeight = roundTo(baseWeight * (0.7 + 0.3 * mountScore), 3);
          const existing = aligned.get(bid);
          if (!existing || finalWeight > existing.weight) {
            aligned.set(bid, {
              ...this.peerInfo(bRes),
              ...(bRes.metrics && { metrics: bRes.metrics }),
              ...this.alignedInfo(bRes, index),
              via_anchor: edge.track_b_id,
              offset: edge.offset,
              weight: finalWeight,
            });
          }
        }
      }
    }

    return [...aligned.values()].sort(compareByWeightOffsetTitle);
  }

  private queryTrackBPeers(res: ResourceUnit, metrics: MetricsMap | undefined, mounted: MountedTrackBAnchor[],
    index: TrackBIndex, filter?: AlignFilter): TrackBPeerItem[] {
    const peers = new Map<string, TrackBPeerItem>();
    const iouThreshold = this.cfg.track_b_peer_iou_threshold;
    const mountedBandIds = new Set(mounted.map((m) => m.anchor_id));

    // Same-stage peers via shared metric IoU (or shared mounted anchor fallback when no numeric metric is shared)
    for (const other of this.entities.values()) {
      if (other.track !== "B" || other.series === res.series || !this.matchesFilter(other, filter)) continue;
      const aligned = this.alignedInfo(other, index);
      const iou = this.sharedIoU(metrics, aligned.aligned_metrics ?? other.metrics);
      if (iou !== undefined) {
        if (iou >= iouThreshold) {
          peers.set(other.id, {
            ...this.peerInfo(other),
            ...aligned,
            metrics: other.metrics,
            offset: 0,
            weight: roundTo(0.6 + 0.4 * iou, 3),
          });
        }
      } else {
        const otherMounted = index.alignedTrackB.get(other.id) ?? [];
        const overlapScores = otherMounted
          .filter((m) => mountedBandIds.has(m.anchor_id))
          .map((m) => m.score);
        if (overlapScores.length > 0) {
          const best = Math.max(...overlapScores);
          peers.set(other.id, {
            ...this.peerInfo(other),
            ...aligned,
            ...(other.metrics ? { metrics: other.metrics } : {}),
            offset: 0,
            weight: roundTo(0.7 + 0.3 * best, 3),
          });
        }
      }
    }

    // Adjacent-stage peers via mounted Track B anchors
    const orders = mounted
      .map((m) => this.trackBById.get(m.anchor_id)?.order)
      .filter((o): o is number => o !== undefined);
    if (orders.length > 0) {
      const allOrders = [...this.trackBByOrder.keys()];
      const minB = Math.min(...allOrders);
      const maxB = Math.max(...allOrders);
      const minO = Math.min(...orders);
      const maxO = Math.max(...orders);

      for (const [adjOrder, offset] of [
        [minO - 1, -1],
        [maxO + 1, 1],
      ] as const) {
        if (adjOrder < minB || adjOrder > maxB) continue;
        const adjAnchor = this.trackBByOrder.get(adjOrder);
        if (!adjAnchor) continue;
        for (const { id: oid, score: mountScore } of index.trackBToAligned.get(adjAnchor.id) ?? []) {
          const other = this.entities.get(oid)!;
          if (other.series === res.series || peers.has(oid) || !this.matchesFilter(other, filter)) {
            continue;
          }
          const base = offset > 0 ? this.cfg.weights.adjacent_stage_up : this.cfg.weights.adjacent_stage_down;
          peers.set(oid, {
            ...this.peerInfo(other),
            ...this.alignedInfo(other, index),
            ...(other.metrics ? { metrics: other.metrics } : {}),
            offset,
            weight: roundTo(base * mountScore, 3),
          });
        }
      }
    }

    return [...peers.values()].sort(compareByWeightOffsetTitle);
  }

  private queryBToA(mounted: MountedTrackBAnchor[], filter?: AlignFilter): CrossTrackAlignedItem[] {
    const aligned = new Map<string, CrossTrackAlignedItem>();

    for (const { anchor_id: bandId, score: mountScore } of mounted) {
      for (const edge of this.crossTrackEdges) {
        if (edge.track_b_id !== bandId) continue;

        for (const aid of this.trackAToResources.get(edge.track_a_id) ?? []) {
          const aRes = this.resources.get(aid);
          if (!aRes || !this.matchesFilter(aRes, filter)) continue;

          const aTier = aRes.tier ?? "full";
          let baseWeight = edge.weight;
          if (edge.offset === 0 && edge.slot !== "single") {
            if ((aTier === "base" && edge.slot === "high") || (aTier === "plus" && edge.slot === "low")) {
              baseWeight = this.cfg.weights.cross_track_primary_tier_secondary;
            }
          }

          const finalWeight = roundTo(baseWeight * (0.7 + 0.3 * mountScore), 3);
          const existing = aligned.get(aid);
          if (!existing || finalWeight > existing.weight) {
            aligned.set(aid, {
              ...this.peerInfo(aRes),
              via_anchor: edge.track_a_id,
              offset: -edge.offset || 0,
              weight: finalWeight,
            });
          }
        }
      }
    }

    return [...aligned.values()].sort(compareByWeightOffsetTitle);
  }

  // ------------------------------------------------------------------
  // 6. Export standard knowledge graph JSON (nodes + edges)
  // ------------------------------------------------------------------
  exportGraph(outputPath?: string): ExportedGraph {
    const nodes: Array<Record<string, unknown>> = [];
    const edges: Array<Record<string, unknown>> = [];

    const sortedTrackA = [...this.rules.track_a_anchors].sort((a, b) => a.order - b.order);
    for (const anchor of sortedTrackA) {
      nodes.push({
        type: "TrackA_Anchor",
        standard: anchor.standard ?? this.schemaMeta.track_a_standard,
        ...anchor,
      });
    }
    for (let i = 0; i < sortedTrackA.length - 1; i++) {
      edges.push({
        source: sortedTrackA[i].id,
        target: sortedTrackA[i + 1].id,
        type: "NEXT_STAGE",
        weight: 1.0,
      });
    }

    const sortedTrackB = [...this.rules.track_b_anchors].sort((a, b) => a.order - b.order);
    for (const anchor of sortedTrackB) {
      nodes.push({
        type: "TrackB_Anchor",
        standard: this.schemaMeta.track_b_standard,
        ...anchor,
      });
    }
    for (let i = 0; i < sortedTrackB.length - 1; i++) {
      edges.push({
        source: sortedTrackB[i].id,
        target: sortedTrackB[i + 1].id,
        type: "NEXT_STAGE",
        weight: 1.0,
      });
    }

    for (const e of this.crossTrackEdges) {
      edges.push({
        source: e.track_a_id,
        target: e.track_b_id,
        type: e.type,
        offset: e.offset,
        slot: e.slot,
        weight: e.weight,
      });
    }

    for (const r of this.resourcesList) {
      const modality = r.track === "B" && this.resolveModality(r.category);
      nodes.push({ type: "Resource", ...r, ...(modality && { modality }) });
      if (r.track === "A") {
        for (const anchorId of this.resourceToTrackA.get(r.id) ?? []) {
          edges.push({
            source: r.id,
            target: anchorId,
            type: "BELONGS_TO",
            tier: r.tier ?? "full",
            weight: 1.0,
          });
        }
      }

      for (const nid of this.nextLevelMap.get(r.id) ?? []) {
        edges.push({
          source: r.id,
          target: nid,
          type: "NEXT_LEVEL",
          weight: this.cfg.weights.next_level,
        });
      }
    }

    for (const work of this.worksList) {
      const modality = this.resolveModality(work.media_type);
      nodes.push({ type: "Work", id: work.work_id, ...work, ...(modality && { modality }) });
      if (work.parent_id !== null) {
        edges.push({ source: work.work_id, target: work.parent_id, type: "CHILD_OF", weight: this.cfg.weights.child_of });
      }
    }
    for (const [source, mounts] of this.resourceToTrackB) {
      for (const { anchor_id, score } of mounts) {
        edges.push({ source, target: anchor_id, type: "BELONGS_TO", weight: score });
      }
    }

    for (const t of this.rules.terminal_transitions ?? []) {
      edges.push({
        source: t.from,
        target: t.to,
        type: "TRANSITIONS_TO",
        weight: this.cfg.weights.terminal_transition,
        ...(t.note ? { note: t.note } : {}),
      });
    }

    function countTypes(items: Array<Record<string, unknown>>) {
      const counts: Record<string, number> = {};
      for (const { type } of items) counts[String(type)] = (counts[String(type)] ?? 0) + 1;
      return counts;
    }

    const graph: ExportedGraph = {
      meta: {
        ...this.schemaMeta,
        node_count: nodes.length,
        edge_count: edges.length,
        counts_by_node_type: countTypes(nodes),
        counts_by_edge_type: countTypes(edges),
      },
      nodes,
      edges,
    };

    if (outputPath) {
      writeFileSync(outputPath, JSON.stringify(graph, null, 2) + "\n", "utf-8");
    }
    return graph;
  }
}

export interface ReferenceTrackAlignmentRecord {
  entityType?: "Resource" | "Work";
  parentNodeId?: string;
  metricSource?: string;
  childrenWorks?: WorkBrief[];
  siblingWorks?: WorkBrief[];
  nextLevelWorks?: WorkBrief[];
  matchSource?: "manual" | "rule" | "llm";
  confidence?: "high" | "medium" | "low";
  matchReason?: string;
  seriesId: string;
  subjectId: string;
  trackDomain: string;
  trackAStandard: string;
  trackBStandard: string;
  referenceNodeId: string;
  matchedSeries: string;
  matchedLevels: string[];
  matchedSpecificLevel?: string;
  bandPosition?: "low" | "mid" | "high";
  track: TrackId;
  mountedAnchors: string[] | MountedTrackBAnchor[];
  modality?: InputModality;
  modalityShift?: number;
  alignedMetrics?: MetricsMap;
  alignedAnchors?: MountedTrackBAnchor[];
  nextInSeries: NextResourceRef[];
  terminalTransitions: TerminalTransition[];
  sameTrackPeers: TrackAPeerItem[] | TrackBPeerItem[];
  crossTrackAligned: CrossTrackAlignedItem[];
  manualLocked?: boolean;
}

export interface RegisteredReferenceTrack {
  domain: string;
  subjectId: string;
  kg: DualTrackKG;
  sourceFiles: string[];
}

export class ReferenceTrackRegistry {
  private readonly domains = new Map<string, RegisteredReferenceTrack>();
  private readonly subjects = new Map<string, Set<string>>();

  discover(dirs: string[] = []): this {
    const builtIn = fileURLToPath(new URL("../reference-tracks/", import.meta.url));
    for (const root of [builtIn, ...dirs]) {
      const files = readdirSync(resolve(root), { recursive: true, withFileTypes: true });
      for (const file of files) {
        if (!file.isFile()) continue;
        const path = join(file.parentPath, file.name);
        if (file.name === "mapping_rules.json") {
          const resources = join(file.parentPath, "resources.json");
          const works = join(file.parentPath, "works_catalog.json");
          if (existsSync(resources)) this.registerFiles(path, resources, existsSync(works) ? works : undefined);
        } else if (file.name === "bundle.json" || file.name.endsWith(".bundle.json")) {
          this.register(DualTrackKG.fromBundleFile(path), [path]);
        }
      }
    }
    return this;
  }

  registerBundle(bundle: DualTrackBundle, sourceFiles: string[] = []): RegisteredReferenceTrack {
    return this.register(new DualTrackKG(bundle), sourceFiles);
  }

  registerFiles(rulesPath: string, resourcesPath: string, worksPath?: string): RegisteredReferenceTrack {
    const files = [rulesPath, resourcesPath];
    if (worksPath) files.push(worksPath);
    return this.register(DualTrackKG.fromFiles(rulesPath, resourcesPath, worksPath), files);
  }

  private register(kg: DualTrackKG, sourceFiles: string[]): RegisteredReferenceTrack {
    const { domain, subject: subjectId } = kg.schemaMeta;
    if (!subjectId) throw new Error(`Missing schema_meta.subject for ${domain}`);
    const previous = this.domains.get(domain);
    if (previous) this.subjects.get(previous.subjectId)!.delete(domain);
    const track = { domain, subjectId, kg, sourceFiles };
    this.domains.set(domain, track);
    const domains = this.subjects.get(subjectId) ?? new Set<string>();
    domains.add(domain);
    this.subjects.set(subjectId, domains);
    return track;
  }

  getByDomain(domain: string): RegisteredReferenceTrack | undefined {
    return this.domains.get(domain);
  }

  listBySubject(subjectId: string): RegisteredReferenceTrack[] {
    return Array.from(this.subjects.get(subjectId) ?? [], domain => this.domains.get(domain)!);
  }

  listDomains(): string[] {
    return [...this.domains.keys()].sort();
  }
}

function workGroup(kg: DualTrackKG, work: WorkUnit) {
  return work.parent_id === null ? `Work: ${work.media_type}` : kg.resources.get(work.parent_id)!.series;
}

export function summarizeReferenceSeriesCatalog(kg: DualTrackKG) {
  const catalog = new Map(Array.from(kg.seriesResources, ([series, items]) => [series, {
    series, aliases: kg.rules.series_aliases?.[series] ?? [], track: items[0].track,
    categories: [...new Set(items.map(item => item.category))],
    sampleLevels: items.flatMap(resourceLevels).slice(0, 6),
  }] as const));
  for (const work of kg.worksList) {
    if (work.parent_id !== null) continue;
    const series = workGroup(kg, work);
    if (!catalog.has(series)) {
      catalog.set(series, { series, aliases: [], track: "B", categories: [work.media_type], sampleLevels: [] });
    }
    const item = catalog.get(series)!;
    if (item.sampleLevels.length < 6) item.sampleLevels.push(work.title);
  }
  return [...catalog.values()];
}

export function listReferenceTrackNodes(kg: DualTrackKG, seriesFilter?: readonly string[]) {
  const anchors = (id: string) => (kg.resourceToTrackB.get(id) ?? []).map(a => a.anchor_id);
  const resources = kg.resourcesList.filter(r => !seriesFilter || seriesFilter.includes(r.series)).map(r => ({
    entityType: "Resource" as const, aliases: kg.rules.series_aliases?.[r.series] ?? [], parentId: null,
    id: r.id, series: r.series, title: resourceTitle(r), levels: resourceLevels(r), track: r.track, category: r.category,
    anchors: r.track === "A" ? kg.resourceToTrackA.get(r.id)! : anchors(r.id),
  }));
  const works = kg.worksList.filter(w => !seriesFilter || seriesFilter.includes(workGroup(kg, w))).map(w => ({
    entityType: "Work" as const, aliases: w.aliases ?? [], parentId: w.parent_id,
    id: w.work_id, series: workGroup(kg, w), title: w.title, levels: w.parent_id ? resourceLevels(kg.resources.get(w.parent_id)!) : [],
    track: "B" as const, category: w.media_type, anchors: anchors(w.parent_id ?? w.work_id),
  }));
  return [...resources, ...works];
}

function matchKey(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]+/gu, "");
}

function videoCategory(category: string) {
  return /(^|_)(video|animation|tv_series|documentary)(_|$)/i.test(category);
}

function inferResourceMatch(
  kg: DualTrackKG, names: string[], level?: string, video = false,
): { id: string; level?: string } | undefined {
  const eligible = (r: ResourceUnit) => !video || videoCategory(r.category);
  const aliases = Array.from(kg.aliasToSeries, ([name, series]) => ({ key: matchKey(name), series }))
    .sort((a, b) => b.key.length - a.key.length);
  for (const name of names) {
    for (const { key, series } of aliases) {
      if (!name.startsWith(key)) continue;
      const suffix = name === key ? level : name.slice(key.length);
      if (suffix) {
        const id = kg.lookupLevel(series, suffix);
        if (id && eligible(kg.resources.get(id)!)) return { id, level: suffix };
      } else {
        const items = kg.seriesResources.get(series)!;
        if (items.length === 1 && eligible(items[0])) return { id: items[0].id };
      }
    }
    const matches = kg.resourcesList.filter(r => eligible(r) && (matchKey(resourceTitle(r)) === name ||
      matchKey(r.id) === name || resourceLevels(r).some(l => (video || /[\s\p{P}]/u.test(l)) && matchKey(l) === name)));
    if (matches.length === 1) {
      const matchedLevel = resourceLevels(matches[0]).find(l => (video || /[\s\p{P}]/u.test(l)) && matchKey(l) === name);
      return { id: matches[0].id, level: matchedLevel ?? level };
    }
  }
}

function resolveCanonicalLevel(levels: readonly string[], candidate: string): string | undefined {
  const raw = candidate.trim().toLowerCase();
  if (!raw) return undefined;
  const norm = DualTrackKG.normalizeLevel(candidate);
  const key = matchKey(norm);
  return levels.find(lv => {
    const lvRaw = lv.trim().toLowerCase();
    const lvNorm = DualTrackKG.normalizeLevel(lv);
    return lvRaw === raw || lvNorm === norm || matchKey(lvNorm) === key;
  });
}

function resolveSpecificLevel(
  levels: readonly string[],
  candidates: readonly (string | undefined)[],
): Pick<ReferenceTrackAlignmentRecord, "matchedSpecificLevel" | "bandPosition"> {
  if (levels.length === 0) return {};
  let matched: string | undefined;
  for (const candidate of candidates) {
    if (!candidate) continue;
    matched = resolveCanonicalLevel(levels, candidate);
    if (matched) break;
  }
  if (!matched && levels.length === 1) matched = levels[0];
  if (!matched) return {};
  if (levels.length < 2) return { matchedSpecificLevel: matched };
  const idx = levels.indexOf(matched);
  const bandPosition = idx === 0 ? "low" : idx === levels.length - 1 ? "high" : "mid";
  return { matchedSpecificLevel: matched, bandPosition };
}

export function matchSeriesToReferenceTrack(
  series: { seriesId: string; subjectId: string; title: string; genre?: string; familyTitle?: string; levelLabel?: string },
  kg: DualTrackKG,
  { override, filter }: {
    override?: { nodeId?: string; series?: string; level?: string; source?: ReferenceTrackAlignmentRecord["matchSource"] };
    filter?: AlignFilter;
  } = {},
): ReferenceTrackAlignmentRecord | null {
  const meta = kg.schemaMeta;
  if (meta.subject && meta.subject !== series.subjectId) return null;
  const explicit = override?.nodeId || (override?.series && override.level);
  const matchSource = explicit ? override?.source ?? "manual" : "rule";
  const video = series.genre === "authentic_video";
  let id = override?.nodeId;
  let inferredLevel: string | undefined;
  if (!id && override?.series && override.level) {
    const official = kg.aliasToSeries.get(override.series.trim().toLowerCase());
    id = official && kg.lookupLevel(official, override.level);
  } else if (!id) {
    const slug = series.seriesId.replace(/^series:/, "");
    const names = [series.title, series.familyTitle ?? "", slug];
    const stripped = names.map(name => name.replace(/(?:[\s·._-]*(?:[(（][^()（）]*[)）]|(?:season|series|s)\s*\d+))+$/i, ""));
    const keys = [...names, ...stripped].map(matchKey).filter(Boolean);
    for (const key of keys) {
      id = kg.findWorkId(key);
      if (id) break;
    }
    if (!id && slug.includes("_")) {
      const compact = matchKey(stripped[2]);
      const matches = kg.worksList.filter(w =>
        matchKey(w.title.replace(/\band\b/gi, "")) === compact ||
        (/_s\d+$/i.test(slug) && videoCategory(w.media_type) && matchKey(w.title.split(" ")[0]) === compact));
      if (matches.length === 1) id = matches[0].work_id;
    }
    if (!id) {
      const inferred = inferResourceMatch(kg, keys, series.levelLabel, video);
      id = inferred?.id;
      inferredLevel = inferred?.level;
    }
  }
  if (!id) return null;
  const work = kg.works.get(id);
  const resource = kg.resources.get(id);
  const category = work?.media_type ?? resource?.category;
  if (!category || (video && !videoCategory(category))) return null;
  const result = work ? kg.alignWork(id, filter) : kg.alignResource(id, filter);
  const source = result.query_type === "resource" ? result.source : result.inherited_parent;
  const metricSource = result.query_type === "resource" ? result.source.metric_source : result.effective_metric_source;
  const specific = result.query_type === "resource"
    ? resolveSpecificLevel(resourceLevels(result.source), [override?.level, series.levelLabel, inferredLevel])
    : {};
  return {
    seriesId: series.seriesId, subjectId: series.subjectId, trackDomain: meta.domain,
    trackAStandard: meta.track_a_standard, trackBStandard: meta.track_b_standard,
    referenceNodeId: id, matchedSeries: source?.series ?? work!.title, matchedLevels: source?.levels ?? [],
    ...specific,
    ...(metricSource && { metricSource }),
    ...(result.query_type === "resource" ? {
      entityType: "Resource", ...(result.children_works && { childrenWorks: result.children_works }),
    } : {
      entityType: "Work", ...(source && { parentNodeId: source.id }),
      siblingWorks: result.sibling_works, nextLevelWorks: result.next_level_works,
    }),
    nextInSeries: result.next_in_series,
    track: source?.track ?? "B", mountedAnchors: result.mounted_anchors,
    ...(result.modality && {
      modality: result.modality, modalityShift: result.modality_shift,
      ...(result.aligned_metrics && { alignedMetrics: result.aligned_metrics }),
      alignedAnchors: result.aligned_anchors,
    }),
    terminalTransitions: result.terminal_transitions, sameTrackPeers: result.same_track_peers,
    crossTrackAligned: result.cross_track_aligned,
    matchSource, ...(matchSource === "manual" && { manualLocked: true }),
  };
}
