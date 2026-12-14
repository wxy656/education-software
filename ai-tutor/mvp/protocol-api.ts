import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  asRecord, type AtomProgressRecord, type CrossSeriesMatchesQuery, type CurriculumProfile, type EffectivePlanningPolicy,
  type EvidenceReport, type ExposedWorkRecord, type FindAtomsQuery, type SearchAtomTextQuery, type GraphProtocolClient, type LearnerCustomConcept,
  type PolicyTranslationProposal, type SeriesCursorRecord, type StandingPolicy, type WeeklyDeliveryBundle, type WeeklyOverride,
} from '@education-software/contracts';
import {
  buildTvBankFromAssessmentSet, buildParentQuickReview, createOpenAiDiagnosticianLlm, createOpenAiStageLlm,
  evaluateStageUnlocks, runMidStageDiagnosis,
  type MidStageDiagnosisDispatcher, createOpenAiPolicyLlm, DEFAULT_PU1_CURRICULUM_PROFILE, DefaultPlanSolver,
  reviewAndPublishWeeklyPlan, synthesizeEffectivePolicy,
  translatePolicyRequest, validateWeeklyDelivery, type TranslatePolicyRequestParams,
} from '@education-software/curriculum-planner';
import type { LocalDataStore } from '../src/local-data/index.js';
import { coverageLedger, externalSnapshot, externalSchema } from './planner-mcp.js';
import { Value } from '@sinclair/typebox/value';
import { applyCrossOriginHeaders, isText, requestError, requireContract } from './knowledge-api.js';
import { openAiUnavailable, testOpenAiConnection } from './pipeline-api.js';

const reads = new Set([
  '/api/graph/concepts/stats', '/api/graph/lemma-links',
  '/api/graph/taxonomies', '/api/graph/series', '/api/graph/concepts/search', '/api/graph/matches',
  '/api/learner/snapshot', '/api/planner/policies', '/api/planner/delivery/active', '/api/planner/deliveries',
  '/api/planner/coverage', '/api/planner/unlocks', '/api/planner/interventions', '/api/planner/diagnosis-cards',
]);
const writes = new Set([
  '/api/graph/text/search', '/api/graph/atoms/find', '/api/learner/evidence', '/api/learner/progress', '/api/learner/exposed-works',
  '/api/learner/series-cursor', '/api/learner/custom-concepts',
  '/api/planner/translate', '/api/planner/solve', '/api/planner/publish', '/api/planner/export-practice-bank', '/api/planner/diagnose',
]);

function pathId(value: string) {
  try { return decodeURIComponent(value); }
  catch { throw requestError('Invalid URL path'); }
}

function strictOpenAiCall<Args extends unknown[], Output>(call: (...args: Args) => Promise<Output>) {
  return async (...args: Args) => {
    try { return await call(...args); }
    catch { throw openAiUnavailable('OpenAI 模型调用失败，请检查接口地址、模型名称和 API Key'); }
  };
}

