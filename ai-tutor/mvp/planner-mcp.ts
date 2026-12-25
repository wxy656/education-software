import { Type, type Static, type TProperties } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import {
  asRecord, StageFocusSchema, type GraphProtocolClient, type WeeklyDeliveryBundle, type StandingPolicy, type WeeklyOverride,
  type PolicyTranslationProposal, type EffectivePlanningPolicy,
} from '@education-software/contracts';
import {
  buildParentQuickReview, computeUnitCoverageLedger, DEFAULT_PU1_CURRICULUM_PROFILE as profile, DefaultPlanSolver,
  synthesizeEffectivePolicy, translatePolicyRequest, validateWeeklyDelivery,
} from '@education-software/curriculum-planner';
import type { SqliteKnowledgeGraphClient } from '@education-software/knowledge-graph';
import { recordDebugTrace, traceTool } from './companion-control-plane.js';
import { listMaterialPlaylists, playlistOpsSchema, previewPlaylists, type AdvisorKey, type PlaylistDraft } from './advisor-playlists.js';
import { queryCurriculumAlignment, recommendStageMaterials } from './curriculum-catalog-service.js';
import type { AdvisorSession, LearnerStateStore } from '../src/local-data/index.js';
import { handleMcpRequest } from './companion-mcp.js';
import { requestError } from './knowledge-api.js';
import { PLANNER_TOOL_POLICIES } from './mcp-authorizer.js';

export type { PlaylistChangeOp, PlaylistDiffPreview } from './advisor-playlists.js';

const text = Type.String({ pattern: '\\S' });
const optional = Type.Optional(text);
export const externalSchema = Type.Array(Type.Object({ workId: text, atomId: text, note: optional, title: optional }));
type External = Static<typeof externalSchema>;

export interface PlannerDraftRecord extends AdvisorKey, PlaylistDraft {
  draftId: string;
  revision: string;
  curriculumId: string;
  weekLabel: string;
  basePlanId?: string;
  basePlanVersion?: string;
  standingPolicy: StandingPolicy;
  weeklyOverride?: WeeklyOverride;
  approvedProposal?: PolicyTranslationProposal;
  externalCompletions: External;
  preview?: {
    delivery: WeeklyDeliveryBundle;
    validation: Awaited<ReturnType<typeof validateWeeklyDelivery>>;
    effectivePolicy: EffectivePlanningPolicy;
    quickReview: ReturnType<typeof buildParentQuickReview>;
  };
  createdAt: number;
}

export function createPlannerDraftStore() {
  const records = new Map<string, PlannerDraftRecord>();
  return {
    get(id: string, learnerId: string) {
      const draft = records.get(id);
      if (draft?.learnerId !== learnerId) return;
      if (Date.now() - draft.createdAt < 3600000) return draft;
      records.delete(id);
    },
    getBySession(learnerId: string, subjectId: string, sessionId: string) {
      const draft = [...records.values()].findLast(d => d.learnerId === learnerId && d.subjectId === subjectId && d.sessionId === sessionId);
      return draft && this.get(draft.draftId, learnerId);
    },
    save(draft: PlannerDraftRecord) {
      records.delete(draft.draftId);
      records.set(draft.draftId, draft);
      if (records.size > 32) records.delete(records.keys().next().value!);
    },
  };
}

export async function coverageLedger(graph: GraphProtocolClient, evidence: LearnerStateStore, learnerId: string,
  delivery: WeeklyDeliveryBundle | null, requested?: string) {
  let workId = requested ?? delivery?.unitCoverage?.workId;
  if (!workId && delivery) {
    const series = await graph.listSeries();
    workId = delivery.plan.slots.find(slot => series.some(s =>
      s.seriesId === slot.seriesId && s.genre === 'structured_textbook'))?.workId;
  }
  const workDetail = workId && await graph.getWorkDetail(workId);
  if (!workDetail) return null;
  const conceptIds = [...new Set(workDetail.appearances.filter(a => a.pedagogicalRole === 'systematic_teach').map(a => a.conceptId))];
  const bridges = conceptIds.length ? await graph.getCrossSubtypeLemmaLinks({ conceptIds }) : [];
  const ledger = delivery?.unitCoverage;
  return computeUnitCoverageLedger({
    workDetail, bridges, snapshot: await evidence.queryLearnerSnapshot({ learnerId }),
    assessmentItems: delivery?.assessmentSet.items ?? [], offlineTaskCards: delivery?.offlineTaskCards ?? [],
    stageProgressLabel: ledger?.workId === workId ? ledger?.stageProgressLabel : undefined,
    labels: new Map(ledger?.cells.map(cell => [cell.conceptId, cell.displayText])),
  });
}

