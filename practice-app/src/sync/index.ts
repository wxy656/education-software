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
  questionCount: number;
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

export async function fetchTodayPractice(config: LanSyncConfig, fetchImpl = fetch): Promise<TodayPracticeSummary> {
  const query = new URLSearchParams({ curriculumId: config.curriculumId });
  const learnerId = config.learnerId?.trim();
  if (learnerId) query.set('learnerId', learnerId);
  const response = await fetchImpl(`${config.serverUrl}/api/practice/today?${query}`);
  if (!response.ok) throw new Error(`获取今日题包失败：HTTP ${response.status}`);
  return response.json();
}

export async function syncAttemptsToServer(
  config: LanSyncConfig, attempts: readonly (Attempt & { attemptId?: string })[], fetchImpl = fetch,
): Promise<SyncAttemptsSummary> {
  const learnerId = config.learnerId?.trim() || (await fetchTodayPractice(config, fetchImpl)).learnerId;
  const payload = attempts.flatMap(({ attemptId, bankId, questionId, revision, submittedAt, selectedOptionIds, isCorrect }) =>
    attemptId ? [{ attemptId, bankId, questionId, revision, submittedAt, selectedOptionIds, isCorrect }] : []);
  const response = await fetchImpl(`${config.serverUrl}/api/practice/attempts/sync`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ learnerId, attempts: payload }),
  });
  if (!response.ok) throw new Error(`回传刷题记录失败：HTTP ${response.status}`);
  const { acceptedAttemptIds, duplicateAttemptIds }: Omit<SyncAttemptsSummary, 'learnerId'> = await response.json();
  return { acceptedAttemptIds, duplicateAttemptIds, learnerId };
}
