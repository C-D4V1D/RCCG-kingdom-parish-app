#!/usr/bin/env python3
r"""lockfix-20261214: clerkrefresh.py reads a month's run only while it holds the month-end lock.

  python3 patch.py --check   only check that the change applies (changes nothing)
  python3 patch.py           apply (all or nothing; safe to run twice: a file that already has the marker is skipped)

Before this change, clerkrefresh.py run by hand read the month's run and then waited for the lock. If Generate RRR
took the lock first and closed the month, the refresh still went ahead on what it had read, and could send another
check after an RRR existed. Now the Kingdom and satellite refreshes read the run again once they hold the lock, and
stop (sending nothing) if the month is no longer waiting for a reply.

  tools/clerkrefresh.py  refresh_kingdom(): the state check moves inside the lock (dry runs read without it).
                         refresh_satellite(): reads the run again under the lock before running satmonthend.py.
"""
import os, re, shutil, subprocess, sys, tempfile

ROOT = os.environ.get("CLERK_ROOT", "/workspace")
MARK = "lockfix-20261214"
FILE = "tools/clerkrefresh.py"
CHANGES = [
    ("refresh_kingdom", 'def refresh_kingdom(month, who, reason, date=None, dry=False, locked=False):\n    """Kingdom: M.do_refresh + post_checklist, exactly as the Refresh button. Caller may already hold the monthend lock."""\n    key, e = kingdom_entry_for(month=month, date=date)\n    if not key:\n        return "no-run", f"no Kingdom run for {month or date} yet; the cut-off run will read the new figures"\n    status = e.get("status")\n    if status != "awaiting-reply":\n        if e.get("rrr") or status in ("done", "generating"):\n            return "closed", f"the {e.get(\'month\')} check already has an RRR (status {status}); nothing was refreshed"\n        return "not-waiting", f"the {e.get(\'month\')} check is not waiting for a reply (status {status}); nothing was refreshed"\n    if dry:\n        return "would-refresh", f"would refresh {key} ({e.get(\'month\')})"\n    lock = None\n    if not locked:\n        lock = open(os.path.join(M.MD, "lock"), "w")\n        fcntl.flock(lock, fcntl.LOCK_EX)\n    try:\n        ctx = {"key": key, "month": e["month"], "periodStart": key.split("..")[0], "periodEnd": key.split("..")[-1],\n               "event_file": None}\n        c = {"personName": who, "person": "david", "clickedAtUk": M.ukfmt(), "month": e["month"], "key": key}\n        note = _note(who, reason, date)\n        orig = M.check_round\n        M.check_round = lambda ctx_, notes, refresh: orig(ctx_, list(notes) + [note], refresh)\n        try:\n            M.log(f"AFTERCHANGE refresh by {who}: {reason}"[:300], key)\n            M.do_refresh(ctx, c)\n        finally:\n            M.check_round = orig\n        M.post_checklist("afterchange", e["month"])\n    finally:\n        if lock:\n            lock.close()\n    return "refreshed", f"refreshed {key}"\n\n\n',
     'def _kingdom_state(month, date):\n    """(result, message, key, entry): whether the Kingdom run can be refreshed now."""\n    key, e = kingdom_entry_for(month=month, date=date)\n    if not key:\n        return "no-run", f"no Kingdom run for {month or date} yet; the cut-off run will read the new figures", None, None\n    status = e.get("status")\n    if status != "awaiting-reply":\n        if e.get("rrr") or status in ("done", "generating"):\n            return "closed", f"the {e.get(\'month\')} check already has an RRR (status {status}); nothing was refreshed", key, e\n        return "not-waiting", f"the {e.get(\'month\')} check is not waiting for a reply (status {status}); nothing was refreshed", key, e\n    return "ok", "", key, e\n\n\ndef refresh_kingdom(month, who, reason, date=None, dry=False, locked=False):  # lockfix-20261214\n    """Kingdom: M.do_refresh + post_checklist, exactly as the Refresh button. Caller may already hold the monthend lock.\n    The run\'s state is read only while the lock is held, so a Generate RRR that closes the month first is respected."""\n    if dry:\n        res, msg, key, e = _kingdom_state(month, date)\n        return (res, msg) if res != "ok" else ("would-refresh", f"would refresh {key} ({e.get(\'month\')})")\n    lock = None\n    if not locked:\n        lock = open(os.path.join(M.MD, "lock"), "w")\n        fcntl.flock(lock, fcntl.LOCK_EX)\n    try:\n        res, msg, key, e = _kingdom_state(month, date)\n        if res != "ok":\n            return res, msg\n        ctx = {"key": key, "month": e["month"], "periodStart": key.split("..")[0], "periodEnd": key.split("..")[-1],\n               "event_file": None}\n        c = {"personName": who, "person": "david", "clickedAtUk": M.ukfmt(), "month": e["month"], "key": key}\n        note = _note(who, reason, date)\n        orig = M.check_round\n        M.check_round = lambda ctx_, notes, refresh: orig(ctx_, list(notes) + [note], refresh)\n        try:\n            M.log(f"AFTERCHANGE refresh by {who}: {reason}"[:300], key)\n            M.do_refresh(ctx, c)\n        finally:\n            M.check_round = orig\n        M.post_checklist("afterchange", e["month"])\n    finally:\n        if lock:\n            lock.close()\n    return "refreshed", f"refreshed {key}"\n\n\n'),
    ("the satellite lock", '    lock = open(os.path.join(M.MD, "lock"), "w")\n    fcntl.flock(lock, fcntl.LOCK_EX)\n    try:\n        r = subprocess.run(',
     '    lock = open(os.path.join(M.MD, "lock"), "w")\n    fcntl.flock(lock, fcntl.LOCK_EX)\n    try:\n        runs = _runs(state, month)  # read again under the lock: a Generate RRR may have closed the month meanwhile\n        status = (runs.get(key) or {}).get("status")\n        if status != "awaiting-reply":\n            try:\n                os.remove(f)\n            except OSError:\n                pass\n            return ("closed" if (runs.get(key) or {}).get("rrr") else "not-waiting"), f"parish {code} {month} is {status}; nothing was refreshed"\n        r = subprocess.run('),
]