async function work(graph: GraphProtocolClient, id: string) {
  const detail = await graph.getWorkDetail(id);
  if (!detail) throw requestError('Unknown workId: ' + id);
  return detail;
}

function completion(detail: Awaited<ReturnType<typeof work>>, atomId: string, note?: string) {
  const atom = detail.atoms.find(row => row.atomId === atomId);
  if (!atom) throw requestError('Unknown atomId: ' + atomId);
  return { workId: detail.work.workId, atomId, title: atom.title ?? detail.work.title, note };
}

export async function externalSnapshot(graph: GraphProtocolClient, evidence: LearnerStateStore, learnerId: string, rows: External) {
  const now = new Date().toISOString();
  const details = await Promise.all([...new Set(rows.map(row => row.workId))].map(id => work(graph, id)));
  const exposures = details.map(({ work: { workId, seriesId } }) => ({ learnerId, workId, seriesId, exposedAt: now }));
  const progress = rows.map(({ workId, atomId, note }) => {
    const detail = details.find(d => d.work.workId === workId)!;
    completion(detail, atomId, note);
    return { learnerId, atomId, workId, seriesId: detail.work.seriesId, note, status: 'external_completed' as const, updatedAt: now };
  });
  const snapshot = await evidence.queryLearnerSnapshot({ learnerId });
  snapshot.atomProgress = snapshot.atomProgress.filter(row => !progress.some(p => p.atomId === row.atomId)).concat(progress);
  snapshot.exposedWorks = snapshot.exposedWorks.filter(row => !exposures.some(e => e.workId === row.workId)).concat(exposures);
  const view: LearnerStateStore = Object.create(evidence);
  view.queryLearnerSnapshot = async () => snapshot;
  return { snapshot, progress, exposures, view };
}

const modalityShiftOverrideSchema = Type.Optional(Type.Object({
  reading: Type.Optional(Type.Number()),
  audio_only: Type.Optional(Type.Number()),
  audiovisual: Type.Optional(Type.Number()),
}, { additionalProperties: false }));
const fields = {
  ops: Type.Optional(playlistOpsSchema),
  draftId: optional, weekLabel: optional, workId: optional, skillDimension: optional, status: optional,
  query: optional, ftsQuery: optional, request: optional, patch: Type.Optional(Type.Object({})),
  kind: Type.Optional(Type.Union([Type.Literal('standing'), Type.Literal('weekly_override')])),
  stageFocus: Type.Optional(StageFocusSchema), atomIds: Type.Optional(Type.Array(text)), note: optional,
  keyword: optional, level: optional, subjectId: optional,
  stageGroupId: optional, stageAnchorId: optional, seriesId: optional,
  includeNextStage: Type.Optional(Type.Boolean()),
  applyModalityShift: Type.Optional(Type.Boolean()),
  modalityShiftOverride: modalityShiftOverrideSchema,
};
type Args = Static<ReturnType<typeof Type.Object<typeof fields>>>;
function tool(name: string, description: string, properties: TProperties) {
  return { name, description, inputSchema: Type.Object(properties, { additionalProperties: false }) };
}
const tools = [
  tool('list_material_playlists', '查看资料目录、单层播放列表、游标、偏好和剩余数量', {}),
  tool('draft_playlist_changes', '追加跨资料调整。仅允许传入本地已入库 seriesId（严禁库外参考 ID）。教材按课节计数或用 items 指定 workId 和 atomId，按数量顺序添加或从待学末尾移除，priority 传 null 取消优先。', {
    ops: playlistOpsSchema, draftId: optional,
  }),
  tool('preview_playlist_changes', '校验会话中的全部播放列表调整，展示差异请用户确认', { draftId: optional }),
  tool('get_stage_overview', '查看活跃周计划、系列游标与完成数', {}),
  tool('get_unit_coverage_ledger', '查看教材单元四维覆盖账本', { workId: optional }),
  tool('list_diagnosis_cards', '查看诊断卡与阶段干预', {}),
  tool('query_learner_mastery', '查看掌握度、错因与近期观察', { workId: optional, skillDimension: optional, status: optional }),
  tool('lookup_curriculum_graph', '查看作品与原子、搜索概念或全文', { workId: optional, query: optional, ftsQuery: optional }),
  tool('query_curriculum_alignment', '查询书名、动画、教材系列或级别在参考图谱中的客观坐标、视听高半档偏移坐标、同轨/跨轨推荐，以及本地入库状态和单级覆盖情况', {
    keyword: text, level: optional, subjectId: optional,
    applyModalityShift: fields.applyModalityShift, modalityShiftOverride: fields.modalityShiftOverride,
  }),
  tool('recommend_stage_materials', '按阶段或刚学完的本地 seriesId 聚合三轨选材推荐，严格拆分本地已入库（可排课）与库外参考（仅文字建议），附带近期学情与自动听读差模态校准信号', {
    subjectId: optional, stageGroupId: optional, stageAnchorId: optional, seriesId: optional,
    includeNextStage: fields.includeNextStage, applyModalityShift: fields.applyModalityShift,
    modalityShiftOverride: fields.modalityShiftOverride,
  }),
  tool('draft_policy_proposal', '生成本次会话的待审策略变更', {
    draftId: optional, weekLabel: optional, kind: fields.kind, request: optional, patch: fields.patch,
  }),
  tool('draft_external_progress_proposal', '补录待确认进度，省略 atomIds 表示整部作品', {
    draftId: optional, workId: text, atomIds: fields.atomIds, note: optional,
  }),
  tool('preview_stage_plan', '预览并校验同一草案，交给用户审校', {
    draftId: optional, weekLabel: optional, stageFocus: fields.stageFocus,
  }),
];

