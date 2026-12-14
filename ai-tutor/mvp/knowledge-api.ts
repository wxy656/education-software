import { lstat, readFile, readdir } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { evaluateStageUnlocks, type DiagnosisTrigger, type MidStageDiagnosisDispatcher } from '@education-software/curriculum-planner';
import {
  validateContract, type BankData, type ContractName, type GraphProtocolClient, type LearnerLedgerQuery,
  type LearnerCustomConcept, type PracticeAttemptsSyncRequest, type PracticeAttemptsSyncResponse, type PracticeTodayQuery,
  type PracticeTodayResponse, type QuickLogObservationRequest,
} from '@education-software/contracts';
import type { LearnerStateStore, LocalDataStore } from '../src/local-data/index.js';
import {
  createLearningView, getLearningPlan, matchesUnit, readLearnerLedger, saveObservation, unique,
} from './learning-view.js';

export const requestError = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });
export const isText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
export const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

export function requireContract(name: ContractName, value: unknown) {
  const validation = validateContract(name, value);
  if (!validation.ok) throw requestError(validation.errors.join('; '));
}

function isLocalOrigin(origin: string) {
  const url = URL.parse(origin);
  if (!url || url.origin !== origin || (url.protocol !== 'http:' && url.protocol !== 'https:')) return false;
  const host = url.hostname;
  return host === 'localhost' || host === '127.0.0.1' || host.endsWith('.local')
    || /^(?:192\.168\.\d+|10\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+)\.\d+$/.test(host);
}

