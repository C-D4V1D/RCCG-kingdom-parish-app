import os

def check_round(P, ctx, notes, refresh, M, emails, plain, text, outdir, who, per, S, ok, bad, explanation, a, key, month):
    payloads = {}
    for address in emails(P, who):
        token = __import__('hashlib').sha256(address.encode()).hexdigest()[:16]
        path = os.path.join(outdir, 'email-' + token, 'payload.json')
        M.wjson(path, {'to': [address], 'personal': True,
                      'subject': f"{P.name} remittance check: {M.month_label(month).replace(P.name + ' ', '')}",
                      'body': plain(text) + "\n\nTo continue, tap Generate RRR in the Telegram message from the Clerk bot (the buttons are there, not in this email). Church Clerk"})
        payloads[token] = path
    return payloads
