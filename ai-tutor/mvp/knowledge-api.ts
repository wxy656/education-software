import { randomUUID } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  validateContract, type BankData, type CanonicalKnowledgeUnit, type ContractName, type LearnerLedgerQuery,
  type PracticeAttemptsSyncRequest, type PracticeAttemptsSyncResponse, type PracticeTodayQuery,
  type PracticeTodayResponse, type QuickLogObservationRequest, type TeachingObservation, type WeeklyPlan,
} from '@education-software/contracts';
import {
  applyObjectivePracticeAttempt, applyTeachingObservation, rankForgettingQueue, type ObjectivePracticeAttempt,
} from '@education-software/learner-engine';
import { KnowledgeStore, type LocalDataStore } from '../src/local-data/index.js';

export const requestError = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });
export const isText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
export const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

export function requireContract(name: ContractName, value: unknown) {
  const validation = validateContract(name, value);
  if (!validation.ok) throw requestError(validation.errors.join('; '));
}

export function writeKnowledge<T>(store: LocalDataStore, write: (knowledge: KnowledgeStore) => T): T {
  // Own the connection so evidence, mastery and misconceptions commit together.
  const database = new DatabaseSync(store.databasePath, { timeout: 5000 });
  try {
    database.exec('BEGIN IMMEDIATE');
    const result = write(new KnowledgeStore(database));
    database.exec('COMMIT');
    return result;
  } finally {
    database.close();
  }
}

function isLocalOrigin(origin: string) {
  const url = URL.parse(origin);
  if (!url || url.origin !== origin || (url.protocol !== 'http:' && url.protocol !== 'https:')) return false;
  const host = url.hostname;
  return host === 'localhost' || host === '127.0.0.1' || host.endsWith('.local')
    || /^(?:192\.168\.\d+|10\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+)\.\d+$/.test(host);
}

export function applyCrossOriginHeaders(req: IncomingMessage, res: ServerResponse, requestUrl: URL, methods: string) {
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
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end();
  return false;
}

export function activeWindowUnits(knowledge: KnowledgeStore, plan: WeeklyPlan) {
  const { tier1FocusKeys, tier2FreshKeys, rollingReviewKeys } = plan.activeKnowledgeWindow;
  return knowledgeUnitsForKeys(knowledge, [...tier1FocusKeys, ...tier2FreshKeys, ...rollingReviewKeys]);
}

export function knowledgeUnitsForKeys(knowledge: KnowledgeStore, keys: string[]) {
  return [...new Set(keys)].flatMap(key => knowledge.getKnowledgeUnit(key) ?? []);
}

export function makeKnowledgeUnit(
  unitKey: string, skillDimension: string, fields: Partial<CanonicalKnowledgeUnit> = {},
): CanonicalKnowledgeUnit {
  const { subjectId = 'general', unitType = 'concept', displayText = unitKey, tier = 'tier2_receptive' } = fields;
  return { ...fields, unitKey, subjectId, unitType, displayText, tier, expectedSkills: [skillDimension], knownTraps: [] };
}

type ObservationFields = QuickLogObservationRequest & { trapId?: string };
const misconceptionId = (...parts: string[]) => `mis_${JSON.stringify(parts)}`;

export function recordTeachingObservation(
  knowledge: KnowledgeStore, { trapId, ...fields }: ObservationFields, fallbackUnit: CanonicalKnowledgeUnit, createdAt: string,
) {
  const { unitKey, learnerId } = fields;
  const unit = knowledge.getKnowledgeUnit(unitKey);
  const skillDimension = fields.skillDimension ?? (unit ?? fallbackUnit).expectedSkills[0] ?? 'general';
  const observation: TeachingObservation = { ...fields, observationId: `obs_${randomUUID()}`, createdAt, skillDimension };
  if (!unit) knowledge.upsertKnowledgeUnit(fallbackUnit);
  knowledge.appendObservation(observation);
  const existing = knowledge.getDimensionalMastery(learnerId, unitKey, skillDimension);
  const transition = applyTeachingObservation(existing, observation, {
    trapId, misconceptionId: misconceptionId(learnerId, unitKey, trapId ?? observation.observationId),
  });
  knowledge.upsertDimensionalMastery(transition.state);
  if (transition.misconception) knowledge.recordMisconception(transition.misconception);
  return observation;
}

