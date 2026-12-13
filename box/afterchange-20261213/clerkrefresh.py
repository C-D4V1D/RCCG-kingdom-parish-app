#!/usr/bin/env python3
r"""afterchange-20261213: re-read a month's remittance check after its figures were changed, the same way the
🔄 Refresh button does, so the check emails, Telegram and the group match the app and the portal again.

  python3 clerkrefresh.py --parish kingdom --month 2026-12 --by "David" --reason "Thanksgiving moved" [--dry-run]
  python3 clerkrefresh.py --parish 659840  --month 2026-12 --by "David" --reason "CSR Support fixed"  [--dry-run]

THE RULE: any change made outside the app's normal screens (a direct database edit, a portal refile by hand, a
script) ends with this command, because those changes skip the Clerk's usual signal. A correction made with the
app's own "Correct amounts" screen needs nothing: the app tells the box and monthend.py calls after_correction().

It only refreshes a month whose check has gone out and is waiting for Generate RRR (status awaiting-reply). Before
the check goes out there is nothing to refresh (the cut-off run reads the new figures); once an RRR exists the month
is closed, so it only says so and changes nothing. It sends what a Refresh press sends, to the same people.
"""
import argparse, fcntl, json, os, re, subprocess, sys, time

TOOLS = os.environ.get("CLERK_TOOLS", "/workspace/tools")
sys.path.insert(0, TOOLS)
import monthend as M  # noqa: E402

KINGDOM = "602757"


def _runs(state_file, month):
    s = M.rjson(state_file, {}) or {}
    return {k: e for k, e in s.items() if isinstance(e, dict) and e.get("month") == month}


def kingdom_entry_for(month=None, date=None):
    """The Kingdom run entry for a month, or for the period holding a date. Returns (key, entry) or (None, None)."""
    s = M.rjson(M.STATE, {}) or {}
    for k in sorted(s, reverse=True):
        e = s[k]
        if not isinstance(e, dict) or ".." not in k:
            continue
        a, b = k.split("..")[0], k.split("..")[-1]
        if (month and e.get("month") == month) or (date and a <= date <= b):
            return k, e
    return None, None


def _note(who, reason, date=None):
    what = f"The {date} Sunday was corrected in the app" if date else "The figures were changed"
    return f"{what} by {who}" + (f": {reason}" if reason else "") + ". This check was re-read after that change."


def _kingdom_state(month, date):
    """(result, message, key, entry): whether the Kingdom run can be refreshed now."""
    key, e = kingdom_entry_for(month=month, date=date)
    if not key:
        return "no-run", f"no Kingdom run for {month or date} yet; the cut-off run will read the new figures", None, None
    status = e.get("status")
    if status != "awaiting-reply":
        if e.get("rrr") or status in ("done", "generating"):
            return "closed", f"the {e.get('month')} check already has an RRR (status {status}); nothing was refreshed", key, e
        return "not-waiting", f"the {e.get('month')} check is not waiting for a reply (status {status}); nothing was refreshed", key, e
    return "ok", "", key, e


def refresh_kingdom(month, who, reason, date=None, dry=False, locked=False):
    """Kingdom: M.do_refresh + post_checklist, exactly as the Refresh button. Caller may already hold the monthend lock.
    The run's state is read only while the lock is held, so a Generate RRR that closes the month first is respected."""
    if dry:
        res, msg, key, e = _kingdom_state(month, date)
        return (res, msg) if res != "ok" else ("would-refresh", f"would refresh {key} ({e.get('month')})")
    lock = None
    if not locked:
        lock = open(os.path.join(M.MD, "lock"), "w")
        fcntl.flock(lock, fcntl.LOCK_EX)
    try:
        res, msg, key, e = _kingdom_state(month, date)
        if res != "ok":
            return res, msg
        ctx = {"key": key, "month": e["month"], "periodStart": key.split("..")[0], "periodEnd": key.split("..")[-1],
               "event_file": None}
        c = {"personName": who, "person": "david", "clickedAtUk": M.ukfmt(), "month": e["month"], "key": key}
        note = _note(who, reason, date)
        orig = M.check_round
        M.check_round = lambda ctx_, notes, refresh: orig(ctx_, list(notes) + [note], refresh)
        try:
            M.log(f"AFTERCHANGE refresh by {who}: {reason}"[:300], key)
            M.do_refresh(ctx, c)
        finally:
            M.check_round = orig
        M.post_checklist("afterchange", e["month"])
    finally:
        if lock:
            lock.close()
    return "refreshed", f"refreshed {key}"


