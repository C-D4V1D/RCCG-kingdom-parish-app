// The production bundle inlines cash-pool.js inside an IIFE (scripts/build.mjs) because the
// helper has private names that also exist in app.js. Every name app.js imports must be
// destructured back out of that IIFE — a missing return entry leaves the call site broken
// in the built bundle while tests against src/ still pass. This test checks the built head
// for real, not just the source text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareJS } from '../scripts/build.mjs';

test('the inlined cash-pool IIFE exposes every function app.js imports', async () => {
  const src = await prepareJS('src/js/app.js');
  const retIdx = src.indexOf('return {computeAccountantCashPool');
  assert.ok(retIdx > 0, 'the cash-pool IIFE return must be present');
  const head = src.slice(0, src.indexOf('})();', retIdx) + 5);
  for (const name of ['computeAccountantCashPool', 'accountantLoanCashMovements', 'matchingBankDepositLines']) {
    assert.ok(new RegExp(`const \\{[^}]*\\b${name}\\b[^}]*\\} = \\(\\(\\) => \\{`).test(head), `${name} must be destructured from the IIFE`);
    assert.ok(new RegExp(`return \\{[^}]*\\b${name}\\b[^}]*\\}`).test(head), `${name} must be returned from the IIFE`);
  }
  const match = new Function(head + '; return matchingBankDepositLines;')();
  assert.equal(typeof match, 'function');
  assert.equal(match([{ status:'unrecorded', direction:'in', amount:10, date:'2026-11-30' }], 10).length, 1);
});
