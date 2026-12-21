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
  tier?: TrackATier;
  metrics?: MetricsMap;
  next_id?: string | null;
  next_ids?: string[];
  tags?: string[];
  domain?: string;
}

export interface MappingRules {
  schema_meta: SchemaMeta;
  series_aliases?: Record<string, string[]>;
  track_a_anchors: TrackAAnchor[];
  track_b_anchors: TrackBAnchor[];
  cross_track_primary_map?: Record<string, string[]>;
  cross_track_edges?: CrossTrackEdgeInput[];
  edge_config?: Partial<EdgeConfig> & { weights?: Partial<EdgeWeights> };
  terminal_transitions?: TerminalTransition[];
}

export interface DualTrackBundle extends MappingRules {
  resources: ResourceUnit[];
}

export interface AlignFilter {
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

export interface TrackBPeerItem {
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

export interface CrossTrackAlignedItem {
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

export interface AlignmentResult {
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

export interface ExportedGraph {
  meta: SchemaMeta & {
    node_count: number;
    edge_count: number;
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

export class DualTrackKG {
  readonly schemaMeta: SchemaMeta;
  readonly rules: MappingRules;
  readonly resourcesList: ResourceUnit[];
  readonly resources = new Map<string, ResourceUnit>();
  readonly cfg: EdgeConfig;

  readonly trackAById = new Map<string, TrackAAnchor>();
  readonly trackAByKey = new Map<string, TrackAAnchor>();
  readonly trackAByOrder = new Map<number, TrackAAnchor>();
  readonly trackBById = new Map<string, TrackBAnchor>();
  readonly trackBByOrder = new Map<number, TrackBAnchor>();

  readonly trackAToResources = new Map<string, string[]>();
  readonly resourceToTrackA = new Map<string, string[]>();
  readonly trackBToResources = new Map<string, Array<{ id: string; score: number; metric?: string }>>();
  readonly resourceToTrackB = new Map<string, MountedTrackBAnchor[]>();
  readonly crossTrackEdges: CrossTrackEdge[] = [];
  readonly nextLevelMap = new Map<string, string[]>();
  readonly terminalMap = new Map<string, TerminalTransition[]>();
  readonly aliasToSeries = new Map<string, string>();
  readonly seriesLevelIndex = new Map<string, string>();
  readonly seriesResources = new Map<string, ResourceUnit[]>();

  private readonly metricPriority: string[];

  static fromFiles(rulesPath: string, resourcesPath: string): DualTrackKG {
    const rules = JSON.parse(readFileSync(rulesPath, "utf-8")) as MappingRules;
    const resources = JSON.parse(readFileSync(resourcesPath, "utf-8")) as ResourceUnit[];
    return new DualTrackKG({ ...rules, resources });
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
      const list = this.seriesResources.get(r.series) ?? [];
      list.push(r);
      this.seriesResources.set(r.series, list);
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
    this.buildCrossTrackEdges();
    this.buildSeriesChains();
    this.buildTerminalTransitions();
  }

  private resolveTrackAAnchorId(ref: string): string | undefined {
    return this.trackAByKey.get(ref)?.id;
  }

  private getMetricOrder(metrics: MetricsMap): string[] {
    const keys = Object.keys(metrics);
    const prioritized = this.metricPriority.filter((k) => keys.includes(k));
    const remaining = keys.filter((k) => !prioritized.includes(k));
    return [...prioritized, ...remaining];
  }

  private pickSharedMetric(a: MetricsMap | undefined, b: MetricsMap | undefined): string | undefined {
    if (!a || !b) return undefined;
    for (const key of this.getMetricOrder(a)) {
      if (b[key] !== undefined) return key;
    }
    return undefined;
  }

  // ------------------------------------------------------------------
  // 0. Data integrity validation (allows sparse anchors & single-book series)
  // ------------------------------------------------------------------
  validateData(): string[] {
    const errors: string[] = [];
    const seenIds = new Set<string>();

    for (const r of this.resourcesList) {
      if (!r.id) {
        errors.push("存在缺失 id 的资源记录");
      } else if (seenIds.has(r.id)) {
        errors.push(`重复的资源 id: ${r.id}`);
      } else {
        seenIds.add(r.id);
      }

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
      if (!this.resources.has(t.from)) {
        errors.push(`terminal_transitions 起点 ID 不存在: ${t.from}`);
      }
      if (!this.resources.has(t.to)) {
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
    const threshold = this.cfg.track_b_mount_overlap_threshold;

    for (const r of this.resourcesList) {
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
        const explicitAnchors = resourceAnchorRefs(r).filter((id) => this.trackBById.has(id));
        if (explicitAnchors.length > 0) {
          const mounted = explicitAnchors.map<MountedTrackBAnchor>((anchor_id) => ({ anchor_id, score: 1.0 }));
          this.recordTrackBMounts(r.id, mounted);
          continue;
        }

        if (!r.metrics) continue;
        const metricKey = this.getMetricOrder(r.metrics).find((key) =>
          this.rules.track_b_anchors.some((anchor) => anchor.metrics?.[key] !== undefined),
        );
        if (!metricKey) continue;

        const resInterval = r.metrics[metricKey];
        const resSpan = Math.max(1.0, resInterval[1] - resInterval[0]);
        const candidates: MountedTrackBAnchor[] = [];

        for (const anchor of this.rules.track_b_anchors) {
          const bandInterval = anchor.metrics?.[metricKey];
          if (!bandInterval) continue;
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
        this.recordTrackBMounts(r.id, mounted);
      }
    }
  }

  private recordTrackBMounts(resId: string, mounted: MountedTrackBAnchor[]): void {
    this.resourceToTrackB.set(resId, mounted);
    for (const m of mounted) {
      const list = this.trackBToResources.get(m.anchor_id) ?? [];
      list.push({ id: resId, score: m.score, metric: m.metric });
      this.trackBToResources.set(m.anchor_id, list);
    }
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

    const nextIds = this.nextLevelMap.get(resId) ?? [];
    const nextInSeries: NextResourceRef[] = nextIds
      .map((nid) => this.resources.get(nid))
      .filter((n): n is ResourceUnit => n !== undefined)
      .map((n) => ({ id: n.id, title: resourceTitle(n), levels: resourceLevels(n) }));

    if (res.track === "A") {
      return {
        source: res,
        mounted_anchors: this.resourceToTrackA.get(resId) ?? [],
        next_in_series: nextInSeries,
        terminal_transitions: this.terminalMap.get(resId) ?? [],
        same_track_peers: this.queryTrackAPeers(res, filter),
        cross_track_aligned: this.queryAToB(res, filter),
      };
    }

    return {
      source: res,
      mounted_anchors: this.resourceToTrackB.get(resId) ?? [],
      next_in_series: nextInSeries,
      terminal_transitions: this.terminalMap.get(resId) ?? [],
      same_track_peers: this.queryTrackBPeers(res, filter),
      cross_track_aligned: this.queryBToA(res, filter),
    };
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
            id: pid,
            series: p.series,
            title: resourceTitle(p),
            levels: resourceLevels(p),
            category: p.category,
            official_level: p.official_level,
            offset,
            weight,
            ...(p.tags ? { tags: p.tags } : {}),
          });
        }
      }
    }

