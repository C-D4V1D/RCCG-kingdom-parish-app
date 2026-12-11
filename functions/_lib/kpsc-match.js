// Proposes which KPSC bank credit alerts line up with recorded income — a pure
// helper (no DB, no side effects). Used by GET /api/kpsc-alert-matches to preview
// matches and by the bank-alert automation, which applies only 'match' and
// 'suggest_deposit' results.
//
// alerts:         [{ id, alertAt, direction: 'credit'|'debit', amount, narration }]
// pendingEntries: [{ id, date, amount, narration, partnerName, partnerId }]  (unconfirmed bank/POS/cheque income)
// cash:           either [{ name, inHand }] (undeposited cash per holder), or
//                 { holders: [{ name, inHand }], lots: [{ id, date, amount, holder }], expenses: [{ id, date, amount, holder }] }
// Returns one result per credit alert:
//   { alertId, outcome: 'match'|'suggest_deposit'|'ask', entryIds: [], reason, holder?, lotIds?, expenseIds? }
//
// Rules (David, Dec 2026): partner transfers match on amount AND payer name, and
// FirstBank often cuts the name short ("EBERE GOO"). Cash deposits match on amount
// only — whoever pays the Sunday cash in may not be the person who collected it.

const TITLES = new Set(['bro', 'sis', 'mummy', 'pastor', 'lolo', 'dr', 'mr', 'mrs']);
const DEPOSIT_WORDS = ['cash', 'deposit', 'teller'];
const WINDOW_DAYS = 10;
const DEPOSIT_WINDOW_DAYS = 21;
const MAX_GROUP = 12;

export function nameWords(text) {
  return [...new Set(String(text || '').toLowerCase().split(/[^a-z]+/)
    .filter(w => w.length >= 3 && !TITLES.has(w)))];
}

// The payer part of a FirstBank narration, and whether FirstBank cut it short.
// Inward transfers look like "CPWInward:1000042610271915.../EBERE GOO" — the name
// after the last "/" is kept to about 9 characters, so its last word is often a
// fragment ("GOO" for "GOODNESS").
export function payerSegment(alertNarration) {
  const text = String(alertNarration || '');
  const seg = text.includes('/') ? text.slice(text.lastIndexOf('/') + 1) : text;
  const letters = seg.replace(/[^A-Za-z ]+/g, ' ').trim();
  return { words: nameWords(seg), cutShort: text.includes('/') && letters.length > 0 && letters.length <= 10 };
}

// At least two shared name words, or — when the entry name has only one usable
// word — that one word, if it has 4+ letters. When FirstBank cut the payer name
// short, one shared word of 4+ letters is enough, and the last (cut) word may be
// the start of a name ("GOO" → "Goodness").
export function namesMatch(alertNarration, entryName) {
  const a = new Set(nameWords(alertNarration));
  const e = nameWords(entryName);
  const shared = e.filter(w => a.has(w));
  if (e.length >= 2 ? shared.length >= 2 : (e.length === 1 && e[0].length >= 4 && shared.length === 1)) return true;
  const { words, cutShort } = payerSegment(alertNarration);
  if (!cutShort || !words.length) return false;
  const last = words[words.length - 1];
  return e.some(w => w.length >= 4 && (words.includes(w) || (last.length >= 3 && w.startsWith(last))));
}

const dayNum = d => Math.floor(Date.parse(String(d || '').slice(0, 10) + 'T00:00:00Z') / 86400000);
const sameAmount = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;
const entryName = e => e.partnerName || e.narration || '';
const payerKey = e => (e.partnerId ? 'p:' + e.partnerId : 'n:' + nameWords(entryName(e)).sort().join(' '));

function subsetsSumming(entries, target) {
  const out = [];
  const n = Math.min(entries.length, MAX_GROUP);
  for (let mask = 1; mask < (1 << n); mask++) {
    const pick = [];
    let sum = 0;
    for (let i = 0; i < n; i++) if (mask & (1 << i)) { pick.push(entries[i]); sum += Number(entries[i].amount || 0); }
    if (pick.length < 2 || !sameAmount(sum, target)) continue;
    const days = pick.map(e => dayNum(e.date));
    if (Math.max(...days) - Math.min(...days) <= WINDOW_DAYS) out.push(pick);
  }
  return out;
}

function normaliseCash(cash) {
  if (Array.isArray(cash)) return { holders: cash, lots: [], expenses: [] };
  return { holders: cash?.holders || [], lots: cash?.lots || [], expenses: cash?.expenses || [] };
}

