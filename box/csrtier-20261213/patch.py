#!/usr/bin/env python3
r"""csrtier-20261213: the box's app check gives CSR Support the RCCG portal's small-month rate.

  python3 patch.py --check   only check that the change applies (changes nothing)
  python3 patch.py           apply (all or nothing; safe to run twice: a file that already has the marker is skipped)

The portal charges CSR Support ₦200 in a month whose total input is ₦10,000 or less. The parish app models that in
getQuotaLinesForPeriod(quotas, from, to, { totalInput }) when it is given the month's total input. compute-remit.js (the
box's copy of the app's Remittances figures, used by Kingdom and copied for every satellite parish) calls it without one,
so a small month showed CSR Support at the full ₦1,000 and the check email reported a mismatch the portal was right about.
This passes the month's total input (the sum of every category's collection total). With an older app.js the extra
argument is ignored, so nothing changes until the app has the rule. The anchor must match exactly once
(whitespace-insensitive) and the patched file must pass `node --check`, or nothing is written.

  rccg-remit/compute-remit.js   the quotaLines line passes { totalInput } from the period's remittance calc.
"""
import os, re, shutil, subprocess, sys, tempfile

ROOT = os.environ.get("CLERK_ROOT", "/workspace")
MARK = "csrtier-20261213"
FILE = "rccg-remit/compute-remit.js"
OLD = "  const quotaLines = X.getQuotaLinesForPeriod(quotas, from, to);"
NEW = ("  // csrtier-20261213: the month's total input, so CSR Support follows the portal's small-month rate\n"
       "  const totalInput = (rem.lines || []).reduce((s, l) => s + (Number(l && l.total) || 0), 0);\n"
       "  const quotaLines = X.getQuotaLinesForPeriod(quotas, from, to, { totalInput });")


def loose(s):
    return r"\s*".join(re.escape(p) for p in s.split())


def plan():
    path = os.path.join(ROOT, FILE)
    if not os.path.exists(path):
        return None, f"{FILE} is missing"
    text = open(path, encoding="utf-8").read()
    if MARK in text:
        return "skip", None
    hits = list(re.finditer(loose(OLD), text))
    if len(hits) != 1:
        return None, f"{FILE}: expected the quotaLines line once, found it {len(hits)} times"
    m = hits[0]
    return text[:m.start()] + NEW + text[m.end():], None


def node_ok(text):
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "compute-remit.js")
        open(p, "w", encoding="utf-8").write(text)
        r = subprocess.run(["node", "--check", p], capture_output=True, text=True)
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
    ok, msg = node_ok(new)
    if not ok:
        print(f"FAILED: the patched {FILE} does not pass node --check: {msg}")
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