    return [...peers.values()].sort(compareByWeightOffsetTitle);
  }

  private queryAToB(res: ResourceUnit, filter?: AlignFilter): CrossTrackAlignedItem[] {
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

        for (const { id: bid, score: mountScore } of this.trackBToResources.get(edge.track_b_id) ?? []) {
          const bRes = this.resources.get(bid);
          if (!bRes || !this.matchesFilter(bRes, filter)) continue;
          const finalWeight = roundTo(baseWeight * (0.7 + 0.3 * mountScore), 3);
          const existing = aligned.get(bid);
          if (!existing || finalWeight > existing.weight) {
            aligned.set(bid, {
              id: bid,
              series: bRes.series,
              title: resourceTitle(bRes),
              levels: resourceLevels(bRes),
              category: bRes.category,
              via_anchor: edge.track_b_id,
              offset: edge.offset,
              weight: finalWeight,
              ...(bRes.tags ? { tags: bRes.tags } : {}),
            });
          }
        }
      }
    }

    return [...aligned.values()].sort(compareByWeightOffsetTitle);
  }

  private queryTrackBPeers(res: ResourceUnit, filter?: AlignFilter): TrackBPeerItem[] {
    const peers = new Map<string, TrackBPeerItem>();
    const iouThreshold = this.cfg.track_b_peer_iou_threshold;
    const mounted = this.resourceToTrackB.get(res.id) ?? [];
    const mountedBandIds = new Set(mounted.map((m) => m.anchor_id));

    // Same-stage peers via shared metric IoU (or shared mounted anchor fallback when no numeric metric is shared)
    for (const other of this.resourcesList) {
      if (other.track !== "B" || other.series === res.series || !this.matchesFilter(other, filter)) continue;
      const sharedMetric = this.pickSharedMetric(res.metrics, other.metrics);

      if (sharedMetric && res.metrics && other.metrics) {
        const iou = intervalIoU(res.metrics[sharedMetric], other.metrics[sharedMetric]);
        if (iou >= iouThreshold) {
          peers.set(other.id, {
            id: other.id,
            series: other.series,
            title: resourceTitle(other),
            levels: resourceLevels(other),
            category: other.category,
            metrics: other.metrics,
            offset: 0,
            weight: roundTo(0.6 + 0.4 * iou, 3),
            ...(other.tags ? { tags: other.tags } : {}),
          });
        }
      } else {
        const otherMounted = this.resourceToTrackB.get(other.id) ?? [];
        const overlapScores = otherMounted
          .filter((m) => mountedBandIds.has(m.anchor_id))
          .map((m) => m.score);
        if (overlapScores.length > 0) {
          const best = Math.max(...overlapScores);
          peers.set(other.id, {
            id: other.id,
            series: other.series,
            title: resourceTitle(other),
            levels: resourceLevels(other),
            category: other.category,
            ...(other.metrics ? { metrics: other.metrics } : {}),
            offset: 0,
            weight: roundTo(0.7 + 0.3 * best, 3),
            ...(other.tags ? { tags: other.tags } : {}),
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
        for (const { id: oid, score: mountScore } of this.trackBToResources.get(adjAnchor.id) ?? []) {
          const other = this.resources.get(oid);
          if (!other || other.series === res.series || peers.has(oid) || !this.matchesFilter(other, filter)) {
            continue;
          }
          const base = offset > 0 ? this.cfg.weights.adjacent_stage_up : this.cfg.weights.adjacent_stage_down;
          peers.set(oid, {
            id: oid,
            series: other.series,
            title: resourceTitle(other),
            levels: resourceLevels(other),
            category: other.category,
            ...(other.metrics ? { metrics: other.metrics } : {}),
            offset,
            weight: roundTo(base * mountScore, 3),
            ...(other.tags ? { tags: other.tags } : {}),
          });
        }
      }
    }

    return [...peers.values()].sort(compareByWeightOffsetTitle);
  }

  private queryBToA(res: ResourceUnit, filter?: AlignFilter): CrossTrackAlignedItem[] {
    const aligned = new Map<string, CrossTrackAlignedItem>();

    for (const { anchor_id: bandId, score: mountScore } of this.resourceToTrackB.get(res.id) ?? []) {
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
              id: aid,
              series: aRes.series,
              title: resourceTitle(aRes),
              levels: resourceLevels(aRes),
              category: aRes.category,
              via_anchor: edge.track_a_id,
              offset: -edge.offset,
              weight: finalWeight,
              ...(aRes.tags ? { tags: aRes.tags } : {}),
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
      nodes.push({ type: "Resource", ...r });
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
      } else {
        for (const { anchor_id, score } of this.resourceToTrackB.get(r.id) ?? []) {
          edges.push({
            source: r.id,
            target: anchor_id,
            type: "BELONGS_TO",
            weight: score,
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

    for (const t of this.rules.terminal_transitions ?? []) {
      edges.push({
        source: t.from,
        target: t.to,
        type: "TRANSITIONS_TO",
        weight: this.cfg.weights.terminal_transition,
        ...(t.note ? { note: t.note } : {}),
      });
    }

    const graph: ExportedGraph = {
      meta: {
        ...this.schemaMeta,
        node_count: nodes.length,
        edge_count: edges.length,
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
  seriesId: string;
  subjectId: string;
  trackDomain: string;
  trackAStandard: string;
  trackBStandard: string;
  referenceNodeId: string;
  matchedSeries: string;
  matchedLevels: string[];
  track: TrackId;
  mountedAnchors: string[] | MountedTrackBAnchor[];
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
          if (existsSync(resources)) this.registerFiles(path, resources);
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

  registerFiles(rulesPath: string, resourcesPath: string): RegisteredReferenceTrack {
    return this.register(DualTrackKG.fromFiles(rulesPath, resourcesPath), [rulesPath, resourcesPath]);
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

function matchKey(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]+/gu, "");
}

function inferResourceId(kg: DualTrackKG, names: string[], level?: string): string | undefined {
  const aliases = Array.from(kg.aliasToSeries, ([name, series]) => ({ key: matchKey(name), series }))
    .sort((a, b) => b.key.length - a.key.length);
  for (const name of names) {
    for (const { key, series } of aliases) {
      if (!name.startsWith(key)) continue;
      const suffix = name === key ? level : name.slice(key.length);
      if (suffix) {
        const id = kg.lookupLevel(series, suffix);
        if (id) return id;
      } else {
        const items = kg.seriesResources.get(series)!;
        if (items.length === 1) return items[0].id;
      }
    }
    const matches = kg.resourcesList.filter(r => matchKey(resourceTitle(r)) === name ||
      matchKey(r.id) === name || resourceLevels(r).some(l => matchKey(l) === name));
    if (matches.length === 1) return matches[0].id;
  }
}

export function matchSeriesToReferenceTrack(
  series: { seriesId: string; subjectId: string; title: string; familyTitle?: string; levelLabel?: string },
  kg: DualTrackKG,
  { override, filter }: {
    override?: { nodeId?: string; series?: string; level?: string };
    filter?: AlignFilter;
  } = {},
): ReferenceTrackAlignmentRecord | null {
  const meta = kg.schemaMeta;
  if (meta.subject && meta.subject !== series.subjectId) return null;
  const manualLocked = Boolean(override?.nodeId || (override?.series && override.level));
  let id = override?.nodeId;
  if (!id && override?.series && override.level) {
    const official = kg.aliasToSeries.get(override.series.trim().toLowerCase());
    id = official && kg.lookupLevel(official, override.level);
  } else if (!id) {
    const names = [series.familyTitle ?? "", series.title, series.seriesId.replace(/^series:/, "")];
    id = inferResourceId(kg, names.map(matchKey).filter(Boolean), series.levelLabel);
  }
  if (!id || !kg.resources.has(id)) return null;
  const result = kg.alignResource(id, filter);
  const { source } = result;
  return {
    seriesId: series.seriesId, subjectId: series.subjectId, trackDomain: meta.domain,
    trackAStandard: meta.track_a_standard, trackBStandard: meta.track_b_standard,
    referenceNodeId: source.id, matchedSeries: source.series, matchedLevels: resourceLevels(source),
    track: source.track, mountedAnchors: result.mounted_anchors, nextInSeries: result.next_in_series,
    terminalTransitions: result.terminal_transitions, sameTrackPeers: result.same_track_peers,
    crossTrackAligned: result.cross_track_aligned,
    ...(manualLocked && { manualLocked }),
  };
}
