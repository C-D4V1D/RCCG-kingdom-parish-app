import test from 'node:test';
import assert from 'node:assert/strict';
import { matchKpscAlerts, namesMatch } from '../functions/_lib/kpsc-match.js';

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
