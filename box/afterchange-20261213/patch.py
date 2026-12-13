#!/usr/bin/env python3
r"""afterchange-20261213: a Sunday corrected in the app refreshes a remittance check that is already waiting.

  python3 patch.py --check   only check that the change applies (changes nothing)
  python3 patch.py           apply (all or nothing; safe to run twice: a file that already has the marker is skipped)

The app's new "Correct amounts" screen (IT administrator, Kingdom only) sends a `sunday_corrected` signal. Without this
change monthend.py does not know that signal and only tells David it got an unknown one. With it, monthend.py hands
the signal to clerkrefresh.py (installed next to it), which runs the same Refresh as the 🔄 button when that month's
check has gone out and is waiting, and does nothing before the check (the cut-off run reads the new figures).

  tools/monthend.py      handle(): a `sunday_corrected` branch that calls clerkrefresh.after_correction(ev).
  tools/clerkrefresh.py  new file (copied by install.sh), also the command to run after any change made outside the app.
"""
import os, re, shutil, subprocess, sys, tempfile

ROOT = os.environ.get("CLERK_ROOT", "/workspace")
MARK = "afterchange-20261213"
FILE = "tools/monthend.py"
OLD = """    elif kind == "remit_action":
        live_action(ev)
"""
NEW = """    elif kind == "remit_action":
        live_action(ev)
    elif kind == "sunday_corrected":  # afterchange-20261213: a Sunday corrected in the app refreshes a waiting check
        sys.modules.setdefault("monthend", sys.modules[__name__])
        import clerkrefresh
        clerkrefresh.after_correction(ev)
"""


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
        return None, f"{FILE}: expected the remit_action branch once, found it {len(hits)} times"
    m = hits[0]
    return text[:m.start()] + NEW.strip() + text[m.end():], None


def py_ok(text):
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "monthend.py")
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
