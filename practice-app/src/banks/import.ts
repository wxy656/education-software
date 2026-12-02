import { AsyncUnzipInflate, Unzip } from 'fflate';
import { loadBank, resourceUrl } from './index';
import type { AudioKind, BankData, LocalBankEntry } from '@education-software/contracts/practice';
import type { Storage } from '../storage/index';

interface BankManifest {
  formatVersion: number;
  bankId: string;
  version: string;
  name: string;
  description?: string;
}

const textDecoder = new TextDecoder();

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
  if (typeof data?.bankId !== 'string' || !data.bankId.trim() ||
      typeof data.version !== 'string' || !data.version.trim() ||
      !Array.isArray(data.questions) || !data.questions.length ||
      data.questions.some((question) => !Number.isInteger(question?.revision))) {
    throw new Error('JSON 题库缺少标识、版本或有效题目');
  }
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
  let failure: unknown = null;
  let count = 0;
  const base = `_local-banks/${installId}/`;
  const archive = new Unzip((entry) => {
    const name = entry.name;
    if (!['bank-manifest.json', 'questions.json'].includes(name) &&
        !/^audio\/[A-Za-z0-9._/-]+\.mp3$/.test(name)) {
      failure = new Error(`题库包包含不支持的文件：${name}`);
      entry.ondata = () => {};
      entry.start();
      return;
    }
    if (name.includes('..') || files.has(name)) {
      failure = new Error(`题库包文件名重复或无效：${name}`);
      entry.ondata = () => {};
      entry.start();
      return;
    }
    const chunks: BlobPart[] = [];
    let completed!: () => void;
    completions.push(new Promise<void>((resolve) => { completed = resolve; }));
    entry.ondata = (error, chunk, final) => {
      if (error) { failure = error; completed(); return; }
      chunks.push(chunk);
      if (!final) return;
      const blob = new Blob(chunks, { type: name.endsWith('.mp3') ? 'audio/mpeg' : 'application/json' });
      files.add(name);
      if (name.endsWith('.json')) documents.set(name, blob);
      const task = cache.put(resourceUrl(`${base}${name}`), new Response(blob)).then(() => {
        count += 1;
        onProgress(count);
      }).catch((error) => { failure = error; });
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
      while (pending.size >= 24) await Promise.race(pending);
    }
    archive.push(new Uint8Array(), true);
    await Promise.all(completions);
    if (failure) throw failure;
    const manifestBlob = documents.get('bank-manifest.json');
    const questionsBlob = documents.get('questions.json');
    if (!manifestBlob || !questionsBlob) throw new Error('题库包缺少 manifest 或题目');
    const manifest: BankManifest = JSON.parse(textDecoder.decode(await manifestBlob.arrayBuffer()));
    const data: BankData = JSON.parse(textDecoder.decode(await questionsBlob.arrayBuffer()));
    if (manifest.formatVersion !== 1 || !/^[a-z0-9][a-z0-9-]*$/.test(manifest.bankId) ||
        !/^[A-Za-z0-9._-]+$/.test(manifest.version) ||
        data.bankId !== manifest.bankId || data.version !== manifest.version ||
        !Array.isArray(data.questions) || !data.questions.length) throw new Error('题库包信息不完整或版本不匹配');
    for (const question of data.questions) {
      if (!question.id || !question.revision || !question.stem?.trim() ||
          !question.correctOptionIds?.length || !question.options?.length) {
        throw new Error(`题目 ${question.id ?? '?'} 缺少必要内容`);
      }
      for (const [kind, oldPath] of Object.entries(question.audio ?? {})) {
        const name = `audio/${oldPath.split('/').at(-1)}`;
        if (!files.has(name)) throw new Error(`缺少音频：${name}`);
        question.audio![kind as AudioKind] = `${base}${name}`;
      }
    }
    return await installQuestions(cache, installId, data, storage, manifest.name, manifest.description);
  } catch (error) {
    await caches.delete(cacheName);
    throw error;
  }
}
