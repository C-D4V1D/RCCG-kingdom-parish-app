// Proposes which KPSC bank credit alerts line up with recorded income — a pure,
// read-only helper (no DB, no side effects). Used by GET /api/kpsc-alert-matches
// to preview matches; nothing here confirms or changes an entry.
//
// alerts:         [{ id, alertAt, direction: 'credit'|'debit', amount, narration }]
// pendingEntries: [{ id, date, amount, narration, partnerName, partnerId }]  (unconfirmed bank/POS/cheque income)
// cashByHolder:   [{ name, inHand }]  (undeposited cash per holder)
// Returns one result per credit alert:
//   { alertId, outcome: 'match'|'suggest_deposit'|'ask', entryIds: [], reason, holder? }

const TITLES = new Set(['bro', 'sis', 'mummy', 'pastor', 'lolo', 'dr', 'mr', 'mrs']);
const DEPOSIT_WORDS = ['cash', 'deposit', 'teller'];
const WINDOW_DAYS = 10;
const MAX_GROUP = 12;

export function nameWords(text) {
  return [...new Set(String(text || '').toLowerCase().split(/[^a-z]+/)
    .filter(w => w.length >= 3 && !TITLES.has(w)))];
}

// At least two shared name words, or — when the entry name has only one usable
// word — that one word, if it has 4+ letters.
export function namesMatch(alertNarration, entryName) {
  const a = new Set(nameWords(alertNarration));
  const e = nameWords(entryName);
  const shared = e.filter(w => a.has(w));
  if (e.length >= 2) return shared.length >= 2;
  return e.length === 1 && e[0].length >= 4 && shared.length === 1;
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

function matchOne(alert, pendingEntries, cashByHolder) {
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

  const narrWords = new Set(nameWords(alert.narration));
  const holders = (cashByHolder || []).filter(h => sameAmount(h.inHand, alert.amount) && Number(h.inHand) > 0 &&
    (nameWords(h.name).some(w => narrWords.has(w)) || DEPOSIT_WORDS.some(w => narrWords.has(w))));

  const total = named.length + holders.length;
  if (total === 1 && named.length === 1) {
    const ids = named[0].map(e => e.id);
    return { ...base, outcome: 'match', entryIds: ids,
      reason: ids.length === 1 ? 'Amount and payer name match one entry' : `Amount equals ${ids.length} entries from the same payer` };
  }
  if (total === 1) {
    return { ...base, outcome: 'suggest_deposit', holder: holders[0].name,
      reason: `Amount equals ${holders[0].name}'s undeposited cash` };
  }
  if (total > 1) return { ...base, outcome: 'ask', reason: 'More than one possible match' };
  if (sets.length) return { ...base, outcome: 'ask', entryIds: [...new Set(sets.flat().map(e => e.id))], reason: 'Amount matches but the payer name does not' };
  return { ...base, outcome: 'ask', reason: 'No recorded income matches this amount' };
}

export function matchKpscAlerts(alerts, pendingEntries, cashByHolder) {
  const results = (alerts || []).filter(a => a.direction === 'credit')
    .map(a => matchOne(a, pendingEntries, cashByHolder));
  // One entry can only be paid by one alert: if two alerts claim it, ask about both.
  const claims = {};
  for (const r of results) if (r.outcome === 'match') for (const id of r.entryIds) claims[id] = (claims[id] || 0) + 1;
  return results.map(r => (r.outcome === 'match' && r.entryIds.some(id => claims[id] > 1))
    ? { ...r, outcome: 'ask', reason: 'Another alert matches the same entry' } : r);
}
