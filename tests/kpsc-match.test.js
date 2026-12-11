import test from 'node:test';
import assert from 'node:assert/strict';
import { matchKpscAlerts, namesMatch, isBankChargeNarration } from '../functions/_lib/kpsc-match.js';

const alert = (id, amount, narration, alertAt = '2026-11-10T09:00:00Z', direction = 'credit') =>
  ({ id, amount, narration, alertAt, direction });
const entry = (id, amount, partnerName, date = '2026-11-08', extra = {}) =>
  ({ id, amount, partnerName, narration: '', date, partnerId: '', ...extra });

test('names: titles and short words are ignored; single-word names need 4+ letters', () => {
  assert.ok(namesMatch('TRF FROM JOHN C OKAFOR', 'Bro. John Okafor'));
  assert.ok(!namesMatch('TRF FROM JOHN ADEBAYO', 'Bro John Okafor'));
  assert.ok(namesMatch('TRF FROM EMEKA', 'Emeka'));
  assert.ok(!namesMatch('TRF FROM IKE', 'Ike'));
});

test('exact single match', () => {
  const [r] = matchKpscAlerts([alert('a1', 5000, 'TRF FROM JOHN OKAFOR')],
    [entry('e1', 5000, 'Bro John Okafor'), entry('e2', 7000, 'Sis Mary Eze')], []);
  assert.equal(r.outcome, 'match');
  assert.deepEqual(r.entryIds, ['e1']);
});

test('two entries from the same payer summing to the alert match', () => {
  const [r] = matchKpscAlerts([alert('a1', 34000, 'TRF FROM JOHN OKAFOR')],
    [entry('e1', 30000, 'John Okafor', '2026-11-03', { partnerId: 'p1' }),
     entry('e2', 4000, 'John Okafor', '2026-11-09', { partnerId: 'p1' })], []);
  assert.equal(r.outcome, 'match');
  assert.deepEqual(r.entryIds.sort(), ['e1', 'e2']);
});

test('family members sharing a surname are different payers, so a combined alert is ASK', () => {
  const [r] = matchKpscAlerts([alert('a1', 34000, 'TRF FROM JOHN OKAFOR')],
    [entry('e1', 9000, 'Mary Okafor', '2026-11-08', { partnerId: 'p2' }),
     entry('e2', 25000, 'John Okafor', '2026-11-08', { partnerId: 'p1' })], []);
  assert.equal(r.outcome, 'ask');
});

test('amount matches but the name does not → ASK', () => {
  const [r] = matchKpscAlerts([alert('a1', 5000, 'TRF FROM GRACE ADEBAYO')],
    [entry('e1', 5000, 'Bro John Okafor')], []);
  assert.equal(r.outcome, 'ask');
  assert.deepEqual(r.entryIds, ['e1']);
});

test('two entries that both fit → ASK', () => {
  const [r] = matchKpscAlerts([alert('a1', 5000, 'TRF FROM JOHN OKAFOR')],
    [entry('e1', 5000, 'John Okafor', '2026-11-05'), entry('e2', 5000, 'John Okafor', '2026-11-09')], []);
  assert.equal(r.outcome, 'ask');
});

test('entry outside the 10-day window is not matched', () => {
  const [r] = matchKpscAlerts([alert('a1', 5000, 'TRF FROM JOHN OKAFOR')],
    [entry('e1', 5000, 'John Okafor', '2026-10-20')], []);
  assert.equal(r.outcome, 'ask');
});

test('cash deposit equal to a holder\'s undeposited total is suggested', () => {
  const [r] = matchKpscAlerts([alert('a1', 10800, 'CASH DEPOSIT BY SAMUEL')],
    [entry('e1', 5000, 'John Okafor')], [{ name: 'Bro Samuel Onuorah', inHand: 10800 }, { name: 'Alice', inHand: 300 }]);
  assert.equal(r.outcome, 'suggest_deposit');
  assert.equal(r.holder, 'Bro Samuel Onuorah');
  assert.deepEqual(r.entryIds, []);
});

test('debit alerts are not matched; partial amounts are ASK', () => {
  const res = matchKpscAlerts([alert('d1', 5000, 'TRF TO JOHN OKAFOR', undefined, 'debit'), alert('a2', 2500, 'TRF FROM JOHN OKAFOR')],
    [entry('e1', 5000, 'John Okafor')], []);
  assert.equal(res.length, 1);
  assert.equal(res[0].outcome, 'ask');
});

