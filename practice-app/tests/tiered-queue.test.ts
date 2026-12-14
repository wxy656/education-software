import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import type { Bank } from '../src/banks/index';
import { buildTieredQueue, canJumpToPosition, injectReserveOnWrong } from '../src/practice/tiered-queue';
import { readBankQueueHints, saveBankQueueHints } from '../src/sync/index';

const questions = ['primary', 'conditional', 'reserve', 'reserve', 'reserve'].map((taskTier, i) => ({
  id: String(i), taskTier, canonicalUnitKeys: [i === 2 ? 'other' : 'boots'],
}));
const bank = { version: 'v1', questions, positionById: new Map(questions.map((q, i) => [q.id, i])) } as Bank;
const hints = { version: 'v1', activeQuestionIds: ['1', '0', '1', 'missing'],
  reserveQuestionIdsByConcept: { boots: ['0', '3', '4'], other: ['2'] } };

test('Shanghai poetry stays linear without queue hints', () => {
  const full = '../../_local-data/shanghai-poetry/v1/questions.json';
  const poetry = JSON.parse(readFileSync(existsSync(full) ? full : 'public/banks/sample/shanghai-poetry/v1/questions.json', 'utf8'));
  assert.equal(poetry.questions.length, existsSync(full) ? 1499 : 50);
  assert.equal(buildTieredQueue(poetry), null);
  assert.equal(buildTieredQueue({ ...bank, questions: [{ ...bank.questions[0], taskTier: undefined }] }), null);
});

test('jumps only reach active questions in a tiered bank', () => {
  const queue = buildTieredQueue(bank)!;
  assert.equal(canJumpToPosition(queue, 0), true);
  assert.equal(canJumpToPosition(queue, 1), false);
  assert.equal(canJumpToPosition(buildTieredQueue(bank, hints), 1), true);
  assert.equal(canJumpToPosition(queue, 3), false);
  injectReserveOnWrong(queue, bank.questions[0]);
  assert.equal(canJumpToPosition(queue, 3), true);
  assert.equal(canJumpToPosition(queue, 4), false);
  assert.ok(questions.every((_, position) => canJumpToPosition(null, position)));
});

test('active order is stable until a wrong answer consumes one matching reserve', () => {
  const queue = buildTieredQueue(bank, hints)!;
  assert.deepEqual(queue.positions, [1, 0]);
  assert.deepEqual(queue.reserveByConcept.get('boots'), [3, 4]);
  assert.equal(injectReserveOnWrong(queue, bank.questions[0]), 3);
  assert.deepEqual(queue.positions, [1, 0, 3]);
  assert.equal(injectReserveOnWrong(queue, bank.questions[0]), 4);
  assert.equal(injectReserveOnWrong(queue, bank.questions[0]), null);
  assert.deepEqual(queue.positions, [1, 0, 3, 4]);
});

test('offline fallback, empty active list and overlapping versions', () => {
  const queue = buildTieredQueue(bank)!;
  assert.deepEqual(queue.positions, [0]);
  assert.equal(injectReserveOnWrong(queue, bank.questions[0]), 3);
  assert.deepEqual(buildTieredQueue(bank, { version: 'v1', activeQuestionIds: [] })!.positions, []);
  assert.deepEqual(buildTieredQueue(bank, { version: 'old', activeQuestionIds: ['missing'] })!.positions, [0]);
  assert.deepEqual(buildTieredQueue(bank, { ...hints, version: 'old' })!.positions, [1, 0]);
  const conditionalOnly = {
    version: 'v1',
    questions: [{ id: 'c1', taskTier: 'conditional' }, { id: 'r1', taskTier: 'reserve' }],
    positionById: new Map([['c1', 0], ['r1', 1]]),
  } as unknown as Bank;
  assert.deepEqual(buildTieredQueue(conditionalOnly)!.positions, []);
});

test('queue hints persist, clear and tolerate invalid JSON', t => {
  const data = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    setItem: data.set.bind(data), getItem: data.get.bind(data), removeItem: data.delete.bind(data),
  } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage'); });
  saveBankQueueHints('week', hints);
  assert.deepEqual(readBankQueueHints('week'), hints);
  saveBankQueueHints('week', null);
  assert.equal(readBankQueueHints('week'), null);
  data.set('shuati-bank-queue:week', '{');
  assert.equal(readBankQueueHints('week'), null);
});
