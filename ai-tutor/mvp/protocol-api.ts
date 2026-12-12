import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  asRecord, type AtomProgressRecord, type CrossSeriesMatchesQuery, type CurriculumProfile, type EffectivePlanningPolicy,
  type EvidenceReport, type ExposedWorkRecord, type FindAtomsQuery, type GraphProtocolClient, type LearnerCustomConcept,
  type PolicyTranslationProposal, type SeriesCursorRecord, type StandingPolicy, type WeeklyDeliveryBundle, type WeeklyOverride,
} from '@education-software/contracts';
import {
  createOpenAiPlanReranker, createOpenAiPolicyLlm, DEFAULT_PU1_CURRICULUM_PROFILE, DefaultPlanSolver,
  reviewAndPublishWeeklyPlan, synthesizeEffectivePolicy,
  translatePolicyRequest, validateWeeklyDelivery, type TranslatePolicyRequestParams,
} from '@education-software/curriculum-planner';
import type { LocalDataStore } from '../src/local-data/index.js';
import { applyCrossOriginHeaders, isText, requestError, requireContract } from './knowledge-api.js';
import { openAiUnavailable, testOpenAiConnection } from './pipeline-api.js';

const reads = new Set([
  '/api/graph/taxonomies', '/api/graph/series', '/api/graph/concepts/search', '/api/graph/matches',
  '/api/learner/snapshot', '/api/planner/policies', '/api/planner/delivery/active', '/api/planner/deliveries',
]);
const writes = new Set([
  '/api/graph/atoms/find', '/api/learner/evidence', '/api/learner/progress', '/api/learner/exposed-works',
  '/api/learner/series-cursor', '/api/learner/custom-concepts',
  '/api/planner/translate', '/api/planner/solve', '/api/planner/publish',
]);

function pathId(value: string) {
  try { return decodeURIComponent(value); }
  catch { throw requestError('Invalid URL path'); }
}

function strictOpenAiCall<Input, Output>(call: (input: Input) => Promise<Output>) {
  return async (input: Input) => {
    try { return await call(input); }
    catch { throw openAiUnavailable('OpenAI 模型调用失败，请检查接口地址、模型名称和 API Key'); }
  };
}

export function createProtocolApi({ getGraph, getStore, getSemanticMode, getLlm: requireLlm, jsonBody, send }: {
  getGraph: () => GraphProtocolClient | undefined;
  getStore: () => LocalDataStore;
  getSemanticMode: () => 'llm' | 'rule';
  getLlm: () => { baseUrl: string; model: string; apiKey: string; timeoutMs: number };
  jsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  send: (res: ServerResponse, status: number, body: unknown) => void;
}) {
  const solver = new DefaultPlanSolver();
  const providerOptions = (llm: ReturnType<typeof requireLlm>) => ({
    ...llm,
    fetchImpl: ((url, init) => {
      const timeout = AbortSignal.timeout(llm.timeoutMs);
      const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      return fetch(url, { ...init, signal });
    }) satisfies typeof fetch,
  });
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
    const method = reads.has(pathname) || detailRoute ? 'GET' : writes.has(pathname) ? 'POST' : undefined;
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
        case '/api/graph/matches': {
          const workId = param('workId');
          const conceptIds = ids('conceptIds');
          const excludeSeriesId = param('excludeSeriesId');
          if (workId !== undefined && (conceptIds || excludeSeriesId !== undefined)) {
            throw requestError('Specify workId or conceptIds with optional excludeSeriesId');
          }
          const query = workId !== undefined ? { workId } : { conceptIds, excludeSeriesId };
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
      return respond(pathname === '/api/planner/delivery/active'
        ? await evidence.getActiveWeeklyDelivery(learnerId) : await evidence.listWeeklyDeliveries(learnerId));
    }

    const body = { learnerId: localLearnerId, ...await jsonBody(req) } as Record<string, unknown>;
    const { learnerId } = body;
    if (!isText(learnerId)) throw requestError('Invalid learnerId');
    switch (pathname) {
      case '/api/learner/evidence': {
        const { learnerId: _learnerId, report, ...fields } = body;
        const payload = report ?? fields;
        requireContract('evidenceReport', payload);
        await evidence.recordEvidence(learnerId, payload as EvidenceReport);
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
        const { useLlmRerank } = body;
        if (useLlmRerank !== undefined && typeof useLlmRerank !== 'boolean') throw requestError('Invalid useLlmRerank');
        const useLlm = useLlmRerank === true || mode === 'llm'
          || (mode === undefined && useLlmRerank !== false && getSemanticMode() === 'llm');
        const llm = useLlm ? requireLlm() : undefined;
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
          rerankCandidates: strictOpenAiCall(createOpenAiPlanReranker(providerOptions(llm))),
        }) : solver;
        const [delivery, snapshot] = await Promise.all([
          planSolver.solve({
            learnerId, effectivePolicy, graph, evidence,
            planId: planId as string | undefined, generatedAt: generatedAt as string | undefined,
            reviewDueBy: reviewDueBy as string | undefined,
          }),
          evidence.queryLearnerSnapshot({ learnerId }),
        ]);
        const validation = await validateWeeklyDelivery({ delivery, effectivePolicy, graph, snapshot });
        return respond({ delivery, validation, effectivePolicy });
      }
      case '/api/planner/publish': {
        const graph = requireGraph();
        requireContract('effectivePlanningPolicy', body.effectivePolicy);
        const { publishStatus } = body;
        if (publishStatus !== undefined && publishStatus !== 'active' && publishStatus !== 'approved' && publishStatus !== 'completed') {
          throw requestError('Invalid publish status');
        }
        const result = await reviewAndPublishWeeklyPlan({
          learnerId, graph, evidence, publishStatus,
          delivery: body.delivery as WeeklyDeliveryBundle,
          effectivePolicy: body.effectivePolicy as EffectivePlanningPolicy,
          approvedProposal: body.approvedProposal as PolicyTranslationProposal | undefined,
        });
        return respond(result, result.ok ? 200 : 422);
      }
    }
    return false;
  };
}
