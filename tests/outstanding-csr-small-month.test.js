// The outstanding ("still owed") total uses the portal's CSR Support small-month rate too:
// ₦200 for a month whose total input is ₦10,000 or less, the normal amount above that.
// Settled months must use the same figure on both sides, so they still cancel to nothing.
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

await import(new URL(`../src/js/app.js?outstanding-csr-test=${Date.now()}`, import.meta.url).href);
const App = globalThis.window.App;

const RATES = {
  rates: {
    membersTithe: { natl: 0.58, local: 0.42 }, ministersTithe: { natl: 0.62, local: 0.38 },
    sundaySchool: { natl: 1, local: 0 }, slo: { natl: 0.30, local: 0.70 },
    crm: { natl: 0.60, local: 0.40 }, workersOffering: { natl: 0.25, local: 0.75 },
    childrenOffering: { natl: 0.35, local: 0.65 },
  },
  tgNational: 0.75, tgArea: 0.05, tgPastor: 0.10, tgMinisters: 0.09, tgSeed: 0.01,
  provinceRebate: 0.20, crmAddon: 0.25, coastline: 0.01,
  insuranceGenTithe: 0.0125, insuranceMinTithe: 0.0125,
};
// Cut-off on each month's last day, so every calendar month is its own period.
const settings = { quotaList: [{ label: 'CSR Support', amount: 1000 }],
  remCutoffDatesByYear: { 2026: [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] } };
const quotas = App._getQuotaList(settings);

const sepIncome = [{ date: '2026-09-13', membersTithe: 5000 }];   // small month
const octIncome = [{ date: '2026-10-11', membersTithe: 50000 }];  // normal month
const allIncome = [...octIncome, ...sepIncome];

async function due(records) {
  return App._totalRemittanceDue(await App._calcRemittancesFromRecords(records, RATES), 0);
}

test('unpaid months: CSR is ₦200 for the small month and ₦1,000 for the normal one', async () => {
  const r = await App._calcOutstandingRemittancesAsOf('2026-10-31', {
    income: allIncome, remittances: [], quotas, settings, remRates: RATES,
  });
  const expected = (await due(sepIncome)) + (await due(octIncome)) + 200 + 1000;
  assert.ok(Math.abs(r.total - expected) < 0.01, `total ${r.total} expected ${expected}`);
});

test('a settled small month cancels exactly: only the unpaid month is outstanding', async () => {
  const sepDue = (await due(sepIncome)) + 200;
  const remittances = [{ status: 'paid', periodFrom: '2026-09-01', periodTo: '2026-09-30',
    paidDate: '2026-10-02', amount: sepDue, dueAtTimeOfPayment: sepDue }];
  const r = await App._calcOutstandingRemittancesAsOf('2026-10-31', {
    income: allIncome, remittances, quotas, settings, remRates: RATES,
  });
  const expected = (await due(octIncome)) + 1000;
  assert.ok(Math.abs(r.total - expected) < 0.01, `total ${r.total} expected ${expected}`);
  assert.equal(r.settledShortfall, 0);
});

test('a large parish is unchanged: every month above ₦10,000 keeps ₦1,000', async () => {
  const big = [{ date: '2026-10-11', membersTithe: 80000 }, { date: '2026-09-13', membersTithe: 60000 }];
  const r = await App._calcOutstandingRemittancesAsOf('2026-10-31', {
    income: big, remittances: [], quotas, settings, remRates: RATES,
  });
  const expected = (await due([big[1]])) + (await due([big[0]])) + 2000;
  assert.ok(Math.abs(r.total - expected) < 0.01, `total ${r.total} expected ${expected}`);
});

test('accumQuotasAcrossPeriods without a total-input source keeps the normal amount', async () => {
  const t = await App._accumQuotasAcrossPeriods(quotas, settings, [], '2026-09-13', '2026-10-31');
  assert.equal(t, 2000);
});