type Context = {
  getGraph: () => GraphProtocolClient | undefined;
  getEvidence: () => LearnerStateStore;
  drafts: ReturnType<typeof createPlannerDraftStore>;
};

const mirrors = new WeakMap<LearnerStateStore, Context['drafts']>();

export function managedDraft(evidence: LearnerStateStore, { learnerId, subjectId, sessionId }: AdvisorKey) {
  const row = evidence.getAdvisorSession(learnerId, subjectId, sessionId);
  return row?.draftId ? row as AdvisorSession & PlannerDraftRecord : undefined;
}

export async function applyAdvisorPlaylistProposal(ctx: AdvisorKey & {
  evidence: LearnerStateStore; graph: GraphProtocolClient; expectedBaseVersions?: Record<string, number>;
}) {
  const { evidence, expectedBaseVersions } = ctx;
  const draft = managedDraft(evidence, ctx);
  if (!draft?.playlistOps.length) throw requestError('No playlist proposal');
  for (const [seriesId, version] of Object.entries(draft.basePlaylistVersions)) {
    if (expectedBaseVersions && expectedBaseVersions[seriesId] !== version) {
      throw requestError('Playlist version changed: ' + seriesId, 409);
    }
  }
  const { playlists, preview } = await previewPlaylists(ctx, draft);
  if (preview.issues.some(issue => issue.conflict)) throw requestError('Playlist version changed', 409);
  if (!preview.valid) throw requestError(preview.issues[0].message, 422);
  const updated = evidence.commitAdvisorPlaylists({ ...draft, playlistOps: [], basePlaylistVersions: {} }, playlists);
  mirrors.get(evidence)?.save(managedDraft(evidence, ctx)!);
  return updated;
}

export async function runPlannerTool(context: Context, key: AdvisorKey, name: string, args: Record<string, unknown>, systemPrompt?: string) {
  const tool = tools.find(t => t.name === name);
  if (!tool) throw requestError('Unknown planner tool');
  const trace = recordDebugTrace({ kind: 'advisor', sessionId: key.sessionId, systemPrompt });
  return traceTool(trace, name, args, () => {
    if (!Value.Check(tool.inputSchema, args)) throw requestError('Invalid planner arguments');
    return runTool(context, key, name, args);
  });
}

