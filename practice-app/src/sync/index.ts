import type { Attempt } from '@education-software/contracts/practice';

export interface LanSyncConfig {
  serverUrl: string;
  curriculumId: string;
  learnerId?: string;
}

export interface TodayPracticeBank {
  bankId: string;
  version: string;
  dataPath: string;
  zipPath?: string;
  activeQuestionIds?: string[];
  reserveQuestionIdsByConcept?: Record<string, string[]>;
  questionCount: number;
}

export interface BankQueueHints {
  version: string;
  activeQuestionIds: string[];
  reserveQuestionIdsByConcept?: Record<string, string[]>;
}

export function saveBankQueueHints(bankId: string, hints: BankQueueHints | null) {
  const key = `shuati-bank-queue:${bankId}`;
  if (hints) localStorage.setItem(key, JSON.stringify(hints));
  else localStorage.removeItem(key);
}

export function readBankQueueHints(bankId: string): BankQueueHints | null {
  try {
    const hints = JSON.parse(localStorage.getItem(`shuati-bank-queue:${bankId}`) ?? 'null');
    return Array.isArray(hints?.activeQuestionIds) ? hints : null;
  } catch {
    return null;
  }
}

export interface TodayPracticeSummary {
  learnerId: string;
  date: string;
  planId?: string;
  dueReviewUnitKeys: string[];
  banks: TodayPracticeBank[];
}

export interface SyncAttemptsSummary {
  acceptedAttemptIds: string[];
  duplicateAttemptIds: string[];
  learnerId: string;
}

const CONFIG_KEY = 'shuati-lan-sync';

export function normalizeServerUrl(raw: string): string {
  const value = raw.trim();
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (!url.username && !url.password && !/[?#]/.test(url.href)) return url.href.replace(/\/+$/, '');
    } catch {
      // Use the same input error for malformed URLs.
    }
  }
  throw new Error('请输入有效的 HTTP 或 HTTPS 服务端地址。');
}

export function readLanSyncConfig(): LanSyncConfig | null {
  try {
    const config: LanSyncConfig | null = JSON.parse(localStorage.getItem(CONFIG_KEY) ?? 'null');
    if (typeof config?.serverUrl !== 'string' || typeof config.curriculumId !== 'string' || !config.curriculumId.trim() ||
        (config.learnerId !== undefined && typeof config.learnerId !== 'string')) return null;
    return { ...config, serverUrl: normalizeServerUrl(config.serverUrl) };
  } catch {
    return null;
  }
}

export function saveLanSyncConfig(config: LanSyncConfig | null): void {
  if (!config) {
    localStorage.removeItem(CONFIG_KEY);
    return;
  }
  const curriculumId = config.curriculumId.trim();
  if (!curriculumId) throw new Error('请输入课程体系 ID。');
  const learnerId = config.learnerId?.trim() || undefined;
  const serverUrl = normalizeServerUrl(config.serverUrl);
  localStorage.setItem(CONFIG_KEY, JSON.stringify({ serverUrl, curriculumId, learnerId }));
}

export async function detectSameOriginSync(origin: string, pathname: string, fetchImpl = fetch): Promise<LanSyncConfig | null> {
  if (!pathname.startsWith('/practice')) return null;
  const fallbackCurriculum = 'power_up_l1';
  for (const [path, curriculum] of [
    ['/api/workspace/overview', null],
    [`/api/practice/today?curriculumId=${fallbackCurriculum}`, fallbackCurriculum],
  ] as const) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetchImpl(`${origin}${path}`, { signal: controller.signal, cache: 'no-store' });
      if (!response.ok) continue;
      const data = await response.json();
      // The today endpoint can omit the curriculum ID supplied in its query.
      const curriculumId = data?.curriculumId || data?.plan?.curriculumId || curriculum;
      const learnerId = data?.learnerId;
      if (typeof curriculumId === 'string' && curriculumId.trim() && typeof learnerId === 'string' && learnerId.trim()) {
        return { serverUrl: origin, curriculumId: curriculumId.trim(), learnerId: learnerId.trim() };
      }
    } catch {
      // A standalone or offline app can continue with its installed banks.
    } finally {
      clearTimeout(timeout);
    }
  }
  return null;
}

export async function fetchTodayPractice(config: LanSyncConfig, fetchImpl = fetch): Promise<TodayPracticeSummary> {
  const query = new URLSearchParams({ curriculumId: config.curriculumId });
  const learnerId = config.learnerId?.trim();
  if (learnerId) query.set('learnerId', learnerId);
  const response = await fetchImpl(`${config.serverUrl}/api/practice/today?${query}`, { cache: 'no-store' });
  if (!response.ok) throw new Error(`获取今日题包失败：HTTP ${response.status}`);
  return response.json();
}

export async function syncAttemptsToServer(
  config: LanSyncConfig, attempts: readonly (Attempt & { attemptId?: string })[], fetchImpl = fetch,
): Promise<SyncAttemptsSummary> {
  const learnerId = config.learnerId?.trim() || (await fetchTodayPractice(config, fetchImpl)).learnerId;
  const payload = attempts.flatMap(({
    attemptId, bankId, questionId, revision, submittedAt, selectedOptionIds, isCorrect,
    conceptIds, atomId, trapIds, skillDimension, interactionFormId, independence, verificationAspect, assessmentWeight, sourceAnchor,
  }) => attemptId ? [{
    attemptId, bankId, questionId, revision, submittedAt, selectedOptionIds, isCorrect,
    ...(conceptIds?.length && { conceptIds }),
    ...(atomId && { atomId }),
    ...(trapIds?.length && { trapIds }),
    ...(skillDimension && { skillDimension }),
    ...(interactionFormId && { interactionFormId }),
    ...(independence && { independence }),
    ...(verificationAspect && { verificationAspect }),
    ...(assessmentWeight && { assessmentWeight }),
    ...(sourceAnchor && { sourceAnchor }),
  }] : []);
  const response = await fetchImpl(`${config.serverUrl}/api/practice/attempts/sync`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ learnerId, attempts: payload }),
  });
  if (!response.ok) throw new Error(`回传刷题记录失败：HTTP ${response.status}`);
  const { acceptedAttemptIds, duplicateAttemptIds }: Omit<SyncAttemptsSummary, 'learnerId'> = await response.json();
  return { acceptedAttemptIds, duplicateAttemptIds, learnerId };
}