test('two alerts claiming the same entry both become ASK', () => {
  const res = matchKpscAlerts([alert('a1', 5000, 'TRF FROM JOHN OKAFOR'), alert('a2', 5000, 'TRF FROM JOHN OKAFOR', '2026-11-11T09:00:00Z')],
    [entry('e1', 5000, 'John Okafor')], []);
  assert.deepEqual(res.map(r => r.outcome), ['ask', 'ask']);
});

test('cut-short FirstBank names: "EBERE GOO" matches Chukwu Goodness, "CHIGOZIE" matches Anekwe Chigozie', () => {
  assert.ok(namesMatch('CPWInward:100004261027191557175587755529/EBERE GOO', 'Chukwu Goodness'));
  assert.ok(namesMatch('CPWInward:100004260824155009169193973347/CHIGOZIE', 'Anekwe Chigozie'));
  assert.ok(!namesMatch('CPWInward:100004261018102601174635213801/CHIDIADI', 'Chukwu Goodness'));
  const [r] = matchKpscAlerts([alert('a1', 3000, 'CPWInward:100004261027191557175587755529/EBERE GOO', '2026-10-27T20:15:00')],
    [entry('e1', 3000, 'Chukwu Goodness', '2026-10-27'), entry('e2', 3000, 'Gowon Williams Okara', '2026-10-27')], []);
  assert.equal(r.outcome, 'match');
  assert.deepEqual(r.entryIds, ['e1']);
});

const lot = (id, amount, holder, date) => ({ id, amount, holder, date });

test('a deposit matches one Sunday\'s held cash by amount, whoever paid it in', () => {
  const cash = { holders: [{ name: 'Sis Goodness', inHand: 23200 }],
    lots: [lot('l1', 5000, 'Sis Goodness', '2026-10-18'), lot('l2', 8700, 'Sis Goodness', '2026-10-18'), lot('l3', 9500, 'Sis Goodness', '2026-10-25')], expenses: [] };
  const [r] = matchKpscAlerts([alert('a1', 13700, 'FIP:PLP/FABIAN TERPASE ALO/FABIAN TERPASE ALOM:816', '2026-10-18T21:28:00')], [], cash);
  assert.equal(r.outcome, 'suggest_deposit');
  assert.deepEqual(r.lotIds.sort(), ['l1', 'l2']);
});

test('a deposit equal to everything held by one holder marks that holder\'s cash', () => {
  const cash = { holders: [{ name: 'Bro David', inHand: 40000 }, { name: 'Sis Goodness', inHand: 3000 }],
    lots: [lot('l1', 30000, 'Bro David', '2026-11-01'), lot('l2', 10000, 'Bro David', '2026-11-29'), lot('l3', 3000, 'Sis Goodness', '2026-12-06')], expenses: [] };
  const [r] = matchKpscAlerts([alert('a1', 40000, 'TRF FROM SOMEONE ELSE', '2026-12-06T12:00:00')], [], cash);
  assert.equal(r.outcome, 'suggest_deposit');
  assert.equal(r.holder, 'Bro David');
  assert.deepEqual(r.lotIds.sort(), ['l1', 'l2']);
});

test('a deposit ₦1,000 short of the held cash is ASK, not marked', () => {
  const cash = { holders: [{ name: 'Sis Goodness', inHand: 18800 }], lots: [lot('l1', 18800, 'Sis Goodness', '2026-12-06')], expenses: [] };
  const [r] = matchKpscAlerts([alert('a1', 17800, 'FIP:OPY/EBERE GOODNESS CHU/Transfer', '2026-12-06T13:00:00')], [], cash);
  assert.equal(r.outcome, 'ask');
});

test('an amount that fits both a pending transfer and held cash is ASK', () => {
  const cash = { holders: [{ name: 'Sis Goodness', inHand: 5000 }], lots: [lot('l1', 5000, 'Sis Goodness', '2026-11-29')], expenses: [] };
  const [r] = matchKpscAlerts([alert('a1', 5000, 'FIP:OPY/CHIGOZIE CYRIL ANE/Transfer', '2026-11-30T11:35:00')],
    [entry('e1', 5000, 'Anekwe Chigozie', '2026-11-30')], cash);
  assert.equal(r.outcome, 'ask');
});

test('bank charge narrations are recognised', () => {
  assert.ok(isBankChargeNarration('Stamp Duty Charge on 1 TXNS'));
  assert.ok(isBankChargeNarration('FIP CHARGES'));
  assert.ok(!isBankChargeNarration('PHUB:OUTWARD3229749-0_FABIAN TERPASE ALOM/RCCG20KI'));
});
