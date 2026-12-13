#!/usr/bin/env python3
r"""satemail-20261213: the HTML body of a satellite parish's remittance check email, laid out like Kingdom's.

render(...) returns one self-contained HTML page (inline CSS, table layout, readable on a phone): a header with the
parish, month and period, a green or red status panel with the amount to remit, the next step, a table of every
portal line against the app with differences marked, the weekly entries, attendance, notes and a sign-off.
It only lays out figures that check_round() already worked out; it never decides anything. Satellites have no
signed email links, so the next step points to the Generate RRR button in the Church Clerk bot on Telegram.
"""
import datetime, html

F = "font-family:Arial,Helvetica,sans-serif;"
NW = "white-space:nowrap;"
SUB = "font-size:12px;line-height:16px;color:#6b7380;"


def _num(v):
    try:
        return None if v is None or v == "" else float(v)
    except (TypeError, ValueError):
        return None


def n(v):
    x = _num(v)
    if x is None:
        return "—"
    return f"{x:,.2f}".rstrip("0").rstrip(".") if abs(x - round(x)) > 0.004 else f"{round(x):,}"


def _date(s):
    try:
        d = datetime.date.fromisoformat(str(s)[:10])
        return f"{d:%a} {d.day} {d:%b %Y}"
    except ValueError:
        return str(s)


def rows_from(run, bad):
    """Every portal line with the app's figure, plus any app line the portal has no line for."""
    portal = (run.get("portal") or {}).get("lines") or []
    app = (run.get("app") or {}).get("amounts") or {}
    badset = {str(x.get("item")) for x in bad}
    rows, seen = [], set()
    for ln in portal:
        item = str(ln.get("item") or "")
        seen.add(item)
        pv, av = _num(ln.get("amount")), _num(app.get(item))
        rows.append({"group": str(ln.get("group") or "other"), "item": item, "portal": pv, "app": av,
                     "detail": (f"{n(ln.get('total'))} × {ln.get('pct')}" if ln.get("pct") and _num(ln.get("total")) else ""),
                     "ok": item not in badset})
    for x in bad:
        item = str(x.get("item") or "")
        if item and item not in seen:
            rows.append({"group": "not on the portal", "item": item, "portal": _num(x.get("portal")), "app": _num(x.get("app")),
                         "detail": "", "ok": False})
    return rows