def loose(s):
    return r"\s*".join(re.escape(p) for p in s.split())


def plan():
    path = os.path.join(ROOT, FILE)
    if not os.path.exists(path):
        return None, f"{FILE} is missing (install afterchange-20261213 first)"
    text = open(path, encoding="utf-8").read()
    if MARK in text:
        return "skip", None
    for name, old, new in CHANGES:
        hits = list(re.finditer(loose(old), text))
        if len(hits) != 1:
            return None, f"{FILE}: expected {name} once, found it {len(hits)} times"
        m = hits[0]
        text = text[:m.start()] + new.strip() + text[m.end():]
    return text, None


def py_ok(text):
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "clerkrefresh.py")
        open(p, "w", encoding="utf-8").write(text)
        r = subprocess.run([sys.executable, "-m", "py_compile", p], capture_output=True, text=True)
        return r.returncode == 0, (r.stderr or "").strip()


def main():
    check = "--check" in sys.argv[1:]
    new, err = plan()
    if err:
        print("FAILED:", err)
        return 1
    if new == "skip":
        print(f"{FILE}: already has {MARK}, skipped")
        return 0
    ok, msg = py_ok(new)
    if not ok:
        print(f"FAILED: the patched {FILE} does not compile: {msg}")
        return 1
    if check:
        print(f"{FILE}: OK, the change applies")
        return 0
    path = os.path.join(ROOT, FILE)
    tmp = path + ".tmp-" + MARK
    open(tmp, "w", encoding="utf-8").write(new)
    shutil.copymode(path, tmp)
    os.replace(tmp, path)
    print(f"{FILE}: patched")
    return 0


if __name__ == "__main__":
    sys.exit(main())
