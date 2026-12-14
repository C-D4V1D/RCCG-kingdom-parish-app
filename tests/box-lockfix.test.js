// box/lockfix-20261214: clerkrefresh.py (from afterchange-20261213) reads a month's run only while it holds the
// month-end lock, so a refresh run by hand never follows a Generate RRR that closed the month.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = path.join(REPO, 'box/lockfix-20261214');
const BASE = path.join(REPO, 'box/afterchange-20261213/clerkrefresh.py');
const py = (args, env = {}) => spawnSync('python3', args, { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...env }, encoding: 'utf8' });

// A stand-in monthend.py: the run state, and records of what a refresh would do.
const STUB = `
import json, os
ROOT = os.environ["STUB_ROOT"]
MD = os.path.join(ROOT, "md"); os.makedirs(MD, exist_ok=True)
STATE = os.path.join(ROOT, "remit-runs.json")
DONE = []
def rjson(p, default=None):
    try: return json.load(open(p))
    except Exception: return default
def wjson(p, o): json.dump(o, open(p, "w")); return p
def log(text, key=None): DONE.append(("log", text))
def naira(x): return "N" + format(float(x or 0), ",.0f")
def esc(s): return str(s)
def ukfmt(t=None): return "13 Dec 2026 22:00"
def tg(who, text, key): DONE.append(("tg", who, text))
def check_round(ctx, notes, refresh): DONE.append(("check", ctx["key"], list(notes), refresh))
def do_refresh(ctx, c): check_round(ctx, [], (c["personName"], c["clickedAtUk"]))
def post_checklist(why, month=None): DONE.append(("checklist", why, month))
`;

function box() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lockfix-'));
  fs.mkdirSync(path.join(root, 'tools'));
  fs.writeFileSync(path.join(root, 'tools/monthend.py'), STUB);
  fs.copyFileSync(BASE, path.join(root, 'tools/clerkrefresh.py'));
  return root;
}
const cr = root => fs.readFileSync(path.join(root, 'tools/clerkrefresh.py'), 'utf8');
function run(root, state, code) {
  fs.writeFileSync(path.join(root, 'remit-runs.json'), JSON.stringify(state));
  const r = py(['-c', `import sys, json, os; sys.path.insert(0, ${JSON.stringify(path.join(root, 'tools'))})
import monthend as M, clerkrefresh as C
${code}
print(json.dumps(M.DONE))`], { STUB_ROOT: root, CLERK_TOOLS: path.join(root, 'tools') });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lines = r.stdout.trim().split('\n');
  return { out: lines.slice(0, -1), done: JSON.parse(lines[lines.length - 1]) };
}
const RACE = `
import fcntl, threading, time
held = open(os.path.join(M.MD, "lock"), "w"); fcntl.flock(held, fcntl.LOCK_EX)
res = []
t = threading.Thread(target=lambda: res.append(C.refresh_kingdom("2026-12", "David", "race test")))
t.start(); time.sleep(0.4)
M.wjson(M.STATE, {"2026-11-23..2026-12-13": {"month": "2026-12", "status": "done", "rrr": {"code": "1"}}})
held.close(); t.join(10)
print(json.dumps(res[0]))`;
const WAITING = { '2026-11-23..2026-12-13': { month: '2026-12', status: 'awaiting-reply' } };