def refresh_satellite(code, month, who, reason, dry=False):
    """A satellite parish: the same sat_action refresh event the 🔄 Refresh button sends, in satmonthend's own process."""
    root = os.environ.get("SAT_ROOT", os.path.join(M.ROOT, "rccg-sat"))
    state = os.path.join(root, code, "remit", "state", "remit-runs.json")
    runs = _runs(state, month)
    if not runs:
        return "no-run", f"no {month} run for parish {code} yet"
    key = max(runs)
    status = runs[key].get("status")
    if status != "awaiting-reply":
        return ("closed" if runs[key].get("rrr") else "not-waiting"), f"parish {code} {month} is {status}; nothing was refreshed"
    if dry:
        return "would-refresh", f"would refresh parish {code} {key}"
    ev = {"event": "sat_action", "parish": code, "month": month, "action": "refresh", "person": "david",
          "clickedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "note": f"{who}: {reason}"[:300]}
    os.makedirs(os.path.join(root, code, "state"), exist_ok=True)
    f = os.path.join(root, code, "state", f"afterchange-{time.time_ns()}.json")
    M.wjson(f, ev)
    lock = open(os.path.join(M.MD, "lock"), "w")
    fcntl.flock(lock, fcntl.LOCK_EX)
    try:
        runs = _runs(state, month)  # read again under the lock: a Generate RRR may have closed the month meanwhile
        status = (runs.get(key) or {}).get("status")
        if status != "awaiting-reply":
            try:
                os.remove(f)
            except OSError:
                pass
            return ("closed" if (runs.get(key) or {}).get("rrr") else "not-waiting"), f"parish {code} {month} is {status}; nothing was refreshed"
        r = subprocess.run([sys.executable, os.path.join(TOOLS, "satmonthend.py"), f], capture_output=True, text=True, timeout=5400)
    finally:
        lock.close()
    if r.returncode:
        return "failed", f"satmonthend.py exit {r.returncode}: {(r.stderr or r.stdout).strip()[-200:]}"
    runs = _runs(state, month)
    return "refreshed", f"parish {code} {key} now {runs.get(key, {}).get('status')}"


def after_correction(ev):
    """monthend.py, for a sunday_corrected signal (the app's Correct amounts screen). Runs under monthend's lock."""
    date = str(ev.get("date") or "")[:10]
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
        M.log(f"sunday_corrected without a date: {json.dumps({k: v for k, v in ev.items() if not k.startswith('_')})[:160]}")
        return "done"
    who = str(ev.get("by") or "the IT administrator")[:60]
    before, after = ev.get("totalBefore"), ev.get("totalAfter")
    reason = f"total {M.naira(before)} → {M.naira(after)}" if before is not None and after is not None else ""
    res, msg = refresh_kingdom(None, who, reason, date=date, locked=True)
    M.log(f"AFTERCHANGE {date}: {res}: {msg}")
    if res == "closed":
        M.tg("david", f"ℹ️ The {M.esc(date)} Sunday was corrected in the app by {M.esc(who)} ({M.esc(reason)}), but that month "
                      "already has an RRR, so its remittance was not changed. Check whether anything needs adjusting.",
             f"afterchange:{date}:{ev.get('id') or ev.get('savedAt')}")
    return "done"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--parish", required=True, help="kingdom, or a satellite parish code such as 659840")
    ap.add_argument("--month", required=True, help="YYYY-MM")
    ap.add_argument("--by", required=True, help="who made the change")
    ap.add_argument("--reason", required=True, help="what changed, in a few words")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    if not re.fullmatch(r"\d{4}-\d{2}", a.month):
        sys.exit("--month must be YYYY-MM")
    if a.parish.lower() in ("kingdom", KINGDOM):
        res, msg = refresh_kingdom(a.month, a.by, a.reason, dry=a.dry_run)
    elif re.fullmatch(r"\d{4,8}", a.parish):
        res, msg = refresh_satellite(a.parish, a.month, a.by, a.reason, dry=a.dry_run)
    else:
        sys.exit("--parish must be kingdom or a parish code")
    print(json.dumps({"result": res, "message": msg}))
    return 0 if res in ("refreshed", "would-refresh", "no-run", "not-waiting", "closed") else 1


if __name__ == "__main__":
    sys.exit(main())