type AttemptLink = Partial<Pick<ObjectivePracticeAttempt,
  'unitKey' | 'skillDimension' | 'assessmentWeight' | 'trapId' | 'patternSummary' | 'sourceAnchor'>> & { unitKeys?: string[] };
type BankQuestion = BankData['questions'][number] & Pick<AttemptLink,
  'skillDimension' | 'trapId' | 'patternSummary'> & { knowledgeUnitKeys?: string[] };
const linkTextFields = ['skillDimension', 'trapId', 'patternSummary'] as const;

function validLinkText(link: Partial<Record<typeof linkTextFields[number], unknown>>) {
  return linkTextFields.every(key => link[key] === undefined || isText(link[key]));
}

async function loadBanks(directory: string) {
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

function syncAttempts(
  knowledge: KnowledgeStore, { learnerId, attempts }: PracticeAttemptsSyncRequest, banks: Awaited<ReturnType<typeof loadBanks>>,
): PracticeAttemptsSyncResponse {
  const seen = new Set(knowledge.listDimensionalMastery(learnerId).flatMap(state => state.evidenceIds));
  const questionKey = (bankId: string, questionId: string) => JSON.stringify([bankId, questionId]);
  const questions = new Map(banks.flatMap(({ bank }) => (bank.questions as BankQuestion[])
    .filter(question => validLinkText(question) && (!question.knowledgeUnitKeys || isTextList(question.knowledgeUnitKeys)))
    .map(question => [questionKey(bank.bankId, question.id), { question, meta: bank.meta }] as const)));
  const acceptedAttemptIds: string[] = [];
  const duplicates = new Set<string>();
  for (const attempt of attempts as (PracticeAttemptsSyncRequest['attempts'][number] & AttemptLink)[]) {
    if (seen.has(attempt.attemptId)) {
      duplicates.add(attempt.attemptId);
      continue;
    }
    const { question, meta } = questions.get(questionKey(attempt.bankId, attempt.questionId)) ?? {};
    const linkedKeys = attempt.unitKeys?.length ? attempt.unitKeys : attempt.unitKey ? [attempt.unitKey] : undefined;
    const bankKeys = (question?.knowledgeUnitKeys?.length ? question.knowledgeUnitKeys : question?.canonicalUnitKeys)?.filter(isText);
    const unitKeys = linkedKeys ?? (bankKeys?.length ? bankKeys : [`practice.${attempt.bankId}.${attempt.questionId}`]);
    const trapId = attempt.trapId ?? question?.trapId;
    for (const unitKey of new Set(unitKeys)) {
      const unit = knowledge.getKnowledgeUnit(unitKey);
      const skillDimension = attempt.skillDimension ?? question?.skillDimension ?? question?.skillTags?.find(isText)
        ?? unit?.expectedSkills[0] ?? 'general';
      if (!unit) knowledge.upsertKnowledgeUnit(makeKnowledgeUnit(unitKey, skillDimension, {
        subjectId: meta?.subjectId || undefined, curriculumId: meta?.curriculumId || undefined, unitId: meta?.unitId || undefined,
      }));
      const existing = knowledge.getDimensionalMastery(learnerId, unitKey, skillDimension);
      const transition = applyObjectivePracticeAttempt(existing, {
        ...attempt, learnerId, unitKey, skillDimension, trapId,
        assessmentWeight: attempt.assessmentWeight ?? question?.assessmentWeight ?? (meta?.isUnitTest ? 'unit_test' : undefined),
        patternSummary: attempt.patternSummary ?? question?.patternSummary,
        sourceAnchor: attempt.sourceAnchor ?? question?.sourceAnchor,
        misconceptionId: misconceptionId(learnerId, unitKey, trapId ?? attempt.questionId),
      });
      knowledge.upsertDimensionalMastery(transition.state);
      if (transition.misconception) knowledge.recordMisconception(transition.misconception);
    }
    seen.add(attempt.attemptId);
    acceptedAttemptIds.push(attempt.attemptId);
  }
  return { acceptedAttemptIds, duplicateAttemptIds: [...duplicates] };
}

const getRoutes = new Set(['/api/practice/today', '/api/learner/ledger', '/api/knowledge/units']);
const postRoutes = new Set(['/api/practice/attempts/sync', '/api/observations/quick-log']);
const banksPath = '/api/practice/banks/';

export function createKnowledgeApi({ getStore, practiceBanksDir, jsonBody, send }: {
  getStore: () => LocalDataStore;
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
    const { knowledge } = store;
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
        const plan = knowledge.getActiveWeeklyPlan(curriculumId);
        const inCurriculum = (unitKey: string) => {
          const unit = knowledge.getKnowledgeUnit(unitKey);
          return !unit?.curriculumId || unit.curriculumId === curriculumId;
        };
        const due = knowledge.listDueReviewStates(learnerId, asOfIso).filter(({ unitKey }) => inCurriculum(unitKey));
        const weak = knowledge.listDimensionalMastery(learnerId)
          .filter(({ status, unitKey }) => (status === 'unstable' || status === 'review_due') && inCurriculum(unitKey));
        const dueReviewUnitKeys = [...new Set(rankForgettingQueue([...due, ...weak], asOfIso).map(({ state }) => state.unitKey))];
        const banks = (await loadBanks(practiceBanksDir)).flatMap(({ file, bank, zipFile }) =>
          bank.meta?.curriculumId && bank.meta.curriculumId !== curriculumId ? [] : [{
            bankId: bank.bankId, version: bank.version, dataPath: banksPath + encodeURIComponent(file),
            questionCount: bank.questions.length,
            ...(zipFile && { zipPath: banksPath + encodeURIComponent(zipFile) }),
          }]);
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
        for (const attempt of syncRequest.attempts as (PracticeAttemptsSyncRequest['attempts'][number] & AttemptLink)[]) {
          if (!validLinkText(attempt) || (attempt.unitKey !== undefined && !isText(attempt.unitKey))
              || (attempt.unitKeys !== undefined && !isTextList(attempt.unitKeys))
              || (attempt.assessmentWeight !== undefined
                && !['daily_practice', 'reading_quiz', 'unit_test'].includes(attempt.assessmentWeight))) {
            throw requestError('Invalid practice attempt metadata');
          }
          if (attempt.sourceAnchor !== undefined) requireContract('sourceAnchor', attempt.sourceAnchor);
        }
        const banks = await loadBanks(practiceBanksDir);
        send(res, 200, writeKnowledge(store, writer => syncAttempts(writer, syncRequest, banks)));
        break;
      }
      case '/api/observations/quick-log': {
        const { displayText, subjectId, curriculumId, unitId, unitType, meaningBrief, tier, trapId, ...body } = await jsonBody(req);
        const payload = { learnerId: localLearnerId, ...body } as ObservationFields;
        requireContract('quickLogObservationRequest', payload);
        if (trapId !== undefined && !isText(trapId)) throw requestError('Invalid trapId');
        const { learnerId, unitKey, skillDimension, channel, polarity, note, anchor, sessionId } = payload;
        const fields = { learnerId, unitKey, skillDimension, channel, polarity, note, anchor, sessionId, trapId };
        const candidate = makeKnowledgeUnit(unitKey, skillDimension ?? 'listening_comprehension', {
          displayText, subjectId: subjectId === undefined ? 'english' : subjectId, curriculumId, unitId,
          unitType: unitType === undefined ? 'chunk' : unitType, meaningBrief, tier,
        } as Partial<CanonicalKnowledgeUnit>);
        requireContract('canonicalKnowledgeUnit', candidate);
        const observation = writeKnowledge(store, writer =>
          recordTeachingObservation(writer, fields, candidate, new Date().toISOString()));
        send(res, 201, { observation });
        break;
      }
      case '/api/learner/ledger': {
        const query = { learnerId, ...filters, unitKey: param('unitKey'), skillDimension: param('skillDimension') };
        requireContract('learnerLedgerQuery', query);
        send(res, 200, knowledge.readLearnerLedger(query as LearnerLedgerQuery));
        break;
      }
      case '/api/knowledge/units': {
        const q = param('q')?.trim();
        const units = q ? knowledge.searchKnowledgeUnits(`"${q.replaceAll('"', '""')}"*`, filters)
          : knowledge.listKnowledgeUnits(filters);
        send(res, 200, { units, learnerId });
        break;
      }
    }
    return true;
  };
}