export const providerOptions = (llm: { baseUrl: string; model: string; apiKey: string; timeoutMs: number }) => ({
  ...llm,
  fetchImpl: ((url, init) => {
    const timeout = AbortSignal.timeout(llm.timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return fetch(url, { ...init, signal });
  }) satisfies typeof fetch,
});

export function createProtocolApi({ practiceBanksDir, preparedMediaDir, mediaRoot,
  diagnosisDispatcher, getGraph, getStore, getSemanticMode, getLlm: requireLlm, jsonBody, send }: {
  practiceBanksDir?: string;
  preparedMediaDir?: string;
  mediaRoot?: string;
  diagnosisDispatcher?: Pick<MidStageDiagnosisDispatcher, 'enqueueIfNeeded'>;
  getGraph: () => GraphProtocolClient | undefined;
  getStore: () => LocalDataStore;
  getSemanticMode: () => 'llm' | 'rule';
  getLlm: () => Parameters<typeof providerOptions>[0];
  jsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  send: (res: ServerResponse, status: number, body: unknown) => void;
}) {
  const solver = new DefaultPlanSolver();
  function exportWeeklyPracticeBank(delivery: WeeklyDeliveryBundle) {
    if (!practiceBanksDir) return undefined;
    const { plan, assessmentSet } = delivery;
    const bankId = `weekly-${plan.weekLabel.replace(/[^a-zA-Z0-9_-]+/g, '-')}`;
    const version = plan.publishedAt ?? plan.generatedAt;
    const { bankData, mediaFiles } = buildTvBankFromAssessmentSet({
      assessmentSet, preparedMediaDir, mediaRoot, bankId, version,
      title: `本周互动练习 · ${plan.weekLabel}`, curriculumId: plan.curriculumId, planId: plan.planId,
    });
    if (!bankData) return undefined;
    const questionCount = bankData.questions.length;
    const dataFile = `${bankId}.json`;
    const zipFile = `${bankId}.zip`;
    const questions = strToU8(JSON.stringify(bankData));
    const zip = zipSync({
      'questions.json': questions,
      'bank-manifest.json': strToU8(JSON.stringify({
        formatVersion: 1, bankId, version, name: bankData.title, questionCount,
        resources: ['questions.json', ...mediaFiles.keys()],
      })),
      ...Object.fromEntries(mediaFiles),
    });
    mkdirSync(practiceBanksDir, { recursive: true });
    const temp = mkdtempSync(join(practiceBanksDir, '.weekly-'));
    try {
      writeFileSync(join(temp, dataFile), questions);
      writeFileSync(join(temp, zipFile), zip);
      for (const file of [zipFile, dataFile]) renameSync(join(temp, file), join(practiceBanksDir, file));
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    return { bankId, version, questionCount, dataFile, zipFile };
  }
  function requireGraph() {
    const graph = getGraph();
    if (!graph) throw requestError('Knowledge graph is not mounted', 503);
    return graph;
  }
  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const { pathname, searchParams } = url;
    const detail = /^\/api\/graph\/(series|works|concepts)\/([^/]+)(\/progression|\/neighborhood)?$/.exec(pathname);
    const detailRoute = detail && (
      (detail[1] === 'series' && detail[3] === '/progression')
      || (detail[1] === 'works' && !detail[3])
      || (detail[1] === 'concepts' && detail[3] === '/neighborhood')
    );
    const acknowledge = /^\/api\/planner\/diagnosis-cards\/([^/]+)\/acknowledge$/.exec(pathname);
    const method = reads.has(pathname) || detailRoute ? 'GET' : writes.has(pathname) || acknowledge ? 'POST' : undefined;
    if (!method || (req.method !== method && req.method !== 'OPTIONS')) return false;
    if (!applyCrossOriginHeaders(req, res, url, method)) return true;

    const param = (name: string) => searchParams.get(name) ?? undefined;
    const ids = (name: string) => {
      const values = searchParams.getAll(name);
      return values.length ? [...new Set(values.flatMap(value => value.split(',').map(id => id.trim())))] : undefined;
    };
    const limit = searchParams.has('limit') ? Number(param('limit')) : undefined;
    const respond = (body: unknown, status = 200) => {
      send(res, status, body);
      return true;
    };

    if (pathname.startsWith('/api/graph/')) {
      const graph = requireGraph();
      if (detailRoute) {
        const [, kind, encodedId] = detail;
        const id = pathId(encodedId);
        if (kind === 'series') {
          const query = { seriesId: id, fromWorkId: param('fromWorkId'), limit };
          requireContract('graphProgressionQuery', query);
          return respond(await graph.getProgression(query));
        }
        const result = kind === 'works' ? await graph.getWorkDetail(id) : await graph.getConceptNeighborhood(id);
        if (!result) throw requestError('Graph entry not found', 404);
        return respond(result);
      }
      switch (pathname) {
        case '/api/graph/taxonomies': return respond(await graph.getTaxonomies());
        case '/api/graph/series': return respond(await graph.listSeries());
        case '/api/graph/concepts/search': {
          const query = { text: param('q'), subtypes: ids('subtypes'), limit };
          requireContract('searchConceptsQuery', query);
          return respond(await graph.searchConcepts({ ...query, text: query.text! }));
        }
        case '/api/graph/concepts/stats': return respond(await graph.getConceptStats(ids('conceptIds')));
        case '/api/graph/lemma-links': {
          const query = { conceptIds: ids('conceptIds'), lemmas: ids('lemmas') };
          requireContract('crossSubtypeLemmaLinksQuery', query);
          return respond(await graph.getCrossSubtypeLemmaLinks(query));
        }
        case '/api/graph/text/search': {
          const query = await jsonBody(req);
          requireContract('searchAtomTextQuery', query);
          return respond(await graph.searchAtomText(query as SearchAtomTextQuery));
        }
        case '/api/graph/matches': {
          const workId = param('workId');
          const conceptIds = ids('conceptIds');
          const excludeSeriesId = param('excludeSeriesId');
          if (workId !== undefined && (conceptIds || excludeSeriesId !== undefined)) {
            throw requestError('Specify workId or conceptIds with optional excludeSeriesId');
          }
          const themeTier = param('themeTier');
          const query = workId !== undefined ? { workId, themeTier } : { conceptIds, excludeSeriesId, themeTier };
          requireContract('crossSeriesMatchesQuery', query);
          return respond(await graph.getCrossSeriesMatches(query as CrossSeriesMatchesQuery));
        }
        case '/api/graph/atoms/find': {
          const query = await jsonBody(req);
          requireContract('findAtomsQuery', query);
          return respond(await graph.findAtoms(query as FindAtomsQuery));
        }
      }
    }

    const store = getStore();
    const evidence = store.learnerState;
    const localLearnerId = store.readLearner()!.learnerId;
    if (method === 'GET') {
      const learnerId = param('learnerId') ?? localLearnerId;
      if (pathname === '/api/learner/snapshot') {
        const query = {
          learnerId, conceptIds: ids('conceptIds'), seriesIds: ids('seriesIds'),
          skillDimensions: ids('skillDimensions'), reviewDueBy: param('reviewDueBy'),
        };
        requireContract('learnerSnapshotQuery', query);
        return respond(await evidence.queryLearnerSnapshot(query));
      }
      if (!isText(learnerId)) throw requestError('Invalid learnerId');
      if (pathname === '/api/planner/policies') {
        const [policies, series] = await Promise.all([evidence.listPolicies(learnerId), getGraph()?.listSeries() ?? []]);
        return respond({ learnerId, policies, defaultCurriculumProfile: DEFAULT_PU1_CURRICULUM_PROFILE, series });
      }
      if (pathname === '/api/planner/deliveries') return respond(await evidence.listWeeklyDeliveries(learnerId));
      const status = param('status');
      if (pathname === '/api/planner/interventions') {
        if (status !== undefined && status !== 'active' && status !== 'applied' && status !== 'dismissed') throw requestError('Invalid intervention status');
        return respond(await evidence.listStageInterventions(learnerId, { planId: param('planId'), status }));
      }
      if (pathname === '/api/planner/diagnosis-cards') {
        if (status !== undefined && status !== 'pending' && status !== 'acknowledged' && status !== 'resolved') throw requestError('Invalid card status');
        return respond(await evidence.listParentDiagnosisCards(learnerId, { status }));
      }
      const delivery = await evidence.getActiveWeeklyDelivery(learnerId);
      if (pathname === '/api/planner/unlocks') {
        if (!delivery) return respond({ unlockedSlotIds: [], unlockedAssessmentItemIds: [], unlockedOfflineTaskIds: [] });
        const nowIso = param('nowIso') ?? new Date().toISOString();
        if (!Number.isFinite(Date.parse(nowIso))) throw requestError('Invalid nowIso');
        return respond(evaluateStageUnlocks({ delivery, snapshot: await evidence.queryLearnerSnapshot({ learnerId }), nowIso }));
      }
      if (pathname === '/api/planner/coverage') {
        return respond(await coverageLedger(requireGraph(), evidence, learnerId, delivery, param('workId')));
      }
      if (!delivery) return respond(null);
      const active = await evidence.listStageInterventions(learnerId, { planId: delivery.plan.planId, status: 'active' });
      for (const { nextLessonNote, targetAtomId, targetWorkId, conceptId } of active) {
        if (!nextLessonNote) continue;
        for (const brief of delivery.lessonBriefs) {
          if ((targetAtomId && brief.atomId === targetAtomId) || (targetWorkId && brief.workId === targetWorkId)
              || (!targetAtomId && !targetWorkId && brief.conceptIds.includes(conceptId))) {
            const notes = brief.dynamicInterventionNotes ??= [];
            if (!notes.includes(nextLessonNote)) notes.push(nextLessonNote);
          }
        }
      }
      return respond(delivery);
    }

    const body = { learnerId: localLearnerId, ...await jsonBody(req) } as Record<string, unknown>;
    const { learnerId } = body;
    if (!isText(learnerId)) throw requestError('Invalid learnerId');
    if (acknowledge) {
      const { status = 'acknowledged' } = body;
      if (status !== 'acknowledged' && status !== 'resolved') throw requestError('Invalid card status');
      const card = await evidence.acknowledgeParentDiagnosisCard(learnerId, pathId(acknowledge[1]), status);
      if (!card) throw requestError('Diagnosis card not found', 404);
      return respond({ card });
    }
    switch (pathname) {
      case '/api/planner/diagnose': {
        const { planId, mode = getSemanticMode(), nowIso } = body;
        const triggerEvent = asRecord(body.triggerEvent);
        if (mode !== 'rule' && mode !== 'llm') throw requestError('Invalid diagnosis mode');
        if (!triggerEvent || !isText(triggerEvent.conceptId ?? (Array.isArray(triggerEvent.conceptIds) && triggerEvent.conceptIds[0]))
            || (planId !== undefined && !isText(planId))
            || (nowIso !== undefined && (!isText(nowIso) || !Number.isFinite(Date.parse(nowIso))))) {
          throw requestError('Invalid diagnosis request');
        }
        const delivery = planId ? await evidence.getWeeklyDelivery(learnerId, planId) : await evidence.getActiveWeeklyDelivery(learnerId);
        if (!delivery) throw requestError('Delivery not found', 404);
        const context = { learnerId, planId: delivery.plan.planId, delivery, graph: requireGraph(), evidence, triggerEvent, nowIso };
        const intervention = mode === 'llm'
          ? await runMidStageDiagnosis({ ...context, mode, llm: strictOpenAiCall(createOpenAiDiagnosticianLlm(providerOptions(requireLlm()))) })
          : await runMidStageDiagnosis({ ...context, mode });
        return respond({ intervention });
      }
      case '/api/learner/evidence': {
        const { learnerId: _learnerId, report, ...fields } = body;
        const payload = report ?? fields;
        requireContract('evidenceReport', payload);
        await evidence.recordEvidence(learnerId, payload as EvidenceReport);
        diagnosisDispatcher?.enqueueIfNeeded(learnerId, payload as EvidenceReport);
        return respond({ ok: true });
      }
      case '/api/learner/progress':
        requireContract('atomProgressRecord', body);
        await evidence.updateProgress(body as AtomProgressRecord);
        return respond({ ok: true });
      case '/api/learner/exposed-works':
        requireContract('exposedWorkRecord', body);
        await evidence.markExposedWork(body as ExposedWorkRecord);
        return respond({ ok: true });
      case '/api/learner/series-cursor':
        requireContract('seriesCursorRecord', body);
        await evidence.updateSeriesCursor(body as SeriesCursorRecord);
        return respond({ ok: true });
      case '/api/learner/custom-concepts':
        requireContract('learnerCustomConcept', body);
        await evidence.logCustomConcept(body as LearnerCustomConcept);
        return respond({ ok: true });
      case '/api/planner/translate':
      case '/api/planner/solve': {
        requireContract('standingPolicy', body.standingPolicy);
        if (body.weeklyOverride !== undefined) requireContract('weeklyOverride', body.weeklyOverride);
        const standingPolicy = body.standingPolicy as StandingPolicy;
        const weeklyOverride = body.weeklyOverride as WeeklyOverride | undefined;
        const weekLabel = body.weekLabel ?? weeklyOverride?.weekLabel ?? 'current';
        const { mode } = body;
        if (!isText(weekLabel)) throw requestError('Invalid weekLabel');
        if (mode !== undefined && mode !== 'llm' && mode !== 'direct' && mode !== 'rule') {
          throw requestError('Invalid planner mode');
        }
        if (pathname === '/api/planner/translate') {
          const { request, kind, patch } = body;
          if ((request !== undefined && typeof request !== 'string')
              || (kind !== undefined && kind !== 'standing' && kind !== 'weekly_override')
              || (patch !== undefined && !asRecord(patch))) throw requestError('Invalid policy translation request');
          const context = { learnerId, standingPolicy, weeklyOverride, weekLabel, kind, evidence } as const;
          const requested = mode === 'direct' || mode === 'rule' ? 'rule' : mode ?? getSemanticMode();
          if (requested === 'llm') {
            const llm = requireLlm();
            if (!isText(request)) throw requestError('Enter a policy request');
            return respond(await translatePolicyRequest({
              ...context, mode: 'llm', request, graph: requireGraph(),
              llm: strictOpenAiCall(createOpenAiPolicyLlm(providerOptions(llm))),
            }));
          }
          try {
            return respond(await translatePolicyRequest({
              ...context, mode: 'direct', request, graph: getGraph(), patch,
            } as TranslatePolicyRequestParams));
          } catch (error) {
            if (error instanceof SyntaxError) throw requestError('Invalid JSON policy patch');
            throw error;
          }
        }
        const llm = (mode ?? getSemanticMode()) === 'llm' ? requireLlm() : undefined;
        const graph = requireGraph();
        requireContract('curriculumProfile', body.curriculumProfile);
        const curriculumProfile = body.curriculumProfile as CurriculumProfile;
        if (standingPolicy.curriculumId !== curriculumProfile.curriculumId) throw requestError('Curriculum IDs must match');
        const { planId, generatedAt, reviewDueBy } = body;
        if ((planId !== undefined && !isText(planId)) || [generatedAt, reviewDueBy].some(date =>
          date !== undefined && (!isText(date) || !Number.isFinite(Date.parse(date))))) throw requestError('Invalid solve options');
        const effectivePolicy = synthesizeEffectivePolicy(curriculumProfile, standingPolicy, weeklyOverride, weekLabel);
        if (llm) await testOpenAiConnection(llm);
        const planSolver = llm ? new DefaultPlanSolver({
          stageLlm: { rerankAndRefine: strictOpenAiCall(createOpenAiStageLlm(providerOptions(llm)).rerankAndRefine) },
        }) : solver;
        const { externalCompletions = [] } = body;
        if (!Value.Check(externalSchema, externalCompletions)) throw requestError('Invalid externalCompletions');
        const { snapshot, view } = await externalSnapshot(graph, evidence, learnerId, externalCompletions);
        const delivery = await planSolver.solve({
          learnerId, effectivePolicy, graph, evidence: view,
          planId: planId as string | undefined, generatedAt: generatedAt as string | undefined,
          reviewDueBy: reviewDueBy as string | undefined,
        });
        const validation = await validateWeeklyDelivery({ delivery, effectivePolicy, graph, snapshot });
        const quickReview = buildParentQuickReview({
          delivery, validation, snapshot, seriesList: await graph.listSeries(),
          diagnosisCards: await evidence.listParentDiagnosisCards(learnerId),
          interventions: await evidence.listStageInterventions(learnerId, { planId: delivery.plan.planId }),
        });
        return respond({ delivery, validation, effectivePolicy, quickReview });
      }
      case '/api/planner/publish': {
        const graph = requireGraph();
        requireContract('effectivePlanningPolicy', body.effectivePolicy);
        const { publishStatus } = body;
        if (publishStatus !== undefined && publishStatus !== 'active' && publishStatus !== 'approved' && publishStatus !== 'completed') {
          throw requestError('Invalid publish status');
        }
        const { basePlanVersion, externalCompletions = [] } = body;
        if (basePlanVersion !== undefined) {
          const active = await evidence.getActiveWeeklyDelivery(learnerId);
          if (basePlanVersion !== (active?.plan.publishedAt ?? active?.plan.generatedAt)) {
            return respond({ error: '活跃周计划已更新，请重新载入草案后再发布' }, 409);
          }
        }
        if (!Value.Check(externalSchema, externalCompletions)) throw requestError('Invalid externalCompletions');
        const { view, progress, exposures } = await externalSnapshot(graph, evidence, learnerId, externalCompletions);
        view.savePlanningPublication = (id, policy, delivery) =>
          evidence.savePlanningPublication(id, policy, delivery, progress, exposures, basePlanVersion as string | undefined);
        view.saveWeeklyDelivery = (id, delivery) => view.savePlanningPublication(id, undefined, delivery);
        const result = await reviewAndPublishWeeklyPlan({
          learnerId, graph, publishStatus, evidence: view,
          delivery: body.delivery as WeeklyDeliveryBundle,
          effectivePolicy: body.effectivePolicy as EffectivePlanningPolicy,
          approvedProposal: body.approvedProposal as PolicyTranslationProposal | undefined,
        });
        if (!result.ok) return respond(result, 422);
        if (!practiceBanksDir || result.delivery.plan.status !== 'active') return respond(result);
        try {
          const exportedPracticeBank = exportWeeklyPracticeBank(result.delivery);
          return respond(exportedPracticeBank ? { ...result, exportedPracticeBank } : result);
        } catch (error) {
          return respond({
            ...result,
            exportError: error instanceof Error ? error.message : String(error),
          });
        }
      }
      case '/api/planner/export-practice-bank': {
        const { planId } = body;
        if (planId !== undefined && !isText(planId)) throw requestError('Invalid planId');
        const delivery = planId
          ? await evidence.getWeeklyDelivery(learnerId, planId)
          : await evidence.getActiveWeeklyDelivery(learnerId);
        if (!delivery) throw requestError('Delivery not found', 404);
        const exportedPracticeBank = exportWeeklyPracticeBank(delivery);
        return respond({ ok: true, exportedPracticeBank: exportedPracticeBank ?? null });
      }
    }
    return false;
  };
}
