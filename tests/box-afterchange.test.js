// box/afterchange-20261213: a Sunday corrected in the app refreshes a waiting remittance check (monthend.py →
// clerkrefresh.py), and clerkrefresh.py is the command that ends any change made outside the app.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = path.join(REPO, 'box/afterchange-20261213');
const HANDLE = [
  'import sys',
  'def live_action(ev): return "a"',
  'def handle(ev):',
  '    kind = ev.get("event")',
  '    if kind == "cutoff_collection_saved":',
  '        pass',
  '    elif kind == "remit_action":',
  '        live_action(ev)',
  '    elif kind == "webhook_test":',
  '        pass',
  '    else:',
  '        print("unknown")',
  '    return "done"',
  '',
].join('\n');

const py = (args, env = {}) => spawnSync('python3', args, { env: { ...process.env, ...env }, encoding: 'utf8' });
function fakeRoot(src) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'afterchange-'));
  fs.mkdirSync(path.join(root, 'tools'));
  fs.writeFileSync(path.join(root, 'tools/monthend.py'), src);
  return root;
}
const file = root => fs.readFileSync(path.join(root, 'tools/monthend.py'), 'utf8');

test('bundle: valid shell, SHA256SUMS matches, INSTALL-ORDER lists it as step 27, nothing sent on install, no personal data', () => {
  for (const f of ['install.sh', 'undo.sh']) assert.equal(spawnSync('bash', ['-n', path.join(BUNDLE, f)]).status, 0, f);
  const sums = fs.readFileSync(path.join(BUNDLE, 'SHA256SUMS'), 'utf8').trim().split('\n').map(l => l.split(/\s+/)[1]).sort();
  assert.deepEqual(sums, fs.readdirSync(BUNDLE).filter(f => f !== 'SHA256SUMS' && f !== '__pycache__').sort());
  const r = spawnSync('sha256sum', ['-c', '--quiet', 'SHA256SUMS'], { cwd: BUNDLE, encoding: 'utf8' });
  if (!r.error) assert.equal(r.status, 0, r.stdout + r.stderr);
  const rows = fs.readFileSync(path.join(REPO, 'box/INSTALL-ORDER.md'), 'utf8').split('\n').filter(l => /^\| \d+ \|/.test(l));
  assert.ok(rows.some(l => /^\| 27 \| `afterchange-20261213`/.test(l)));
  const install = fs.readFileSync(path.join(BUNDLE, 'install.sh'), 'utf8');
  assert.match(install, /-ge 0725/);
  assert.match(install, /--check/);
  assert.doesNotMatch(install, /send_msg|mailer|ensure_running/, 'the installer must not send or restart anything');
  for (const f of fs.readdirSync(BUNDLE).filter(f => f !== '__pycache__')) {
    assert.doesNotMatch(fs.readFileSync(path.join(BUNDLE, f), 'utf8'), /[\w.+-]+@[\w-]+\.[\w.]+/, f + ' has an email address');
  }
});

test('patch.py: --check changes nothing, apply adds the sunday_corrected branch, a second run is a no-op', () => {
  const root = fakeRoot(HANDLE);
  assert.equal(py([path.join(BUNDLE, 'patch.py'), '--check'], { CLERK_ROOT: root }).status, 0);
  assert.equal(file(root), HANDLE);
  const r = py([path.join(BUNDLE, 'patch.py')], { CLERK_ROOT: root });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const once = file(root);
  assert.match(once, /elif kind == "sunday_corrected":  # afterchange-20261213/);
  assert.match(once, /clerkrefresh\.after_correction\(ev\)/);
  assert.equal(py(['-m', 'py_compile', path.join(root, 'tools/monthend.py')]).status, 0);
  assert.equal(py([path.join(BUNDLE, 'patch.py')], { CLERK_ROOT: root }).status, 0);
  assert.equal(file(root), once);
  const missing = fakeRoot(HANDLE.replace('elif kind == "remit_action":', 'elif kind == "other":'));
  assert.notEqual(py([path.join(BUNDLE, 'patch.py')], { CLERK_ROOT: missing }).status, 0);
});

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

function stubbed(state, code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'afterchange-stub-'));
  fs.mkdirSync(path.join(root, 'tools'));
  fs.writeFileSync(path.join(root, 'tools/monthend.py'), STUB);
  fs.copyFileSync(path.join(BUNDLE, 'clerkrefresh.py'), path.join(root, 'tools/clerkrefresh.py'));
  fs.writeFileSync(path.join(root, 'remit-runs.json'), JSON.stringify(state));
  const r = py(['-c', `import sys, json; sys.path.insert(0, ${JSON.stringify(path.join(root, 'tools'))})
import monthend as M, clerkrefresh as C
${code}
print(json.dumps(M.DONE))`], { STUB_ROOT: root, CLERK_TOOLS: path.join(root, 'tools') });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lines = r.stdout.trim().split('\n');
  return { out: lines.slice(0, -1), done: JSON.parse(lines[lines.length - 1]) };
}

