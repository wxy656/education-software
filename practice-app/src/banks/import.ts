import { AsyncUnzipInflate, Unzip, type UnzipFile } from 'fflate';
import { loadBank, resourceUrl } from './index';
import type { BankData, LocalBankEntry } from '@education-software/contracts/practice';
import type { Storage } from '../storage/index';

interface BankManifest {
  formatVersion: number;
  bankId: string;
  version: string;
  name: string;
  description?: string;
}

export const MAX_IMAGE_BYTES = 300 * 1024;

export function mimeTypeForBankEntry(name: string): string | null {
  if (name.split('/').includes('..')) return null;
  if (name === 'bank-manifest.json' || name === 'questions.json') return 'application/json';
  if (/^audio\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.mp3$/i.test(name)) return 'audio/mpeg';
  if (!/^images\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.(?:webp|png|jpe?g)$/i.test(name)) return null;
  const extension = name.split('.').at(-1)!.toLowerCase();
  return `image/${extension === 'jpg' ? 'jpeg' : extension}`;
}

const normalizePath = (path: string) => path.split('/').filter((part) => part !== '.').join('/');

function validateBankData(data: BankData, zip?: { base: string; files: Set<string> }) {
  if (typeof data?.bankId !== 'string' || !data.bankId.trim() ||
      typeof data.version !== 'string' || !data.version.trim() ||
      !Array.isArray(data.questions) || !data.questions.length) {
    throw new Error('JSON 题库缺少标识、版本或有效题目');
  }
  const { meta } = data;
  if (meta !== undefined && (!meta || typeof meta !== 'object' || Array.isArray(meta) ||
      (meta.language !== undefined && typeof meta.language !== 'string') ||
      (meta.subjectId !== undefined && typeof meta.subjectId !== 'string'))) {
    throw new Error('题库元数据无效');
  }

  function mediaPath(path: string, directory: 'audio' | 'images', legacy = false) {
    const label = directory === 'audio' ? '音频' : '图片';
    if (typeof path !== 'string' || !/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(path) ||
        path.split('/').includes('..')) throw new Error(`${label}路径无效：${path}`);
    const normalized = normalizePath(path);
    const fallback = `${directory}/${normalized.split('/').at(-1)}`;
    if (!mimeTypeForBankEntry(fallback)) throw new Error(`${label}路径无效：${path}`);
    if (!zip) return path;
    if (normalized.toLowerCase().startsWith(`${directory}/`) && zip.files.has(normalized)) {
      return `${zip.base}${normalized}`;
    }
    if (legacy && zip.files.has(fallback)) return `${zip.base}${fallback}`;
    throw new Error(`缺少${label}：${path}`);
  }

  for (const question of data.questions) {
    if (!Number.isInteger(question?.revision) || !Array.isArray(question.options) ||
        (question.autoPlayCount !== undefined && (!Number.isInteger(question.autoPlayCount) || question.autoPlayCount < 0)) ||
        (question.readOptionsOnFocus !== undefined && typeof question.readOptionsOnFocus !== 'boolean') ||
        (question.audioLocale !== undefined && typeof question.audioLocale !== 'string')) {
      throw new Error(`题目 ${question?.id ?? '?'} 内容无效`);
    }
    if (question.audio !== undefined) {
      if (!question.audio || typeof question.audio !== 'object' || Array.isArray(question.audio)) {
        throw new Error(`题目 ${question.id} 音频无效`);
      }
      for (const kind of ['question', 'explanation'] as const) {
        const path = question.audio[kind];
        if (path === undefined) continue;
        const resolved = mediaPath(path, 'audio', true);
        if (zip) question.audio[kind] = resolved;
      }
    }
    if (question.stemImage !== undefined) {
      const resolved = mediaPath(question.stemImage, 'images');
      if (zip) question.stemImage = resolved;
    }
    for (const option of question.options) {
      if (!option || typeof option.id !== 'string' || typeof option.label !== 'string' || typeof option.text !== 'string') {
        throw new Error(`题目 ${question.id} 选项无效`);
      }
      if (option.image !== undefined) {
        const resolved = mediaPath(option.image, 'images');
        if (zip) option.image = resolved;
      }
      if (option.audio !== undefined) {
        const resolved = mediaPath(option.audio, 'audio');
        if (zip) option.audio = resolved;
      }
    }
  }
}

async function installQuestions(
  cache: Cache, installId: string, data: BankData, storage: Pick<Storage, 'saveCatalog'>,
  name: string, description = '本机导入的完整题库',
) {
  const dataPath = `_local-banks/${installId}/questions.json`;
  await cache.put(resourceUrl(dataPath), new Response(JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json' },
  }));
  const entry: LocalBankEntry = {
    bankId: data.bankId, version: data.version, name, description,
    questionCount: data.questions.length, dataPath, installId, local: true, cacheName: `shuati-local-${installId}`,
  };
  await loadBank(entry);
  await storage.saveCatalog(entry);
  return entry;
}