export function applyCrossOriginHeaders(
  req: IncomingMessage, res: ServerResponse, requestUrl: URL, methods: string, allowHeaders = 'Content-Type',
) {
  res.setHeader('Vary', 'Origin');
  const origin = req.headers.origin;
  if (origin) {
    const allowed = process.env.PRACTICE_APP_ORIGIN?.split(',').map(value => value.trim());
    if (origin !== requestUrl.origin && origin !== 'https://wxy656.github.io'
        && !allowed?.includes(origin) && !isLocalOrigin(origin)) {
      throw requestError('Origin is not allowed', 403);
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  if (req.method !== 'OPTIONS') return true;
  res.writeHead(204, {
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': allowHeaders,
  });
  res.end();
  return false;
}

type Attempt = PracticeAttemptsSyncRequest['attempts'][number];
type BankQuestion = BankData['questions'][number] & Pick<Attempt,
  'atomId' | 'conceptIds' | 'skillDimension' | 'trapId' | 'trapIds' | 'patternSummary'> & { knowledgeUnitKeys?: string[] };

export async function loadBanks(directory: string) {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    const files = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
    const jsonFiles = [...files].filter(file => /\.json$/i.test(file)).sort();
    const candidates = await Promise.all(jsonFiles.map(async file => {
      try {
        const bank = JSON.parse(await readFile(path.join(directory, file), 'utf8')) as BankData;
        if (!validateContract('bankData', bank).ok || !isText(bank.bankId) || !isText(bank.version)) return;
        const zipFile = [`${bank.bankId}-${bank.version}.zip`, `${bank.bankId}.zip`, file.replace(/\.json$/i, '.zip')]
          .find(name => files.has(name));
        return { file, bank, zipFile };
      } catch (error) {
        if (!(error instanceof SyntaxError) && !isMissing(error)) throw error;
      }
    }));
    return candidates.flatMap(item => item ?? []);
  } catch (error) {
    if (!isMissing(error)) throw error;
    return [];
  }
}

async function syncAttempts(
  state: LearnerStateStore, graph: GraphProtocolClient | undefined, { learnerId, attempts }: PracticeAttemptsSyncRequest,
  banks: Awaited<ReturnType<typeof loadBanks>>,
): Promise<PracticeAttemptsSyncResponse & { signals: DiagnosisTrigger[] }> {
  const questionKey = (bankId: string, questionId: string) => JSON.stringify([bankId, questionId]);
  const questions = new Map(banks.flatMap(({ bank }) => (bank.questions as BankQuestion[]).map(question =>
    [questionKey(bank.bankId, question.id), { question, meta: bank.meta }] as const)));
  const view = createLearningView(graph);
  const acceptedAttemptIds = [];
  const signals: DiagnosisTrigger[] = [];
  const duplicates = new Set<string>();
  for (const attempt of attempts) {
    const { attemptId, bankId, questionId, submittedAt, isCorrect } = attempt;
    const { question, meta } = questions.get(questionKey(bankId, questionId)) ?? {};
    const bankKeys = [question?.conceptIds, question?.knowledgeUnitKeys, question?.canonicalUnitKeys]
      .find(keys => isTextList(keys) && keys.length);
    const keys = [attempt.conceptIds, attempt.unitKeys, attempt.unitKey ? [attempt.unitKey] : undefined, bankKeys]
      .find(keys => keys?.length) ?? [`practice.${bankId}.${questionId}`];
    const conceptIds = unique(await Promise.all(keys.map(view.canonicalId)));
    const skillDimension = attempt.skillDimension ?? (isText(question?.skillDimension) ? question.skillDimension : undefined)
      ?? question?.skillTags?.find(isText) ?? (await view.getUnit(conceptIds[0]))?.expectedSkills[0] ?? 'general';
    const trapId = attempt.trapId ?? question?.trapId;
    const trapIds = attempt.trapIds ?? (attempt.trapId ? [attempt.trapId]
      : isTextList(question?.trapIds) ? question.trapIds : isText(trapId) ? [trapId] : undefined);
    const atomId = attempt.atomId ?? question?.atomId;
    const independence = attempt.independence ?? question?.independence;
    const accepted = await state.recordEvidence(learnerId, {
      kind: 'practice_attempt', attemptId, bankId, questionId, submittedAt, isCorrect, conceptIds, skillDimension,
      trapIds: trapIds && unique(trapIds), atomId,
      interactionFormId: attempt.interactionFormId ?? question?.interactionFormId,
      independence,
      verificationAspect: attempt.verificationAspect ?? question?.verificationAspect,
      assessmentWeight: attempt.assessmentWeight ?? question?.assessmentWeight ?? (meta?.isUnitTest ? 'unit_test' : undefined),
      patternSummary: attempt.patternSummary ?? question?.patternSummary,
      sourceAnchor: attempt.sourceAnchor ?? question?.sourceAnchor,
    });
    if (accepted) {
      acceptedAttemptIds.push(attemptId);
      signals.push({ conceptIds, skillDimension, isCorrect, independence, questionId, atomId });
    } else duplicates.add(attemptId);
  }
  return { signals, acceptedAttemptIds, duplicateAttemptIds: [...duplicates] };
}

const getRoutes = new Set(['/api/practice/today', '/api/learner/ledger', '/api/knowledge/units']);
const postRoutes = new Set(['/api/practice/attempts/sync', '/api/observations/quick-log']);
export const banksPath = '/api/practice/banks/';

export function createKnowledgeApi({ diagnosisDispatcher, getStore, graphClient, getGraph, practiceBanksDir, jsonBody, send }: {
  diagnosisDispatcher?: Pick<MidStageDiagnosisDispatcher, 'enqueueIfNeeded'>;
  getStore: () => LocalDataStore;
  graphClient?: GraphProtocolClient;
  getGraph?: () => GraphProtocolClient | undefined;
  practiceBanksDir: string;
  jsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  send: (res: ServerResponse, status: number, body: unknown) => void;
}) {
  return async (req: IncomingMessage, res: ServerResponse, requestUrl: URL) => {
    const { pathname, searchParams } = requestUrl;
    const bankRequest = pathname.startsWith(banksPath);
    const method = bankRequest || getRoutes.has(pathname) ? 'GET' : postRoutes.has(pathname) ? 'POST' : undefined;
    if (!method || (req.method !== method && req.method !== 'OPTIONS')) return false;
    if (!applyCrossOriginHeaders(req, res, requestUrl, method)) return true;

    if (bankRequest) {
      let filename: string;
      try { filename = decodeURIComponent(pathname.slice(banksPath.length)); }
      catch { throw requestError('Invalid practice bank filename'); }
      if (path.basename(filename) !== filename || /[\\\0]/.test(filename) || !/\.(json|zip)$/i.test(filename)) {
        throw requestError('Invalid practice bank filename');
      }
      const file = path.join(practiceBanksDir, filename);
      try {
        if (!(await lstat(file)).isFile()) throw requestError('Practice bank not found', 404);
        const bytes = await readFile(file);
        res.writeHead(200, {
          'Content-Type': /\.json$/i.test(filename) ? 'application/json; charset=utf-8' : 'application/zip',
          'Cache-Control': 'no-cache',
        });
        res.end(bytes);
      } catch (error) {
        if (!isMissing(error)) throw error;
        throw requestError('Practice bank not found', 404);
      }
      return true;
    }

    const store = getStore();
    const { learnerState } = store;
    const graph = getGraph?.() ?? graphClient;
    const localLearnerId = store.readLearner()!.learnerId;
    const param = (name: string) => searchParams.get(name) ?? undefined;
    const learnerId = param('learnerId') ?? localLearnerId;
    const filters = { subjectId: param('subjectId'), curriculumId: param('curriculumId'), unitId: param('unitId') };

    switch (pathname) {
      case '/api/practice/today': {
        const query = { learnerId, curriculumId: filters.curriculumId, date: param('date') };
        requireContract('practiceTodayQuery', query);
        const { curriculumId, date = new Date().toISOString().slice(0, 10) } = query as PracticeTodayQuery;
        const asOfIso = `${date}T23:59:59.999Z`;
        if (Number.isNaN(Date.parse(asOfIso)) || new Date(asOfIso).toISOString().slice(0, 10) !== date) {
          throw requestError('Invalid practice date');
        }
        const { plan, delivery } = await getLearningPlan(learnerState, learnerId, curriculumId);
        const activeWeeklyBankId = delivery ? `weekly-${delivery.plan.weekLabel.replace(/[^a-zA-Z0-9_-]+/g, '-')}` : undefined;
        const isWeeklyBank = (bank: BankData) => Boolean(bank.meta?.planId || bank.bankId.startsWith('weekly-'));
        const matchesActiveDelivery = (bank: BankData) => Boolean(delivery && (
          bank.meta?.planId ? bank.meta.planId === delivery.plan.planId : bank.bankId === activeWeeklyBankId
        ));
        let queueHints: ((bank: BankData) => Partial<PracticeTodayResponse['banks'][number]> | undefined) | undefined;
        if (delivery) {
          const nowIso = query.date ? asOfIso : new Date().toISOString();
          const [snapshot, interventions] = await Promise.all([
            learnerState.queryLearnerSnapshot({ learnerId }),
            learnerState.listStageInterventions(learnerId, { planId: delivery.plan.planId, status: 'active' }),
          ]);
          const unlocked = new Set(evaluateStageUnlocks({ delivery, snapshot, nowIso }).unlockedAssessmentItemIds);
          const activated = new Set(interventions.flatMap(row => row.activatedItemIds ?? []));
          const items = new Set(delivery.assessmentSet.items.map(item => item.itemId));
          queueHints = (bank) => {
            if (isWeeklyBank(bank) && !matchesActiveDelivery(bank)) return;
            const { questions } = bank;
            if (!questions.some(q => q.taskTier || items.has(q.id))) return;
            const activeQuestionIds: string[] = [];
            const reserveQuestionIdsByConcept: Record<string, string[]> = Object.create(null);
            for (const q of questions) {
              if (!q.taskTier || q.taskTier === 'primary' || activated.has(q.id)
                  || (q.taskTier === 'conditional' && unlocked.has(q.id))) {
                activeQuestionIds.push(q.id);
              } else if (q.taskTier === 'reserve') {
                for (const id of q.conceptIds ?? q.canonicalUnitKeys ?? []) {
                  (reserveQuestionIdsByConcept[id] ??= []).push(q.id);
                }
              }
            }
            return { activeQuestionIds, reserveQuestionIdsByConcept };
          };
        }
        const view = createLearningView(graph, [], plan);
        const due = await Promise.all(learnerState.listDueReviewStates(learnerId, asOfIso).map(async ({ unitKey }) => {
          const unit = await view.getUnit(unitKey);
          return matchesUnit(unit, { curriculumId }) ? unit?.unitKey ?? unitKey : undefined;
        }));
        const dueReviewUnitKeys = unique(due.filter(isText));
        const banks = (await loadBanks(practiceBanksDir)).flatMap(({ file, bank, zipFile }) => {
          if (bank.meta?.curriculumId && bank.meta.curriculumId !== curriculumId) return [];
          if (delivery && isWeeklyBank(bank) && !matchesActiveDelivery(bank)) return [];
          return [{
            bankId: bank.bankId, version: bank.version, dataPath: banksPath + encodeURIComponent(file),
            questionCount: bank.questions.length,
            ...queueHints?.(bank),
            ...(zipFile && { zipPath: banksPath + encodeURIComponent(zipFile) }),
          }];
        });
        const response: PracticeTodayResponse = {
          learnerId, date, dueReviewUnitKeys, banks,
          ...(plan && { planId: plan.planId, activeKnowledgeWindow: plan.activeKnowledgeWindow }),
        };
        send(res, 200, response);
        break;
      }
      case '/api/practice/attempts/sync': {
        const body = await jsonBody(req);
        requireContract('practiceAttemptsSyncRequest', body);
        const syncRequest = body as PracticeAttemptsSyncRequest;
        const banks = syncRequest.attempts.every(attempt => attempt.conceptIds?.length && attempt.skillDimension
          && attempt.interactionFormId && attempt.independence && attempt.verificationAspect)
          ? [] : await loadBanks(practiceBanksDir);
        const { signals, ...response } = await syncAttempts(learnerState, graph, syncRequest, banks);
        if (signals.length) diagnosisDispatcher?.enqueueIfNeeded(syncRequest.learnerId, signals);
        send(res, 200, response);
        break;
      }
      case '/api/observations/quick-log': {
        const { displayText, subjectId, meaningBrief, trapId, atomId, ...body } = await jsonBody(req);
        const payload = { learnerId: localLearnerId, ...body } as QuickLogObservationRequest;
        requireContract('quickLogObservationRequest', payload);
        if ([trapId, atomId, displayText, subjectId, meaningBrief].some(value => value !== undefined && !isText(value))) {
          throw requestError('Invalid observation metadata');
        }
        const { learnerId, unitKey, skillDimension, channel, polarity, note, anchor, sessionId } = payload;
        const view = createLearningView(graph);
        const [canonical, unit] = await Promise.all([view.canonicalId(unitKey), view.getUnit(unitKey)]);
        if (unitKey.startsWith('custom:')) {
          const { customConcepts } = await learnerState.queryLearnerSnapshot({ learnerId, conceptIds: [unitKey] });
          const existing = customConcepts[0];
          const custom = {
            ...existing, learnerId, conceptId: unitKey, displayText: displayText ?? existing?.displayText ?? unitKey.slice(7),
            subjectId: subjectId ?? existing?.subjectId ?? 'english', meaningBrief: meaningBrief ?? existing?.meaningBrief,
            note, sourceAnchor: anchor ?? existing?.sourceAnchor, createdAt: existing?.createdAt ?? new Date().toISOString(),
            mappedCanonicalId: canonical !== unitKey ? canonical : existing?.mappedCanonicalId,
          };
          requireContract('learnerCustomConcept', custom);
          await learnerState.logCustomConcept(custom as LearnerCustomConcept);
        }
        const observation = await saveObservation(learnerState, {
          learnerId, unitKey: canonical, skillDimension: skillDimension ?? unit?.expectedSkills[0] ?? 'listening_comprehension',
          interactionFormId: payload.interactionFormId, independence: payload.independence, verificationAspect: payload.verificationAspect,
          channel, polarity, note, anchor, sessionId, trapId: trapId as string | undefined, atomId: atomId as string | undefined,
        });
        diagnosisDispatcher?.enqueueIfNeeded(learnerId, {
          conceptId: observation.unitKey, skillDimension: observation.skillDimension, polarity: observation.polarity,
          independence: observation.independence, atomId: observation.atomId, note: observation.note,
        });
        send(res, 201, { observation });
        break;
      }
      case '/api/learner/ledger': {
        const query = { learnerId, ...filters, unitKey: param('unitKey'), skillDimension: param('skillDimension') };
        requireContract('learnerLedgerQuery', query);
        send(res, 200, await readLearnerLedger(learnerState, graph, query as LearnerLedgerQuery));
        break;
      }
      case '/api/knowledge/units': {
        const [{ customConcepts }, { plan }] = await Promise.all([
          learnerState.queryLearnerSnapshot({ learnerId }), getLearningPlan(learnerState, learnerId, filters.curriculumId),
        ]);
        const units = await createLearningView(graph, customConcepts, plan).listUnits(filters, param('q')?.trim());
        send(res, 200, { units, learnerId });
        break;
      }
    }
    return true;
  };
}