test('a correction refreshes a waiting check once, with a note saying who corrected it', () => {
  const { done } = stubbed({ '2026-11-23..2026-12-13': { month: '2026-12', status: 'awaiting-reply', rrr: null } },
    `C.after_correction({"date": "2026-12-06", "by": "Bro. David", "totalBefore": 81700, "totalAfter": 46700})`);
  const checks = done.filter(d => d[0] === 'check');
  assert.equal(checks.length, 1);
  assert.equal(checks[0][1], '2026-11-23..2026-12-13');
  assert.match(checks[0][2].join(' '), /2026-12-06 Sunday was corrected in the app by Bro\. David: total N81,700 → N46,700/);
  assert.deepEqual(checks[0][3], ['Bro. David', '13 Dec 2026 22:00']);
  assert.ok(done.some(d => d[0] === 'checklist' && d[2] === '2026-12'));
  assert.equal(done.filter(d => d[0] === 'tg').length, 0);
});

test('before the check goes out nothing is refreshed; once an RRR exists David is told and nothing changes', () => {
  const before = stubbed({}, `C.after_correction({"date": "2026-12-06", "by": "X"})`);
  assert.equal(before.done.filter(d => d[0] === 'check' || d[0] === 'tg').length, 0);
  const closed = stubbed({ '2026-10-22..2026-11-22': { month: '2026-11', status: 'done', rrr: { code: '1' } } },
    `C.after_correction({"date": "2026-11-15", "by": "X", "totalBefore": 10, "totalAfter": 5})`);
  assert.equal(closed.done.filter(d => d[0] === 'check').length, 0);
  const tg = closed.done.filter(d => d[0] === 'tg');
  assert.equal(tg.length, 1);
  assert.match(tg[0][2], /already has an RRR/);
});

test('the command line: --dry-run says what it would do and changes nothing', () => {
  const { out, done } = stubbed({ '2026-11-23..2026-12-13': { month: '2026-12', status: 'awaiting-reply' } },
    `print(json.dumps(C.refresh_kingdom("2026-12", "David", "test", dry=True)))`);
  assert.deepEqual(JSON.parse(out[0]), ['would-refresh', 'would refresh 2026-11-23..2026-12-13 (2026-12)']);
  assert.equal(done.filter(d => d[0] === 'check').length, 0);
});

test('a Generate RRR that takes the lock first wins: the refresh reads the run again under the lock and sends nothing', () => {
  const { out, done } = stubbed({ '2026-11-23..2026-12-13': { month: '2026-12', status: 'awaiting-reply' } }, `
import fcntl, threading, time
held = open(os.path.join(M.MD, "lock"), "w"); fcntl.flock(held, fcntl.LOCK_EX)
res = []
t = threading.Thread(target=lambda: res.append(C.refresh_kingdom("2026-12", "David", "race test")))
t.start(); time.sleep(0.4)
M.wjson(M.STATE, {"2026-11-23..2026-12-13": {"month": "2026-12", "status": "done", "rrr": {"code": "1"}}})
held.close(); t.join(10)
print(json.dumps(res[0]))`.replace(/^import fcntl/m, 'import os, fcntl'));
  assert.equal(JSON.parse(out[0])[0], 'closed');
  assert.equal(done.filter(d => d[0] === 'check' || d[0] === 'checklist').length, 0);
});
