#!/usr/bin/env python3
r"""satemail-20261213: a satellite parish's remittance check email gets a proper HTML layout, like Kingdom's.

  python3 patch.py --check   only check that the change applies (changes nothing)
  python3 patch.py           apply (all or nothing; safe to run twice: a file that already has the marker is skipped)

Before: the email was the Telegram message with its tags stripped, as plain text, ending "...(the buttons are there,
not in this email). Church Clerk" on one line. After: the same plain text (with &amp; and the like turned back into
characters and a sign-off on its own lines) plus an HTML body from satcheck_html.py (installed next to it): a status
panel with the amount to remit and the next step, every portal line against the app with differences marked, the
weekly entries, attendance and notes. Telegram, the buttons, who gets it and when are unchanged. If the HTML cannot
be built, the plain text still goes, as before.

  tools/satmonthend.py     check_round(): builds the HTML body once and adds it to every recipient's payload.
  tools/satcheck_html.py   new file (copied by install.sh).
"""
import os, re, shutil, subprocess, sys, tempfile

ROOT = os.environ.get("CLERK_ROOT", "/workspace")
MARK = "satemail-20261213"
FILE = "tools/satmonthend.py"
OLD = """    payloads = {}
    for address in emails(P, who):
        token = __import__('hashlib').sha256(address.encode()).hexdigest()[:16]
        path = os.path.join(outdir, 'email-' + token, 'payload.json')
        M.wjson(path, {'to': [address], 'personal': True,
                      'subject': f"{P.name} remittance check: {M.month_label(month).replace(P.name + ' ', '')}",
                      'body': plain(text) + "\\n\\nTo continue, tap Generate RRR in the Telegram message from the Clerk bot (the buttons are there, not in this email). Church Clerk"})
        payloads[token] = path"""
NEW = """    payloads = {}
    # satemail-20261213: an HTML body laid out like Kingdom's check email; the plain text stays as the fallback.
    import html as _html
    body_txt = (_html.unescape(plain(text)) + "\\n\\nTo continue, tap Generate RRR in the Telegram message from the Church Clerk bot. "
                "The buttons are there, not in this email.\\n\\nGod bless,\\nChurch Clerk")
    body_html = ""
    try:
        import satcheck_html
        body_html = satcheck_html.render(
            P.name, M.month_label(month).replace(P.name + ' ', ''), per,
            M.rjson(os.path.join(P.remit, "runs", f"run-{month}.json"), {}) or {}, S, ok, bad, explanation or "",
            refresh, ({0: "filed on the portal ✅", 12: "filed on the portal ✅",
                       16: "filed, but the portal differs from the app ⚠️"}.get(a.get("exit"), "not filed yet ⏳") if a else ""),
            notes)
    except Exception as ex:
        M.log(f"HTML check email not built ({type(ex).__name__}: {ex}); the plain text goes", key)
    for address in emails(P, who):
        token = __import__('hashlib').sha256(address.encode()).hexdigest()[:16]
        path = os.path.join(outdir, 'email-' + token, 'payload.json')
        M.wjson(path, {'to': [address], 'personal': True,
                      'subject': f"{P.name} remittance check: {M.month_label(month).replace(P.name + ' ', '')}",
                      'body': body_txt, **({'htmlBody': body_html} if body_html else {})})
        payloads[token] = path"""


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
        return None, f"{FILE}: expected the check email payload block once, found it {len(hits)} times"
    m = hits[0]
    return text[:m.start()] + NEW.strip() + text[m.end():], None


def py_ok(text):
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "satmonthend.py")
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
