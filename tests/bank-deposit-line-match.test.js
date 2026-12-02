// Record Cash Deposit: when the bank statement already shows an unrecorded money-in line of
// exactly the cash-with-accountant amount, that statement line is the proof of deposit and
// the slip photo becomes optional. matchingBankDepositLines finds those lines.
// Fake data only — no real names, accounts or amounts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { matchingBankDepositLines as match } from '../src/js/cash-pool.js';

const line = (id, amount, direction='in', status='unrecorded', date='2026-11-30') =>
  ({ id, amount, direction, status, date, narration:'POS DEP' });

test('an unrecorded money-in line of the exact amount matches', () => {
  const r = match([line('L1', 38550)], 38550);
  assert.deepEqual(r.map(l=>l.id), ['L1']);
});

test('money-out, resolved, ignored and needs_attention lines never match', () => {
  assert.deepEqual(match([line('L1',38550,'out')], 38550), []);
  assert.deepEqual(match([line('L2',38550,'in','resolved')], 38550), []);
  assert.deepEqual(match([line('L3',38550,'in','ignored')], 38550), []);
  assert.deepEqual(match([line('L4',38550,'in','needs_attention')], 38550), []);
});

test('amounts off by more than the rounding epsilon do not match', () => {
  assert.deepEqual(match([line('L1',38551)], 38550), []);
  assert.deepEqual(match([line('L2',38000)], 38550), []);
});

test('float rounding within half a naira still matches', () => {
  assert.deepEqual(match([line('L1',38550.4)], 38550).map(l=>l.id), ['L1']);
});

test('no deposit amount, or missing or junk entries, yields no matches', () => {
  assert.deepEqual(match([line('L1',38550)], 0), []);
  assert.deepEqual(match(null, 38550), []);
  assert.deepEqual(match(undefined, 38550), []);
  assert.deepEqual(match([null, undefined], 38550), []);
});

test('several matches come back newest first, so the freshest statement line leads', () => {
  const r = match([line('OLD',38550,'in','unrecorded','2026-10-04'), line('NEW',38550,'in','unrecorded','2026-11-30')], 38550);
  assert.deepEqual(r.map(l=>l.id), ['NEW','OLD']);
});
