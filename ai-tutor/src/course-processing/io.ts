import { randomUUID } from 'node:crypto';
import { open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';

export function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export async function isFile(file: string) {
  try {
    return (await stat(file)).isFile();
  } catch (error) {
    if (!isMissing(error)) throw error;
    return false;
  }
}

export async function readOptional(file: string): Promise<Buffer | undefined> {
  try {
    return await readFile(file);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

export async function readJson(file: string, optional = false): Promise<unknown> {
  const bytes = optional ? await readOptional(file) : await readFile(file);
  if (!bytes) return undefined;
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new Error(`Invalid JSON in ${file}`, { cause: error });
  }
}

export function jsonText(value: unknown) {
  return JSON.stringify(value, null, 2);
}

export async function replaceFile(file: string, contents: string) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents);
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function writeJson(file: string, value: unknown) {
  return replaceFile(file, jsonText(value));
}

export async function withWriteLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  const lock = await open(file, 'wx').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') {
      throw new Error(`Course processing is locked at ${file}. Wait for the other run to finish, or remove a stale lock after confirming it has stopped.`);
    }
    throw error;
  });
  try {
    return await work();
  } finally {
    await lock.close();
    await rm(file);
  }
}

export function isoNow() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function secondsToMs(seconds: number) {
  const ms = Math.max(0, seconds * 1000);
  const rounded = Math.round(ms);
  // Match Python's half-to-even rounding at exact half milliseconds.
  return ms % 1 === 0.5 && rounded % 2 === 1 ? rounded - 1 : rounded;
}
