import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequest } from '../functions/api/[[route]].js';
import { createSqliteD1, seedKpscSession, kpscRequest } from './sqlite-d1.mjs';
import { FINANCE_AUTH_HEADER } from './finance-auth-helper.mjs';

async function initDb(role = 'treasurer') {
  const DB = createSqliteD1();
  const res = await onRequest({ request: new Request('https://x/api/init', { headers: FINANCE_AUTH_HEADER }), env: { DB } });
  assert.equal(res.status, 200);
  seedKpscSession(DB, { role, name: 'Treasurer' });
  return DB;
}

async function call(DB, path, method = 'GET', body) {
  const res = await onRequest({ request: kpscRequest(path, method, body), env: { DB } });
  return { status: res.status, json: JSON.parse(await res.text()) };
}

const alertBody = (amount, drcr, narration, balance, time = '10:15 AM') =>
  `Date/Time 10-Nov-26 ${time} Account Number 204XXXX358 Amount ${amount} ${drcr} Narration ${narration} Cleared Balance NGN ${balance} CR Please click`;

async function ingest(DB, messageId, bodyText) {
  const req = new Request('https://x/api/internal/ingest-bank-charge-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer s3cret' },
    body: JSON.stringify({ subject: 'FirstBank alert', from: 'alerts@example.com', messageId, bodyText }),
  });
  const res = await onRequest({ request: req, env: { DB, EMAIL_INGEST_SECRET: 's3cret' } });
  return JSON.parse(await res.text());
}

test('holdings: create, update, validate, soft delete', async () => {
  const DB = await initDb();
  assert.deepEqual((await call(DB, 'kpsc-holdings')).json, []);
  const created = await call(DB, 'kpsc-holdings', 'POST', { kind: 'debt', label: 'School loan', amount: 6800, note: '' });
  assert.equal(created.status, 200);
  assert.equal((await call(DB, 'kpsc-holdings', 'POST', { kind: 'other', amount: 1 })).status, 400);
  assert.equal((await call(DB, 'kpsc-holdings', 'POST', { kind: 'debt', amount: -5 })).status, 400);
  await call(DB, 'kpsc-holdings', 'POST', { id: created.json.id, kind: 'debt', label: 'School loan', amount: 6000 });
  let list = (await call(DB, 'kpsc-holdings')).json;
  assert.equal(list.length, 1);
  assert.equal(list[0].amount, 6000);
  assert.equal((await call(DB, 'kpsc-holdings-delete', 'POST', { id: created.json.id })).status, 200);
  list = (await call(DB, 'kpsc-holdings')).json;
  assert.equal(list.length, 0);
});

test('holdings writes are limited to the bank signatories', async () => {
  const DB = await initDb('financial_secretary');
  assert.equal((await call(DB, 'kpsc-holdings')).status, 200);
  assert.equal((await call(DB, 'kpsc-holdings', 'POST', { kind: 'investment', amount: 100000 })).status, 403);
});

test('every alert is stored; credits still skip the ledger; manual balance wins when newer', async () => {
  const DB = await initDb();
  const credit = await ingest(DB, 'm1', alertBody('34,000.00', 'CR', 'TRF FROM JOHN OKAFOR', '150,000.00'));
  assert.equal(credit.reason, 'not_a_charge');
  const charge = await ingest(DB, 'm2', alertBody('50.00', 'DR', 'STAMP DUTY CHARGE', '149,950.00', '11:00 AM'));
  assert.ok(charge.entryId);
  await ingest(DB, 'm1', alertBody('34,000.00', 'CR', 'TRF FROM JOHN OKAFOR', '150,000.00'));

  const rows = DB.sqlite.prepare(`SELECT * FROM kpsc_bank_alerts ORDER BY alert_at`).all();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(r => r.direction), ['credit', 'debit']);
  assert.equal(rows[0].alert_at, '2026-11-10T10:15:00');
  assert.ok(!JSON.stringify(rows).includes('204XXXX358'));
  assert.equal(DB.sqlite.prepare(`SELECT COUNT(*) n FROM kpsc_finance_entries`).get().n, 1);

  let pos = (await call(DB, 'kpsc-bank-position')).json;
  assert.equal(pos.bankBalance, 149950);
  assert.equal(pos.source, 'alert');
  assert.equal(pos.recentAlerts.length, 2);

  await call(DB, 'kpsc-bank-balance', 'POST', { balance: 1, as_of: '2026-11-01' });
  assert.equal((await call(DB, 'kpsc-bank-position')).json.source, 'alert');
  await call(DB, 'kpsc-bank-balance', 'POST', { balance: 200000, as_of: '2026-11-11' });
  pos = (await call(DB, 'kpsc-bank-position')).json;
  assert.equal(pos.bankBalance, 200000);
  assert.equal(pos.source, 'manual');
});

test('alert matches are a read-only preview', async () => {
  const DB = await initDb();
  const today = new Date().toISOString().slice(0, 10);
  DB.sqlite.prepare(`INSERT INTO kpsc_bank_alerts (id,message_id,alert_at,direction,amount,narration,balance_after) VALUES ('a1','m1',?, 'credit', 5000, 'TRF FROM JOHN OKAFOR', 100)`).run(`${today}T09:00:00`);
  DB.sqlite.prepare(`INSERT INTO kpsc_finance_entries (id,date,entry_type,category,amount,payment_method,narration,recorded_by,confirmed_by,deleted_at)
    VALUES ('e1',?,'income','one_time_donation',5000,'bank_transfer','Bro John Okafor','Fin Sec','','')`).run(today);
  const { status, json } = await call(DB, 'kpsc-alert-matches');
  assert.equal(status, 200);
  assert.deepEqual(json.proposals.map(p => [p.outcome, p.entryIds]), [['match', ['e1']]]);
  assert.equal(DB.sqlite.prepare(`SELECT confirmed_by FROM kpsc_finance_entries WHERE id='e1'`).get().confirmed_by, '');
});
