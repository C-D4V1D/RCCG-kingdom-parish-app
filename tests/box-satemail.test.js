// box/satemail-20261213: a satellite parish's remittance check email gets an HTML layout like Kingdom's.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = path.join(REPO, 'box/satemail-20261213');
// The payload block of check_round() exactly as it stands on the box today, inside a callable stand-in.
const FIXTURE = fs.readFileSync(path.join(REPO, 'tests/fixtures/box/satmonthend-checkround-20261213.py'), 'utf8');
const py = (args, env = {}) => spawnSync('python3', args, { env: { ...process.env, ...env }, encoding: 'utf8' });
function fakeRoot(src) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satemail-'));
  fs.mkdirSync(path.join(root, 'tools'));
  fs.writeFileSync(path.join(root, 'tools/satmonthend.py'), src);
  return root;
}
const file = root => fs.readFileSync(path.join(root, 'tools/satmonthend.py'), 'utf8');

test('bundle: valid shell, SHA256SUMS matches, INSTALL-ORDER lists it as step 28, nothing sent on install, no personal data', () => {
  for (const f of ['install.sh', 'undo.sh']) assert.equal(spawnSync('bash', ['-n', path.join(BUNDLE, f)]).status, 0, f);
  const sums = fs.readFileSync(path.join(BUNDLE, 'SHA256SUMS'), 'utf8').trim().split('\n').map(l => l.split(/\s+/)[1]).sort();
  assert.deepEqual(sums, fs.readdirSync(BUNDLE).filter(f => f !== 'SHA256SUMS' && f !== '__pycache__').sort());
  const r = spawnSync('sha256sum', ['-c', '--quiet', 'SHA256SUMS'], { cwd: BUNDLE, encoding: 'utf8' });
  if (!r.error) assert.equal(r.status, 0, r.stdout + r.stderr);
  const rows = fs.readFileSync(path.join(REPO, 'box/INSTALL-ORDER.md'), 'utf8').split('\n').filter(l => /^\| \d+ \|/.test(l));
  assert.match(rows[rows.length - 1], /^\| 28 \| `satemail-20261213`/);
  const install = fs.readFileSync(path.join(BUNDLE, 'install.sh'), 'utf8');
  assert.match(install, /-ge 0725/);
  assert.doesNotMatch(install, /send_msg|mailer|ensure_running/, 'the installer must not send or restart anything');
  for (const f of fs.readdirSync(BUNDLE).filter(f => f !== '__pycache__')) {
    assert.doesNotMatch(fs.readFileSync(path.join(BUNDLE, f), 'utf8'), /[\w.+-]+@[\w-]+\.[\w.]+/, f + ' has an email address');
  }
});

// Runs the (patched) stand-in check_round with fake Clerk helpers and returns the payloads it wrote.
function payloads(root, withHtmlModule = true) {
  const tools = path.join(root, 'tools');
  if (withHtmlModule) fs.copyFileSync(path.join(BUNDLE, 'satcheck_html.py'), path.join(tools, 'satcheck_html.py'));
  const out = path.join(root, 'out');
  const r = py(['-c', `import sys, json, re, os; sys.path.insert(0, ${JSON.stringify(tools)})
import satmonthend as SM
class M:
    logs = []
    @staticmethod
    def wjson(p, o):
        os.makedirs(os.path.dirname(p), exist_ok=True); json.dump(o, open(p, "w")); return p
    @staticmethod
    def month_label(m): return "Sanctuary of Favour Parish December 2026"
    @staticmethod
    def rjson(p, d=None):
        return {"portal": {"lines": [{"group": "fixed", "item": "Csr Support", "total": 0, "pct": "", "amount": 200},
                                     {"group": "offering", "item": "Tom & Jerry Offering", "total": 500, "pct": "40%", "amount": 200}]},
                "app": {"amounts": {"Csr Support": 1000, "Tom & Jerry Offering": 200}},
                "weeks": [{"sunday": "2026-12-06", "entries": [{"item": "CRM", "amount": 500}]}]}
    @staticmethod
    def log(t, k=None): M.logs.append(t)
class P: name = "Sanctuary of Favour Parish"; remit = "/nowhere"
S = {"portalTotal": 400, "appComparable": 1200, "lines": 2, "totalOk": False, "remitaFee": 0}
bad = [{"item": "Csr Support", "portal": 200, "app": 1000}]
pl = SM.check_round(P, {}, ["A note"], ("David", "13 Dec 2026 22:00"), M, lambda P, who: ["x"],
                    lambda t: re.sub(r"<[^>]+>", "", t), "<b>Tom &amp; Jerry</b> check", ${JSON.stringify(out)}, ["david"],
                    "23 Nov – 13 Dec 2026", S, False, bad, "They differ.", {"exit": 0}, "k", "2026-12")
print(json.dumps({"payload": json.load(open(list(pl.values())[0])), "logs": M.logs}))`]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

test('patch.py: --check changes nothing, apply adds the HTML body, a second run is a no-op', () => {
  const root = fakeRoot(FIXTURE);
  assert.equal(py([path.join(BUNDLE, 'patch.py'), '--check'], { CLERK_ROOT: root }).status, 0);
  assert.equal(file(root), FIXTURE);
  const before = payloads(fakeRoot(FIXTURE)).payload;
  assert.equal(before.htmlBody, undefined);
  assert.match(before.body, /not in this email\)\. Church Clerk$/);
  const r = py([path.join(BUNDLE, 'patch.py')], { CLERK_ROOT: root });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const once = file(root);
  assert.match(once, /satemail-20261213/);
  assert.equal(py([path.join(BUNDLE, 'patch.py')], { CLERK_ROOT: root }).status, 0);
  assert.equal(file(root), once);
  const { payload } = payloads(root);
  assert.deepEqual(Object.keys(payload).sort(), ['body', 'htmlBody', 'personal', 'subject', 'to']);
  assert.equal(payload.subject, 'Sanctuary of Favour Parish remittance check: December 2026');
  assert.match(payload.body, /^Tom & Jerry check/);
  assert.match(payload.body, /not in this email\.\n\nGod bless,\nChurch Clerk$/);
  const h = payload.htmlBody;
  assert.match(h, /Sanctuary of Favour Parish — Remittance check/);
  assert.match(h, /₦400/);
  assert.match(h, /Not aligned: 1 line\(s\) differ, and the total differs/);
  assert.match(h, /#fff1f1.*Csr Support.*differs by ₦800/s);
  assert.match(h, /Tom &amp; Jerry Offering/);
  assert.match(h, /Week 1 · Sun 6 Dec 2026/);
  assert.match(h, /Attendance: filed on the portal ✅/);
  assert.match(h, /A note/);
  assert.match(h, /Generate RRR in the Church Clerk bot on Telegram/);
  assert.match(h, /God bless,<br>Church Clerk/);
  assert.match(h, /🔄 Updated/);
});

test('if the HTML cannot be built the plain text still goes', () => {
  const root = fakeRoot(FIXTURE);
  assert.equal(py([path.join(BUNDLE, 'patch.py')], { CLERK_ROOT: root }).status, 0);
  const { payload, logs } = payloads(root, false);
  assert.equal(payload.htmlBody, undefined);
  assert.match(payload.body, /God bless,\nChurch Clerk$/);
  assert.match(logs.join(' '), /HTML check email not built/);
});
