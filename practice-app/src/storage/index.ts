import { debugLog } from '../debug';
import type { LocalBankEntry, Question } from '../banks/index';

const DB_NAME = 'shuati-learning';
const DB_VERSION = 2;

export type KeyAction = 'optionA' | 'optionB' | 'optionC' | 'optionD' | 'optionE' | 'optionF'
  | 'previous' | 'next' | 'replay' | 'submit' | 'scrollUp' | 'scrollDown'
  | 'optionPrevious' | 'optionNext' | 'optionToggle' | 'back' | 'redo';

export interface Settings {
  fontSize: number;
  autoQuestion: boolean;
  autoExplanation: boolean;
  rate: number;
  lastBankId: string | null;
  keyMap: Partial<Record<KeyAction, string | null>>;
}

type SavedSettings = Partial<Omit<Settings, 'keyMap'>> & {
  keyMap?: Settings['keyMap'] & { cancel?: string | null };
};

interface QuestionRecord {
  bankId: string;
  questionId: string;
  revision: Question['revision'];
}

export interface QuestionState extends QuestionRecord {
  isCorrect: boolean;
  submittedAt: string;
}

export interface Attempt extends QuestionState {
  selectedOptionIds: string[];
}

export interface Progress {
  bankId: string;
  questionId: string | null;
}

export interface WrongItem extends QuestionRecord {
  active: boolean;
  updatedAt: string;
}

export type Storage = ReturnType<typeof createStorage>;

function requestResult<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

export function createStorage() {
  let database: Promise<IDBDatabase> | null;

  function openDatabase() {
    if (!database) {
      const pending = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('attempts')) db.createObjectStore('attempts', { keyPath: 'attemptId' });
          if (!db.objectStoreNames.contains('questionStates')) {
            const states = db.createObjectStore('questionStates', { keyPath: ['bankId', 'questionId'] });
            states.createIndex('bankId', 'bankId');
          }
          if (!db.objectStoreNames.contains('progress')) db.createObjectStore('progress', { keyPath: 'bankId' });
          if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'key' });
          if (!db.objectStoreNames.contains('bankCatalog')) db.createObjectStore('bankCatalog', { keyPath: 'bankId' });
          if (!db.objectStoreNames.contains('wrongBook')) {
            const wrongBook = db.createObjectStore('wrongBook', { keyPath: ['bankId', 'questionId'] });
            const states = request.transaction!.objectStore('questionStates').openCursor();
            states.onsuccess = () => {
              const cursor = states.result;
              if (!cursor) return;
              const item: QuestionState = cursor.value;
              if (!item.isCorrect) wrongBook.put({
                bankId: item.bankId, questionId: item.questionId, revision: item.revision,
                active: true, updatedAt: item.submittedAt,
              });
              cursor.continue();
            };
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          db.onclose = () => { if (database === pending) database = null; };
          db.onversionchange = () => {
            db.close();
            if (database === pending) database = null;
          };
          resolve(db);
        };
        request.onerror = () => {
          if (database === pending) database = null;
          reject(request.error);
        };
      });
      database = pending;
    }
    return database;
  }

  async function openTransaction(stores: string | string[], mode: IDBTransactionMode = 'readonly') {
    const pending = openDatabase();
    const db = await pending;
    try {
      return db.transaction(stores, mode);
    } catch (error) {
      if ((error as DOMException).name !== 'InvalidStateError') throw error;
      if (database === pending) database = null;
      return (await openDatabase()).transaction(stores, mode);
    }
  }

  async function readSettings() {
    const transaction = await openTransaction('settings');
    const item = await requestResult<{ key: 'app'; value: SavedSettings } | undefined>(
      transaction.objectStore('settings').get('app'),
    );
    return item?.value ?? null;
  }

  async function saveSettings(value: Settings) {
    const transaction = await openTransaction('settings', 'readwrite');
    const done = transactionDone(transaction);
    transaction.objectStore('settings').put({ key: 'app', value });
    await done;
  }

  async function readBankState(bankId: string) {
    const transaction = await openTransaction(['questionStates', 'progress', 'wrongBook']);
    const states = requestResult<QuestionState[]>(transaction.objectStore('questionStates').index('bankId').getAll(bankId));
    const progress = requestResult<Progress | undefined>(transaction.objectStore('progress').get(bankId));
    const wrong = requestResult<WrongItem[]>(transaction.objectStore('wrongBook').getAll());
    const [savedStates, savedProgress, wrongItems] = await Promise.all([states, progress, wrong]);
    return { states: savedStates, progress: savedProgress,
      wrong: wrongItems.filter((item) => item.bankId === bankId) };
  }

  async function readCatalog() {
    const transaction = await openTransaction('bankCatalog');
    return requestResult<LocalBankEntry[]>(transaction.objectStore('bankCatalog').getAll());
  }

  async function saveCatalog(entry: LocalBankEntry) {
    const transaction = await openTransaction('bankCatalog', 'readwrite');
    const done = transactionDone(transaction);
    transaction.objectStore('bankCatalog').put(entry);
    await done;
  }

  async function removeCatalog(bankId: string) {
    const transaction = await openTransaction('bankCatalog', 'readwrite');
    const done = transactionDone(transaction);
    transaction.objectStore('bankCatalog').delete(bankId);
    await done;
  }

  async function setWrong(items: WrongItem[]) {
    const transaction = await openTransaction('wrongBook', 'readwrite');
    const done = transactionDone(transaction);
    for (const item of items) transaction.objectStore('wrongBook').put(item);
    await done;
  }

  async function saveProgress(progress: Progress) {
    const transaction = await openTransaction('progress', 'readwrite');
    const done = transactionDone(transaction);
    transaction.objectStore('progress').put(progress);
    await done;
  }

  async function saveAttempt(attempt: QuestionState, progress: Progress) {
    const transaction = await openTransaction(['questionStates', 'progress', 'wrongBook'], 'readwrite');
    const done = transactionDone(transaction);
    transaction.objectStore('questionStates').put({
      bankId: attempt.bankId,
      questionId: attempt.questionId,
      revision: attempt.revision,
      isCorrect: attempt.isCorrect,
      submittedAt: attempt.submittedAt,
    });
    transaction.objectStore('progress').put(progress);
    if (!attempt.isCorrect) transaction.objectStore('wrongBook').put({
      bankId: attempt.bankId, questionId: attempt.questionId,
      revision: attempt.revision, active: true, updatedAt: attempt.submittedAt,
    });
    await done;
    debugLog('作答写入', {
      bankId: attempt.bankId, questionId: attempt.questionId, isCorrect: attempt.isCorrect,
      progressQuestionId: progress.questionId,
    });
  }

  async function resetBank(bankId: string, questionId: string) {
    const transaction = await openTransaction(['attempts', 'questionStates', 'progress'], 'readwrite');
    const done = transactionDone(transaction);
    transaction.objectStore('progress').put({ bankId, questionId });
    const states = transaction.objectStore('questionStates').index('bankId').openCursor(bankId);
    states.onsuccess = () => {
      const cursor = states.result;
      if (cursor) { cursor.delete(); cursor.continue(); }
    };
    const attempts = transaction.objectStore('attempts').openCursor();
    attempts.onsuccess = () => {
      const cursor = attempts.result;
      if (cursor) {
        if (cursor.value.bankId === bankId) cursor.delete();
        cursor.continue();
      }
    };
    await done;
  }

  return { readSettings, saveSettings, readBankState, readCatalog, saveCatalog, removeCatalog,
    setWrong, saveProgress, saveAttempt, resetBank };
}