// Cash deposits: amount only. Candidates are one holder's whole undeposited cash,
// everyone's undeposited cash together, or one Sunday's cash (all holders). Only
// cash recorded on or before the deposit day, at most DEPOSIT_WINDOW_DAYS earlier,
// counts — except a holder's whole balance, which is taken as it stands.
function depositCandidates(alert, cash) {
  const aDay = dayNum(alert.alertAt);
  const { holders, lots, expenses } = cash;
  const out = [];
  const key = ids => ids.slice().sort().join(',');
  for (const h of holders) {
    if (Number(h.inHand) > 0 && sameAmount(h.inHand, alert.amount)) {
      const lotIds = lots.filter(l => l.holder === h.name).map(l => l.id);
      const expenseIds = expenses.filter(x => x.holder === h.name).map(x => x.id);
      out.push({ label: h.name, holder: h.name, lotIds, expenseIds, key: lotIds.length ? key(lotIds) : 'h:' + h.name });
    }
  }
  const live = holders.filter(h => Number(h.inHand) > 0);
  if (live.length > 1) {
    const total = live.reduce((s, h) => s + Number(h.inHand), 0);
    if (sameAmount(total, alert.amount)) {
      const lotIds = lots.map(l => l.id);
      out.push({ label: 'all holders', holder: '', lotIds, expenseIds: expenses.map(x => x.id), key: lotIds.length ? key(lotIds) : 'all' });
    }
  }
  const byDate = {};
  for (const l of lots) {
    const d = dayNum(l.date);
    if (!Number.isFinite(d) || d > aDay || aDay - d > DEPOSIT_WINDOW_DAYS) continue;
    (byDate[String(l.date).slice(0, 10)] ||= []).push(l);
  }
  for (const [date, g] of Object.entries(byDate)) {
    const sum = g.reduce((s, l) => s + Number(l.amount || 0), 0);
    if (sameAmount(sum, alert.amount)) {
      const lotIds = g.map(l => l.id);
      out.push({ label: `cash recorded on ${date}`, holder: '', lotIds, expenseIds: [], key: key(lotIds) });
    }
  }
  const seen = new Set();
  return out.filter(c => (seen.has(c.key) ? false : (seen.add(c.key), true)));
}

function matchOne(alert, pendingEntries, cash) {
  const base = { alertId: alert.id, entryIds: [] };
  const aDay = dayNum(alert.alertAt);
  const inWindow = (pendingEntries || []).filter(e =>
    Number.isFinite(dayNum(e.date)) && Math.abs(dayNum(e.date) - aDay) <= WINDOW_DAYS);

  // Candidate entry sets: single entries of the exact amount, else 2+ entries from one payer.
  let sets = inWindow.filter(e => sameAmount(e.amount, alert.amount)).map(e => [e]);
  if (!sets.length) {
    const groups = {};
    for (const e of inWindow) (groups[payerKey(e)] ||= []).push(e);
    for (const [key, g] of Object.entries(groups)) {
      if (key === 'n:' || g.length < 2) continue;
      sets.push(...subsetsSumming(g, alert.amount));
    }
  }
  const named = sets.filter(s => namesMatch(alert.narration, entryName(s[0])));
  const deposits = depositCandidates(alert, cash);

  const total = named.length + deposits.length;
  if (total === 1 && named.length === 1) {
    const ids = named[0].map(e => e.id);
    return { ...base, outcome: 'match', entryIds: ids,
      reason: ids.length === 1 ? 'Amount and payer name match one entry' : `Amount equals ${ids.length} entries from the same payer` };
  }
  if (total === 1 && !sets.length) {
    const d = deposits[0];
    return { ...base, outcome: 'suggest_deposit', holder: d.holder || d.label, lotIds: d.lotIds, expenseIds: d.expenseIds,
      reason: `Amount equals ${d.holder ? d.holder + "'s undeposited cash" : d.label === 'all holders' ? 'all undeposited cash' : 'the ' + d.label}` };
  }
  if (total > 1 || (deposits.length && sets.length)) return { ...base, outcome: 'ask', reason: 'More than one possible match' };
  if (sets.length) return { ...base, outcome: 'ask', entryIds: [...new Set(sets.flat().map(e => e.id))], reason: 'Amount matches but the payer name does not' };
  return { ...base, outcome: 'ask', reason: 'No recorded income or held cash matches this amount' };
}

export function matchKpscAlerts(alerts, pendingEntries, cash) {
  const cashSets = normaliseCash(cash);
  const results = (alerts || []).filter(a => a.direction === 'credit')
    .map(a => matchOne(a, pendingEntries, cashSets));
  // One entry (or one lot of cash) can only be paid by one alert: if two alerts claim it, ask about both.
  const claims = {};
  const claimed = r => r.outcome === 'match' ? r.entryIds : r.outcome === 'suggest_deposit' ? (r.lotIds?.length ? r.lotIds : ['h:' + r.holder]) : [];
  for (const r of results) for (const id of claimed(r)) claims[id] = (claims[id] || 0) + 1;
  return results.map(r => claimed(r).some(id => claims[id] > 1)
    ? { ...r, outcome: 'ask', reason: 'Another alert matches the same entry' } : r);
}

// FirstBank's own fees: recorded automatically when their alert arrives.
const CHARGE_WORDS = /stamp duty|sms alert charge|\bcharges?\b|\bvat\b|maintenance|commission on turnover|\bcot\b|cheque book|card (?:fee|maintenance)|pos charge|sms charge/i;
export function isBankChargeNarration(narration) {
  return CHARGE_WORDS.test(String(narration || ''));
}
