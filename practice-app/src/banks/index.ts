import { debugLog } from '../debug';
import { recordLog } from '../log/index';

import type { BankData, BankEntry, Question } from '@education-software/contracts/practice';

export type Bank = BankEntry & {
  questions: Question[];
  meta?: BankData['meta'];
  positionById: Map<string, number>;
  positionByDisplayNumber: Map<string, number>;
};

const loadedBanks = new Map<string, Bank>();

export function resourceUrl(path: string) {
  return new URL(path, new URL(import.meta.env?.BASE_URL ?? './', document.baseURI));
}

async function readJson<T>(path: string): Promise<T> {
  const response = path.startsWith('_local-banks/')
    ? await caches.match(resourceUrl(path))
    : await fetch(resourceUrl(path));
  if (!response) throw new Error(`本机题库资源缺失：${path}`);
  if (!response.ok) {
    throw new Error(`无法读取题库资源：${path}（HTTP ${response.status}）`);
  }
  return response.json();
}

export async function loadBankIndex() {
  const index = await readJson<{ banks: BankEntry[] }>('banks/index.json');
  return index.banks;
}

export async function loadBank(entry: BankEntry): Promise<Bank> {
  const key = `${entry.bankId}@${entry.version}@${entry.dataPath}`;
  const cached = loadedBanks.get(key);
  if (cached) return cached;

  const data = await readJson<BankData>(entry.dataPath);
  if (data.bankId !== entry.bankId || data.version !== entry.version) {
    throw new Error(`题库「${entry.name}」的 ID 或版本与索引不一致`);
  }
  if (!Array.isArray(data.questions)) {
    throw new Error(`题库「${entry.name}」缺少题目列表`);
  }

  const positionById = new Map<string, number>();
  const positionByDisplayNumber = new Map<string, number>();
  for (const [position, question] of data.questions.entries()) {
    const label = question.displayNumber || question.id || position + 1;
    if (!question.id || !question.displayNumber || !question.stem?.trim() ||
        !Array.isArray(question.options) || !question.options.length ||
        !Array.isArray(question.correctOptionIds) || !question.correctOptionIds.length) {
      throw new Error(`题库「${entry.name}」第 ${label} 题缺少题干、选项或标准答案`);
    }
    const optionIds = new Set(question.options.map((option) => option.id));
    if (!['single', 'multiple'].includes(question.type) ||
        (question.type === 'single' && question.correctOptionIds.length !== 1) ||
        question.correctOptionIds.some((id) => !optionIds.has(id))) {
      throw new Error(`题库「${entry.name}」第 ${label} 题的题型或标准答案与选项不匹配`);
    }
    if (positionById.has(question.id) || positionByDisplayNumber.has(question.displayNumber)) {
      throw new Error(`题库「${entry.name}」第 ${label} 题的 ID 或展示题号重复`);
    }
    positionById.set(question.id, position);
    positionByDisplayNumber.set(question.displayNumber, position);
  }

  const bank: Bank = { ...entry, questions: data.questions, meta: data.meta, positionById, positionByDisplayNumber };
  loadedBanks.set(key, bank);
  debugLog('题库加载', { bankId: entry.bankId, version: entry.version, count: bank.questions.length });
  recordLog('题库加载', { bankId: entry.bankId, version: entry.version, count: bank.questions.length });
  return bank;
}

export function collectBankMediaPaths(bank: Pick<Bank, 'questions'>): { audioPaths: string[]; imagePaths: string[] } {
  const audioPaths = new Set<string>();
  const imagePaths = new Set<string>();
  for (const question of bank.questions) {
    if (question.audio?.question) audioPaths.add(question.audio.question);
    if (question.audio?.explanation) audioPaths.add(question.audio.explanation);
    if (question.stemImage) imagePaths.add(question.stemImage);
    for (const option of question.options) {
      if (option.audio) audioPaths.add(option.audio);
      if (option.image) imagePaths.add(option.image);
    }
  }
  return { audioPaths: [...audioPaths], imagePaths: [...imagePaths] };
}

export function findQuestionById(bank: Bank, questionId: string) {
  const position = bank.positionById.get(questionId);
  return position === undefined ? null : bank.questions[position];
}

export function findQuestionPosition(bank: Bank, displayNumber: string) {
  return bank.positionByDisplayNumber.get(displayNumber) ?? -1;
}