async function runTool({ getGraph, getEvidence, drafts }: Context, key: AdvisorKey, name: string, args: Args) {
  const { learnerId, subjectId, sessionId } = key;
  const evidence = getEvidence();
  const active = await evidence.getActiveWeeklyDelivery(learnerId);
  const plan = active?.plan;
  const basePlanVersion = plan?.publishedAt ?? plan?.generatedAt;
  if (name === 'get_stage_overview') {
    const { seriesCursors, atomProgress } = await evidence.queryLearnerSnapshot({ learnerId });
    return { planId: plan?.planId, weekLabel: plan?.weekLabel, status: plan?.status, basePlanVersion,
      slotCount: plan?.slots.length ?? 0, itemCount: active?.assessmentSet.items.length ?? 0, unitCoverage: active?.unitCoverage,
      seriesCursors, completedAtomCount: atomProgress.filter(p => ['completed', 'external_completed'].includes(p.status)).length };
  }
  if (name === 'list_diagnosis_cards') return {
    diagnosisCards: await evidence.listParentDiagnosisCards(learnerId), interventions: await evidence.listStageInterventions(learnerId),
  };
  const graph = getGraph();
  if (!graph) throw requestError('知识图谱未加载');
  const ctx = { graph, evidence, ...key };
  if (name === 'list_material_playlists') return listMaterialPlaylists(ctx);
  if (name === 'query_curriculum_alignment') {
    return queryCurriculumAlignment({
      graph: graph as SqliteKnowledgeGraphClient,
      state: evidence,
      learnerId,
      subjectId: args.subjectId ?? subjectId,
      keyword: args.keyword!,
      level: args.level,
      applyModalityShift: args.applyModalityShift,
      modalityShiftOverride: args.modalityShiftOverride,
    });
  }
  if (name === 'recommend_stage_materials') {
    return recommendStageMaterials({
      graph: graph as SqliteKnowledgeGraphClient,
      state: evidence,
      learnerId,
      subjectId: args.subjectId ?? subjectId,
      stageGroupId: args.stageGroupId ?? args.stageAnchorId,
      seriesId: args.seriesId,
      includeNextStage: args.includeNextStage,
      applyModalityShift: args.applyModalityShift,
      modalityShiftOverride: args.modalityShiftOverride,
    });
  }
  const { workId, query, ftsQuery, skillDimension, status } = args;
  if (name === 'get_unit_coverage_ledger') return coverageLedger(graph, evidence, learnerId, active, workId);
  if (name === 'lookup_curriculum_graph') return {
    workDetail: workId && await work(graph, workId),
    concepts: query && await graph.searchConcepts({ text: query }),
    hits: ftsQuery && await graph.searchAtomText({ text: ftsQuery, workIds: workId ? [workId] : undefined }),
  };
  if (name === 'query_learner_mastery') {
    const conceptIds = workId ? [...new Set((await work(graph, workId)).appearances.map(a => a.conceptId))] : undefined;
    const snapshot = await evidence.queryLearnerSnapshot({ learnerId, conceptIds, skillDimensions: skillDimension ? [skillDimension] : undefined });
    const mastery = snapshot.mastery.filter(m => !status || m.status === status);
    const matches = (id: string) => (!conceptIds || conceptIds.includes(id))
      && (!(status || skillDimension) || mastery.some(m => m.conceptId === id));
    return { mastery, misconceptions: snapshot.misconceptions.filter(m => matches(m.conceptId)),
      observations: evidence.listObservations(learnerId, { skillDimension }).filter(o => matches(o.unitKey)).slice(0, 20) };
  }

  const current = managedDraft(evidence, key);
  let draft: PlannerDraftRecord | undefined = current;
  if (args.draftId && args.draftId !== current?.draftId) {
    draft = drafts.get(args.draftId, learnerId);
    if (draft?.subjectId !== subjectId || draft.sessionId !== sessionId) draft = undefined;
    if (draft && current) throw requestError('Advisor draft changed', 409);
  }
  if (!args.draftId && draft && (draft.basePlanVersion !== basePlanVersion || (args.weekLabel && args.weekLabel !== draft.weekLabel))) {
    draft = undefined;
  }
  if (args.draftId && !draft) throw requestError('草案不存在或已过期');
  const weekLabel = args.weekLabel ?? draft?.weekLabel ?? plan?.weekLabel ?? new Date().toISOString().slice(0, 10);
  if (!draft) {
    const { curriculumId, mainSeriesId } = profile;
    const policies = (await evidence.listPolicies(learnerId)).filter(p => p.curriculumId === curriculumId);
    const standingPolicy = policies.find(p => p.kind === 'standing') ?? {
      kind: 'standing', policyId: 'family-standing', curriculumId, skillWeights: {},
      seriesTargets: { [mainSeriesId]: 1 }, carryOverUnfinished: true,
    };
    const weeklyOverride = policies.find((p): p is WeeklyOverride => p.kind === 'weekly_override' && p.weekLabel === weekLabel);
    draft = { ...key, draftId: crypto.randomUUID(), revision: crypto.randomUUID(),
      playlistOps: current?.playlistOps ?? [], basePlaylistVersions: current?.basePlaylistVersions ?? {},
      curriculumId, weekLabel, basePlanId: plan?.planId, basePlanVersion,
      standingPolicy, weeklyOverride, externalCompletions: [], createdAt: Date.now() };
  }
  if (draft.weekLabel !== weekLabel) throw requestError('请为不同周次新建草案');
  function save(record: PlannerDraftRecord) {
    if (managedDraft(evidence, key)?.revision !== current?.revision) throw requestError('Advisor draft changed', 409);
    const row = { ...record, revision: crypto.randomUUID(), updatedAt: new Date().toISOString() };
    evidence.saveAdvisorSession(row);
    mirrors.set(evidence, drafts);
    drafts.save(row);
  }
  const meta = { draftId: draft.draftId, basePlanVersion: draft.basePlanVersion };
  if (name === 'draft_playlist_changes') {
    const validSeries = new Set((await graph.listSeries()).filter(s => s.subjectId === subjectId).map(s => s.seriesId));
    for (const op of args.ops!) {
      if (!validSeries.has(op.seriesId)) {
        throw requestError(
          '无法将未入库或非本学科的资料加入排课草案：' + op.seriesId + '（仅本地已入库系列可排课，库外参考作品请以文字建议呈现）',
          422,
        );
      }
    }
    const basePlaylistVersions = { ...draft.basePlaylistVersions };
    const ops = structuredClone(args.ops!);
    for (const op of ops) {
      if (!Object.hasOwn(basePlaylistVersions, op.seriesId)) {
        basePlaylistVersions[op.seriesId] = evidence.getMaterialPlaylist(learnerId, op.seriesId)?.version ?? 0;
      }
      if (op.op === 'priority' && op.nextPriority) op.nextPriority.setAt ??= new Date().toISOString();
    }
    const playlistOps = draft.playlistOps.concat(ops);
    save({ ...draft, playlistOps, basePlaylistVersions });
    return { ...meta, playlistOps, basePlaylistVersions };
  }
  if (name === 'preview_playlist_changes') {
    const { preview } = await previewPlaylists(ctx, draft);
    save(draft);
    return { ...meta, ...preview };
  }
  const { standingPolicy, weeklyOverride } = draft;
  if (name === 'draft_policy_proposal') {
    const approvedProposal = await translatePolicyRequest({ mode: 'direct', learnerId, standingPolicy, weeklyOverride,
      weekLabel, graph, evidence, request: args.request, kind: args.kind, patch: args.patch });
    save({ ...draft, approvedProposal, preview: undefined });
    const { summary, diff, proposedPolicy, ambiguities } = approvedProposal;
    return { ...meta, basePlanId: draft.basePlanId, summary, diff, proposedPolicy, ambiguities };
  }
  if (name === 'draft_external_progress_proposal') {
    const detail = await work(graph, workId!);
    const merged = new Map(draft.externalCompletions.map(row => [row.atomId, row]));
    for (const id of args.atomIds ?? detail.atoms.map(a => a.atomId)) merged.set(id, completion(detail, id, args.note));
    const externalCompletions = [...merged.values()];
    save({ ...draft, externalCompletions, preview: undefined });
    return { ...meta, externalCompletions };
  }
  const proposed = draft.approvedProposal?.proposedPolicy;
  const effectivePolicy = synthesizeEffectivePolicy(profile, proposed?.kind === 'standing' ? proposed : standingPolicy,
    proposed?.kind === 'weekly_override' ? proposed : weeklyOverride, weekLabel);
  if (args.stageFocus) effectivePolicy.stageFocus = args.stageFocus;
  const { snapshot, view } = await externalSnapshot(graph, evidence, learnerId, draft.externalCompletions);
  const delivery = await new DefaultPlanSolver().solve({ learnerId, effectivePolicy, graph, evidence: view });
  const validation = await validateWeeklyDelivery({ delivery, effectivePolicy, graph, snapshot });
  const quickReview = buildParentQuickReview({ delivery, validation, snapshot, seriesList: await graph.listSeries(),
    diagnosisCards: await evidence.listParentDiagnosisCards(learnerId),
    interventions: await evidence.listStageInterventions(learnerId, { planId: delivery.plan.planId }) });
  save({ ...draft, preview: { delivery, validation, effectivePolicy, quickReview } });
  return { ...meta, valid: validation.valid, issues: validation.issues, quickReview,
    slotCount: delivery.plan.slots.length, itemCount: delivery.assessmentSet.items.length };
}

type Rpc = Parameters<typeof handleMcpRequest>;
export function handlePlannerMcpRequest(req: Rpc[0], res: Rpc[1], url: URL, context: Context,
  authorizer: Rpc[3], jsonBody: Rpc[4], send: Rpc[5]) {
  return handleMcpRequest(req, res, url, authorizer, jsonBody, send, {
    name: 'ai-tutor-planner', policies: PLANNER_TOOL_POLICIES, tools,
    async call(caller, name, args, _body, params) {
      const prompt = asRecord(params._meta)?.advisorPrompt;
      const { learnerId, subjectId = 'english', sessionId = 'default' } = caller.target;
      return runPlannerTool(context, { learnerId, subjectId, sessionId }, name, args,
        typeof prompt === 'string' ? prompt : undefined);
    },
  });
}
