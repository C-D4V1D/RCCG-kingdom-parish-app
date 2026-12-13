// CSR Support at the portal's small-month rate: ₦200 when the month's total input is ₦10,000 or
// less, the normal amount above that. Only applied when a caller passes the total input.
import test from 'node:test';
import assert from 'node:assert/strict';

function makeElement() {
  return {
    style: {}, innerHTML: '', textContent: '', value: '', disabled: false, files: [],
    appendChild() {}, insertBefore() {}, remove() {}, addEventListener() {}, setAttribute() {},
    getAttribute() { return null; }, querySelector() { return null; }, querySelectorAll() { return []; },
    closest() { return null; },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
  };
}
const documentStub = {
  readyState: 'complete', body: makeElement(),
  getElementById() { return null; }, createElement() { return makeElement(); }, addEventListener() {},
};
globalThis.document = documentStub;
globalThis.window = { document: documentStub, location: { pathname: '/' }, addEventListener() {} };
Object.defineProperty(globalThis, 'localStorage', { value: { getItem() { return null; }, setItem() {}, removeItem() {} }, configurable: true });
Object.defineProperty(globalThis, 'history', { value: { replaceState() {} }, configurable: true });
Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
globalThis.window.localStorage = globalThis.localStorage;
globalThis.window.history = globalThis.history;
globalThis.window.navigator = globalThis.navigator;

await import(new URL(`../src/js/app.js?csr-small-month-test=${Date.now()}`, import.meta.url).href);
const App = globalThis.window.window?.App || globalThis.window.App;

const lines  = (quotas, from, to) => App._getQuotaLinesForPeriod(quotas, from, to);

const DEC = ['2026-11-23', '2026-12-13'];   // a fully past period, so nothing is prorated
const CSR = 'CSR Support (Zonal HQ)';
const quotas = [
  { label: CSR, amount: 1000 },
  { label: 'Open Heavens', amount: 1400 },
  { label: 'Run Edu Fund (Zonal HQ)', amount: 500 },
];
const line = (q, totalInput, label = CSR) =>
  App._getQuotaLinesForPeriod(q, ...DEC, totalInput === undefined ? undefined : { totalInput }).find(l => l.label === label);

test('CSR Support is ₦200 when the month total input is ₦10,000 or less', () => {
  for (const input of [80, 7750, 9999.99, 10000]) {
    const l = line(quotas, input);
    assert.equal(l.amount, 200, `input ${input}`);
    assert.equal(l.isSmallMonthRate, true);
    assert.ok(l.basis.startsWith('Portal rate for a month of ₦10,000 or less'), l.basis);
  }
});

test('CSR Support keeps its normal amount above ₦10,000', () => {
  for (const input of [10000.01, 10050, 80234.85]) {
    const l = line(quotas, input);
    assert.equal(l.amount, 1000, `input ${input}`);
    assert.equal(l.isSmallMonthRate, false);
  }
  // An HQ rate above the limit is untouched too.
  assert.equal(line([{ label: 'CSR Support (Area HQ)', amount: 2000 }], 50000, 'CSR Support (Area HQ)').amount, 2000);
});

test('without a total input nothing changes (old callers keep their figures)', () => {
  assert.equal(line(quotas, undefined).amount, 1000);
  assert.equal(line(quotas, null).amount, 1000);
  assert.equal(line(quotas, NaN).amount, 1000);
});

test('only CSR Support is affected', () => {
  assert.equal(line(quotas, 7750, 'Open Heavens').amount, 1400);
  assert.equal(line(quotas, 7750, 'Run Edu Fund (Zonal HQ)').amount, 500);
  // Sanctuary of Favour, December 2026: 200 + 1400 + 500.
  assert.equal(App._sumQuotaLines(App._getQuotaLinesForPeriod(quotas, ...DEC, { totalInput: 7750 })), 2100);
});

test('a per-period override wins over the rule, and the rule never raises an amount', () => {
  assert.equal(line([{ label: CSR, amount: 1000, overrides: { '2026-12': 500 } }], 7750).amount, 500);
  assert.equal(line([{ label: CSR, amount: 1000, overrides: { '2026-12': 0 } }], 7750).amount, 0);
  assert.equal(line([{ label: CSR, amount: 150 }], 7750).amount, 150);
});

test('portalTotalInput adds every category total, Thanksgiving included', () => {
  assert.equal(App._portalTotalInput({ lines: [{ total: 1600, isTg: true }, { total: 4550 }, { total: 500 }, { total: 1100 }] }), 7750);
  assert.equal(App._portalTotalInput(null), 0);
});
