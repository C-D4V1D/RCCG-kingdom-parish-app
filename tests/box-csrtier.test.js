// box/csrtier-20261213: compute-remit.js passes the month's total input so CSR Support follows the portal's small-month rate.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = path.join(REPO, 'box/csrtier-20261213');
const LINE = '  const quotaLines = X.getQuotaLinesForPeriod(quotas, from, to);';
const SRC = [
  "'use strict';",
  'const X = { getQuotaLinesForPeriod: (q, f, t, o) => [o] };',
  'const rem = { lines: [{ total: 1600 }, { total: 6150 }] };',
  'const quotas = [], from = "2026-11-23", to = "2026-12-13";',
  LINE,
  'console.log(JSON.stringify(quotaLines));',
  '',
].join('\n');

function fakeRoot(src) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csrtier-'));
  fs.mkdirSync(path.join(root, 'rccg-remit'));
  fs.writeFileSync(path.join(root, 'rccg-remit/compute-remit.js'), src);
  return root;
}
const patch = (root, ...args) => spawnSync('python3', [path.join(BUNDLE, 'patch.py'), ...args],
  { env: { ...process.env, CLERK_ROOT: root }, encoding: 'utf8' });
const file = root => fs.readFileSync(path.join(root, 'rccg-remit/compute-remit.js'), 'utf8');

test('bundle: valid shell, SHA256SUMS matches, INSTALL-ORDER lists it as step 26, nothing sent, no personal data', () => {
  for (const f of ['install.sh', 'undo.sh']) assert.equal(spawnSync('bash', ['-n', path.join(BUNDLE, f)]).status, 0, f);
  const sums = fs.readFileSync(path.join(BUNDLE, 'SHA256SUMS'), 'utf8').trim().split('\n').map(l => l.split(/\s+/)[1]).sort();
  assert.deepEqual(sums, fs.readdirSync(BUNDLE).filter(f => f !== 'SHA256SUMS').sort());
  const r = spawnSync('sha256sum', ['-c', '--quiet', 'SHA256SUMS'], { cwd: BUNDLE, encoding: 'utf8' });
  if (!r.error) assert.equal(r.status, 0, r.stdout + r.stderr);
  const rows = fs.readFileSync(path.join(REPO, 'box/INSTALL-ORDER.md'), 'utf8').split('\n').filter(l => /^\| \d+ \|/.test(l));
  assert.ok(rows.some(r => /^\| 26 \| `csrtier-20261213`/.test(r)), 'INSTALL-ORDER lists csrtier as step 26');
  const install = fs.readFileSync(path.join(BUNDLE, 'install.sh'), 'utf8');
  assert.match(install, /-ge 0725/);
  assert.match(install, /--check/);
  assert.doesNotMatch(install, /send_msg|mailer|ensure_running/, 'the installer must not send or restart anything');
  for (const f of fs.readdirSync(BUNDLE)) {
    assert.doesNotMatch(fs.readFileSync(path.join(BUNDLE, f), 'utf8'), /[\w.+-]+@[\w-]+\.[\w.]+/, f + ' has an email address');
  }
});

test('patch.py: --check changes nothing, apply passes the total input, a second run is a no-op', () => {
  const root = fakeRoot(SRC);
  assert.equal(patch(root, '--check').status, 0);
  assert.equal(file(root), SRC);
  const r = patch(root);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const once = file(root);
  assert.match(once, /csrtier-20261213/);
  assert.match(once, /getQuotaLinesForPeriod\(quotas, from, to, \{ totalInput \}\)/);
  assert.equal(patch(root).status, 0);
  assert.equal(file(root), once);
  const run = spawnSync('node', [path.join(root, 'rccg-remit/compute-remit.js')], { encoding: 'utf8' });
  if (!run.error) assert.deepEqual(JSON.parse(run.stdout), [{ totalInput: 7750 }]);
});

test('patch.py: a missing anchor changes nothing', () => {
  const src = SRC.replace(LINE, '  const quotaLines = [];');
  const root = fakeRoot(src);
  assert.notEqual(patch(root).status, 0);
  assert.equal(file(root), src);
});