export async function importBankJson(
  fileOrData: Blob | string | BankData, storage: Pick<Storage, 'saveCatalog'>,
) {
  const data: BankData = fileOrData instanceof Blob ? JSON.parse(await fileOrData.text())
    : typeof fileOrData === 'string' ? JSON.parse(fileOrData) : fileOrData;
  validateBankData(data);
  const installId = crypto.randomUUID();
  const cacheName = `shuati-local-${installId}`;
  const cache = await caches.open(cacheName);
  try {
    return await installQuestions(cache, installId, data, storage,
      (typeof data.title === 'string' && data.title.trim()) || data.bankId);
  } catch (error) {
    await caches.delete(cacheName);
    throw error;
  }
}

async function* zipChunks(source: Blob | Response) {
  if (source instanceof Blob) {
    for (let offset = 0; offset < source.size; offset += 1024 * 1024) {
      yield new Uint8Array(await source.slice(offset, offset + 1024 * 1024).arrayBuffer());
    }
  } else {
    const reader = source.body!.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        yield value;
      }
    } finally {
      reader.releaseLock();
    }
  }
}

export async function importBankZip(
  source: Blob | Response, storage: Pick<Storage, 'saveCatalog'>, onProgress: (count: number) => void,
) {
  const installId = crypto.randomUUID();
  const cacheName = `shuati-local-${installId}`;
  const cache = await caches.open(cacheName);
  const files = new Set<string>();
  const documents = new Map<string, Blob>();
  const pending = new Set<Promise<void>>();
  const completions: Promise<void>[] = [];
  const inflating = new Set<UnzipFile>();
  let failure: unknown = null;
  let count = 0;
  const base = `_local-banks/${installId}/`;
  const archive = new Unzip((entry) => {
    if (failure) throw failure;
    const type = mimeTypeForBankEntry(entry.name);
    if (!type) throw new Error(`题库包包含不支持的文件：${entry.name}`);
    const name = normalizePath(entry.name);
    if (files.has(name)) throw new Error(`题库包文件名重复：${name}`);
    files.add(name);
    const image = type.startsWith('image/');
    const oversized = () => new Error(`图片超过 300KB 上限：${entry.name}`);
    if (image && entry.originalSize !== undefined && entry.originalSize > MAX_IMAGE_BYTES) throw oversized();
    const chunks: BlobPart[] = [];
    let size = 0;
    let completed!: () => void;
    completions.push(new Promise<void>((resolve) => { completed = resolve; }));
    inflating.add(entry);
    entry.ondata = (error, chunk, final) => {
      size += chunk?.byteLength ?? 0;
      if (failure || error || (image && size > MAX_IMAGE_BYTES)) {
        failure ??= error ?? oversized();
        entry.terminate();
        inflating.delete(entry);
        completed();
        return;
      }
      chunks.push(chunk);
      if (!final) return;
      inflating.delete(entry);
      const blob = new Blob(chunks, { type });
      if (type === 'application/json') documents.set(name, blob);
      const task = cache.put(resourceUrl(`${base}${name}`), new Response(blob)).then(() => {
        count += 1;
        onProgress(count);
      }).catch((error) => { failure ??= error; });
      pending.add(task);
      task.finally(() => { pending.delete(task); completed(); });
    };
    entry.start();
  });
  archive.register(AsyncUnzipInflate);
  try {
    for await (const chunk of zipChunks(source)) {
      if (failure) throw failure;
      archive.push(chunk, false);
      if (failure) throw failure;
      while (pending.size >= 24) await Promise.race(pending);
    }
    if (failure) throw failure;
    archive.push(new Uint8Array(), true);
    await Promise.all(completions);
    if (failure) throw failure;
    const manifestBlob = documents.get('bank-manifest.json');
    const questionsBlob = documents.get('questions.json');
    if (!manifestBlob || !questionsBlob) throw new Error('题库包缺少 manifest 或题目');
    const manifest: BankManifest = JSON.parse(await manifestBlob.text());
    const data: BankData = JSON.parse(await questionsBlob.text());
    if (manifest?.formatVersion !== 1 || typeof manifest.bankId !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(manifest.bankId) || typeof manifest.version !== 'string' ||
        !/^[A-Za-z0-9._:-]+$/.test(manifest.version) || typeof manifest.name !== 'string' ||
        (manifest.description !== undefined && typeof manifest.description !== 'string') ||
        data?.bankId !== manifest.bankId || data.version !== manifest.version) {
      throw new Error('题库包信息不完整或版本不匹配');
    }
    validateBankData(data, { base, files });
    return await installQuestions(cache, installId, data, storage, manifest.name, manifest.description);
  } catch (error) {
    for (const entry of inflating) entry.terminate();
    await Promise.all(pending);
    await caches.delete(cacheName);
    throw error;
  }
}