def render(parish, month_text, period, run, S, ok, bad, explanation="", refresh=None, attendance="", notes=()):
    e = html.escape
    run, S = run or {}, S or {}
    total = _num(S.get("portalTotal"))
    app_total = _num(S.get("appComparable"))
    fee = _num(S.get("remitaFee")) or 0
    okc, okbg, okbd = ("#1e6b3a", "#e8f5ec", "#9fd3b0") if ok else ("#9b1c1c", "#fdecec", "#f1a9a9")
    if ok:
        status = f"Aligned: the app and the portal agree on all {S.get('lines', '')} lines (differences under ₦1 count as aligned)."
    else:
        status = f"Not aligned: {len(bad)} line(s) differ" + ("" if S.get("totalOk", True) else ", and the total differs") + "."
    nxt = ("Press ✅ Generate RRR in the Church Clerk bot on Telegram if the figures are right"
           + ("" if ok else " and the differences are accepted") + ". The buttons are there, not in this email.")
    h = ['<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
         f'<title>{e(parish)} remittance check</title></head>',
         f'<body style="margin:0;padding:0;background:#eef1f5;{F}color:#1f2933;">',
         '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef1f5;"><tr><td align="center" style="padding:12px 6px;">',
         '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:640px;background:#ffffff;border:1px solid #d9dfe7;border-radius:8px;border-collapse:separate;">',
         f'<tr><td style="background:#1f3f7a;padding:16px 16px 14px;border-radius:8px 8px 0 0;{F}">'
         f'<div style="font-size:19px;line-height:24px;font-weight:bold;color:#ffffff;">{e(parish)} — Remittance check</div>'
         f'<div style="font-size:14px;line-height:20px;color:#d6e0f5;margin-top:3px;">{e(month_text)} · {e(period)}</div></td></tr>']
    if refresh:
        h.append(f'<tr><td style="padding:12px 14px 0;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>'
                 f'<td style="background:#eef4ff;border:1px solid #b9cbe8;border-radius:6px;padding:8px 12px;{F}font-size:13px;line-height:19px;color:#1f3f7a;">'
                 f'🔄 Updated: the figures were read again at {e(str(refresh[1]))} after {e(str(refresh[0]))} pressed Refresh. This replaces the earlier check.</td></tr></table></td></tr>')
    h.append(f'<tr><td style="padding:12px 14px 0;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>'
             f'<td style="background:{okbg};border:1px solid {okbd};border-radius:6px;padding:12px 14px;{F}color:#1f2933;">'
             f'<div style="font-size:13px;color:#4a5563;">Amount to remit on the portal</div>'
             f'<div style="font-size:26px;line-height:32px;font-weight:bold;color:{okc};{NW}">₦{n(total)}</div>'
             + (f'<div style="font-size:14px;line-height:20px;margin-top:2px;">+ Remita fee <b style="{NW}">₦{n(fee)}</b>, added at payment</div>' if fee > 0 else
                '<div style="font-size:14px;line-height:20px;margin-top:2px;">Remita adds its own fee and VAT at payment; the RRR message shows the exact total.</div>')
             + f'<div style="font-size:15px;line-height:21px;font-weight:bold;color:{okc};margin-top:8px;">{"✅" if ok else "❌"} {e(status)}</div>'
             + (f'<div style="font-size:14px;line-height:20px;margin-top:4px;color:#9b1c1c;">{e(explanation)}</div>' if explanation else '')
             + f'<div style="font-size:14px;line-height:20px;margin-top:8px;"><b>Next step:</b> {e(nxt)}</div>'
             '</td></tr></table></td></tr>')

    def sec(title):
        return f'<tr><td style="padding:16px 16px 6px;font-size:16px;line-height:22px;font-weight:bold;color:#1f3f7a;">{e(title)}</td></tr>'
    h.append(sec("Portal against the app, line by line"))
    TH = 'style="padding:7px 6px;font-size:13px;color:#4a5563;border-bottom:2px solid #c9d2de;"'
    h.append('<tr><td style="padding:0 10px;"><table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;border:1px solid #d9dfe7;font-size:14px;line-height:19px;">')
    h.append(f'<tr bgcolor="#f5f7fa"><th align="left" {TH}>Item</th><th align="right" nowrap {TH}>Portal ₦</th><th align="right" nowrap {TH}>App ₦</th><th width="26" {TH}>✓</th></tr>')
    cur, z = None, 0
    for r in rows_from(run, bad):
        if r["group"] != cur:
            cur, z = r["group"], 0
            h.append(f'<tr bgcolor="#e3e9f2"><td colspan="4" style="padding:6px 8px;font-size:13px;font-weight:bold;color:#1f3f7a;letter-spacing:0.3px;">{e(cur.upper())}</td></tr>')
        bg = "#fff1f1" if not r["ok"] else ("#ffffff" if z % 2 == 0 else "#f6f8fb")
        z += 1
        sub = e(r["detail"])
        if not r["ok"] and r["portal"] is not None and r["app"] is not None:
            sub += ('<br>' if sub else '') + f'<span style="color:#b42318;">differs by ₦{n(abs(r["portal"] - r["app"]))}</span>'
        P = 'style="padding:7px 6px;"'
        h.append(f'<tr bgcolor="{bg}" valign="top"><td {P}>{e(r["item"])}' + (f'<div style="{SUB}">{sub}</div>' if sub else '') + '</td>'
                 f'<td align="right" nowrap {P}>{n(r["portal"])}</td><td align="right" nowrap {P}>{n(r["app"])}</td>'
                 f'<td align="center" {P}>{"✅" if r["ok"] else "❌"}</td></tr>')
    tok = bool(S.get("totalOk", True))
    TT = 'style="padding:9px 6px;border-top:2px solid #9aa7b8;"'
    h.append(f'<tr bgcolor="#eef4ff" valign="top" style="font-weight:bold;"><td {TT}>Total to remit</td>'
             f'<td align="right" nowrap {TT}>{n(total)}</td><td align="right" nowrap {TT}>{n(app_total)}</td>'
             f'<td align="center" {TT}>{"✅" if tok else "❌"}</td></tr></table></td></tr>')
    weeks = run.get("weeks") or []
    if weeks:
        h.append(sec("Weekly entries on the portal"))
        for i, w in enumerate(weeks, 1):
            parts = [(str(x.get("item") or ""), _num(x.get("amount")) or 0) for x in (w.get("entries") or [])]
            WH = 'style="padding:8px 10px;font-weight:bold;border-bottom:1px solid #d9dfe7;"'
            h.append('<tr><td style="padding:0 10px 10px;"><table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;border:1px solid #d9dfe7;font-size:14px;line-height:19px;">')
            h.append(f'<tr bgcolor="#eef2f7"><td {WH}>Week {i} · {e(_date(w.get("sunday")))}</td><td align="right" nowrap {WH}>₦{n(sum(v for _, v in parts))}</td></tr>')
            if not parts:
                h.append('<tr><td colspan="2" style="padding:5px 10px;color:#8a94a3;">Nothing entered</td></tr>')
            for j, (nm, v) in enumerate(parts):
                h.append(f'<tr bgcolor="{"#ffffff" if j % 2 == 0 else "#f6f8fb"}"><td style="padding:5px 10px;">{e(nm)}</td><td align="right" nowrap style="padding:5px 10px;">{n(v)}</td></tr>')
            h.append('</table></td></tr>')
    extra = ([f"Attendance: {attendance}"] if attendance else []) + [str(x) for x in notes if x]
    if extra:
        h.append(sec("Notes"))
        h.append(f'<tr><td style="padding:0 16px;font-size:14px;line-height:20px;">' + '<br>'.join('• ' + e(x) for x in extra) + '</td></tr>')
    h.append(f'<tr><td style="padding:18px 16px 18px;font-size:15px;line-height:22px;">God bless,<br>Church Clerk'
             f'<div style="{SUB}margin-top:10px;">Figures: the RCCG portal View Preview and the parish app, read when this email was made. '
             'A difference under ₦1 counts as aligned.</div></td></tr>')
    h.append('</table></td></tr></table></body></html>')
    return "".join(h)