test('bundle: valid shell, SHA256SUMS matches, INSTALL-ORDER lists it as step 29, nothing sent on install, no personal data', () => {
  for (const f of ['install.sh', 'undo.sh']) assert.equal(spawnSync('bash', ['-n', path.join(BUNDLE, f)]).status, 0, f);
  const sums = fs.readFileSync(path.join(BUNDLE, 'SHA256SUMS'), 'utf8').trim().split('\n').map(l => l.split(/\s+/)[1]).sort();
  assert.deepEqual(sums, fs.readdirSync(BUNDLE).filter(f => f !== 'SHA256SUMS' && f !== '__pycache__').sort());
  const r = spawnSync('sha256sum', ['-c', '--quiet', 'SHA256SUMS'], { cwd: BUNDLE, encoding: 'utf8' });
  if (!r.error) assert.equal(r.status, 0, r.stdout + r.stderr);
  const rows = fs.readFileSync(path.join(REPO, 'box/INSTALL-ORDER.md'), 'utf8').split('\n').filter(l => /^\| \d+ \|/.test(l));
  assert.ok(rows.some(l => /^\| 29 \| `lockfix-20261214`/.test(l)));
  const install = fs.readFileSync(path.join(BUNDLE, 'install.sh'), 'utf8');
  assert.match(install, /-ge 0725/);
  assert.match(install, /--check/);
  assert.doesNotMatch(install, /send_msg|mailer|ensure_running|cp -p "\$HERE/, 'the installer must patch, not copy files, and send or restart nothing');
  for (const f of fs.readdirSync(BUNDLE).filter(f => f !== '__pycache__')) {
    assert.doesNotMatch(fs.readFileSync(path.join(BUNDLE, f), 'utf8'), /[\w.+-]+@[\w-]+\.[\w.]+/, f + ' has an email address');
  }
});

test('patch.py: --check changes nothing, apply adds the marker and compiles, a second run is a no-op, a changed file stops it', () => {
  const root = box();
  const before = cr(root);
  assert.equal(py([path.join(BUNDLE, 'patch.py'), '--check'], { CLERK_ROOT: root }).status, 0);
  assert.equal(cr(root), before);
  const r = py([path.join(BUNDLE, 'patch.py')], { CLERK_ROOT: root });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const once = cr(root);
  assert.match(once, /# lockfix-20261214/);
  assert.match(once, /def _kingdom_state\(month, date\):/);
  assert.match(once, /read again under the lock/);
  assert.equal(py(['-m', 'py_compile', path.join(root, 'tools/clerkrefresh.py')]).status, 0);
  assert.equal(py([path.join(BUNDLE, 'patch.py')], { CLERK_ROOT: root }).status, 0);
  assert.equal(cr(root), once);
  const other = box();
  fs.writeFileSync(path.join(other, 'tools/clerkrefresh.py'), before.replace('def refresh_kingdom(', 'def refresh_kingdom_old('));
  assert.notEqual(py([path.join(BUNDLE, 'patch.py')], { CLERK_ROOT: other }).status, 0);
});

test('without the fix, a refresh that waited for the lock still refreshes a month that Generate RRR closed meanwhile', () => {
  const { out, done } = run(box(), WAITING, RACE);
  assert.equal(JSON.parse(out[0])[0], 'refreshed');
  assert.equal(done.filter(d => d[0] === 'check').length, 1);
});

test('with the fix, it reads the run again under the lock, says the month is closed and sends nothing', () => {
  const root = box();
  assert.equal(py([path.join(BUNDLE, 'patch.py')], { CLERK_ROOT: root }).status, 0);
  const { out, done } = run(root, WAITING, RACE);
  assert.equal(JSON.parse(out[0])[0], 'closed');
  assert.equal(done.filter(d => d[0] === 'check' || d[0] === 'checklist').length, 0);
});

test('with the fix, a waiting month still refreshes once and a dry run still changes nothing', () => {
  const root = box();
  assert.equal(py([path.join(BUNDLE, 'patch.py')], { CLERK_ROOT: root }).status, 0);
  const dry = run(root, WAITING, `print(json.dumps(C.refresh_kingdom("2026-12", "David", "t", dry=True)))`);
  assert.deepEqual(JSON.parse(dry.out[0]), ['would-refresh', 'would refresh 2026-11-23..2026-12-13 (2026-12)']);
  assert.equal(dry.done.filter(d => d[0] === 'check').length, 0);
  const real = run(root, WAITING, `C.after_correction({"date": "2026-12-06", "by": "X", "totalBefore": 10, "totalAfter": 5})`);
  assert.equal(real.done.filter(d => d[0] === 'check').length, 1);
  assert.ok(real.done.some(d => d[0] === 'checklist' && d[2] === '2026-12'));
});
