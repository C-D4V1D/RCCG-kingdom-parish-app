// POST /api/income-correct/:id — the IT administrator corrects a saved Kingdom Sunday through the app
// (income-correct-20261213), instead of a direct database edit that skipped the Clerk's signal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequest } from '../functions/api/[[route]].js';
import { createD1 } from '../scripts/demo/d1-sqlite-adapter.mjs';
import { FINANCE_AUTH_HEADER, financeToken } from './finance-auth-helper.mjs';

function call(DB, path, method = 'GET', body, headers = FINANCE_AUTH_HEADER, waits = []) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  return onRequest({ request: new Request(`https://example.com/api/${path}`, init), env: { DB }, waitUntil: p => waits.push(p) })
    .then(async r => ({ status: r.status, body: JSON.parse(await r.text()) }));
}

const DAY = '2026-12-13';
async function freshDB() {
  const DB = createD1(':memory:');
  await call(DB, 'init');
  await DB.prepare(`INSERT INTO income (id,date,members_tithe,thanksgiving,slo,total_collection,bank_transfer_amount,direct_petty_cash,source,notes)
    VALUES ('INC-S1',?,30000,35000,16700,81700,10000,0,'sunday_collection','')`).bind(DAY).run();
  return DB;
}
const fix = { amounts: { thanksgiving: 0 }, reason: 'Annual Thanksgiving counted into the Sunday', pin: '0000' };

test('corrects the Sunday, keeps the other amounts, notes the change and records the moved amount', async () => {
  const DB = await freshDB();
  const r = await call(DB, 'income-correct/INC-S1', 'POST', { ...fix, moveToOther: { amount: 35000, label: 'Annual Thanksgiving' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.totalBefore, 81700);
  assert.equal(r.body.totalAfter, 46700);
  const row = await DB.prepare(`SELECT * FROM income WHERE id='INC-S1'`).first();
  assert.equal(row.thanksgiving, 0);
  assert.equal(row.members_tithe, 30000);
  assert.equal(row.slo, 16700);
  assert.equal(row.total_collection, 46700);
  assert.equal(row.bank_transfer_amount, 10000);
  assert.match(row.notes, /Corrected by .*Thanksgiving \(TG\) ₦35,000 → ₦0.*Reason: Annual Thanksgiving/);
  const other = await DB.prepare(`SELECT * FROM income WHERE id=?`).bind(r.body.otherIncomeId).first();
  assert.equal(other.source, 'other');
  assert.equal(other.total_collection, 35000);
  assert.equal(other.date, DAY);
  assert.equal(other.thanksgiving, 0);
});

test('refuses a wrong PIN, a missing reason, no change and a total below the bank transfer', async () => {
  const DB = await freshDB();
  assert.equal((await call(DB, 'income-correct/INC-S1', 'POST', { ...fix, pin: '9999' })).status, 403);
  assert.equal((await call(DB, 'income-correct/INC-S1', 'POST', { ...fix, reason: '' })).status, 400);
  assert.equal((await call(DB, 'income-correct/INC-S1', 'POST', { ...fix, amounts: { thanksgiving: 35000 } })).status, 400);
  const low = await call(DB, 'income-correct/INC-S1', 'POST', { ...fix, amounts: { membersTithe: 0, thanksgiving: 0, slo: 0 } });
  assert.equal(low.status, 400);
  assert.equal((await call(DB, 'income-correct/INC-S1', 'POST', { ...fix, moveToOther: { amount: 50000, label: 'X' } })).status, 400);
  const row = await DB.prepare(`SELECT total_collection, thanksgiving FROM income WHERE id='INC-S1'`).first();
  assert.deepEqual({ ...row }, { total_collection: 81700, thanksgiving: 35000 });
});

test('refuses once a cash deposit is recorded on or after the Sunday', async () => {
  const DB = await freshDB();
  await DB.prepare(`INSERT INTO cash_transactions (id,type,date,amount,description) VALUES ('CT1','cash_deposit','2026-12-15',20000,'Deposit')`).run();
  const r = await call(DB, 'income-correct/INC-S1', 'POST', fix);
  assert.equal(r.status, 409);
  const row = await DB.prepare(`SELECT thanksgiving FROM income WHERE id='INC-S1'`).first();
  assert.equal(row.thanksgiving, 35000);
});

test('only the IT administrator can correct, and only a Sunday collection', async () => {
  const DB = await freshDB();
  const acc = { Authorization: `Bearer ${await financeToken({ role: 'accountant' })}` };
  assert.equal((await call(DB, 'income-correct/INC-S1', 'POST', fix, acc)).status, 403);
  await DB.prepare(`INSERT INTO income (id,date,total_collection,source) VALUES ('INC-O1',?,5000,'other')`).bind(DAY).run();
  assert.equal((await call(DB, 'income-correct/INC-O1', 'POST', fix)).status, 400);
  assert.equal((await call(DB, 'income-correct/NOPE', 'POST', fix)).status, 404);
});
