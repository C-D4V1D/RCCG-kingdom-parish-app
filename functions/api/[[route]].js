import { computeAccountantCashPool, accountantLoanCashMovements } from '../../src/js/cash-pool.js';
import {
  suggestCuts as budgetSuggestCuts,
  categoryAverages as budgetCategoryAverages,
  expectedIncome as budgetExpectedIncome,
  knownBillSchedule as budgetKnownBillSchedule,
  planStatus as budgetPlanStatus,
  budgetConfig,
  safetyCushion as budgetSafetyCushion,
  isCountableExpense as budgetIsCountableExpense,
  sumExpensesByCategory as budgetSumExpensesByCategory,
  savingCategories as budgetSavingCategories,
  RCCG_DEMANDS_KEY as BUDGET_RCCG_DEMANDS_KEY,
  LEGACY_REMITTANCE_CATEGORY as BUDGET_LEGACY_REMITTANCE_CATEGORY,
} from '../../src/js/budget-engine.js';
import {
  remitWebhookHeaders,
  buildRemitActionLinks,
  remitActionExpForCutoff,
  REMIT_ACTION_PARISH,
  REMIT_ACTION_TEST_TTL_S,
} from '../_lib/remit-action-token.js';
import { deliverMonthEndEvent, monthEndConfigured, actionButtonPeople, postSundayRecord, postSundayCorrected } from '../_lib/month-end-events.js';
import { handleKingdomPostSyncLinks } from '../_lib/kingdom-post-sync-links.js';
import { dublinToday, cutoffSignalMarkerKey, decideCutoffSignal, missingSundays } from '../_lib/cutoff-date-signal.js';
import { planReceipt, checkRead } from '../_lib/receipt-record.js';
import { planSatAlign, applyPlanToList, undoFromList } from '../_lib/sat-align.js';
import { matchKpscAlerts, isBankChargeNarration } from '../_lib/kpsc-match.js';
import {
  backupDatabases, buildFullBackup, restoreTableChunk,
  timeTravelBookmark, timeTravelConfigured, timeTravelRestore, timeTravelDatabaseIds, PRODUCTION_HOST,
} from '../_lib/backup.js';

// ================================================================
// RCCG Kingdom Parish — Cloudflare Pages Functions API
// Single catch-all handler for /api/* routes
// D1 binding name: DB  (set in Cloudflare Pages → Settings → Functions → D1 bindings)
// ================================================================

// Restricted from '*' to the app's own origin — this API is only ever called
// by this site's own frontend (same-origin calls are unaffected by this
// header; browsers only consult it for *cross-origin* requests). Locking it
// down stops any other website/script from reading responses from this API
// on a visitor's behalf. Non-browser callers (the GitHub Actions cron job,
// Make.com webhooks) are untouched — CORS is a browser-only mechanism.
const APP_ORIGIN = 'https://rccg-kingdom-parish-app.pages.dev';
const CORS_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': APP_ORIGIN,
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-KPSC-Session, Authorization, X-Automation-Key, X-Clerk-Service',
  'Access-Control-Expose-Headers': 'X-Finance-Token',
};

const KPSC_POSITION_DDL = [
  `CREATE TABLE IF NOT EXISTS kpsc_holdings (
      id          TEXT PRIMARY KEY,
      kind        TEXT NOT NULL,
      label       TEXT DEFAULT '',
      amount      REAL NOT NULL DEFAULT 0,
      note        TEXT DEFAULT '',
      created_by  TEXT DEFAULT '',
      created_at  TEXT DEFAULT (datetime('now')),
      updated_by  TEXT DEFAULT '',
      updated_at  TEXT DEFAULT '',
      deleted_at  TEXT DEFAULT ''
    )`,
  `CREATE TABLE IF NOT EXISTS kpsc_bank_alerts (
      id            TEXT PRIMARY KEY,
      message_id    TEXT UNIQUE,
      alert_at      TEXT NOT NULL,
      direction     TEXT NOT NULL,
      amount        REAL NOT NULL,
      narration     TEXT DEFAULT '',
      balance_after REAL,
      created_at    TEXT DEFAULT (datetime('now'))
    )`,
  `CREATE TABLE IF NOT EXISTS kpsc_bank_balance_manual (
      id          TEXT PRIMARY KEY,
      balance     REAL NOT NULL,
      as_of       TEXT NOT NULL,
      entered_by  TEXT DEFAULT '',
      created_at  TEXT DEFAULT (datetime('now'))
    )`,
];

// ── KPSC ROLE GROUPS ────────────────────────────────────────────────
const KPSC_WRITE_ROLES    = ['acting_chairman', 'general_secretary', 'financial_secretary', 'treasurer', 'it_admin'];
const KPSC_FINANCE_ROLES  = ['acting_chairman', 'financial_secretary', 'treasurer', 'it_admin'];
const KPSC_FINANCE_DELETE_ROLES = ['acting_chairman', 'it_admin'];
// Bank-signatory oversight: only these two roles may confirm that a recorded income
// entry actually happened, or mark a holder's cash as deposited/banked. They're the
// ones who actually see bank alerts and are signatories on the account.
const KPSC_INCOME_REVIEW_ROLES = ['acting_chairman', 'treasurer'];
// Account management: it_admin can create/update/delete accounts without operational permissions.
const KPSC_ADMIN_ROLES    = ['acting_chairman', 'general_secretary', 'it_admin'];
// All roles that can log in to the portal (including read-only viewer and IT admin).
const KPSC_READ_ROLES     = ['acting_chairman', 'general_secretary', 'financial_secretary', 'treasurer', 'committee_viewer', 'it_admin'];

// KPSC_SESSION_TTL_MS: 8 hours
const KPSC_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

/**
 * Verify a KPSC session token and check that the account has one of the
 * allowed roles.  Returns the account row on success, or a Response on
 * failure (401 / 403).
 */
// A request's KPSC session is looked up at most once: the auth middleware in
// onRequest resolves it first and the per-route requireKpscRole() checks below
// reuse the result, so locking the KPSC read routes adds no extra DB reads.
const _kpscAccountByRequest = new WeakMap();

async function resolveKpscSession(DB, request) {
  const memo = _kpscAccountByRequest.get(request);
  if (memo) return memo;
  const header = request.headers.get('X-KPSC-Session') || '';
  if (!header) return err('KPSC session required', 401);
  let accountId, token;
  try {
    const parsed = JSON.parse(header);
    accountId = String(parsed.accountId || '').trim();
    token     = String(parsed.token     || '').trim();
  } catch {
    return err('Invalid X-KPSC-Session header', 401);
  }
  if (!accountId || !token) return err('KPSC session required', 401);

  const now = Date.now();
  const session = await DB.prepare(
    `SELECT account_id, expires_at FROM kpsc_sessions WHERE id=? AND account_id=?`
  ).bind(token, accountId).first();
  if (!session) return err('KPSC session not found or expired', 401);
  if (session.expires_at < now) {
    await DB.prepare(`DELETE FROM kpsc_sessions WHERE id=?`).bind(token).run();
    return err('KPSC session expired', 401);
  }

  const account = await DB.prepare(
    `SELECT id, name, role, status FROM kpsc_accounts WHERE id=? AND status='active'`
  ).bind(accountId).first();
  if (!account) return err('KPSC account not found or inactive', 401);
  _kpscAccountByRequest.set(request, account);
  return account;
}

async function requireKpscRole(DB, request, allowedRoles) {
  const account = await resolveKpscSession(DB, request);
  if (account instanceof Response) return account;
  if (!allowedRoles.includes(account.role)) {
    return err(`Role '${account.role}' is not permitted for this action`, 403);
  }
  return account;
}

const ok  = (data)       => new Response(JSON.stringify(data),        { status: 200, headers: CORS_HEADERS });
const err = (msg, s=500) => new Response(JSON.stringify({ error: msg }), { status: s,   headers: CORS_HEADERS });
const newId = (prefix='') => prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const OPENAI_REALTIME_TRANSCRIPTION_MODEL = 'gpt-4o-transcribe';

// ── FINANCE APP AUTH ─────────────────────────────────────────────────
// The Finance app signs in with role + PIN at POST /api/auth/login, which now
// returns a signed token. Every other Finance request sends it as
// "Authorization: Bearer <token>". Checking it needs no database read: the
// signature, expiry and last re-check time are all inside the token.
//
// Token = "fin1.<base64url JSON payload>.<base64url HMAC-SHA256>".
// Payload: { v, uid, role, iat, exp, rv, pv } (seconds since epoch)
//   exp — 30 days, renewed at every 12-hour re-check (so a device stays signed
//         in while it's used at least once a month)
//   rv  — when the account was last re-checked against the users table
//   pv  — short keyed fingerprint of the stored PIN hash; a PIN change, role
//         change or user delete ends the session at the next re-check (≤12 h)
//
// The signing key is generated by the app itself on first use and kept in the
// private app_secrets D1 table (never returned by any route), then cached in
// isolate memory, so there is nothing to configure. If a FINANCE_SESSION_SECRET
// env var happens to exist it takes precedence, but it is not required.
// A second, separate key in the same table (automation_read_key) gives the
// parish's box automations read-only (GET) access — see checkAutomationKey.
const FIN_SESSION_TTL_S = 30 * 24 * 60 * 60;
const FIN_RECHECK_S     = 12 * 60 * 60;
const LOGIN_MAX_FAILS   = 5;
const LOGIN_LOCK_MS     = 15 * 60 * 1000;
const APP_SECRET_SIGNING    = 'finance_session_signing_key';
const APP_SECRET_AUTOMATION = 'automation_read_key';
const APP_SECRETS_DDL = `CREATE TABLE IF NOT EXISTS app_secrets (
      name        TEXT PRIMARY KEY,
      value       TEXT NOT NULL,
      created_at  TEXT DEFAULT (datetime('now'))
    )`;
const AUTH_THROTTLE_DDL = `CREATE TABLE IF NOT EXISTS auth_throttle (
      k             TEXT PRIMARY KEY,
      fails         INTEGER NOT NULL DEFAULT 0,
      locked_until  INTEGER NOT NULL DEFAULT 0,
      updated_at    INTEGER NOT NULL DEFAULT 0
    )`;

const FIN_AUTH_MESSAGES = {
  auth_required: 'Please sign in again: the app was updated for security. Reload the page and enter your PIN.',
  reauth:        'Your sign-in has expired. Please enter your PIN again.',
};
function finAuthErr(code, status = 401, message) {
  return new Response(JSON.stringify({ error: message || FIN_AUTH_MESSAGES[code] || 'Sign-in required', code }),
    { status, headers: CORS_HEADERS });
}

function b64urlEncode(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function randomSecret(bytes = 32) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return b64urlEncode(a);
}
function timingSafeEqualStr(a, b) {
  const x = new TextEncoder().encode(String(a || ''));
  const y = new TextEncoder().encode(String(b || ''));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0 && x.length > 0;
}
const nowSec = () => Math.floor(Date.now() / 1000);

// Isolate-memory cache: after the first read, normal requests never touch D1 for keys.
let _appSecrets = null;
let _appSecretsPromise = null;

async function readAppSecretRows(DB) {
  const { results } = await DB.prepare(`SELECT name, value FROM app_secrets WHERE name IN (?, ?)`)
    .bind(APP_SECRET_SIGNING, APP_SECRET_AUTOMATION).all();
  const rows = {};
  for (const r of (results || [])) if (r && r.name && r.value) rows[r.name] = String(r.value);
  return rows;
}

async function loadAppSecrets(DB) {
  let rows;
  try {
    rows = await readAppSecretRows(DB);
  } catch (e) {
    if (!/no such table/i.test(String(e?.message || e))) throw e;
    rows = {};
  }
  if (!rows[APP_SECRET_SIGNING] || !rows[APP_SECRET_AUTOMATION]) {
    // First use: create the table and the keys. INSERT OR IGNORE then re-read, so if
    // two isolates race, both end up using whichever row actually landed.
    await DB.prepare(APP_SECRETS_DDL).run();
    for (const name of [APP_SECRET_SIGNING, APP_SECRET_AUTOMATION]) {
      if (rows[name]) continue;
      await DB.prepare(`INSERT OR IGNORE INTO app_secrets (name, value) VALUES (?, ?)`)
        .bind(name, randomSecret(32)).run();
    }
    rows = await readAppSecretRows(DB);
  }
  if (!rows[APP_SECRET_SIGNING] || !rows[APP_SECRET_AUTOMATION]) throw new Error('app_secrets could not be read back');
  return { signing: rows[APP_SECRET_SIGNING], automation: rows[APP_SECRET_AUTOMATION] };
}

async function getAppSecrets(DB) {
  if (_appSecrets) return _appSecrets;
  if (!_appSecretsPromise) {
    _appSecretsPromise = loadAppSecrets(DB)
      .then(s => { _appSecrets = s; return s; })
      .catch(e => { _appSecretsPromise = null; throw e; });
  }
  return _appSecretsPromise;
}

async function getSigningSecret(DB, env) {
  const fromEnv = String(env?.FINANCE_SESSION_SECRET || '').trim();
  if (fromEnv) return fromEnv;
  return (await getAppSecrets(DB)).signing;
}

// An unauthenticated request still makes sure the keys exist (in the background,
// once per isolate), so the automation key is created by the very first request
// after deploy — not only after someone signs in.
function primeAppSecrets(context, DB) {
  if (_appSecrets || _appSecretsPromise) return;
  const p = getAppSecrets(DB).catch(e => console.warn('[auth] app secret init deferred:', e?.message || e));
  try { context?.waitUntil?.(p); } catch { /* not in a Worker (tests) */ }
}

const _hmacKeys = new Map();
async function hmacKeyFor(secret) {
  let k = _hmacKeys.get(secret);
  if (!k) {
    k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
    if (_hmacKeys.size > 4) _hmacKeys.clear();
    _hmacKeys.set(secret, k);
  }
  return k;
}
async function hmacB64(secret, msg) {
  const sig = await crypto.subtle.sign('HMAC', await hmacKeyFor(secret), new TextEncoder().encode(msg));
  return b64urlEncode(new Uint8Array(sig));
}
async function pinFingerprint(secret, storedPin) {
  return (await hmacB64(secret, 'pv|' + String(storedPin || ''))).slice(0, 22);
}

async function signFinanceToken(secret, { uid, role, storedPin, iat, exp, rv }) {
  const now = nowSec();
  const payload = {
    v: 1, uid: String(uid), role: String(role),
    iat: iat ?? now, exp: exp ?? now + FIN_SESSION_TTL_S, rv: rv ?? now,
    pv: await pinFingerprint(secret, storedPin),
  };
  const body = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  return `fin1.${body}.${await hmacB64(secret, 'fin1.' + body)}`;
}

async function verifyFinanceTokenSignature(secret, token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts[0] !== 'fin1' || !parts[1] || !parts[2]) return null;
  try {
    const ok = await crypto.subtle.verify('HMAC', await hmacKeyFor(secret), b64urlDecode(parts[2]),
      new TextEncoder().encode('fin1.' + parts[1]));
    if (!ok) return null;
    const p = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
    if (!p || p.v !== 1 || !p.uid || !p.role || !Number.isFinite(p.exp) || !Number.isFinite(p.rv)) return null;
    return p;
  } catch {
    return null;
  }
}

// Returns { user, renewedToken? } or { response }.
async function checkFinanceToken(DB, env, token) {
  const secret = await getSigningSecret(DB, env);
  const p = await verifyFinanceTokenSignature(secret, token);
  const now = nowSec();
  if (!p || p.exp <= now) return { response: finAuthErr('reauth') };
  if (now - p.rv < FIN_RECHECK_S && p.rv <= now + 300) {
    return { user: { id: p.uid, role: p.role } };
  }
  // 12-hour re-check: one read confirming the user still exists with the same role and PIN.
  const row = await DB.prepare(`SELECT id, name, role, pin FROM users WHERE id=?`).bind(p.uid).first();
  if (!row || row.role !== p.role || (await pinFingerprint(secret, row.pin)) !== p.pv) {
    return { response: finAuthErr('reauth') };
  }
  const renewedToken = await signFinanceToken(secret, { uid: row.id, role: row.role, storedPin: row.pin, iat: p.iat });
  return { user: { id: row.id, role: row.role, name: row.name }, renewedToken };
}

async function issueFinanceToken(DB, env, row) {
  const secret = await getSigningSecret(DB, env);
  return signFinanceToken(secret, { uid: row.id, role: row.role, storedPin: row.pin });
}

async function checkAutomationKey(DB, key) {
  const { automation } = await getAppSecrets(DB);
  return timingSafeEqualStr(key, automation);
}

// ── Route groups ─────────────────────────────────────────────────────
// public  — no sign-in (logins, public pages, share links, webhooks/cron with their own secrets)
// kpsc    — KPSC portal routes: need a valid KPSC session (per-route role checks still apply)
// shared  — used by both portals: Finance token OR KPSC session
// finance — everything else, including any route added later: Finance token required
const SHARED_ROUTES = new Set(['settings', 'church-bank-ingest-log', 'bank-balance-snapshot']);
const KPSC_NATIVE_ROUTES = new Set([
  'action-items', 'ai-secretary-meetings', 'realtime-transcription-token', 'deepgram-transcription-token',
  'partnership-pledges', 'partnership-feedback', 'remit-webhook-test',
]);

function classifyApiRoute(route, param, method) {
  const GET = method === 'GET', POST = method === 'POST';
  if (route === 'auth' && ((POST && param === 'login') || (GET && param === 'options'))) return 'public';
  if (route === 'kpsc-login-options' && GET) return 'public';
  if ((route === 'kpsc-login' || route === 'kpsc-logout' || route === 'kpsc-change-pin') && POST) return 'public';
  if (route === 'kpsc-policy' && GET && (!param || param === 'summary')) return 'public';
  if ((route === 'kpsc-public-minutes' || route === 'kpsc-finance-report') && GET && param) return 'public';
  if (route === 'report-share' && ((POST && !param) || (GET && param))) return 'public';
  if ((route === 'partnership-public' || route === 'partnership-og-image' || route === 'partnership-favicon') && GET) return 'public';
  if ((route === 'partnership-pledge' || route === 'partnership-feedback') && POST) return 'public';
  if (route === 'termii-webhook' && POST) return 'public';   // HMAC-verified in handleTermiiWebhook
  if (route === 'internal') return 'public';                 // CRON_SECRET / EMAIL_INGEST_SECRET
  if (route === 'kingdom-post-sync-links') return 'public'; // dedicated Clerk service credential checked in its handler
  if (SHARED_ROUTES.has(route)) return 'shared';
  if (route.startsWith('kpsc-') || route.startsWith('voice-') || KPSC_NATIVE_ROUTES.has(route)) return 'kpsc';
  return 'finance';
}

// Coarse server-side role rules for Finance tokens (the app's finer
// per-button permissions are still applied in the browser as before).
function financeRoleDenied(user, route, param, method) {
  if (method === 'GET') return null;
  if (user.role === 'viewer') {
    // bank-portal-balance/refresh: not accounting, just asks the box to check the RCCG
    // portal again — deliberately open to every role that can see the Dashboard/Bank
    // page, viewer included (see the Real Balance feature note).
    const allowed = (route === 'change-pin') || (route === 'audit' && method === 'POST' && !param)
      || (route === 'bank-portal-balance' && param === 'refresh')
        || (route === 'push');   // a read-only person can still turn phone alerts on for themselves
    if (!allowed) return finAuthErr('forbidden', 403, 'Your role (viewer) is read-only.');
  }
  if (route === 'remit-file-now' && !REMIT_FILE_ROLES.includes(user.role)) {
    return finAuthErr('forbidden', 403, 'Only the IT administrator and the accountant can start the month-end run.');
  }
  if (route === 'users' && user.role !== 'it_admin') {
    return finAuthErr('forbidden', 403, 'Only the IT administrator can manage users.');
  }
  return null;
}

// Returns { response } to stop the request, or { group, finance?, kpsc?, automation?, renewedToken? }.
async function authorizeApiRequest(context, DB, route, param, method) {
  const { request, env } = context;
  const group = classifyApiRoute(route, param, method);
  if (group === 'public') return { group };
  if (group === 'kpsc') {
    const account = await resolveKpscSession(DB, request);
    if (account instanceof Response) return { response: account };
    return { group, kpsc: account };
  }
  const authHeader = request.headers.get('Authorization') || '';
  const bearer = (/^Bearer\s+(\S+)/i.exec(authHeader) || [])[1] || '';
  if (bearer) {
    const r = await checkFinanceToken(DB, env, bearer);
    if (r.response) return r;
    const denied = financeRoleDenied(r.user, route, param, method);
    if (denied) return { response: denied };
    return { group, finance: r.user, renewedToken: r.renewedToken };
  }
  const automationKey = (request.headers.get('X-Automation-Key') || '').trim();
  if (automationKey) {
    if (method !== 'GET') return { response: finAuthErr('forbidden', 403, 'The automation key is read-only.') };
    if (!(await checkAutomationKey(DB, automationKey))) {
      return { response: finAuthErr('automation_key_invalid', 401, 'Automation key not recognised.') };
    }
    return { group, automation: true };
  }
  if (group === 'shared' && request.headers.get('X-KPSC-Session')) {
    const account = await resolveKpscSession(DB, request);
    if (account instanceof Response) return { response: account };
    return { group, kpsc: account };
  }
  primeAppSecrets(context, DB);
  return { response: finAuthErr('auth_required') };
}

function withResponseHeader(res, name, value) {
  try {
    res.headers.set(name, value);
    return res;
  } catch {
    const copy = new Response(res.body, res);
    copy.headers.set(name, value);
    return copy;
  }
}

// ── Login throttle ───────────────────────────────────────────────────
// 5 wrong PINs per account + IP → 15-minute lock. The attempt is counted
// atomically *before* the PIN is checked (so parallel guesses can't slip past),
// and a correct PIN deletes the row. Touched only by logins and PIN changes.
// Any DB problem here fails open: it must never stop a genuine sign-in.
let _throttleTableReady = false;
function clientIp(request) {
  return request?.headers?.get('CF-Connecting-IP')
    || String(request?.headers?.get('X-Forwarded-For') || '').split(',')[0].trim()
    || 'unknown';
}
function lockedResponse(minutes) {
  const m = Math.max(1, minutes);
  return finAuthErr('locked', 429, `Too many incorrect PIN attempts. Please wait ${m} minute${m === 1 ? '' : 's'} and try again.`);
}
async function throttleAttempt(DB, key) {
  try {
    if (!_throttleTableReady) { await DB.prepare(AUTH_THROTTLE_DDL).run(); _throttleTableReady = true; }
    const now = Date.now();
    const row = await DB.prepare(`
      INSERT INTO auth_throttle (k, fails, locked_until, updated_at) VALUES (?, 1, 0, ?)
      ON CONFLICT(k) DO UPDATE SET
        fails        = CASE WHEN auth_throttle.locked_until > 0 AND auth_throttle.locked_until <= ? THEN 1 ELSE auth_throttle.fails + 1 END,
        locked_until = CASE WHEN auth_throttle.locked_until > 0 AND auth_throttle.locked_until <= ? THEN 0 ELSE auth_throttle.locked_until END,
        updated_at   = ?
      RETURNING fails, locked_until
    `).bind(key, now, now, now, now).first();
    if (!row) return { fails: 0, lockedMinutes: 0 };
    const lockedUntil = Number(row.locked_until) || 0;
    const fails = Number(row.fails) || 0;
    if (lockedUntil > now) return { fails, lockedMinutes: Math.ceil((lockedUntil - now) / 60000) };
    if (fails > LOGIN_MAX_FAILS) {
      await DB.prepare(`UPDATE auth_throttle SET locked_until=? WHERE k=?`).bind(now + LOGIN_LOCK_MS, key).run();
      return { fails, lockedMinutes: Math.ceil(LOGIN_LOCK_MS / 60000) };
    }
    return { fails, lockedMinutes: 0 };
  } catch (e) {
    console.warn('[auth] throttle check skipped:', e?.message || e);
    return { fails: 0, lockedMinutes: 0 };
  }
}
async function throttleFailed(DB, key, attempt) {
  if (!attempt || attempt.fails < LOGIN_MAX_FAILS) return;
  try {
    await DB.prepare(`UPDATE auth_throttle SET locked_until=? WHERE k=?`).bind(Date.now() + LOGIN_LOCK_MS, key).run();
  } catch (e) { console.warn('[auth] throttle lock skipped:', e?.message || e); }
}
async function throttleReset(DB, key) {
  try { await DB.prepare(`DELETE FROM auth_throttle WHERE k=?`).bind(key).run(); }
  catch (e) { console.warn('[auth] throttle reset skipped:', e?.message || e); }
}

// Test-only hooks (node --test). Not reachable from any route.
export const __authTesting = {
  setAppSecrets(s) { _appSecrets = s ? { ...s } : null; _appSecretsPromise = null; },
  resetThrottleTable() { _throttleTableReady = false; },
  signFinanceToken, verifyFinanceTokenSignature, classifyApiRoute, pinFingerprint,
  FIN_RECHECK_S, FIN_SESSION_TTL_S,
};

// ── TERMII SMS HELPERS ────────────────────────────────────────────────
/**
 * Send a single SMS via the Termii API.
 * Returns { ok: true, data } on success or { ok: false, error } on failure.
 * No-ops silently when apiKey is absent — callers need not guard separately.
 */
async function sendTermiiSms(apiKey, senderId, to, sms, channel) {
  if (!apiKey) return { ok: false, error: 'Termii API key not configured' };
  const phone = String(to || '').replace(/\D/g, '');
  if (!phone) return { ok: false, error: 'invalid phone number' };
  const ch = channel || 'generic';
  const type = isGsm7Text(sms) ? 'plain' : 'unicode';
  try {
    const resp = await fetch('https://api.ng.termii.com/api/sms/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: apiKey,
        to: phone,
        from: senderId || 'N-Alert',
        sms,
        type,
        channel: ch,
      }),
    });
    const data = await resp.json().catch(() => ({}));
    const messageId = String(data?.message_id || data?.messageId || '');
    if (!resp.ok) {
      return { ok: false, error: data?.message || `Termii HTTP ${resp.status}`, data };
    }
    if (!messageId) {
      return { ok: false, error: data?.message || 'Termii returned no message_id — message was not queued', data };
    }
    return { ok: true, data, messageId };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** Load all Termii-related settings from the DB in one query. */
async function getTermiiSettings(DB) {
  const keys = [
    'kpsc_termii_api_key', 'kpsc_termii_sender_id', 'kpsc_termii_partner_sender_id', 'kpsc_termii_channel',
    'kpsc_termii_welcome_sms', 'kpsc_termii_payment_sms',
    'kpsc_termii_newmonth_sms', 'kpsc_termii_reminder_day',
    'kpsc_termii_reminder_freq', 'kpsc_termii_reminder_mode',
    // Advanced SMS features
    'kpsc_sms_send_window_start', 'kpsc_sms_send_window_end',
    'kpsc_termii_anniversary_sms', 'kpsc_termii_milestone_sms',
    'kpsc_termii_lapsed_sms', 'kpsc_termii_premeeting_sms',
    'kpsc_termii_actionitem_sms', 'kpsc_termii_deadline_sms',
    'kpsc_sms_freq_cap', 'kpsc_sms_cooloff_days',
    // System SMS message templates (editable in Settings)
    'kpsc_sms_text_welcome', 'kpsc_sms_text_payment',
    'kpsc_sms_text_newmonth', 'kpsc_sms_text_anniversary',
    'kpsc_sms_text_milestone6', 'kpsc_sms_text_milestone12',
    'kpsc_sms_text_premeeting', 'kpsc_sms_text_deadline',
    'kpsc_sms_text_reminder',
    // Rotating template variants (A/B/C)
    'kpsc_sms_text_payment_a', 'kpsc_sms_text_payment_b', 'kpsc_sms_text_payment_c',
    'kpsc_sms_text_reminder_a', 'kpsc_sms_text_reminder_b', 'kpsc_sms_text_reminder_c',
  ];
  const placeholders = keys.map(() => '?').join(',');
  const { results } = await DB.prepare(
    `SELECT key, value FROM settings WHERE key IN (${placeholders})`
  ).bind(...keys).all();
  const map = {};
  for (const row of (results || [])) map[row.key] = row.value;
  return {
    apiKey:          String(map.kpsc_termii_api_key  || '').trim(),
    senderId:        String(map.kpsc_termii_sender_id || 'RCCG-KP').trim(),
    partnerSenderId: String(map.kpsc_termii_partner_sender_id || '').trim(),
    channel:         String(map.kpsc_termii_channel || 'generic').trim(),
    welcomeSms:      map.kpsc_termii_welcome_sms   !== '0',
    paymentSms:      map.kpsc_termii_payment_sms   !== '0',
    newMonthSms:     map.kpsc_termii_newmonth_sms  !== '0',
    reminderDay:     (() => { const raw = map.kpsc_termii_reminder_day; if (raw == null || raw === '') return 10; const v = parseInt(raw, 10); return isNaN(v) ? 10 : v; })(),
    reminderFreq:    String(map.kpsc_termii_reminder_freq || 'monthly').trim(),
    reminderMode:    String(map.kpsc_termii_reminder_mode || 'day_of_month').trim(),
    sendWindowStart: String(map.kpsc_sms_send_window_start || '08:00').trim(),
    sendWindowEnd:   String(map.kpsc_sms_send_window_end   || '18:00').trim(),
    anniversarySms:  map.kpsc_termii_anniversary_sms  !== '0',
    milestoneSms:    map.kpsc_termii_milestone_sms    !== '0',
    lapsedSms:       map.kpsc_termii_lapsed_sms       !== '0',
    premeetingSms:   map.kpsc_termii_premeeting_sms   !== '0',
    actionitemSms:   map.kpsc_termii_actionitem_sms   !== '0',
    deadlineSms:     map.kpsc_termii_deadline_sms     !== '0',
    freqCap:         parseInt(map.kpsc_sms_freq_cap    || '3',  10) || 3,
    cooloffDays:     parseInt(map.kpsc_sms_cooloff_days || '7', 10) || 7,
    // SMS message text templates (with defaults if not set)
    welcomeText:     String(map.kpsc_sms_text_welcome     || '').trim() || "Welcome to RCCG Kingdom Parish, {{name}}! We're delighted to have you as a {{partnerType}}. Your partnership is a blessing to the body of Christ. God bless you!",
    paymentText:     String(map.kpsc_sms_text_payment     || '').trim() || 'Dear {{name}}, thank you for your {{month}} partnership payment{{amtText}}. Your seed is a blessing to the Kingdom. God will reward you abundantly! 🙏 — RCCG Kingdom Parish',
    newmonthText:    String(map.kpsc_sms_text_newmonth    || '').trim() || 'Happy New Month, {{name}}! 🎉 We pray this new month brings you God\'s abundant blessings. We appreciate your faithfulness in partnering with RCCG Kingdom Parish. God bless you! — KPSC',
    anniversaryText: String(map.kpsc_sms_text_anniversary || '').trim() || '🎉 Dear {{name}}, today marks your {{ordinal}} year of faithful partnership with RCCG Kingdom Parish! We celebrate you and your unwavering seed of faith. May God bless you exceedingly, abundantly, above all you ask or think! — RCCG Kingdom Parish 🙏',
    milestone6Text:  String(map.kpsc_sms_text_milestone6  || '').trim() || '🎉 Congratulations {{name}}! You\'ve faithfully partnered with RCCG Kingdom Parish for 6 consecutive months! Your consistency is a testament to your love for God\'s Kingdom. We celebrate you! 🙏 — RCCG Kingdom Parish',
    milestone12Text: String(map.kpsc_sms_text_milestone12 || '').trim() || '🏆 Praise God! Dear {{name}}, you have completed a FULL YEAR of faithful partnership with RCCG Kingdom Parish! Your commitment has been a tremendous blessing. May God reward you a hundredfold! 🙏 — RCCG Kingdom Parish',
    premeetingText:  String(map.kpsc_sms_text_premeeting  || '').trim() || '📅 Reminder: KPSC Committee Meeting "{{meetingTitle}}" is scheduled for tomorrow ({{meetingDate}}{{meetingTime}}). {{venue}}Please come prepared. — RCCG Kingdom Parish Secretary',
    deadlineText:    String(map.kpsc_sms_text_deadline     || '').trim() || '⏰ Reminder: Your action item "{{task}}" is due in 3 days ({{dueDate}}). Please ensure timely completion. — RCCG Kingdom Parish KPSC',
    reminderText:    String(map.kpsc_sms_text_reminder    || '').trim() || 'Dear {{name}} 🙏 This is a gentle and loving reminder that your partnership pledge for {{unpaidMonths}} is still outstanding. We fully understand that life can be unpredictable, and we want you to know there is no judgment — only love. When you are able, please do honour your pledge, for it is a seed sown for God\'s work and your own blessing. "...he who sows generously will also reap generously." (2 Cor 9:6). God bless you! — RCCG Kingdom Parish Family',
    // Rotating template variants — fall back to base template if not set
    paymentTextA:    String(map.kpsc_sms_text_payment_a   || '').trim() || String(map.kpsc_sms_text_payment || '').trim() || 'Dear {{name}}, thank you for your {{month}} partnership payment{{amtText}}. Your seed is a blessing to the Kingdom. God will reward you abundantly! — RCCG Kingdom Parish',
    paymentTextB:    String(map.kpsc_sms_text_payment_b   || '').trim() || String(map.kpsc_sms_text_payment || '').trim() || "Dear {{name}}, we have received your {{month}} partnership pledge{{amtText}} and our hearts are full of thanks! Your faithfulness keeps God's work moving here at Kingdom Parish. May the Lord bless you in return - good measure, pressed down and overflowing. God bless you! - RCCG Kingdom Parish",
    paymentTextC:    String(map.kpsc_sms_text_payment_c   || '').trim() || String(map.kpsc_sms_text_payment || '').trim() || "Praise God, {{name}}! Your {{month}} partnership pledge{{amtText}} has been received with deep gratitude. Thank you for sowing faithfully into God's house. May every seed you plant return to you in blessing, health and favour. We celebrate you! God bless you! - RCCG Kingdom Parish",
    reminderTextA:   String(map.kpsc_sms_text_reminder_a  || '').trim() || String(map.kpsc_sms_text_reminder || '').trim() || 'Dear {{name}} 🙏 This is a gentle and loving reminder that your partnership pledge for {{unpaidMonths}} is still outstanding. When you are able, please do honour your pledge. God bless you! — RCCG Kingdom Parish',
    reminderTextB:   String(map.kpsc_sms_text_reminder_b  || '').trim() || String(map.kpsc_sms_text_reminder || '').trim() || "Dear {{name}}, we warmly remember you in our prayers. Your partnership pledge for {{unpaidMonths}} is still outstanding. Whenever you are able, kindly honour it - every seed you sow blesses God's work and returns to you. We are grateful for you. God bless you! - RCCG Kingdom Parish Family",
    reminderTextC:   String(map.kpsc_sms_text_reminder_c  || '').trim() || String(map.kpsc_sms_text_reminder || '').trim() || "Hello {{name}}, grace and peace to you. This is a gentle reminder that your pledge for {{unpaidMonths}} remains unpaid. There is no pressure, only love - when the Lord enables you, please sow your seed. We are praying with you. God bless you! - RCCG Kingdom Parish Family",
  };
}

/**
 * Returns true if the current UTC time is inside the configured WAT send window.
 * WAT = UTC+1; window defaults to 08:00–18:00.
 */
function isWithinSendWindow(settings) {
  const nowUtc = new Date();
  // WAT is UTC+1 — add 60 minutes
  const nowWat = new Date(nowUtc.getTime() + 60 * 60 * 1000);
  const hh = nowWat.getUTCHours();
  const mm = nowWat.getUTCMinutes();
  const nowMins = hh * 60 + mm;
  const [startH, startM] = (settings.sendWindowStart || '08:00').split(':').map(Number);
  const [endH,   endM  ] = (settings.sendWindowEnd   || '18:00').split(':').map(Number);
  const startMins = (startH || 8)  * 60 + (startM || 0);
  const endMins   = (endH   || 18) * 60 + (endM   || 0);
  return nowMins >= startMins && nowMins < endMins;
}

/**
 * Returns true if a partner is eligible for another payment-reminder SMS.
 * Checks:
 *   1. cooloffDays — no reminder sent in the last N days
 *   2. freqCap     — no more than N reminders sent in the last 7 days
 *
 * Scoped to reminder_type='reminder' on purpose. This cap exists to stop the
 * same partner being nagged repeatedly about the same debt; it is not a global
 * quiet period, and counting every SMS made unrelated traffic mute reminders.
 * The Happy New Month blast reaches every partner on the 1st, so a global count
 * put the whole register inside the cool-off for the first week of every month
 * — silently sending nothing on any reminder catch-up that landed there.
 */
async function isWithinFreqCap(DB, partnerId, freqCap, cooloffDays) {
  const now = new Date();
  const cooloffCutoff = new Date(now.getTime() - cooloffDays * 24 * 60 * 60 * 1000).toISOString();
  const weekCutoff    = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  // Check cooloff: any reminder in last N days?
  // Only successfully-sent messages count toward the cooloff/cap — skipped and
  // failed attempts are logged too, but must never block a future genuine send.
  const recent = await DB.prepare(
    `SELECT COUNT(*) AS cnt FROM kpsc_reminders WHERE partner_id=? AND sent_at >= ? AND channel='sms' AND status='sent' AND reminder_type='reminder'`
  ).bind(partnerId, cooloffCutoff).first();
  if (Number(recent?.cnt || 0) > 0) return false; // within cooloff — do not send
  // Check weekly frequency cap
  const weekly = await DB.prepare(
    `SELECT COUNT(*) AS cnt FROM kpsc_reminders WHERE partner_id=? AND sent_at >= ? AND channel='sms' AND status='sent' AND reminder_type='reminder'`
  ).bind(partnerId, weekCutoff).first();
  return Number(weekly?.cnt || 0) < freqCap;
}

// Full month names, 1-indexed via [m-1]. Shared by reminder + analytics code.
const MONTH_NAMES_FULL = ['January','February','March','April','May','June','July','August','September','October','November','December'];

/**
 * Decide whether `dayOfMonth` of (year, month) is a payment-reminder send day,
 * and report the single calendar day in the month that IS the send day.
 * Pure function — exported for unit tests.
 *
 * @param {number} year
 * @param {number} month       1-12
 * @param {number} dayOfMonth  1-31 (the day being tested)
 * @param {string} mode        'day_of_month' | 'sat_before_last_sun'
 * @param {string} freq        'monthly' | 'biweekly' | 'weekly' (only used in day_of_month mode)
 * @param {number} reminderDay configured day-of-month trigger (day_of_month mode)
 * @returns {{ isSendDay: boolean, sendDays: number[], label: string }}
 */
function reminderSendDayInfo(year, month, dayOfMonth, mode, freq, reminderDay) {
  const lastDayOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (mode === 'sat_before_last_sun') {
    let lastSunDay = 0;
    for (let d = lastDayOfMonth; d >= 1; d--) {
      if (new Date(Date.UTC(year, month - 1, d)).getUTCDay() === 0) { lastSunDay = d; break; }
    }
    const sat = lastSunDay > 1 ? lastSunDay - 1 : lastSunDay;
    return { isSendDay: dayOfMonth === sat, sendDays: [sat], label: 'Saturday before the last Sunday of the month' };
  }
  if (freq === 'biweekly') {
    const a = Math.min(reminderDay, lastDayOfMonth);
    const b = Math.min(reminderDay + 14, lastDayOfMonth);
    return { isSendDay: dayOfMonth === a || dayOfMonth === b, sendDays: [a, b], label: `Twice a month (day ${a} & ${b})` };
  }
  if (freq === 'weekly') {
    const first = Math.min(reminderDay, lastDayOfMonth);
    const days = [];
    for (let d = first; d <= lastDayOfMonth; d += 7) days.push(d);
    const diff = dayOfMonth - first;
    return { isSendDay: diff >= 0 && diff % 7 === 0, sendDays: days, label: `Weekly from day ${first}` };
  }
  // monthly (default)
  const d = Math.min(reminderDay, lastDayOfMonth);
  return { isSendDay: dayOfMonth === d, sendDays: [d], label: `Day ${d} of each month` };
}

// ── SCHEDULED-JOB DUE-NESS (catch-up aware) ────────────────────────────────
// The GitHub Actions scheduler is best-effort: GitHub drops most `*/30` ticks
// under load, so on some days the app is only polled two or three times, and
// occasionally never inside the 08:00-18:00 WAT send window. A job that fires
// only when `today === the exact send day` therefore loses that month's send
// outright whenever the ticks miss. These helpers make the jobs *due-based*
// instead: a job stays due until it has actually run, so any later tick within
// a bounded grace period recovers the missed send, and a persisted marker makes
// repeat ticks a no-op instead of a second blast.
const REMINDER_CATCHUP_GRACE_DAYS = 7;  // a reminder more than a week late is stale
const NEWMONTH_CATCHUP_GRACE_DAYS = 5;  // "Happy New Month" past the 5th reads wrong

/** Zero-padded `YYYY-MM` key naming one calendar month. */
function periodKey(year, month) {
  return `${year}-${String(month).padStart(2, '0')}`;
}

/** Zero-padded `YYYY-MM-DD` key naming one specific scheduled send day. */
function sendDayKey(year, month, day) {
  return `${periodKey(year, month)}-${String(day).padStart(2, '0')}`;
}

/**
 * Decide whether the payment-reminder job should send *now*.
 *
 * Anchors on the most recent scheduled send day that has already arrived this
 * month (works for monthly, biweekly and weekly alike), then compares it with
 * `lastSendKey` — the day key of the last completed run. Pure function.
 *
 * @param {object}  o
 * @param {number}  o.year
 * @param {number}  o.month        1-12
 * @param {number}  o.dayOfMonth   today
 * @param {string}  o.mode         'day_of_month' | 'sat_before_last_sun'
 * @param {string}  o.freq         'monthly' | 'biweekly' | 'weekly'
 * @param {number}  o.reminderDay  configured day-of-month trigger
 * @param {string}  o.lastSendKey  `YYYY-MM-DD` of the last completed run ('' if never)
 * @param {number}  o.graceDays    how many days late a catch-up may still send
 * @returns {{due:boolean, key:string, targetDay:number|null, isSendDay:boolean,
 *            sendDays:number[], label:string, catchUp:boolean, daysLate:number,
 *            alreadyRun:boolean, missed:boolean, reason:string}}
 */
function reminderDueInfo({ year, month, dayOfMonth, mode, freq, reminderDay,
                           lastSendKey = '', graceDays = REMINDER_CATCHUP_GRACE_DAYS }) {
  const info = reminderSendDayInfo(year, month, dayOfMonth, mode, freq, reminderDay);
  // Day 0 is not a real calendar day — it falls out of a `reminderDay` of 0 in
  // settings, and must never anchor a send day (it would read as "infinitely
  // overdue" and fire immediately).
  const clean = (days) => (days || []).filter(d => Number.isInteger(d) && d >= 1);
  const sendDays = clean(info.sendDays);

  // Candidate send days that have already arrived, newest first. This schedule
  // puts its send day in the last days of the month ("Saturday before the last
  // Sunday"), so most of the grace period falls in the *following* month —
  // looking only at the current month would shrink a 7-day grace to two or
  // three days and lose exactly the case this is here to catch (29 Aug missed,
  // first successful poll 2 Sep).
  const candidates = sendDays.filter(d => d <= dayOfMonth)
    .map(d => ({ y: year, m: month, d, daysLate: dayOfMonth - d }));

  const prevY = month === 1 ? year - 1 : year;
  const prevM = month === 1 ? 12 : month - 1;
  const prevLastDom = new Date(Date.UTC(prevY, prevM, 0)).getUTCDate();
  const prevDays = clean(reminderSendDayInfo(prevY, prevM, prevLastDom, mode, freq, reminderDay).sendDays);
  const prevLast = prevDays.sort((a, b) => b - a)[0];
  if (prevLast) {
    candidates.push({ y: prevY, m: prevM, d: prevLast, daysLate: dayOfMonth + (prevLastDom - prevLast) });
  }

  // The most recent send day is the only one that matters — an older one is
  // superseded, not queued up behind it.
  candidates.sort((a, b) => a.daysLate - b.daysLate);
  const target = candidates[0] || null;

  const base = {
    isSendDay: info.isSendDay, sendDays, label: info.label,
    targetDay: target ? target.d : null,
    targetYear: target ? target.y : year,
    targetMonth: target ? target.m : month,
    key: target ? sendDayKey(target.y, target.m, target.d) : '',
    catchUp: false, daysLate: 0, alreadyRun: false, missed: false,
  };

  if (!target) {
    const next = sendDays[0];
    return { ...base, due: false, reason: `Not a reminder send day (today=${dayOfMonth}; next=${next ?? '—'}; schedule: ${info.label})` };
  }
  if (lastSendKey && lastSendKey === base.key) {
    return { ...base, due: false, alreadyRun: true, reason: `Reminder for ${base.key} has already been sent` };
  }

  const daysLate = target.daysLate;
  if (daysLate > graceDays) {
    return { ...base, due: false, missed: true, daysLate, reason: `Send day ${base.key} was missed by ${daysLate} days (grace ${graceDays}) — too late to send a useful reminder` };
  }
  return {
    ...base, due: true, catchUp: daysLate > 0, daysLate,
    reason: daysLate > 0 ? `Catch-up run — send day ${base.key} was ${daysLate} day(s) ago and never ran` : '',
  };
}

/**
 * Decide whether the Happy New Month SMS should send *now*. Due from the 1st
 * until `graceDays` into the month, and only once per month (`lastPeriod` is
 * the `YYYY-MM` of the last completed send). Pure function.
 */
function newMonthDueInfo({ year, month, dayOfMonth, lastPeriod = '', graceDays = NEWMONTH_CATCHUP_GRACE_DAYS }) {
  const key = periodKey(year, month);
  if (lastPeriod && lastPeriod === key) {
    return { due: false, key, catchUp: false, daysLate: 0, alreadyRun: true, missed: false, reason: `Happy New Month SMS for ${key} has already been sent` };
  }
  if (dayOfMonth > graceDays) {
    return { due: false, key, catchUp: false, daysLate: dayOfMonth - 1, alreadyRun: false, missed: true, reason: `Day ${dayOfMonth} is past the ${graceDays}-day Happy New Month window for ${key}` };
  }
  return {
    due: true, key, catchUp: dayOfMonth > 1, daysLate: dayOfMonth - 1, alreadyRun: false, missed: false,
    reason: dayOfMonth > 1 ? `Catch-up run — the day-1 send for ${key} never happened` : '',
  };
}

// Mirrors PERMISSIONS/ACCESS_RULES.pages.{dashboard,bank} on the client (src/js/app.js) — the
// real bank balance is sensitive enough that it must not rely on the browser alone hiding the
// button. usher/admin_assistant/satellite default to attendance-only and must never see it; a
// satellite session in particular must never see Kingdom Parish's own bank balance.
const DEFAULT_ROLE_PERMISSIONS_FOR_BALANCE = {
  pastor: ['dashboard'], accountant: ['dashboard', 'bank'], admin_officer: ['dashboard'],
  signatory: ['dashboard', 'bank'], viewer: ['dashboard'],
  usher: [], admin_assistant: [], satellite: [],
};
async function canSeeRealBankBalance(DB, role) {
  if (role === 'it_admin') return true;
  if (role === 'satellite') return false; // Kingdom's balance is never a satellite parish's data
  let custom = null;
  try { custom = JSON.parse((await getSettingValue(DB, 'rolePermissions')) || 'null'); } catch { custom = null; }
  const perms = (custom && custom[role]) || DEFAULT_ROLE_PERMISSIONS_FOR_BALANCE[role] || [];
  return perms.includes('dashboard') || perms.includes('bank');
}

/**
 * Read one settings row as a trimmed string ('' when absent).
 * Best-effort: a read that blows up must not take the whole cron run with it —
 * an unreadable marker degrades to "not run yet", which is the safe direction.
 */
async function getSettingValue(DB, key) {
  try {
    const row = await DB.prepare(`SELECT value FROM settings WHERE key=?`).bind(key).first();
    return String(row?.value ?? '').trim();
  } catch { return ''; }
}

/** Upsert one settings row. Best-effort — never throws into a send loop. */
async function putSettingValue(DB, key, value) {
  try {
    await DB.prepare(`INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .bind(key, String(value ?? '')).run();
  } catch { /* marker write is best-effort */ }
}

/**
 * Claim the once-only cut-off date signal for a period. The marker row holds a state:
 *   pending:<iso>  a run is sending it right now (reclaimable after 30 minutes if that run died)
 *   sent:<iso>     the box accepted it
 *   failed:<iso>   the send was not accepted, so the next hourly run may try again
 * Returns 'claimed' | 'already' | 'error'. 'error' (the database would not take the write) means do NOT send.
 */
async function claimCutoffSignal(DB, key, nowIso) {
  try {
    const first = await DB.prepare(`INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO NOTHING`)
      .bind(key, `pending:${nowIso}`).run();
    if (first?.meta?.changes === 1) return 'claimed';
    const staleBefore = `pending:${new Date(Date.parse(nowIso) - 30 * 60 * 1000).toISOString()}`;
    const again = await DB.prepare(`UPDATE settings SET value=? WHERE key=? AND (value LIKE 'failed:%' OR (value LIKE 'pending:%' AND value<?))`)
      .bind(`pending:${nowIso}`, key, staleBefore).run();
    return again?.meta?.changes === 1 ? 'claimed' : 'already';
  } catch { return 'error'; }
}

/** Move the claimed marker to its final state. Returns false when the database refused the write. */
async function finishCutoffSignal(DB, key, state, iso) {
  try {
    const r = await DB.prepare(`UPDATE settings SET value=? WHERE key=?`).bind(`${state}:${iso}`, key).run();
    return r?.meta?.changes === 1;
  } catch { return false; }
}

/**
 * Build the list of unpaid month names for a partner, looking back up to 12
 * months and EXCLUDING any month before the partner joined the portal.
 *
 * The pre-registration filter is month-granular: a partner who joined on
 * 2026-05-15 still owes May 2026 (we compare year*12+month, not exact dates),
 * but owes nothing for Jan–Apr 2026.
 *
 * Pure function — exported for unit tests.
 *
 * @param {Set<string>} paidSet   set of `${year}-${month}` strings already paid
 * @param {object} opts
 * @param {number} opts.year        current year
 * @param {number} opts.month       current month (1-12)
 * @param {string|null} opts.startDate  partner start_date ('YYYY-MM-DD') or null
 * @returns {string[]} month names (e.g. ['May'])
 */
function computeUnpaidMonths(paidSet, { year, month, startDate }) {
  let lookbackYear = year, lookbackMonth = month - 11;
  if (lookbackMonth < 1) { lookbackMonth += 12; lookbackYear--; }

  // Partner join cutoff as a year*12+month ordinal (month-granular).
  let startOrdinal = -Infinity;
  if (startDate) {
    const m = /^(\d{4})-(\d{2})/.exec(String(startDate));
    if (m) startOrdinal = Number(m[1]) * 12 + Number(m[2]);
  }

  const out = [];
  for (let y = lookbackYear, m2 = lookbackMonth; (y < year) || (y === year && m2 <= month); ) {
    const key = `${y}-${m2}`;
    const ordinal = y * 12 + m2;
    if (!paidSet.has(key) && ordinal >= startOrdinal) {
      out.push(MONTH_NAMES_FULL[m2 - 1]);
    }
    m2++;
    if (m2 > 12) { m2 = 1; y++; }
  }
  return out;
}

// ── PARTIAL PLEDGE PAYMENTS ───────────────────────────────────────
// A partner's month can hold several installments (₦500 on the 3rd, ₦1,500 on
// the 20th). Its status is derived from money collected vs money expected, not
// from a payment row merely existing. Canonical copy of the frontend helper in
// src/js/partner-payment-utils.js — keep the two in step.
//
// Amounts are SQLite REAL, so a month settled to the kobo must not read as a
// fraction short and stay outstanding forever.
const PLEDGE_EPSILON = 0.005;

/**
 * Classify one month from its totals. Pure function — exported for unit tests.
 * @param {{collected:number, expected:number}} totals
 * @returns {{status:'paid'|'partial'|'unpaid', balance:number}}
 */
function monthPaymentStatus({ collected, expected } = {}) {
  const gotRaw = Number(collected);
  const dueRaw = Number(expected);
  const got = Math.max(0, Number.isFinite(gotRaw) ? gotRaw : 0);
  const due = Math.max(0, Number.isFinite(dueRaw) ? dueRaw : 0);
  // No pledge on record — any money at all settles the month, and there is
  // nothing to chase when nothing was promised.
  if (due <= 0) return { status: got > 0 ? 'paid' : 'unpaid', balance: 0 };
  if (got <= 0) return { status: 'unpaid', balance: due };
  if (got >= due - PLEDGE_EPSILON) return { status: 'paid', balance: 0 };
  return { status: 'partial', balance: due - got };
}

/**
 * SQL selecting (partner_id, year, month) for months a partner has FULLY settled.
 * Partially-paid months are deliberately absent, so they keep showing up in
 * reminders and never count toward a milestone streak. Callers bind nothing —
 * filter the result with an outer WHERE.
 */
const FULLY_PAID_MONTHS_SQL = `
  SELECT p.partner_id, p.year, p.month, SUM(p.amount) AS collected
  FROM kpsc_partner_payments p
  WHERE p.payment_type='monthly_pledge' AND p.paid=1 AND COALESCE(p.deleted_at,'')=''
  GROUP BY p.partner_id, p.year, p.month
  HAVING SUM(p.amount) >= COALESCE(
    NULLIF((SELECT MAX(e.expected_amount) FROM kpsc_partner_payments e
      WHERE e.partner_id=p.partner_id AND e.year=p.year AND e.month=p.month
        AND e.payment_type='monthly_pledge' AND COALESCE(e.deleted_at,'')=''), 0),
    (SELECT monthly_pledge FROM kpsc_partners WHERE id=p.partner_id),
    0
  ) - ${PLEDGE_EPSILON}
`;

// GSM-7 charset used to decide SMS segment encoding (mirrors the frontend
// smsCharInfo so per-message cost is computed identically on both sides).
const GSM7_CHARS = new Set(
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?' +
  '¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà'
);
const GSM7_EXT = new Set('{}[]~^\\|€');

/**
 * True if every character in `text` is representable in the GSM-7 default/extension
 * alphabet. Shared by smsPagesInfo (cost display) and sendTermiiSms (actual Termii
 * `type` param) so the two never disagree about whether a message needs Unicode.
 */
function isGsm7Text(text) {
  for (const ch of String(text || '')) {
    if (!GSM7_CHARS.has(ch) && !GSM7_EXT.has(ch)) return false;
  }
  return true;
}

/**
 * Number of SMS pages (segments) a message will cost, and its encoding.
 * GSM-7: 160 chars for a single page, 153 per page when concatenated.
 * Unicode (any emoji / non-GSM char): 70 single, 67 per concatenated page.
 * Pure function — exported for unit tests.
 */
function smsPagesInfo(text) {
  const s = String(text || '');
  if (!isGsm7Text(s)) {
    const len = [...s].length;
    const pageSize = len <= 70 ? 70 : 67;
    return { pages: len === 0 ? 0 : Math.ceil(len / pageSize), encoding: 'Unicode' };
  }
  let charCount = 0;
  for (const ch of s) charCount += GSM7_EXT.has(ch) ? 2 : 1;
  const pageSize = charCount <= 160 ? 160 : 153;
  return { pages: charCount === 0 ? 0 : Math.ceil(charCount / pageSize), encoding: 'GSM-7' };
}

// Emoji number labels for WhatsApp agenda lists (items beyond 10 fall back to plain numerals).
const EMOJI_NUMS = ['1️⃣','2️⃣','3️⃣','4️⃣','5️⃣','6️⃣','7️⃣','8️⃣','9️⃣','🔟'];
// Absolute naira tolerance when matching statement lines to recorded entries.
const RECONCILIATION_AMOUNT_TOLERANCE_ABSOLUTE = 0.5;

// ── VOICE FINGERPRINTING HELPERS ─────────────────────────────────────
// Cosine similarity between two numeric arrays. Returns -1 on any error.
function cosineSim(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na  += a[i] * a[i];
    nb  += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? -1 : dot / denom;
}

// Convert a JS number array to an ArrayBuffer (Float32 little-endian) for D1 BLOB storage.
function embeddingToBlob(arr)  { return new Float32Array(arr).buffer; }

// Convert a D1 BLOB column back to a JS number array.
// D1 (in Cloudflare Pages Functions) returns BLOB columns as a plain JS Array
// of byte values (0-255) — not ArrayBuffer or Uint8Array. Handle every form
// defensively so this keeps working if the runtime ever changes:
//   - ArrayBuffer            → use directly
//   - Uint8Array (any view)  → slice the underlying buffer
//   - Array<number>          → wrap into a Uint8Array and use its buffer
//   - base64 string          → decode to bytes
function blobToEmbedding(blob) {
  if (!blob) return [];
  let buffer;
  if (blob instanceof ArrayBuffer) {
    buffer = blob;
  } else if (ArrayBuffer.isView(blob)) {
    buffer = blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength);
  } else if (Array.isArray(blob)) {
    buffer = new Uint8Array(blob).buffer;
  } else if (typeof blob === 'string') {
    const binary = atob(blob);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    buffer = bytes.buffer;
  } else {
    return [];
  }
  return Array.from(new Float32Array(buffer));
}

function isValidPin(pin) {
  return /^\d{4,6}$/.test(String(pin || ''));
}

function isHashedPin(storedPin) {
  return String(storedPin || '').startsWith('sha256$');
}

async function hashPin(pin) {
  const data = new TextEncoder().encode(String(pin));
  const digest = await crypto.subtle.digest('SHA-256', data);
  const hex = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
  return `sha256$${hex}`;
}

async function verifyPin(storedPin, inputPin) {
  const stored = String(storedPin || '');
  const input = String(inputPin || '');
  if (!stored) return false;
  if (!isHashedPin(stored)) return stored === input;
  const inputHash = await hashPin(input);
  return stored === inputHash;
}

function publicUser(userRow) {
  return {
    id: userRow.id,
    name: userRow.name,
    role: userRow.role,
    email: userRow.email || '',
    parishCode: userRow.parish_code || '',
  };
}

/** Safely parse a JSON string and return the result, or `fallback` on error. */
function safeJsonParse(str, fallback) {
  if (!str) return fallback;
  try { return JSON.parse(str); } catch { return fallback; }
}

const SCHEMA_CACHE = new Map();
const ALLOWED_TABLES = new Set(['income', 'expenses']);
async function tableHasColumns(DB, table, cols) {
  if (!ALLOWED_TABLES.has(table)) throw new Error(`Unsupported schema check table: ${table}`);
  let existing = SCHEMA_CACHE.get(table);
  if (!existing) {
    const { results } = await DB.prepare(`PRAGMA table_info(${table})`).all();
    existing = new Set((results || []).map(r => r.name));
    SCHEMA_CACHE.set(table, existing);
  }
  return cols.every(c => existing.has(c));
}

// A Sunday's collection is often counted/entered in more than one sitting (e.g. Holy
// Communion Offering counted and recorded separately from the main offering). These
// additive income-type + cash-breakdown columns are what get folded together when a
// second "Sunday Collections" submission comes in for a date that's already recorded —
// see mergeIntoIncome() / mergeDuplicateSundayCollections() below.
const INCOME_CAMEL_TO_SNAKE = {
  membersTithe:           'members_tithe',
  ministersTithe:         'ministers_tithe',
  thanksgiving:           'thanksgiving',
  sundaySchool:            'sunday_school',
  slo:                     'slo',
  crm:                     'crm',
  workersOffering:         'workers_offering',
  firstFruit:              'first_fruit',
  childrenOffering:        'children_offering',
  weekendOffering:         'weekend_offering',
  holyCommunionOffering:   'holy_communion_offering',
  bankTransferAmount:      'bank_transfer_amount',
  directPettyCash:         'direct_petty_cash',
};
const INCOME_TYPE_LABELS = {
  members_tithe:           "Members' Tithe",
  ministers_tithe:         "Ministers' Tithe",
  thanksgiving:            'Thanksgiving (TG)',
  sunday_school:           'Sunday School',
  slo:                     'Sunday Love Offering',
  crm:                     'CRM (Weekly Activities)',
  workers_offering:        "Gospel Fund (Workers' Offering)",
  first_fruit:             'First Fruit',
  children_offering:       "Teen/Children's Offering",
  weekend_offering:        'Weekend Offering',
  holy_communion_offering: 'Holy Communion Offering',
};
const INCOME_NUMERIC_SNAKE_COLS = Object.values(INCOME_CAMEL_TO_SNAKE);
const num = (v) => Number(v) || 0;
function isSundayCollectionSource(source) { return !source || source === 'sunday_collection'; }

// ── ADMIN-DEFINED (CUSTOM) COLLECTION TYPES ─────────────────────────────────
// New Sunday-collection types keep appearing (Weekend Offering and Holy Communion
// Offering were both added long after the first release, each needing a schema
// change and a code deploy). IT Admin can now define them in Admin → Collection
// Types instead. The definitions live in the `customIncomeTypes` setting; the
// per-record amounts live in the income.custom_collections JSON column keyed by
// the type's generated `custom_*` key — so a new type never needs an ALTER TABLE.
//
// On the wire the amounts are flattened onto the income record as ordinary
// top-level fields (income.custom_harvest_offering = 1500), exactly like the
// built-in camelCase fields, so every existing client/report path that reads
// `record[typeKey]` works with custom types untouched.
const CUSTOM_INCOME_KEY_RE = /^custom_[a-z0-9_]{1,60}$/;
const CUSTOM_INCOME_LABEL_MAX = 60;

/**
 * Custom labels are typed by an IT Admin but end up inside generated HTML on the
 * client (summaries, printable reports, shared statements). Stripping the markup
 * characters here — the same rule the client applies — keeps the stored label safe
 * as HTML text and inside double-quoted attributes on every render path.
 */
function sanitizeCustomIncomeLabel(raw) {
  return String(raw || '')
    .replace(/[<>"`\u0000-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, CUSTOM_INCOME_LABEL_MAX);
}

/** Parse the stored income.custom_collections JSON into a clean {key: amount} map. */
function parseCustomCollections(raw) {
  const parsed = safeJsonParse(raw, null);
  const out = {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
  for (const [k, v] of Object.entries(parsed)) {
    if (!CUSTOM_INCOME_KEY_RE.test(k)) continue;
    const n = num(v);
    if (n) out[k] = n;
  }
  return out;
}

/**
 * Pull custom-type amounts out of an incoming payload. Accepts either a nested
 * `customCollections` object or the flattened `custom_*` top-level fields the
 * client (and a backup export) sends — never both, so nothing is double-counted.
 */
function extractCustomCollections(data) {
  if (!data || typeof data !== 'object') return {};
  const nested = data.customCollections;
  const src = (nested && typeof nested === 'object' && !Array.isArray(nested)) ? nested : data;
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    if (!CUSTOM_INCOME_KEY_RE.test(k)) continue;
    const n = num(v);
    if (n) out[k] = n;
  }
  return out;
}

function sumCustomCollections(map) {
  return Object.values(map || {}).reduce((s, v) => s + num(v), 0);
}

function addCustomCollections(...maps) {
  const out = {};
  for (const m of maps) {
    for (const [k, v] of Object.entries(m || {})) {
      const n = num(out[k]) + num(v);
      if (n) out[k] = Math.round(n * 100) / 100;
      else delete out[k];
    }
  }
  return out;
}

/**
 * Persist a record's custom-type amounts, adding the column on demand if it is
 * missing. handleInit creates it, but ONLY /api/init runs migrations and only a
 * fresh sign-in calls that route — a browser session restored from localStorage
 * never did. A parish that stays signed in on the PWA could therefore start
 * recording custom collection types against a database that has no column to put
 * them in, and the amount would vanish from the per-type breakdown while still
 * being counted in total_collection. Healing the schema here makes the write
 * correct no matter which route reached the database first.
 *
 * Returns true when the amounts are safely stored.
 */
async function saveCustomCollections(DB, id, map) {
  const json = JSON.stringify(map || {});
  const write = () => DB.prepare(`UPDATE income SET custom_collections=? WHERE id=?`).bind(json, id).run();
  try {
    await write();
    return true;
  } catch {
    try {
      await DB.prepare(`ALTER TABLE income ADD COLUMN custom_collections TEXT DEFAULT ''`).run();
      SCHEMA_CACHE.delete('income');
    } catch { /* column already exists — the first failure was something else */ }
    try {
      await write();
      return true;
    } catch (e) {
      console.error(`[income] could not store custom collection types on ${id}:`, e.message);
      return false;
    }
  }
}

/**
 * Validate/normalize the admin-defined collection-type list before it is stored.
 * Guards the whole app against a malformed key ever reaching the income records:
 * anything without a well-formed `custom_*` key and a label is dropped, the
 * National share is clamped to 0–100%, and Local is always derived from it.
 */
function normalizeCustomIncomeTypeDefs(raw) {
  const list = Array.isArray(raw) ? raw : safeJsonParse(raw, []);
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  list.forEach((t, i) => {
    if (!t || typeof t !== 'object') return;
    const key = String(t.key || '').trim();
    const label = sanitizeCustomIncomeLabel(t.label);
    if (!CUSTOM_INCOME_KEY_RE.test(key) || seen.has(key) || !label) return;
    let natl = Number(t.natl);
    if (!isFinite(natl) || natl < 0) natl = 0;
    if (natl > 1) natl = 1;
    natl = Math.round(natl * 10000) / 10000;
    seen.add(key);
    out.push({
      key,
      label,
      natl,
      local: Math.round((1 - natl) * 10000) / 10000,
      active: t.active !== false,
      order: Number.isFinite(Number(t.order)) ? Number(t.order) : i,
      createdAt: String(t.createdAt || ''),
      createdBy: String(t.createdBy || ''),
    });
  });
  out.sort((a, b) => a.order - b.order);
  return out.map((t, i) => ({ ...t, order: i }));
}

/** The eleven built-in collection-type columns (excludes the cash-split columns). */
const INCOME_TYPE_SNAKE_COLS = Object.keys(INCOME_TYPE_LABELS);

/**
 * Recover what an admin-defined type contributed to a record from the merge audit
 * note this API writes itself — the fallback used when the amount was accepted into
 * total_collection but could not be stored (see saveCustomCollections).
 *
 * Only the `— Label: 1,234` / `, Label: 1,234` segments of a `[+₦… merged in by …]`
 * line are read, and only labels matching a currently-defined custom type, so
 * free-text notes an accountant typed can never be mistaken for an amount.
 */
function customAmountsFromMergeNotes(notes, labelsByKey) {
  const text = String(notes || '');
  const found = {};
  if (!text.includes('merged in by')) return found;
  for (const [key, label] of Object.entries(labelsByKey)) {
    const escaped = String(label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`[\u2014,]\\s*${escaped}:\\s*([\\d,]+(?:\\.\\d+)?)`, 'g');
    let m, sum = 0;
    while ((m = re.exec(text)) !== null) sum += Number(String(m[1]).replace(/,/g, '')) || 0;
    if (sum) found[key] = Math.round(sum * 100) / 100;
  }
  return found;
}

/**
 * Repair records whose custom-type amounts were counted into total_collection but
 * never stored, because income.custom_collections did not exist on this database at
 * the time (see saveCustomCollections for how that happens). The parish total was
 * always right; what was missing is the per-type breakdown — and with it the HQ
 * remittance share those amounts attract.
 *
 * Deliberately conservative: a record is only touched when the arithmetic proves an
 * amount is unaccounted for AND the merge note explains the gap to the kobo. Anything
 * that does not reconcile exactly is left alone for a human — the Collection Types
 * admin tab lists those. Safe to re-run: a repaired record has no gap left to find.
 */
async function backfillCustomCollectionsFromNotes(DB) {
  const labels = await getCustomIncomeTypeLabels(DB);
  if (!Object.keys(labels).length) return;

  let rows;
  try {
    ({ results: rows } = await DB.prepare(
      `SELECT * FROM income WHERE COALESCE(notes,'') LIKE '%merged in by%'`
    ).all());
  } catch { return; }
  if (!rows || !rows.length) return;

  for (const row of rows) {
    const stored    = parseCustomCollections(row.custom_collections);
    const typeTotal = INCOME_TYPE_SNAKE_COLS.reduce((sum, col) => sum + num(row[col]), 0);
    const shortfall = Math.round((num(row.total_collection) - typeTotal - sumCustomCollections(stored)) * 100) / 100;
    if (shortfall <= 0.005) continue;

    const recovered      = customAmountsFromMergeNotes(row.notes, labels);
    const recoveredTotal = sumCustomCollections(recovered);
    if (!recoveredTotal || Math.abs(recoveredTotal - shortfall) > 0.01) continue;

    if (!(await saveCustomCollections(DB, row.id, addCustomCollections(stored, recovered)))) continue;

    const summary = Object.entries(recovered)
      .map(([key, amt]) => `${labels[key]}: ₦${num(amt).toLocaleString('en-NG')}`).join(', ');
    try {
      await createAuditEntry(DB, {
        type: 'income_custom_type_restored',
        detail: `Restored unattributed collection amounts on ${row.date} (${row.id}) from its merge record — ${summary}. The recorded total was already correct; the per-type breakdown and its HQ remittance share had been missing.`,
        by: 'System',
      });
    } catch { /* audit trail is best-effort */ }
  }
}

/** {key: label} for the admin-defined types, used for human-readable merge notes. */
async function getCustomIncomeTypeLabels(DB) {
  try {
    const row = await DB.prepare(`SELECT value FROM settings WHERE key='customIncomeTypes'`).first();
    const list = safeJsonParse(row?.value, null);
    const out = {};
    if (Array.isArray(list)) {
      for (const t of list) {
        if (t && CUSTOM_INCOME_KEY_RE.test(String(t.key || ''))) out[t.key] = String(t.label || t.key);
      }
    }
    return out;
  } catch { return {}; }
}

/** Fold a new Sunday-collection submission (camelCase `data`) into an existing DB row. */
async function mergeIntoIncome(DB, existing, data) {
  const merged = {};
  for (const [camel, snake] of Object.entries(INCOME_CAMEL_TO_SNAKE)) {
    merged[snake] = num(existing[snake]) + num(data[camel]);
  }
  const addedCustom  = extractCustomCollections(data);
  const mergedCustom = addCustomCollections(parseCustomCollections(existing.custom_collections), addedCustom);
  merged.total_collection = Math.round((
    merged.members_tithe + merged.ministers_tithe + merged.thanksgiving + merged.sunday_school +
    merged.slo + merged.crm + merged.workers_offering + merged.first_fruit + merged.children_offering +
    merged.weekend_offering + merged.holy_communion_offering + sumCustomCollections(mergedCustom)
  ) * 100) / 100;

  let bankTransferDetails = existing.bank_transfer_details || '';
  if (data.bankTransferDetails) {
    const prev = safeJsonParse(existing.bank_transfer_details, []);
    const next = safeJsonParse(data.bankTransferDetails, []);
    bankTransferDetails = JSON.stringify([...(Array.isArray(prev) ? prev : []), ...(Array.isArray(next) ? next : [])]);
  }

  const customLabels = await getCustomIncomeTypeLabels(DB);
  const addedTypeTotal = Object.keys(INCOME_TYPE_LABELS).reduce((s, snake) => {
    const camel = Object.keys(INCOME_CAMEL_TO_SNAKE).find(c => INCOME_CAMEL_TO_SNAKE[c] === snake);
    return s + num(data[camel]);
  }, 0) + sumCustomCollections(addedCustom);
  const addedTotal = Math.round((num(data.totalCollection) || addedTypeTotal) * 100) / 100;
  const addedTypes = [
    ...Object.entries(INCOME_CAMEL_TO_SNAKE)
      .filter(([camel, snake]) => INCOME_TYPE_LABELS[snake] && num(data[camel]) > 0)
      .map(([camel, snake]) => `${INCOME_TYPE_LABELS[snake]}: ${num(data[camel]).toLocaleString('en-NG')}`),
    ...Object.entries(addedCustom)
      .map(([key, amt]) => `${customLabels[key] || key}: ${num(amt).toLocaleString('en-NG')}`),
  ].join(', ');
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const auditLine = `[+₦${addedTotal.toLocaleString('en-NG')} merged in by ${data.recordedBy || 'unknown'} at ${stamp}${addedTypes ? ` — ${addedTypes}` : ''}${data.usher ? ` (counted with ${data.usher})` : ''}]`;
  const mergedNotes = [existing.notes, auditLine, data.notes].filter(Boolean).join('\n');

  await DB.prepare(`
    UPDATE income SET
      members_tithe=?, ministers_tithe=?, thanksgiving=?, sunday_school=?,
      slo=?, crm=?, workers_offering=?, first_fruit=?, children_offering=?,
      weekend_offering=?, holy_communion_offering=?, total_collection=?,
      bank_transfer_amount=?, direct_petty_cash=?, bank_transfer_details=?, notes=?
    WHERE id=?
  `).bind(
    merged.members_tithe, merged.ministers_tithe, merged.thanksgiving, merged.sunday_school,
    merged.slo, merged.crm, merged.workers_offering, merged.first_fruit, merged.children_offering,
    merged.weekend_offering, merged.holy_communion_offering, merged.total_collection,
    merged.bank_transfer_amount, merged.direct_petty_cash, bankTransferDetails, mergedNotes,
    existing.id,
  ).run();
  await saveCustomCollections(DB, existing.id, mergedCustom);

  return ok({
    ...mergedCustom,
    id:                    existing.id,
    date:                  existing.date,
    membersTithe:          merged.members_tithe,
    ministersTithe:        merged.ministers_tithe,
    thanksgiving:          merged.thanksgiving,
    sundaySchool:          merged.sunday_school,
    slo:                   merged.slo,
    crm:                   merged.crm,
    workersOffering:       merged.workers_offering,
    firstFruit:            merged.first_fruit,
    childrenOffering:      merged.children_offering,
    weekendOffering:       merged.weekend_offering,
    holyCommunionOffering: merged.holy_communion_offering,
    totalCollection:       merged.total_collection,
    bankTransferAmount:    merged.bank_transfer_amount,
    bankTransferDetails,
    directPettyCash:       merged.direct_petty_cash,
    source:                existing.source || 'sunday_collection',
    usher:                 existing.usher,
    recordedBy:            existing.recorded_by,
    notes:                 mergedNotes,
    merged:                true,
    addedAmount:           addedTotal,
    previousTotal:         num(existing.total_collection),
  });
}

/**
 * One-time (but safe to re-run) cleanup: fold historical duplicate Sunday Collection
 * rows — created before auto-merge existed, when a Sunday's collection was recorded
 * across more than one submission — into a single surviving row per date, re-pointing
 * any linked deposits/expenses so per-record tracking for that Sunday is complete.
 */
async function mergeDuplicateSundayCollections(DB) {
  const hasSplitCols = await tableHasColumns(DB, 'income', ['bank_transfer_amount', 'direct_petty_cash', 'source']);
  if (!hasSplitCols) return;

  const { results: dupDates } = await DB.prepare(`
    SELECT date FROM income
    WHERE source='sunday_collection' OR source IS NULL OR source=''
    GROUP BY date HAVING COUNT(*) > 1
  `).all();
  if (!dupDates || !dupDates.length) return;

  const customLabels = await getCustomIncomeTypeLabels(DB);

  for (const { date } of dupDates) {
    const { results: rows } = await DB.prepare(
      `SELECT * FROM income WHERE date=? AND (source='sunday_collection' OR source IS NULL OR source='') ORDER BY created_at ASC, id ASC`
    ).bind(date).all();
    if (!rows || rows.length < 2) continue;

    const [survivor, ...dupes] = rows;
    const merged = {};
    for (const snake of INCOME_NUMERIC_SNAKE_COLS) {
      merged[snake] = dupes.reduce((sum, r) => sum + num(r[snake]), num(survivor[snake]));
    }
    const mergedCustom = addCustomCollections(
      parseCustomCollections(survivor.custom_collections),
      ...dupes.map(d => parseCustomCollections(d.custom_collections)),
    );
    merged.total_collection = Math.round((
      merged.members_tithe + merged.ministers_tithe + merged.thanksgiving + merged.sunday_school +
      merged.slo + merged.crm + merged.workers_offering + merged.first_fruit + merged.children_offering +
      merged.weekend_offering + merged.holy_communion_offering + sumCustomCollections(mergedCustom)
    ) * 100) / 100;

    let bankTransferDetails = safeJsonParse(survivor.bank_transfer_details, []);
    if (!Array.isArray(bankTransferDetails)) bankTransferDetails = [];
    for (const d of dupes) {
      const details = safeJsonParse(d.bank_transfer_details, []);
      if (Array.isArray(details)) bankTransferDetails.push(...details);
    }

    const dupSummaries = dupes.map(d => {
      const parts = [
        ...Object.keys(INCOME_TYPE_LABELS)
          .filter(snake => num(d[snake]) > 0)
          .map(snake => `${INCOME_TYPE_LABELS[snake]}: ₦${num(d[snake]).toLocaleString('en-NG')}`),
        ...Object.entries(parseCustomCollections(d.custom_collections))
          .map(([key, amt]) => `${customLabels[key] || key}: ₦${num(amt).toLocaleString('en-NG')}`),
      ].join(', ');
      return `[Auto-merged ₦${num(d.total_collection).toLocaleString('en-NG')} from duplicate entry recorded by ${d.recorded_by || 'unknown'} at ${d.created_at}${parts ? ` — ${parts}` : ''}]`;
    });
    const mergedNotes = [survivor.notes, ...dupSummaries].filter(Boolean).join('\n');

    await DB.prepare(`
      UPDATE income SET
        members_tithe=?, ministers_tithe=?, thanksgiving=?, sunday_school=?,
        slo=?, crm=?, workers_offering=?, first_fruit=?, children_offering=?,
        weekend_offering=?, holy_communion_offering=?, total_collection=?,
        bank_transfer_amount=?, direct_petty_cash=?, bank_transfer_details=?, notes=?
      WHERE id=?
    `).bind(
      merged.members_tithe, merged.ministers_tithe, merged.thanksgiving, merged.sunday_school,
      merged.slo, merged.crm, merged.workers_offering, merged.first_fruit, merged.children_offering,
      merged.weekend_offering, merged.holy_communion_offering, merged.total_collection,
      merged.bank_transfer_amount, merged.direct_petty_cash, JSON.stringify(bankTransferDetails), mergedNotes,
      survivor.id,
    ).run();
    await saveCustomCollections(DB, survivor.id, mergedCustom);

    // Re-point deposits and expenses linked to the duplicate rows onto the survivor so
    // per-record deposit/expense tracking for this Sunday stays complete, then drop the
    // now-empty duplicate rows.
    const dupIds = dupes.map(d => d.id);
    const placeholders = dupIds.map(() => '?').join(',');
    await DB.prepare(`UPDATE cash_transactions SET income_ref=? WHERE income_ref IN (${placeholders})`).bind(survivor.id, ...dupIds).run();
    try {
      await DB.prepare(`UPDATE expenses SET income_ref=? WHERE income_ref IN (${placeholders})`).bind(survivor.id, ...dupIds).run();
    } catch { /* income_ref column may not exist on very old schemas */ }
    await DB.prepare(`DELETE FROM income WHERE id IN (${placeholders})`).bind(...dupIds).run();
  }
}

// ── ATTENDANCE ───────────────────────────────────────────────────
// One row per Mon–Sun week, keyed by its Sunday (week_end). The week's services live in a
// JSON `data` column ({ services:[{ key, date, men, women, children, preacher, newConverts,
// firstTimers, noService, reason }] }) so a new service type never needs an ALTER TABLE.
// Totals are always derived, never stored. Lifecycle: draft → submitted → locked (locked
// when that Sunday's collection is saved; only an IT Admin can unlock).
const ATTENDANCE_SERVICE_KEYS = ['digging_deep', 'faith_clinic', 'sunday_service', 'sunday_school', 'house_fellowship', 'outreach', 'other'];
// Tuesday Digging Deep, Thursday Faith Clinic and Sunday Service must be recorded (or
// marked "no service held" with a reason) before a week can be submitted.
const ATTENDANCE_REQUIRED = [
  { key: 'digging_deep',   label: 'Digging Deep' },
  { key: 'faith_clinic',   label: 'Faith Clinic' },
  { key: 'sunday_service', label: 'Sunday Service' },
];
const ATTENDANCE_MAX_COUNT = 100000;

function isYmd(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); }
function ymdAddDays(ymd, days) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
/** The Sunday that ends the Mon–Sun week containing `ymd`. */
function attendanceWeekEnd(ymd) {
  const dow = new Date(`${ymd}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return ymdAddDays(ymd, dow === 0 ? 0 : 7 - dow);
}
function isSundayYmd(ymd) { return isYmd(ymd) && new Date(`${ymd}T00:00:00Z`).getUTCDay() === 0; }
function todayWat() { return new Date(Date.now() + 3600_000).toISOString().slice(0, 10); }

function attendanceCount(v) {
  const n = Math.floor(Number(v) || 0);
  return Math.min(ATTENDANCE_MAX_COUNT, Math.max(0, n));
}
function attendanceText(v, max = 80) { return String(v ?? '').trim().slice(0, max); }

/** Clean a client-supplied week payload: known keys only, counts clamped, dates inside the week. */
function sanitizeAttendanceData(raw, weekEnd) {
  const weekStart = ymdAddDays(weekEnd, -6);
  const list = Array.isArray(raw?.services) ? raw.services.slice(0, 20) : [];
  const services = [];
  for (const s of list) {
    const key = ATTENDANCE_SERVICE_KEYS.includes(s?.key) ? s.key : null;
    if (!key) continue;
    const date = isYmd(s.date) && s.date >= weekStart && s.date <= weekEnd ? s.date : '';
    services.push({
      key,
      label: key === 'other' ? attendanceText(s.label, 40) : '',
      date,
      men: attendanceCount(s.men),
      women: attendanceCount(s.women),
      children: attendanceCount(s.children),
      preacher: attendanceText(s.preacher),
      newConverts: attendanceCount(s.newConverts),
      firstTimers: attendanceCount(s.firstTimers),
      noService: !!s.noService,
      reason: attendanceText(s.reason, 120),
    });
  }
  return { services };
}

function attendanceServiceTotal(s) {
  return attendanceCount(s?.men) + attendanceCount(s?.women) + attendanceCount(s?.children);
}

/** Labels of the required services not yet filled in (or marked not held with a reason). */
function attendanceMissingRequired(data) {
  const services = Array.isArray(data?.services) ? data.services : [];
  return ATTENDANCE_REQUIRED.filter(req => {
    const s = services.find(x => x.key === req.key);
    if (!s) return true;
    if (s.noService) return !String(s.reason || '').trim();
    return attendanceServiceTotal(s) <= 0;
  }).map(r => r.label);
}

function parseAttendanceJson(text) {
  try { const v = JSON.parse(text || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}

function publicAttendanceWeek(row) {
  return {
    id: row.id,
    weekEnd: row.week_end,
    weekStart: row.week_start,
    status: row.status || 'draft',
    data: parseAttendanceJson(row.data),
    updatedBy: row.updated_by || '',
    updatedAt: row.updated_at || '',
    submittedBy: row.submitted_by || '',
    submittedAt: row.submitted_at || '',
    lockedAt: row.locked_at || '',
    lockedBy: row.locked_by || '',
    incomeRef: row.income_ref || '',
  };
}

async function getAttendanceRow(DB, weekEnd) {
  return DB.prepare(`SELECT * FROM attendance_weeks WHERE week_end=?`).bind(weekEnd).first();
}

async function getAttendanceWeeks(DB, from, to) {
  let rows;
  if (isYmd(from) && isYmd(to)) {
    ({ results: rows } = await DB.prepare(
      `SELECT * FROM attendance_weeks WHERE week_end>=? AND week_end<=? ORDER BY week_end`
    ).bind(from, to).all());
  } else {
    ({ results: rows } = await DB.prepare(`SELECT * FROM attendance_weeks ORDER BY week_end DESC LIMIT 60`).all());
  }
  return ok((rows || []).map(publicAttendanceWeek));
}

function attendanceWeekGuard(weekEnd) {
  if (!isSundayYmd(weekEnd)) return err('Week must be identified by its Sunday date (YYYY-MM-DD)', 400);
  if (ymdAddDays(weekEnd, -6) > todayWat()) return err('This week has not started yet', 400);
  return null;
}

async function saveAttendanceDraft(DB, weekEnd, body) {
  const bad = attendanceWeekGuard(weekEnd);
  if (bad) return bad;
  const existing = await getAttendanceRow(DB, weekEnd);
  if (existing?.status === 'locked') {
    return err('This week is locked because its Sunday collection has been saved. Ask the IT Administrator to unlock it.', 409);
  }
  const data = JSON.stringify(sanitizeAttendanceData(body?.data, weekEnd));
  const by = attendanceText(body?.by, 80);
  const now = new Date().toISOString();
  if (existing) {
    // Any change to a submitted week sends it back to draft so it must be re-submitted
    // (and re-stamped) before the Sunday collection can rely on it.
    await DB.prepare(
      `UPDATE attendance_weeks SET data=?, status='draft', updated_by=?, updated_at=?, submitted_by='', submitted_at='' WHERE week_end=?`
    ).bind(data, by, now, weekEnd).run();
    // The last week and the Monthly report are submitted together, so reopening one
    // reopens the other. Only checked on the submitted → draft step, not every autosave.
    if (existing.status === 'submitted') {
      const last = attendanceLastWeekPeriod(await readRemCutoffSettings(DB), weekEnd);
      if (last) {
        await DB.prepare(`UPDATE attendance_further SET further_submitted_by='', further_submitted_at='' WHERE period_end=?`)
          .bind(last.periodEnd).run();
      }
    }
  } else {
    await DB.prepare(
      `INSERT INTO attendance_weeks (id,week_end,week_start,status,data,updated_by,updated_at) VALUES (?,?,?,?,?,?,?)`
    ).bind(newId('ATT-'), weekEnd, ymdAddDays(weekEnd, -6), 'draft', data, by, now).run();
  }
  return ok(publicAttendanceWeek(await getAttendanceRow(DB, weekEnd)));
}

/**
 * The last week of a remittance period is the Mon–Sun week whose Sunday is the last one
 * on/before the period's cut-off date (the cut-off is normally that Sunday itself). It is
 * submitted together with the period's Monthly report. Returns the period plus the week's
 * number in it ({ periodStart, periodEnd, weekNo }), or null for any other week.
 */
function attendanceLastWeekPeriod(settings, weekEnd) {
  for (let off = 0; off < 7; off++) {
    const period = remCutoffPeriodForDate(settings, ymdAddDays(weekEnd, off));
    if (!period) continue;
    const firstSunday = attendanceWeekEnd(period.periodStart);
    const weekNo = Math.round((Date.parse(`${weekEnd}T00:00:00Z`) - Date.parse(`${firstSunday}T00:00:00Z`)) / (7 * 86400000)) + 1;
    return { ...period, weekNo };
  }
  return null;
}

/** The Sunday on/before `ymd` — the last week of a period that ends on `ymd`. */
function attendanceSundayOnOrBefore(ymd) {
  return ymdAddDays(ymd, -new Date(`${ymd}T00:00:00Z`).getUTCDay());
}

function attendanceConflict(error, code, extra = {}) {
  return new Response(JSON.stringify({ error, code, ...extra }), { status: 409, headers: CORS_HEADERS });
}

function auditStatement(DB, type, detail, by) {
  return DB.prepare(`INSERT INTO audit_log (id,type,detail,by_user,ts) VALUES (?,?,?,?,?)`)
    .bind(newId('A'), type, detail, by || 'System', new Date().toISOString());
}

/**
 * The Sunday collection already saved for this week, if the attendance gate covers it
 * (collections dated on/after `attendanceGateFrom`). A week re-submitted after an IT
 * Admin unlock locks straight away against it — locking otherwise only happens when the
 * collection is saved, which has already happened.
 * Returns { collection, error }: a failed lookup is logged and reported (error: true) so
 * the submit still succeeds but the missed re-lock is visible in the response.
 */
async function attendanceWeekCollection(DB, weekEnd) {
  try {
    const gateFrom = (await getSettingValue(DB, 'attendanceGateFrom')).replace(/^"|"$/g, '');
    if (!isYmd(gateFrom) || weekEnd < gateFrom) return { collection: null, error: false };
    const from = ymdAddDays(weekEnd, -6) > gateFrom ? ymdAddDays(weekEnd, -6) : gateFrom;
    const collection = await DB.prepare(
      `SELECT id, recorded_by FROM income WHERE date>=? AND date<=? AND (source='sunday_collection' OR source IS NULL OR source='') ORDER BY created_at ASC LIMIT 1`
    ).bind(from, weekEnd).first();
    return { collection: collection || null, error: false };
  } catch (e) {
    console.error(`[attendance] re-lock lookup failed for week ending ${weekEnd} (parish ${REMIT_ACTION_PARISH}):`, e?.message || e);
    return { collection: null, error: true };
  }
}

async function submitAttendanceWeek(DB, weekEnd, body) {
  const bad = attendanceWeekGuard(weekEnd);
  if (bad) return bad;
  const by = attendanceText(body?.by, 80);
  if (!by) return err('Recorder name is required', 400);
  const existing = await getAttendanceRow(DB, weekEnd);
  if (existing?.status === 'locked') return err('This week is already locked', 409);

  // The last week of a period goes in with the Monthly report, in the same request —
  // old app versions that submit it on its own are refused with a plain message.
  const last = attendanceLastWeekPeriod(await readRemCutoffSettings(DB), weekEnd);
  const further = body?.further && typeof body.further === 'object' ? body.further : null;
  if (last && !further) {
    return attendanceConflict(
      `Week ${last.weekNo} is the last week of the month. Fill in the Monthly report on the Attendance page, then submit week ${last.weekNo} from there.`,
      'further_not_submitted', { weekEnd, periodEnd: last.periodEnd, weekNo: last.weekNo });
  }

  // Use the figures sent with the submit (it may beat the autosave debounce), else the saved draft.
  const data = body?.data ? sanitizeAttendanceData(body.data, weekEnd) : (existing ? parseAttendanceJson(existing.data) : null);
  if (!data) return err('Nothing has been recorded for this week yet', 400);
  const missing = attendanceMissingRequired(data);
  if (missing.length) return err(`Please fill in: ${missing.join(', ')}`, 400);

  const now = new Date().toISOString();
  const { collection, error: relockError } = await attendanceWeekCollection(DB, weekEnd);
  // Week, Monthly report and audit rows are written in one batch so they can't get out of step.
  const statements = [
    DB.prepare(
      `INSERT INTO attendance_weeks (id,week_end,week_start,status,data,updated_by,updated_at,submitted_by,submitted_at,locked_at,locked_by,income_ref)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(week_end) DO UPDATE SET status=excluded.status, data=excluded.data, updated_by=excluded.updated_by,
         updated_at=excluded.updated_at, submitted_by=excluded.submitted_by, submitted_at=excluded.submitted_at,
         locked_at=excluded.locked_at, locked_by=excluded.locked_by, income_ref=excluded.income_ref`
    ).bind(existing?.id || newId('ATT-'), weekEnd, ymdAddDays(weekEnd, -6), collection ? 'locked' : 'submitted',
      JSON.stringify(data), by, now, by, now,
      collection ? now : '', collection ? attendanceText(collection.recorded_by || by, 80) : '', collection?.id || ''),
    auditStatement(DB, 'attendance_submitted', `Attendance submitted for week ending ${weekEnd}`, by),
  ];
  if (last) {
    const stored = await DB.prepare(`SELECT data FROM attendance_further WHERE period_end=?`).bind(last.periodEnd).first();
    const merged = { ...(stored ? parseAttendanceJson(stored.data) : {}), ...sanitizeFurtherData(further.data) };
    statements.push(
      DB.prepare(
        `INSERT INTO attendance_further (period_end,period_start,data,updated_by,updated_at,further_submitted_by,further_submitted_at)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(period_end) DO UPDATE SET period_start=excluded.period_start, data=excluded.data, updated_by=excluded.updated_by,
           updated_at=excluded.updated_at, further_submitted_by=excluded.further_submitted_by, further_submitted_at=excluded.further_submitted_at`
      ).bind(last.periodEnd, last.periodStart, JSON.stringify(merged), by, now, by, now),
      auditStatement(DB, 'attendance_further_submitted', `Monthly report submitted with week ${last.weekNo} for period ending ${last.periodEnd}`, by),
    );
  }
  if (collection) {
    statements.push(auditStatement(DB, 'attendance_relocked',
      `Attendance for week ending ${weekEnd} locked again: its Sunday collection is already saved`, by));
  }
  await DB.batch(statements);

  const out = publicAttendanceWeek(await getAttendanceRow(DB, weekEnd));
  // Whether this submit re-locked the week against an already-saved collection; when the
  // lookup itself failed the submit still stands, but the missed re-lock is flagged.
  out.relocked = !!collection;
  out.relock_error = relockError;
  if (last) {
    out.further = publicFurther(await DB.prepare(`SELECT * FROM attendance_further WHERE period_end=?`).bind(last.periodEnd).first());
  }
  return ok(out);
}

async function unlockAttendanceWeek(DB, weekEnd, body, request) {
  if (!isSundayYmd(weekEnd)) return err('Week must be identified by its Sunday date (YYYY-MM-DD)', 400);
  const userId = String(body?.userId || '').trim();
  const pin = String(body?.pin || '').trim();
  if (!userId || !pin) return err('userId and pin are required', 400);
  // Same 5-tries / 15-minute throttle as sign-in (shared per account + IP), so this
  // PIN check can't be used to guess the IT Administrator's PIN.
  const throttleKey = `fin:${userId}:${clientIp(request)}`;
  const attempt = await throttleAttempt(DB, throttleKey);
  if (attempt.lockedMinutes) return lockedResponse(attempt.lockedMinutes);
  const user = await DB.prepare(`SELECT id,name,role,pin FROM users WHERE id=?`).bind(userId).first();
  if (!user || user.role !== 'it_admin' || !(await verifyPin(user.pin, pin))) {
    await throttleFailed(DB, throttleKey, attempt);
    return err('Only the IT Administrator can unlock attendance (PIN check failed)', 403);
  }
  await throttleReset(DB, throttleKey);
  const row = await getAttendanceRow(DB, weekEnd);
  if (!row) return err('Attendance week not found', 404);
  if (row.status !== 'locked') return ok(publicAttendanceWeek(row));
  await DB.prepare(
    `UPDATE attendance_weeks SET status='submitted', locked_at='', locked_by='', income_ref='' WHERE week_end=?`
  ).bind(weekEnd).run();
  await createAuditEntry(DB, { type: 'attendance_unlocked', detail: `Attendance unlocked for week ending ${weekEnd}`, by: user.name });
  return ok(publicAttendanceWeek(await getAttendanceRow(DB, weekEnd)));
}

/**
 * Sunday collections dated on/after the `attendanceGateFrom` setting (seeded by /api/init
 * to the Monday of the week the feature went live) need that week's attendance submitted
 * first. Older collections — and databases without the setting — are never gated, so
 * back-dated entries and restores keep working.
 * Returns the week's Sunday when the gate applies, else null.
 */
async function attendanceGateWeek(DB, data) {
  if (!isSundayCollectionSource(data?.source) || data?.id || !isYmd(data?.date)) return null;
  const gateFrom = (await getSettingValue(DB, 'attendanceGateFrom')).replace(/^"|"$/g, '');
  if (!isYmd(gateFrom) || data.date < gateFrom) return null;
  return attendanceWeekEnd(data.date);
}

async function checkAttendanceGate(DB, weekEnd) {
  const row = await getAttendanceRow(DB, weekEnd);
  // Locked = a collection for this Sunday is already saved (e.g. a second sitting adding
  // Holy Communion offering), so the gate has already been passed.
  if (row?.status === 'locked') return null;
  const weekIn = row?.status === 'submitted';
  // The cut-off Sunday's week also carries the Monthly report — say so plainly.
  const last = attendanceLastWeekPeriod(await readRemCutoffSettings(DB).catch(() => ({})), weekEnd);
  if (weekIn && !last) return null;
  if (weekIn && last) {
    // The last week also needs its Monthly report confirmed for the same period.
    const further = await DB.prepare(`SELECT further_submitted_at FROM attendance_further WHERE period_end=?`)
      .bind(last.periodEnd).first().catch(() => null);
    if (further?.further_submitted_at) return null;
  }
  return attendanceConflict(last
    ? `Week ${last.weekNo}'s attendance and the Monthly report must be submitted first. Fill in the Monthly report on the Attendance page and submit week ${last.weekNo} from there.`
    : `Attendance for the week ending ${weekEnd} has not been submitted. Record and submit it on the Attendance page first.`,
    'attendance_not_submitted', last ? { weekEnd, periodEnd: last.periodEnd, weekNo: last.weekNo } : { weekEnd });
}

/**
 * The cut-off Sunday's collection closes the remittance period, and saving it starts the
 * month-end filing on the RCCG portal. Every earlier Sunday of the period must already have
 * its collection, or that week would be filed as zero. Applies from `attendanceGateFrom` on
 * (same start as the attendance gate); a second sitting on an already-saved cut-off Sunday
 * (merged into the existing record) is never refused. Returns a 409 Response or null.
 */
async function checkEarlierCollectionsGate(DB, data) {
  if (!isSundayCollectionSource(data?.source) || data?.id || !isYmd(data?.date)) return null;
  const gateFrom = (await getSettingValue(DB, 'attendanceGateFrom')).replace(/^"|"$/g, '');
  if (!isYmd(gateFrom) || data.date < gateFrom) return null;
  const period = remCutoffPeriodForDate(await readRemCutoffSettings(DB).catch(() => ({})), data.date);
  if (!period) return null;
  const already = await DB.prepare(
    `SELECT id FROM income WHERE date=? AND (source='sunday_collection' OR source IS NULL OR source='') LIMIT 1`
  ).bind(data.date).first();
  if (already) return null;
  const sundays = sundaysBetween(period.periodStart, period.periodEnd).filter(d => d < data.date && d >= gateFrom);
  if (!sundays.length) return null;
  const { results } = await DB.prepare(
    `SELECT DISTINCT date FROM income WHERE date>=? AND date<? AND (source='sunday_collection' OR source IS NULL OR source='')`
  ).bind(sundays[0], data.date).all();
  const have = new Set((results || []).map(r => String(r.date).slice(0, 10)));
  const missing = sundays.filter(d => !have.has(d));
  if (!missing.length) return null;
  const nice = d => { const x = new Date(`${d}T00:00:00Z`); return `Sun ${x.getUTCDate()} ${x.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })}`; };
  const list = missing.map(nice);
  const names = list.length === 1 ? list[0] : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
  return attendanceConflict(
    `Record the Sunday collection for ${names} first. ${nice(data.date)} is the last Sunday of the remittance period, and it can only be saved when every Sunday before it is in.`,
    'earlier_collections_missing', { missing, periodStart: period.periodStart, periodEnd: period.periodEnd });
}

/** Every Sunday (YYYY-MM-DD) from `from` to `to`, both inclusive. */
export function sundaysBetween(from, to) {
  const out = [];
  if (!isYmd(from) || !isYmd(to)) return out;
  const d = new Date(`${from}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + ((7 - d.getUTCDay()) % 7));
  for (; d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 7)) out.push(d.toISOString().slice(0, 10));
  return out;
}

async function lockAttendanceWeek(DB, weekEnd, incomeId, by) {
  try {
    await DB.prepare(
      `UPDATE attendance_weeks SET status='locked', locked_at=?, locked_by=?, income_ref=? WHERE week_end=? AND status='submitted'`
    ).bind(new Date().toISOString(), attendanceText(by, 80), incomeId || '', weekEnd).run();
  } catch (e) {
    // The collection is already saved; a failed lock must not turn that into an error.
    console.error('[attendance] lock failed:', e?.message || e);
  }
}

// ── FURTHER REPORTS (monthly, one row per remittance period) ───────
const ATTENDANCE_FURTHER_KEYS = ['births','deaths','marriages','fullPastors','asstPastors','deacons','unordainedMinisters','newWorkers','baptisedWorkers','baptisedMembers','fishingWorkers','fishingSouls','nightVigilAvg','specialProgramsAvg','houseFellowshipCentres'];

/** Clean a client-supplied further-reports payload: known keys only, counts clamped, blanks -> null. */
function sanitizeFurtherData(raw) {
  const out = {};
  for (const key of ATTENDANCE_FURTHER_KEYS) {
    if (!raw || !(key in raw)) continue;
    const v = raw[key];
    out[key] = (v === null || v === '' || v === undefined) ? null : attendanceCount(v);
  }
  return out;
}

function publicFurther(row) {
  if (!row) return null;
  return {
    periodEnd: row.period_end,
    periodStart: row.period_start,
    data: parseAttendanceJson(row.data),
    updatedBy: row.updated_by || '',
    updatedAt: row.updated_at || '',
    furtherSubmittedBy: row.further_submitted_by || '',
    furtherSubmittedAt: row.further_submitted_at || '',
  };
}

async function getFurtherReport(DB, periodEnd) {
  if (!isYmd(periodEnd)) return err('Period end must be a valid date (YYYY-MM-DD)', 400);
  const current = await DB.prepare(`SELECT * FROM attendance_further WHERE period_end=?`).bind(periodEnd).first();
  const previous = await DB.prepare(
    `SELECT * FROM attendance_further WHERE period_end<? ORDER BY period_end DESC LIMIT 1`
  ).bind(periodEnd).first();
  return ok({ current: publicFurther(current), previous: publicFurther(previous) });
}

async function saveFurtherReport(DB, periodEnd, body) {
  if (!isYmd(periodEnd)) return err('Period end must be a valid date (YYYY-MM-DD)', 400);
  const periodStart = isYmd(body?.periodStart) && body.periodStart <= periodEnd ? body.periodStart : '';
  const by = attendanceText(body?.by, 80);
  const now = new Date().toISOString();
  // The Monthly report belongs with the period's last week: read-only once that week is
  // locked, and editing it sends a submitted last week back to draft. The week row is
  // one cheap lookup; the cut-off settings are only read when that week is submitted/locked.
  const lastWeek = await getAttendanceRow(DB, attendanceSundayOnOrBefore(periodEnd));
  let last = null;
  if (lastWeek && (lastWeek.status === 'locked' || lastWeek.status === 'submitted')) {
    last = attendanceLastWeekPeriod(await readRemCutoffSettings(DB), lastWeek.week_end);
    if (last && last.periodEnd !== periodEnd) last = null;
  }
  if (last && lastWeek.status === 'locked') {
    return attendanceConflict(
      `The Monthly report is locked because week ${last.weekNo}'s Sunday collection has been saved. Ask the IT Administrator to unlock week ${last.weekNo} to change it.`,
      'further_locked', { periodEnd, weekEnd: lastWeek.week_end, weekNo: last.weekNo });
  }
  const existing = await DB.prepare(`SELECT * FROM attendance_further WHERE period_end=?`).bind(periodEnd).first();
  // Merge: keys present in the incoming payload overwrite the stored value; keys left out keep it.
  const merged = { ...(existing ? parseAttendanceJson(existing.data) : {}), ...sanitizeFurtherData(body?.data) };
  const data = JSON.stringify(merged);
  if (last && lastWeek.status === 'submitted') {
    await DB.prepare(
      `UPDATE attendance_weeks SET status='draft', submitted_by='', submitted_at='' WHERE week_end=? AND status='submitted'`
    ).bind(lastWeek.week_end).run();
    await createAuditEntry(DB, { type: 'attendance_week_reopened',
      detail: `Week ${last.weekNo} (ending ${lastWeek.week_end}) sent back to draft at ${now}: reason further_edited (Monthly report changed)`, by });
  }
  if (existing) {
    // Any edit clears the submitted confirmation; it is set again when week N is submitted.
    await DB.prepare(
      `UPDATE attendance_further SET period_start=?, data=?, updated_by=?, updated_at=?, further_submitted_by='', further_submitted_at='' WHERE period_end=?`
    ).bind(periodStart, data, by, now, periodEnd).run();
  } else {
    await DB.prepare(
      `INSERT INTO attendance_further (period_end,period_start,data,updated_by,updated_at) VALUES (?,?,?,?,?)`
    ).bind(periodEnd, periodStart, data, by, now).run();
    await createAuditEntry(DB, { type: 'attendance_further_started', detail: `Further reports started for period ending ${periodEnd}`, by });
  }
  const row = await DB.prepare(`SELECT * FROM attendance_further WHERE period_end=?`).bind(periodEnd).first();
  return ok(publicFurther(row));
}

// ── SATELLITE PARISHES (/api/sat/...) ────────────────────────────
// The Area's other parishes (e.g. Sanctuary of Favour 659840) use the same app with a 'satellite' sign-in that
// sees only Sunday records and Attendance. Each parish has its OWN D1 database (binding SAT_<code>), with the
// same tables as Kingdom's, so Kingdom's attendance rules, collection gates, remittance maths and month-end
// signal all run unchanged on it, and nothing of theirs can reach Kingdom's reports. Sign-ins, the
// cut-off dates, remittance rates and each parish's quotas live in Kingdom's database and are copied into the
// parish database (syncSatelliteSettings) before every satellite request.
const SATELLITE_ROLE = 'satellite';
const SAT_CODE_RE = /^\d{4,8}$/;
const SATELLITE_MAIN_ROUTES = new Set(['auth', 'change-pin', 'sat']);
// /api/sat/<route>: what a satellite sign-in may reach in its parish database (method lists).
const SATELLITE_ROUTES = {
  income: ['GET', 'POST', 'PUT', 'DELETE'],
  attendance: ['GET', 'PUT', 'POST'],
  'attendance-further': ['GET', 'PUT'],
  settings: ['GET'],
  context: ['GET'],
  remittances: ['GET'],   // compute-remit.js reads it (a parish records no remittances: an empty list)
};
// Kingdom settings copied into each parish database (same cut-offs and rates for the whole Area).
const SAT_SHARED_SETTING_KEYS = ['remCutoffDatesByYear', 'remCutoffDates', 'remittanceRates'];

const _userParishColumnReady = new WeakSet();   // per database binding
async function ensureUserParishColumn(DB) {
  if (_userParishColumnReady.has(DB)) return;
  try {
    const { results } = await DB.prepare(`PRAGMA table_info(users)`).all();
    if (!(results || []).some(r => r.name === 'parish_code')) {
      await DB.prepare(`ALTER TABLE users ADD COLUMN parish_code TEXT DEFAULT ''`).run();
    }
    _userParishColumnReady.add(DB);
  } catch (e) {
    console.error('[sat] users.parish_code:', e?.message || e);
  }
}

async function setUserParish(DB, id, parishCode) {
  await ensureUserParishColumn(DB);
  await DB.prepare(`UPDATE users SET parish_code=? WHERE id=?`).bind(parishCode || '', id).run();
}

// A satellite pastor corrects a saved Sunday in place (Kingdom deletes and re-enters; a parish database has no
// deposits, petty cash or bank records hanging off the row, so the amounts can simply be replaced).
const SAT_INCOME_FIELDS = {
  membersTithe: 'members_tithe', ministersTithe: 'ministers_tithe', thanksgiving: 'thanksgiving', sundaySchool: 'sunday_school',
  slo: 'slo', crm: 'crm', workersOffering: 'workers_offering', firstFruit: 'first_fruit', childrenOffering: 'children_offering',
  weekendOffering: 'weekend_offering', holyCommunionOffering: 'holy_communion_offering',
};
async function updateSatelliteIncome(DB, id, data) {
  const row = await DB.prepare(`SELECT * FROM income WHERE id=?`).bind(id).first();
  if (!row) return err('That Sunday record was not found.', 404);
  const sets = [], vals = [];
  let total = 0;
  for (const [key, col] of Object.entries(SAT_INCOME_FIELDS)) {
    if (!(col in row)) continue;
    const v = data?.[key] === undefined ? Number(row[col] || 0) : Number(data[key]);
    if (!Number.isFinite(v) || v < 0) return err(`${key} must be a number of 0 or more`, 400);
    sets.push(`${col}=?`); vals.push(v); total += v;
  }
  sets.push('total_collection=?'); vals.push(Math.round(total * 100) / 100);
  if ('recorded_by' in row && data?.recordedBy) { sets.push('recorded_by=?'); vals.push(String(data.recordedBy).slice(0, 80)); }
  await DB.prepare(`UPDATE income SET ${sets.join(',')} WHERE id=?`).bind(...vals, id).run();
  return ok({ id, updated: true, totalCollection: Math.round(total * 100) / 100 });
}

// income-correct-20261213: the IT administrator corrects a saved Kingdom Sunday's amounts in place, through the
// app, instead of a direct database edit (which skipped the Clerk box's signal, so the check email and the group
// were left out of date). Optionally the amount taken off is recorded as other income (not remitted), the way
// the 13 Dec 2026 Annual Thanksgiving was moved. Safe only while the Sunday's cash is still with the accountant,
// so it refuses once a cash deposit has been recorded on or after that Sunday, or money from it paid an expense.
// The bank-transfer and petty-cash parts of the Sunday stay as they were. Every change is noted on the record.
const SUNDAY_CORRECT_FIELDS = ['membersTithe', 'ministersTithe', 'thanksgiving', 'sundaySchool', 'slo', 'crm',
  'workersOffering', 'firstFruit', 'childrenOffering', 'weekendOffering', 'holyCommunionOffering'];
const round2 = (v) => Math.round(Number(v) * 100) / 100;
const naira = (v) => '₦' + round2(v).toLocaleString('en-NG', { maximumFractionDigits: 2 });
async function correctSundayIncome(DB, request, id, body, user) {
  const pin = String(body?.pin || '').trim();
  if (!pin || !user?.id) return err('Enter your IT Admin PIN to confirm.', 400);
  const throttleKey = `fin:${user.id}:${clientIp(request)}`;
  const attempt = await throttleAttempt(DB, throttleKey);
  if (attempt.lockedMinutes) return lockedResponse(attempt.lockedMinutes);
  const me = await DB.prepare(`SELECT id,name,role,pin FROM users WHERE id=?`).bind(user.id).first();
  if (!me || me.role !== 'it_admin' || !(await verifyPin(me.pin, pin))) {
    await throttleFailed(DB, throttleKey, attempt);
    return err('Incorrect PIN. Please try again.', 403);
  }
  await throttleReset(DB, throttleKey);

  const reason = String(body?.reason || '').trim().slice(0, 300);
  if (reason.length < 5) return err('Say briefly why this Sunday is being corrected.', 400);
  const row = await DB.prepare(`SELECT * FROM income WHERE id=?`).bind(id).first();
  if (!row) return err('That Sunday record was not found.', 404);
  if (!isSundayCollectionSource(row.source)) return err('Only a Sunday collection can be corrected here.', 400);
  const date = String(row.date || '').slice(0, 10);

  const dep = await DB.prepare(`SELECT COUNT(*) AS n FROM cash_transactions WHERE type='cash_deposit' AND (income_ref=? OR date>=?)`)
    .bind(id, date).first();
  if (num(dep?.n) > 0) {
    return err('A cash deposit has been recorded on or after this Sunday, so its cash may already be in the bank. It can no longer be corrected here.', 409);
  }
  try {
    const ex = await DB.prepare(`SELECT COUNT(*) AS n FROM expenses WHERE income_ref=?`).bind(id).first();
    if (num(ex?.n) > 0) return err('Money from this Sunday has already paid an expense, so it can no longer be corrected here.', 409);
  } catch { /* no income_ref column on this database: nothing can be linked */ }

  const amounts = (body && typeof body.amounts === 'object' && body.amounts) || {};
  const sets = [], vals = [], changes = [];
  let delta = 0;
  for (const camel of SUNDAY_CORRECT_FIELDS) {
    const col = INCOME_CAMEL_TO_SNAKE[camel];
    if (!col || !(col in row) || amounts[camel] === undefined || amounts[camel] === '') continue;
    const v = round2(amounts[camel]);
    if (!Number.isFinite(v) || v < 0) return err(`${INCOME_TYPE_LABELS[col] || camel} must be a number of 0 or more.`, 400);
    const old = round2(num(row[col]));
    if (Math.abs(v - old) < 0.005) continue;
    sets.push(`${col}=?`); vals.push(v); delta += v - old;
    changes.push({ field: camel, label: INCOME_TYPE_LABELS[col] || camel, from: old, to: v });
  }
  if (!changes.length) return err('Nothing was changed.', 400);
  const oldTotal = round2(num(row.total_collection));
  const newTotal = round2(oldTotal + delta);
  const held = round2(num(row.bank_transfer_amount) + num(row.direct_petty_cash));
  if (newTotal < 0 || newTotal + 0.005 < held) {
    return err(`The new total (${naira(newTotal)}) is less than the bank transfer and petty cash already taken from this Sunday (${naira(held)}).`, 400);
  }
  let move = null;
  if (body?.moveToOther) {
    const amt = round2(body.moveToOther.amount);
    const label = String(body.moveToOther.label || '').trim().slice(0, 120);
    if (!(amt > 0)) return err('Enter the amount to record as other income.', 400);
    if (amt > round2(oldTotal - newTotal) + 0.005) return err('The amount recorded as other income cannot be more than the amount taken off this Sunday.', 400);
    if (!label) return err('Name the other income, for example Annual Thanksgiving.', 400);
    move = { amt, label };
  }

  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const auditLine = `[Corrected by ${me.name} at ${stamp} UTC: ${changes.map(c => `${c.label} ${naira(c.from)} → ${naira(c.to)}`).join('; ')}`
    + `; total ${naira(oldTotal)} → ${naira(newTotal)}${move ? `; ${naira(move.amt)} recorded as other income (${move.label})` : ''}. Reason: ${reason}]`;
  sets.push('total_collection=?'); vals.push(newTotal);
  const hasNotes = 'notes' in row;
  if (hasNotes) { sets.push('notes=?'); vals.push([row.notes, auditLine].filter(Boolean).join('\n')); }
  await DB.prepare(`UPDATE income SET ${sets.join(',')} WHERE id=?`).bind(...vals, id).run();

  let otherIncomeId = '';
  if (move) {
    try {
      const res = await createIncome(DB, {
        date, source: 'other', paymentMethod: 'cash', donorName: '', recordedBy: me.name,
        totalCollection: move.amt, bankTransferAmount: 0, directPettyCash: 0, depositConfirmed: false,
        notes: `${move.label}. Moved from the ${date} Sunday collection by ${me.name}. Reason: ${reason}`,
      });
      const saved = await res.clone().json().catch(() => null);
      if (res.status !== 200 || !saved?.id) throw new Error('other income not saved');
      otherIncomeId = saved.id;
    } catch (e) {
      // Put the Sunday back exactly as it was, so a half-done correction never stays.
      const back = changes.map(c => `${INCOME_CAMEL_TO_SNAKE[c.field]}=?`).concat(['total_collection=?'], hasNotes ? ['notes=?'] : []);
      const backVals = changes.map(c => c.from).concat([oldTotal], hasNotes ? [row.notes ?? ''] : []);
      await DB.prepare(`UPDATE income SET ${back.join(',')} WHERE id=?`).bind(...backVals, id).run();
      return err('The other-income entry could not be saved, so nothing was changed. Please try again.', 500);
    }
  }
  return ok({ id, date, corrected: true, changes, totalBefore: oldTotal, totalAfter: newTotal, otherIncomeId,
    movedToOther: move ? move.amt : 0, note: auditLine });
}

function satelliteDb(env, code) {
  return SAT_CODE_RE.test(String(code || '')) ? (env[`SAT_${code}`] || null) : null;
}

async function kingdomSettingsRows(DB, keys) {
  const { results } = await DB.prepare(`SELECT key, value FROM settings WHERE key IN (${keys.map(() => '?').join(',')})`).bind(...keys).all();
  const out = {};
  for (const r of (results || [])) out[r.key] = r.value;
  return out;
}

/** The parish's entry in Kingdom's satParishes setting ({code, name, active, ...}), or null. */
async function satelliteParishInfo(DB, code) {
  const rows = await kingdomSettingsRows(DB, ['satParishes']);
  const list = safeJsonParse(rows.satParishes, []);
  return (Array.isArray(list) ? list : []).find(p => String(p?.code) === String(code)) || null;
}

const _satReady = new WeakMap();   // parish database binding -> time it was last prepared (schema + settings)
const SAT_SYNC_MS = 60 * 1000;

/** Creates the parish database's tables once, then keeps its shared settings in step with Kingdom's. */
async function prepareSatelliteDb(KDB, SDB, code, parish) {
  const last = _satReady.get(SDB) || 0;
  if (Date.now() - last < SAT_SYNC_MS) return;
  if (!last) await handleInit(SDB);   // CREATE TABLE IF NOT EXISTS …: harmless when the tables exist
  const k = await kingdomSettingsRows(KDB, [...SAT_SHARED_SETTING_KEYS, 'satQuotas', 'satLineLabels']);
  const quotas = safeJsonParse(k.satQuotas, {}) || {};
  const want = {};
  for (const key of SAT_SHARED_SETTING_KEYS) if (k[key] !== undefined) want[key] = k[key];
  want.quotaList = JSON.stringify(Array.isArray(quotas[code]) ? quotas[code] : []);
  want.quotas = JSON.stringify({});   // no Kingdom default quotas: only this parish's quota list counts
  want.churchName = String(parish?.name || `Parish ${code}`);
  want.satLineLabels = k.satLineLabels !== undefined ? k.satLineLabels : JSON.stringify({});
  want.satParish = JSON.stringify({ code, name: parish?.name || '', active: parish?.active !== false });
  const have = await kingdomSettingsRows(SDB, Object.keys(want));
  for (const [key, value] of Object.entries(want)) {
    if (canonicalSettingValue(have[key]) !== canonicalSettingValue(value)) {
      await SDB.prepare(`INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)`).bind(key, value).run();
    }
  }
  _satReady.set(SDB, Date.now());
}

async function routeSatelliteRequest(context, { url, method, parts, authz }) {
  const { env } = context;
  const KDB = env.DB;
  // Which parish: a pastor's own; the IT admin or the box's read-only key name one with ?parish=.
  let code = '';
  const user = authz.finance;
  if (user?.role === SATELLITE_ROLE) {
    await ensureUserParishColumn(KDB);
    const row = await KDB.prepare(`SELECT parish_code, name FROM users WHERE id=?`).bind(user.id).first();
    code = String(row?.parish_code || '');
    if (row?.name && !user.name) user.name = row.name;
  } else if (user?.role === 'it_admin' || authz.automation) {
    code = String(url.searchParams.get('parish') || '');
  } else {
    return finAuthErr('forbidden', 403, 'Satellite parish records are for their pastors and the IT administrator.');
  }
  const SDB = satelliteDb(env, code);
  if (!SDB) return err(`Parish ${code || '(none)'} is not set up in the app yet.`, 404);
  const parish = await satelliteParishInfo(KDB, code);
  if (user?.role === SATELLITE_ROLE && parish && parish.active === false) {
    return finAuthErr('forbidden', 403, 'Your parish is paused in the app. Please contact the Area office.');
  }

  const sub = parts.slice(1);
  const route = sub[0] || '';
  const param = sub[1] || null;
  const allowed = SATELLITE_ROUTES[route];
  if (!allowed || !allowed.includes(method)) return err('Not found', 404);

  await prepareSatelliteDb(KDB, SDB, code, parish);
  if (route === 'context') {
    return ok({ code, name: parish?.name || `Parish ${code}`, active: parish?.active !== false,
                user: user ? { id: user.id, name: user.name || '', role: user.role } : null });
  }
  const satContext = {
    ...context,
    satParish: code,
    waitUntil: p => (typeof context.waitUntil === 'function' ? context.waitUntil(p) : undefined),
  };
  return routeApiRequest(satContext, { DB: SDB, url, method, path: sub.join('/'), parts: sub, route, param, authz });
}

// ── PHONE NOTIFICATIONS (Web Push) ───────────────────────────────
// Keys are created automatically on first use and kept in the push_config table (excluded from backups).
// createNotification() sends inside its own request (waiting at most PUSH_WAIT_MS), so no request-shared context is
// needed; it never breaks a request. _pushOrigin is only this site's address (the same for every request).
import { getVapidKeys, saveSubscription, removeSubscription, pushNotification } from '../_lib/webpush.js';
let _pushOrigin = '';
const PUSH_WAIT_MS = 3000;

// ── ROUTER ──────────────────────────────────────────────────────
export async function onRequest(context) {
  const { request, env } = context;
  try { _pushOrigin = new URL(request.url).origin; } catch { /* keep the previous value */ }

  // Handle CORS preflight
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const DB     = env.DB;
  const url    = new URL(request.url);
  const method = request.method;

  // Extract route from path: /api/users/u1 → 'users/u1'
  const path  = url.pathname.replace(/^\/api\/?/, '').replace(/\/$/, '');
  const parts = path.split('/');
  const route = parts[0];
  const param = parts[1] || null;

  if (!DB) {
    return err('Database binding "DB" not found. Check Cloudflare Pages → Settings → Functions → D1 bindings.', 503);
  }

  // Sign-in check for every route (see FINANCE APP AUTH). Runs before the body
  // is read so multipart/audio routes still get their untouched request.
  let authz;
  try {
    authz = await authorizeApiRequest(context, DB, route, param, method);
  } catch (e) {
    console.error(`[API Auth] ${method} /api/${path}:`, e?.message || e);
    return err('Could not check your sign-in right now. Please try again in a moment.', 503);
  }
  if (authz.response) return authz.response;
  // Satellite parish pastors see only their own parish's two pages (Sunday records, Attendance): every other
  // route is refused, reads included. Their parish's data lives in its own database, reached through /api/sat.
  if (authz.finance?.role === SATELLITE_ROLE && !SATELLITE_MAIN_ROUTES.has(route)) {
    return finAuthErr('forbidden', 403, 'Your sign-in is for your parish\'s Sunday records and attendance only.');
  }
  // The box's scripts (compute-remit.js, att-fill.js) read the app with the read-only key; X-Sat-Parish points the
  // same unchanged requests (/api/income, /api/settings, …) at that parish's database.
  const satHeader = authz.automation ? String(request.headers.get('X-Sat-Parish') || '').trim() : '';
  if (satHeader && route !== 'sat') {
    url.searchParams.set('parish', satHeader);
    const satRes = await routeSatelliteRequest(context, { url, method, parts: ['sat', ...parts], authz });
    return satRes;
  }
  if (route === 'sat') {
    const satRes = await routeSatelliteRequest(context, { url, method, parts, authz });
    return authz.renewedToken ? withResponseHeader(satRes, 'X-Finance-Token', authz.renewedToken) : satRes;
  }
  const res = await routeApiRequest(context, { DB, url, method, path, parts, route, param, authz });
  // A 12-hourly re-check renews the token in place — no extra round trip.
  return authz.renewedToken ? withResponseHeader(res, 'X-Finance-Token', authz.renewedToken) : res;
}

async function routeApiRequest(context, { DB, url, method, path, parts, route, param, authz }) {
  const { request, env } = context;
  try {
    let body = null;
    const contentType = request.headers.get('Content-Type') || '';
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && contentType.includes('application/json')) {
      try { body = await request.json(); } catch { body = {}; }
    } else if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      body = {};
    }

    // Satellite parishes record Sunday collections only (no bank/petty-cash splits); the recorder is the
    // signed-in person. See routeSatelliteRequest.
    if (context.satParish && route === 'income' && body && (method === 'POST' || method === 'PUT')) {
      body.source = 'sunday_collection';
      body.bankTransferAmount = 0;
      body.directPettyCash = 0;
      if (authz?.finance?.name) body.recordedBy = authz.finance.name;
    }

    // ── /api/kingdom-post-sync-links ─────────────────────────
    if (route === 'kingdom-post-sync-links' && method === 'POST' && !param) {
      return await handleKingdomPostSyncLinks(request, env, body);
    }

    // ── /api/init ──────────────────────────────────────────────
    if (route === 'init' && method === 'GET') return await handleInit(DB);

    // ── /api/users ─────────────────────────────────────────────
    if (route === 'users') {
      if (method === 'GET'    && !param) return await getUsers(DB);
      if (method === 'POST'   && !param) return await createUser(DB, body);
      if (method === 'PUT'    &&  param) return await updateUser(DB, param, body);
      if (method === 'DELETE' &&  param) return await deleteUser(DB, param);
    }
    if (route === 'auth') {
      if (method === 'POST' && param === 'login') return await loginUser(DB, body, request, env);
      if (method === 'GET' && param === 'options') return await getLoginOptions(DB);
    }
    if (route === 'kpsc-login-options' && method === 'GET') return await getKpscLoginOptions(DB);
    if (route === 'kpsc-login' && method === 'POST') return await kpscLoginUser(DB, body, request);
    if (route === 'kpsc-logout' && method === 'POST') return await kpscLogout(DB, body);
    if (route === 'kpsc-change-pin' && method === 'POST') return await changeKpscPin(DB, body, request);
    if (route === 'kpsc-accounts') {
      if (method === 'GET'  && !param) return await getKpscAccounts(DB);
      if (method === 'POST' && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_ADMIN_ROLES);
        if (auth instanceof Response) return auth;
        return await createKpscAccount(DB, body);
      }
      if (method === 'PUT'  &&  param) {
        const auth = await requireKpscRole(DB, request, KPSC_ADMIN_ROLES);
        if (auth instanceof Response) return auth;
        return await updateKpscAccount(DB, param, body);
      }
      if (method === 'DELETE' && param) {
        const auth = await requireKpscRole(DB, request, ['acting_chairman', 'it_admin']);
        if (auth instanceof Response) return auth;
        return await deleteKpscAccount(DB, param, auth);
      }
    }
    if (route === 'kpsc-partners') {
      if (method === 'GET'  && !param) return await getKpscPartners(DB);
      if (method === 'POST' && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await createKpscPartner(DB, body);
      }
      if (method === 'PUT'  &&  param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await updateKpscPartner(DB, param, body);
      }
      if (method === 'DELETE' && param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await deleteKpscPartner(DB, param, auth);
      }
    }
    if (route === 'kpsc-partner-payments') {
      if (method === 'GET'  && !param) return await getKpscPartnerPayments(DB, url);
      if (method === 'POST' && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_FINANCE_ROLES);
        if (auth instanceof Response) return auth;
        return await upsertKpscPartnerPayment(DB, body);
      }
      if (method === 'DELETE' && param) {
        const auth = await requireKpscRole(DB, request, KPSC_FINANCE_ROLES);
        if (auth instanceof Response) return auth;
        return await deleteKpscPartnerPayment(DB, param, auth);
      }
    }
    if (route === 'kpsc-partner-payments-pending-card' && method === 'GET') {
      return await getKpscPendingCardPayments(DB);
    }
    if (route === 'kpsc-partner-batch-sms' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_FINANCE_ROLES);
      if (auth instanceof Response) return auth;
      return await sendPartnerBatchPaymentSms(DB, body);
    }
    if (route === 'kpsc-finance') {
      if (method === 'GET'  && !param) return await getKpscFinanceEntries(DB, url);
      if (method === 'POST' && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_FINANCE_ROLES);
        if (auth instanceof Response) return auth;
        return await createKpscFinanceEntry(DB, body, auth);
      }
      if (method === 'PUT'  &&  param) {
        const auth = await requireKpscRole(DB, request, KPSC_FINANCE_ROLES);
        if (auth instanceof Response) return auth;
        return await updateKpscFinanceEntry(DB, param, body, auth);
      }
      if (method === 'DELETE' && param) {
        const auth = await requireKpscRole(DB, request, KPSC_FINANCE_DELETE_ROLES);
        if (auth instanceof Response) return auth;
        return await deleteKpscFinanceEntry(DB, param, auth);
      }
    }
    if (route === 'kpsc-email-ingest-log' && method === 'GET') {
      return await getEmailIngestLog(DB);
    }
    if (route === 'church-bank-ingest-log' && method === 'GET') {
      return await getChurchBankIngestLog(DB);
    }
    if (route === 'bank-balance-snapshot' && method === 'GET') {
      return await getLatestBankBalanceSnapshot(DB);
    }
    // Real church bank balance from the RCCG portal (fetched by the Clerk box). Not role-gated
    // like the /api/automations proxy below (this is ordinary Dashboard/Bank data, not box
    // administration) — but it IS gated to roles that can actually see the Dashboard or Bank
    // page, same as the browser: an attendance-only sign-in (usher/admin_assistant) or a
    // satellite parish session must never be able to fetch it by calling the API directly.
    if (route === 'bank-portal-balance' && !param && method === 'GET') {
      if (!(await canSeeRealBankBalance(DB, authz?.finance?.role))) {
        return err('You do not have permission to view the bank balance.', 403);
      }
      const { errorResponse, data } = await callClerkWatchdog(env, '/bank-balance');
      if (errorResponse) return errorResponse;
      return ok(data);
    }
    if (route === 'bank-portal-balance' && param === 'refresh' && method === 'POST') {
      if (!(await canSeeRealBankBalance(DB, authz?.finance?.role))) {
        return err('You do not have permission to view the bank balance.', 403);
      }
      const { errorResponse, data } = await callClerkWatchdog(env, '/events', {
        method: 'POST',
        body: { event: 'bank_balance_refresh_requested', requested_by: authz?.finance?.name || authz?.finance?.id || '' },
      });
      if (errorResponse) return errorResponse;
      return ok({ ok: true, id: data?.id });
    }
    if (route === 'remit-file-now' && !param) {
      if (!REMIT_FILE_ROLES.includes(authz?.finance?.role)) return err('Only the IT administrator and the accountant can start the month-end run.', 403);
      if (method === 'GET') return await remitFileStatus(DB, env, authz, url.searchParams.get('month'));
      if (method === 'POST') return await remitFileNow(DB, env, request, body, authz);
    }
    if (route === 'kpsc-finance-share' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_FINANCE_ROLES);
      if (auth instanceof Response) return auth;
      return await createFinanceShareToken(DB, body, auth, url);
    }
    if (route === 'kpsc-finance-report' && method === 'GET' && param) {
      return await getFinanceReportByToken(DB, param);
    }
    if (route === 'kpsc-reminders') {
      // Sending is exclusively done by executeReminderRun (via kpsc-run-reminders-now
      // or the cron job) so that a manual trigger always uses identical logic — real
      // Termii sends, real delivery tracking, and the same frequency-cap/cooloff rules
      // — as the automated schedule. This route is read-only.
      if (method === 'GET'  && !param) return await getKpscReminders(DB, url);
    }
    if (route === 'kpsc-dashboard' && method === 'GET') return await getKpscDashboard(DB, url);
    if (route === 'kpsc-reconciliation' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_FINANCE_ROLES);
      if (auth instanceof Response) return auth;
      return await runKpscReconciliation(DB, body);
    }
    if (route === 'kpsc-projects') {
      if (method === 'GET'  && !param) return await getKpscProjects(DB, url);
      if (method === 'POST' && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await createKpscProject(DB, body);
      }
      if (method === 'PUT'  &&  param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await updateKpscProject(DB, param, body);
      }
      if (method === 'DELETE' && param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await deleteKpscProject(DB, param, auth);
      }
    }
    if (route === 'kpsc-extract-projects' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await extractProjectsFromMeeting(DB, env, body, auth);
    }
    if (route === 'kpsc-approve-meeting-projects' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await approveMeetingProjects(DB, body, auth);
    }
    if (route === 'kpsc-ocr-notes' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await ocrHandwrittenNotes(env, body, DB);
    }
    if (route === 'kpsc-transcribe-audio' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await transcribeAudioWithWhisper(env, request, DB);
    }
    if (route === 'kpsc-transcribe-audio-diarize' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await transcribeAudioWithDiarization(env, request);
    }
    if (route === 'kpsc-ocr-receipt' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await ocrReceipt(env, body, DB);
    }
    if (route === 'kpsc-parse-statement' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_FINANCE_ROLES);
      if (auth instanceof Response) return auth;
      return await parseStatementWithAI(env, DB, body);
    }
    if (route === 'kpsc-reminder-personalize' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await personalizeKpscReminder(DB, env, body);
    }
    if (route === 'kpsc-draft-agenda-sms' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await draftAgendaMemberSms(DB, body);
    }
    if (route === 'kpsc-refine-agenda-sms' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await refineAgendaSms(DB, body);
    }
    if (route === 'change-pin' && method === 'POST') {
      return await changeUserPin(DB, body, request, env, authz);
    }

    // ── /api/dashboard — batched first-load payload ────────────
    if (route === 'dashboard' && method === 'GET' && !param) return await getDashboardBatch(DB);
    if (route === 'whatsapp-finance-events' && method === 'GET' && !param) return await getWhatsappFinanceEvents(DB, authz);
    if (route === 'budget-summary' && method === 'GET' && !param) return await getBudgetSummary(DB, authz, url);
    if (route === 'accountant-cash-pool' && method === 'GET' && !param) return await getAccountantCashPool(DB);

    // ── /api/income ────────────────────────────────────────────
    // ── /api/income-correct/:id — the IT administrator corrects a saved Sunday (Kingdom only) ──
    if (route === 'income-correct' && method === 'POST' && param && !context.satParish) {
      if (authz?.finance?.role !== 'it_admin') return finAuthErr('forbidden', 403, 'Only the IT administrator can correct a saved Sunday.');
      const result = await correctSundayIncome(DB, request, param, body, authz.finance);
      if (result.status === 200) {
        const saved = await result.clone().json().catch(() => null);
        // The same signal a Sunday save sends: the Clerk box updates the group and, once a check has gone out
        // for that month, refreshes it (box/afterchange-20261213).
        if (saved?.date) {
          queueSundayRecordSignal(context, env, { kind: 'collection', date: saved.date, recordId: param });
          try {
            if (monthEndConfigured(env)) {
              const job = postSundayCorrected(env, { date: saved.date, recordId: param, by: authz.finance?.name || '',
                totalBefore: saved.totalBefore, totalAfter: saved.totalAfter, movedToOther: saved.movedToOther || 0 })
                .then(ok => { if (!ok) console.error(`[month-end] correction signal for ${saved.date} not accepted by the box`); })
                .catch(e => console.error('[month-end] correction signal failed:', e?.message || e));
              if (typeof context?.waitUntil === 'function') context.waitUntil(job);
            }
          } catch (e) { console.error('[month-end] could not queue the correction signal:', e?.message || e); }
        }
      }
      return result;
    }

    if (route === 'income') {
      if (method === 'GET'  && !param) return await getIncome(DB);
      if (method === 'POST' && !param) {
        const gateWeek = await attendanceGateWeek(DB, body);
        if (gateWeek) {
          const blocked = await checkAttendanceGate(DB, gateWeek);
          if (blocked) return blocked;
        }
        const earlierMissing = await checkEarlierCollectionsGate(DB, body);
        if (earlierMissing) return earlierMissing;
        const result = await createIncome(DB, body);
        if (gateWeek && result.status === 200) {
          const saved = await result.clone().json().catch(() => null);
          await lockAttendanceWeek(DB, gateWeek, saved?.id, body?.recordedBy);
        }
        // Tell the remittance webhook (if configured) when the cut-off Sunday's
        // collection is saved. Runs after the response via waitUntil and can never
        // fail or slow the save — see queueCutoffCollectionWebhook.
        queueCutoffCollectionWebhook(context, DB, env, body, result);
        // And tell the Clerk box at once, so its WhatsApp post is immediate.
        queueSundayCollectionSignal(context, DB, env, body, result);
        return result;
      }
      if (method === 'PUT'  &&  param && context.satParish) return await updateSatelliteIncome(DB, param, body);
      if (method === 'PUT'  &&  param) return await updateIncome(DB, param, body);
      if (method === 'DELETE' && param) {
        // afterchange-20261213: a deleted Sunday changes the month's figures too, so tell the box like a save does.
        const gone = await DB.prepare(`SELECT date, source FROM income WHERE id=?`).bind(param).first().catch(() => null);
        const result = await deleteIncome(DB, param);
        if (result.status === 200 && gone?.date && isSundayCollectionSource(gone.source)) {
          queueSundayRecordSignal(context, env, { kind: 'collection', date: String(gone.date).slice(0, 10), recordId: param });
        }
        return result;
      }
    }

    // ── /api/attendance ────────────────────────────────────────
    if (route === 'attendance') {
      if (method === 'GET' && !param) return await getAttendanceWeeks(DB, url.searchParams.get('from'), url.searchParams.get('to'));
      const action = parts[2] || null;
      if (method === 'PUT' && param && !action) return await saveAttendanceDraft(DB, param, body);
      if (method === 'POST' && param && action === 'submit') {
        const result = await submitAttendanceWeek(DB, param, body);
        if (result && result.status === 200 && isSundayYmd(param)) queueSundayRecordSignal(context, env, { kind: 'attendance', date: param });
        return result;
      }
      if (method === 'POST' && param && action === 'unlock') return await unlockAttendanceWeek(DB, param, body, request);
    }

    // ── /api/attendance-further ─────────────────────────────────
    if (route === 'attendance-further') {
      if (method === 'GET' && !param) return await getFurtherReport(DB, url.searchParams.get('end'));
      if (method === 'PUT' && param) return await saveFurtherReport(DB, param, body);
    }

    // ── /api/expenses ──────────────────────────────────────────
    if (route === 'expenses') {
      if (method === 'GET'  && !param) return await getExpenses(DB, url.searchParams.get('full') === '1');
      if (method === 'POST' && !param) return await createExpense(DB, body);
      if (method === 'PUT'  &&  param) return await updateExpense(DB, param, body);
      if (method === 'DELETE' && param) return await deleteExpense(DB, param);
    }

    // ── /api/budget ────────────────────────────────────────────
    if (route === 'budget') {
      if (method === 'GET' && !param) return await getMonthlyBudget(DB, url.searchParams.get('month'));
      if (method === 'POST' && param === 'generate') return await generateMonthlyBudget(DB, env, body);
      if (method === 'POST' && param === 'save') return await saveMonthlyBudget(DB, body);
      if (method === 'POST' && param === 'accept') return await acceptMonthlyBudget(DB, body);
      if (method === 'POST' && param === 'reopen') return await reopenMonthlyBudget(DB, body);
      if (method === 'GET' && param === 'share') return await getBudgetShareStatus(DB, url.searchParams.get('month'));
      if (method === 'POST' && param === 'share') return await shareBudget(DB, body);
      if (method === 'POST' && param === 'unshare') return await unshareBudget(DB, body);
    }

    // ── /api/expense-receipt/:id — single receipt image, fetched on demand ──
    if (route === 'expense-receipt' && method === 'GET' && param) return await getExpenseReceipt(DB, param);

    // ── /api/cash-photo/:id — single deposit-slip photo, fetched on demand ──
    if (route === 'cash-photo' && method === 'GET' && param) return await getCashPhoto(DB, param);

    // ── /api/petty ─────────────────────────────────────────────
    if (route === 'petty') {
      if (method === 'GET'  && !param) return await getPetty(DB);
      if (method === 'POST' && !param) return await createPettyEntry(DB, body);
      if (method === 'PUT'  &&  param) return await updatePettyEntry(DB, param, body);
      if (method === 'DELETE' && param) return await deletePettyEntry(DB, param);
    }

    // ── /api/petty-config ──────────────────────────────────────
    if (route === 'petty-config') {
      if (method === 'GET'  && !param) return await getPettyConfig(DB);
      if (method === 'POST' && !param) return await updatePettyConfig(DB, body);
    }

    // ── /api/petty-recalc ─────────────────────────────────────
    if (route === 'petty-recalc' && method === 'POST') {
      return await recalcPettyFloat(DB);
    }

    // ── /api/action-items ─────────────────────────────────────
    if (route === 'action-items') {
      if (method === 'GET'  && !param) return await getActionItems(DB);
      if (method === 'POST' && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await createActionItem(DB, body, auth);
      }
      if (method === 'PUT'  &&  param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await updateActionItem(DB, param, body);
      }
      if (method === 'DELETE' && param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await deleteActionItem(DB, param);
      }
    }

    // ── /api/remittances ───────────────────────────────────────
    if (route === 'remittances') {
      if (method === 'GET'    && !param) return await getRemittances(DB);
      if (method === 'POST'   && !param) return await createRemittance(DB, body);
      if (method === 'PUT'    &&  param) return await updateRemittance(DB, param, body);
      if (method === 'DELETE' &&  param) return await deleteRemittance(DB, param, body?.force === true);
    }

    // Reads the date, debit amount, reference and RRR off a payment receipt photo, to pre-fill the remittance payment form.
    if (route === 'remittance-receipt-read' && method === 'POST' && !param) return await ocrReceipt(env, body, DB);

    // ── /api/satellite-funds ────────────────────────────────────
    // Pass-through fund received from / remitted on behalf of satellite parishes.
    // Excluded from income/expense totals by design — see satellite_funds table.
    if (route === 'satellite-funds') {
      if (method === 'GET'    && !param) return await getSatelliteFunds(DB);
      if (method === 'POST'   && !param) return await createSatelliteFund(DB, body);
      if (method === 'DELETE' &&  param) return await deleteSatelliteFund(DB, param);
    }

    // ── /api/loans, /api/loan-repayments ───────────────────────────
    // Money lent out or borrowed. Recorded by one person, acknowledged by a different one.
    if (route === 'loans') {
      if (method === 'GET'  && !param) return await getLoans(DB, authz);
      if (method === 'POST' && !param) return await createLoan(DB, body, authz, env);
      if (method === 'POST' &&  param && parts[2]) return await loanAction(DB, param, parts[2], body, authz, env);
    }
    if (route === 'loan-forgiveness-corrections' && method === 'POST' && param && parts[2]) {
      return await forgivenessCorrectionAction(DB, param, parts[2], body, authz);
    }
    if (route === 'loan-forgiveness' && method === 'POST' && param && parts[2]) {
      return await forgivenessAction(DB, param, parts[2], body, authz);
    }
    if (route === 'loan-receipt' && method === 'GET' && !param) return await getLoanReceipt(DB, url, authz);
    if (route === 'loan-repayments' && method === 'POST' && param && parts[2]) {
      return await loanRepaymentAction(DB, param, parts[2], body, authz);
    }

    // ── /api/cash-transactions ─────────────────────────────────
    if (route === 'cash-transactions') {
      if (method === 'GET'  && !param) return await getCashTransactions(DB, url.searchParams.get('full') === '1');
      if (method === 'POST' && !param) {
        const result = await createCashTransaction(DB, body);
        // If this is a cash deposit with a photo, trigger server-side AI verification
        // in the background — the response returns immediately to the client
        if (body?.type === 'cash_deposit' && body?.photoData && body?.verificationStatus === 'pending' && !body?.groupId) {
          const txId = body.id || (await result.clone().json().catch(()=>({}))).id;
          if (txId) {
            context.waitUntil(
              verifyDepositWithAI(DB, env, {
                transactionId: txId,
                photoData: body.photoData,
                recordedAmount: body.amount || 0,
                depositDate: body.date || '',
              }).catch(e => console.error('Background verification error:', e))
            );
          }
        }
        return result;
      }
      if (method === 'PUT'  && param)  return await updateCashTransaction(DB, param, body);
      if (method === 'DELETE' && param) {
        await DB.prepare(`DELETE FROM cash_transactions WHERE id=?`).bind(param).run();
        return ok({ deleted: true, id: param });
      }
    }

    // ── /api/verify-deposit ─────────────────────────────────────
    if (route === 'verify-deposit' && method === 'POST') {
      // If groupId is provided, verify the total for the group and apply result to all
      if (body?.groupId) {
        const { results: groupTxs } = await DB.prepare(`SELECT id, amount FROM cash_transactions WHERE group_id=? AND type='cash_deposit'`).bind(body.groupId).all();
        const groupTotal = (groupTxs || []).reduce((s, r) => s + (r.amount || 0), 0);
        const txIds = (groupTxs || []).map(r => r.id);
        if (!txIds.length) return err('No transactions found for this group', 404);
        // Verify using the first transaction's ID but with the group total
        const result = await verifyDepositWithAI(DB, env, { ...body, transactionId: txIds[0], recordedAmount: groupTotal });
        // Apply the result to ALL sub-deposits in the group
        const resultData = await result.clone().json().catch(() => ({}));
        const vs = resultData.status || 'pending';
        for (const txId of txIds.slice(1)) {
          await DB.prepare(`UPDATE cash_transactions SET verification_status=?, ai_extracted_reference=?, ai_notes=? WHERE id=?`)
            .bind(vs, resultData.aiRef || '', resultData.aiNotes || `Group verified (total: ${groupTotal})`, txId).run();
        }
        return result;
      }
      return await verifyDepositWithAI(DB, env, body);
    }

    // ── /api/audit ─────────────────────────────────────────────
    if (route === 'audit') {
      if (method === 'GET'  && !param) return await getAudit(DB, authz);
      if (method === 'POST' && !param) return await createAuditEntry(DB, body);
    }

    // ── /api/settings ──────────────────────────────────────────
    // NOTE: this endpoint is shared by both the KPSC portal (X-KPSC-Session)
    // and the Finance app (Bearer token), so the middleware accepts either.
    // getSettings() still never returns raw secrets (AI keys, Termii key,
    // default KPSC PIN), and saveSettingsAuthorized() keeps the sensitive
    // keys admin-only.
    if (route === 'settings') {
      if (method === 'GET'  && param === 'api-status')       return getApiStatus(env);
      if (method === 'GET'  && !param)                       return await getSettings(DB);
      if (method === 'POST' && !param)                       return await saveSettingsAuthorized(DB, body, authz);
      if (method === 'POST' && param === 'test-deepseek') {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await testDeepseekKey(DB, body);
      }
      if (method === 'POST' && param === 'test-openai') {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await testOpenaiKey(DB, env, body);
      }
    }

    // ── /api/remit-webhook-test — admin-only ping to REMIT_WEBHOOK_URL ──
    if (route === 'remit-webhook-test' && method === 'POST' && !param) {
      const auth = await requireKpscRole(DB, request, KPSC_ADMIN_ROLES);
      if (auth instanceof Response) return auth;
      return await sendRemitWebhookTest(env, auth, requestOrigin(request));
    }

    // ── /api/push — phone alerts: GET key, POST subscribe, POST unsubscribe ──
    if (route === 'push') {
      const pushUser = authz.finance;
      if (!pushUser) return err('Sign in to turn on phone alerts.', 401);
      if (method === 'GET' && param === 'key') return ok({ publicKey: (await getVapidKeys(DB)).publicKey });
      if (method === 'POST' && param === 'subscribe') {
        const saved = await saveSubscription(DB, pushUser, body?.subscription);
        return saved.ok ? ok({ ok: true }) : err(saved.error, 400);
      }
      if (method === 'POST' && param === 'unsubscribe') {
        await removeSubscription(DB, pushUser, body?.endpoint);
        return ok({ ok: true });
      }
    }

    // ── /api/notifications ─────────────────────────────────────
    if (route === 'notifications') {
      if (method === 'GET'  && !param)           return await getNotifications(DB, authz);
      if (method === 'POST' && !param)           return await createNotification(DB, body);
      if (method === 'POST' && param === 'read') return await markAllRead(DB);
    }

    // ── /api/realtime-transcription-token ───────────────────────
    if (route === 'realtime-transcription-token') {
      if (method === 'POST' && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_READ_ROLES);
        if (auth instanceof Response) return auth;
        return await createRealtimeTranscriptionToken(env);
      }
    }

    // ── /api/deepgram-transcription-token ───────────────────────
    if (route === 'deepgram-transcription-token') {
      if (method === 'POST' && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_READ_ROLES);
        if (auth instanceof Response) return auth;
        return await createDeepgramTranscriptionToken(env);
      }
    }

    // ── /api/voice-enroll/:memberId ─────────────────────────────
    if (route === 'voice-enroll' && param && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await voiceEnroll(DB, env, request, param);
    }

    // ── /api/voice-identify ─────────────────────────────────────
    if (route === 'voice-identify' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_READ_ROLES);
      if (auth instanceof Response) return auth;
      return await voiceIdentify(DB, env, request);
    }

    // ── /api/voice-enrollment/:memberId ────────────────────────
    if (route === 'voice-enrollment' && param) {
      if (method === 'GET') {
        const auth = await requireKpscRole(DB, request, KPSC_READ_ROLES);
        if (auth instanceof Response) return auth;
        return await voiceGetEnrollment(DB, param);
      }
      if (method === 'DELETE') {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await voiceDeleteEnrollment(DB, param);
      }
    }

    // ── /api/voice-member-sync/:memberId ───────────────────────
    if (route === 'voice-member-sync' && param && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await voiceMemberSync(DB, param, body);
    }

    // ── /api/ai-secretary-meetings ─────────────────────────────
    if (route === 'ai-secretary-meetings') {
      if (method === 'POST' && param === 'audio-chunk') {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await uploadAiSecretaryAudioChunk(DB, env, request);
      }
      if (method === 'GET'  && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_READ_ROLES);
        if (auth instanceof Response) return auth;
        return await getAiSecretaryMeetings(DB, auth, url);
      }
      if (method === 'POST' && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await createAiSecretaryMeeting(DB, body, auth);
      }
      if (method === 'GET'  &&  param) {
        const auth = await requireKpscRole(DB, request, KPSC_READ_ROLES);
        if (auth instanceof Response) return auth;
        return await getAiSecretaryMeeting(DB, param, auth);
      }
      if (method === 'PUT'  &&  param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await updateAiSecretaryMeeting(DB, param, body, auth);
      }
      if (method === 'DELETE' && param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await deleteAiSecretaryMeeting(DB, param, auth);
      }
      if (method === 'POST' && parts[2] === 'reset-for-reprocess') {
        const auth = await requireKpscRole(DB, request, ['acting_chairman', 'general_secretary']);
        if (auth instanceof Response) return auth;
        return await resetAiSecretaryMeetingForReprocess(DB, param);
      }
      if (method === 'POST' && parts[2] === 'process') {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await processAiSecretaryMeeting(DB, param);
      }
      if (method === 'POST' && parts[2] === 'translate-plain-english') {
        const auth = await requireKpscRole(DB, request, KPSC_READ_ROLES);
        if (auth instanceof Response) return auth;
        return await translateAiSecretaryMeetingPlainEnglish(DB, env, param);
      }
      if (method === 'POST' && parts[2] === 'ai-proofread') {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await proofreadAiSecretaryMinutes(DB, env, param, body);
      }

      if (method === 'POST' && parts[2] === 'suggest-outcomes') {
        if (!param) return err('Missing meeting ID', 400);
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await suggestMeetingOutcomes(DB, env, param);
      }
      if (method === 'POST' && parts[2] === 'reconcile-insights') {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await reconcileAiSecretaryInsights(DB, env, param, body);
      }
      if (method === 'POST' && parts[2] === 'public-link') {
        const auth = await requireKpscRole(DB, request, KPSC_READ_ROLES);
        if (auth instanceof Response) return auth;
        return await createAiSecretaryMeetingPublicLink(DB, request, param);
      }
      if (method === 'POST' && parts[2] === 'revoke-public-link') {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await revokeAiSecretaryMeetingPublicLink(DB, param, auth);
      }
    }
    if (route === 'kpsc-public-minutes' && method === 'GET' && param) {
      return await getAiSecretaryMeetingPublicView(DB, param);
    }

    // ── /api/partnership-public (no auth — safe public data only) ─
    if (route === 'partnership-public' && method === 'GET') {
      return await getPartnershipPublic(DB);
    }

    // ── /api/admin ─────────────────────────────────────────────
    // Restore backup / Clear data / full reset are Finance-app IT-admin buttons, so this is a Finance route
    // (it used to demand a KPSC session, which the Finance app never sends, so every one of them failed).
    if (route === 'admin') {
      // The Clerk box's read-only automation key may download the full backup (its weekly copy to Google Drive,
      // box/appbackup-20261003); everything else here is the IT admin's.
      if (authz?.automation && method === 'GET' && param === 'backup') {
        await putSettingValue(DB, BOX_BACKUP_LAST_KEY, new Date().toISOString());
        return await adminBackupRoutes(context, DB, url, method, parts, body, { finance: { name: 'Clerk box weekly backup' } });
      }
      if (authz?.finance?.role !== 'it_admin') return finAuthErr('forbidden', 403, 'Only the IT administrator can do this.');
      if (method === 'POST' && param === 'clear')      return await adminClear(DB);
      if (method === 'POST' && param === 'clear-data') return await adminClearDataOnly(DB);
      if (method === 'POST' && param === 'import') return await adminImport(DB, body);
      return await adminBackupRoutes(context, DB, url, method, parts, body, authz);
    }

    // ── B5: /api/kpsc-followups ────────────────────────────────
    if (route === 'kpsc-followups') {
      if (method === 'GET' && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_READ_ROLES);
        if (auth instanceof Response) return auth;
        return await getFollowups(DB, url);
      }
      if (method === 'PATCH' && param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await patchFollowup(DB, param, body, auth);
      }
    }

    // ── Agenda Builder: /api/kpsc-agenda-notes ─────────────────
    if (route === 'kpsc-agenda-notes') {
      if (method === 'GET' && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await getAgendaNotes(DB);
      }
      if (method === 'POST' && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await createAgendaNote(DB, body, auth);
      }
      if (method === 'PUT' && param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await updateAgendaNote(DB, param, body);
      }
      if (method === 'DELETE' && param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await deleteAgendaNote(DB, param);
      }
    }

    // ── Agenda Builder: /api/kpsc-agenda-suggest ───────────────
    if (route === 'kpsc-agenda-suggest' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await suggestAgendaItems(DB, env, body);
    }

    // ── AI: Generate new-month blessing SMS ────────────────────
    if (route === 'kpsc-ai-newmonth-sms' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await aiGenerateNewMonthSms(DB, env);
    }

    // ── New Month SMS pending draft (auto-generated; see autoGenerateNewMonthDraft) ──
    if (route === 'kpsc-newmonth-draft') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      if (method === 'GET') {
        const upsert = (key, val) =>
          DB.prepare(`INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(key, val).run();
        const keys = ['kpsc_newmonth_sms_pending_draft','kpsc_newmonth_sms_draft_date','kpsc_newmonth_sms_draft_month','kpsc_newmonth_sms_draft_year'];
        const { results: rows } = await DB.prepare(`SELECT key,value FROM settings WHERE key IN (${keys.map(()=>'?').join(',')})`).bind(...keys).all();
        const m = {};
        for (const r of (rows||[])) m[r.key] = r.value;
        let draftStatus = null;
        try {
          const st = await getSettingValue(DB, 'kpsc_newmonth_draft_status');
          if (st) draftStatus = JSON.parse(st);
        } catch { /* status is advisory only */ }
        return ok({
          draft: String(m.kpsc_newmonth_sms_pending_draft || '').trim(),
          draftDate: String(m.kpsc_newmonth_sms_draft_date || ''),
          draftMonth: parseInt(m.kpsc_newmonth_sms_draft_month || '0', 10),
          draftYear: parseInt(m.kpsc_newmonth_sms_draft_year || '0', 10),
          draftStatus,
        });
      }
      if (method === 'POST') {
        const text = String(body?.draft || '').trim();
        if (!text) return err('draft text is required', 400);
        // Stamp the month this draft is meant for, so it can never be sent in
        // the wrong one. An edit to an existing draft keeps that draft's month;
        // a brand new one targets the next month still awaiting its send.
        const existing = await readNewMonthDraft(DB);
        let ty = existing.year, tm = existing.month;
        if (!ty || !tm) {
          const now = new Date();
          const y = now.getUTCFullYear(), m = now.getUTCMonth() + 1;
          const lastPeriod = await getSettingValue(DB, 'kpsc_newmonth_last_sent_period');
          if (lastPeriod === periodKey(y, m)) { tm = m === 12 ? 1 : m + 1; ty = m === 12 ? y + 1 : y; }
          else { tm = m; ty = y; }
        }
        await putSettingValue(DB, 'kpsc_newmonth_sms_pending_draft', text);
        await putSettingValue(DB, 'kpsc_newmonth_sms_draft_month', String(tm));
        await putSettingValue(DB, 'kpsc_newmonth_sms_draft_year', String(ty));
        return ok({ ok: true, draftMonth: tm, draftYear: ty });
      }
      if (method === 'DELETE') {
        await DB.prepare(`INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind('kpsc_newmonth_sms_pending_draft', '').run();
        return ok({ ok: true });
      }
    }

    // ── Agenda Builder: /api/kpsc-whatsapp-draft ───────────────
    if (route === 'kpsc-whatsapp-draft') {
      if (method === 'GET' && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await getWhatsappDrafts(DB);
      }
      if (method === 'POST' && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await createWhatsappDraft(DB, body, auth);
      }
      if (method === 'PUT' && param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await updateWhatsappDraft(DB, param, body);
      }
      if (method === 'DELETE' && param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await deleteWhatsappDraft(DB, param);
      }
      if (method === 'POST' && parts[2] === 'build') {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await buildWhatsappMessage(DB, env, param, body);
      }
      if (method === 'POST' && parts[2] === 'refine') {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await refineWhatsappMessage(DB, env, param, body);
      }
      if (method === 'POST' && parts[2] === 'finalize') {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await finalizeWhatsappDraft(DB, param, body, auth);
      }
      if (method === 'POST' && parts[2] === 'outcomes') {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await saveAgendaOutcomes(DB, param, body);
      }
    }

    // ── Agenda Builder: /api/kpsc-agenda-templates ─────────────
    if (route === 'kpsc-agenda-templates') {
      if (method === 'GET' && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await getAgendaTemplates(DB);
      }
      if (method === 'POST' && !param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await createAgendaTemplate(DB, body, auth);
      }
      if (method === 'PUT' && param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await updateAgendaTemplate(DB, param, body);
      }
      if (method === 'DELETE' && param) {
        const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
        if (auth instanceof Response) return auth;
        return await deleteAgendaTemplate(DB, param);
      }
    }

    // ── B5+B6: internal cron endpoints (Bearer CRON_SECRET) ────
    if (route === 'internal') {
      // run-followups / run-prebriefs are handled by the cronJobRunners() branch below.
      if (method === 'POST' && param === 'run-all')             return await runAllCronJobs(DB, env, request);
      // The clerk-watchdog Worker calls this the moment the box reports a changed balance; it runs
      // the bank sweep only (no sweep of the other jobs) and authenticates inside the runner.
      if (method === 'POST' && param === 'run-bank-recon' && request.headers.get('x-watchdog-token')) {
        return await runBankReconciliationSweep(DB, env, request);
      }
      // Every other run-* endpoint does its own job and then sweeps whatever
      // else has fallen overdue — see runSingleCronJob.
      if (method === 'POST' && cronJobRunners().some(([, ep]) => ep === param)) {
        return await runSingleCronJob(DB, env, request, param);
      }
      // The box's "Fix alignment" button (x-watchdog-token): plan, apply or undo adding a missing fixed quota to a satellite parish.
      if (method === 'POST' && param === 'satellite-align') return await satelliteAlign(DB, env, request, body);
      if (method === 'POST' && param === 'remittance-receipt') return await remittanceReceipt(DB, env, request, body);
      if (method === 'POST' && param === 'rrr-total') return await rrrTotal(DB, env, request, body);
      if (method === 'POST' && param === 'ingest-bank-charge-email') return await ingestBankChargeEmail(DB, env, request, body);
      if (method === 'POST' && param === 'kpsc-wake-test') return await kpscWakeTest(DB, env, request);
      if (method === 'POST' && param === 'kpsc-mail-webhook') return await kpscMailWebhook(DB, env, request, body);
      if (method === 'POST' && param === 'ingest-church-bank-charge-email') return await ingestChurchBankChargeEmail(DB, env, request, body);
    }

    // ── Bulk SMS to KPSC members (meeting notification) ────────────
    if (route === 'kpsc-sms-send' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await sendBulkMemberSms(DB, env, body, auth.name);
    }

    // ── Committee SMS composer (KPSC roster blast) ─────────────────
    if (route === 'kpsc-committee-sms') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      if (method === 'GET'  && param === 'recipients')    return await getCommitteeSmsRecipients(DB);
      if (method === 'POST' && param === 'adopt-phones')  return await adoptPartnerPhonesIntoRoster(DB);
      if (method === 'POST' && !param)                    return await sendCommitteeSms(DB, body, auth.name);
    }

    // ── Termii delivery status webhook (Feature 1) ──────────────────
    if (route === 'termii-webhook' && method === 'POST') {
      return await handleTermiiWebhook(DB, body, request, env);
    }

    // ── Termii balance check (Feature 13) ──────────────────────────
    if (route === 'kpsc-termii-balance' && method === 'GET') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await getTermiiBalance(DB);
    }

    // ── Backfill delivery status for previously-stuck SMS (Feature 1) ──
    if (route === 'kpsc-sms-reconcile-delivery' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      const result = await reconcileSmsDeliveryStatus(DB);
      return result.ok === false ? err(result.error, 400) : ok(result);
    }

    // ── Test SMS (Feature 14) ───────────────────────────────────────
    if (route === 'kpsc-sms-test' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await sendTestSms(DB, body, auth.name);
    }

    // ── SMS Analytics (Feature 12) ──────────────────────────────────
    if (route === 'kpsc-sms-analytics' && method === 'GET') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await getSmsAnalytics(DB, url);
    }

    // ── SMS Logs / Outbox: per-message log + scheduler health ───────
    if (route === 'kpsc-sms-logs' && method === 'GET') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await getSmsLogs(DB, url);
    }
    // Manual "Run payment reminders now" trigger (bypasses send-day/window).
    if (route === 'kpsc-run-reminders-now' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      const summary = await executeReminderRun(DB, {
        trigger: 'manual', force: true, ignoreWindow: true,
        sentBy: auth?.name || 'manual',
      });
      return ok(summary);
    }
    // Retry a single failed SMS log row (or all failed for a month).
    if (route === 'kpsc-sms-retry' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      return await retrySmsLog(DB, body, auth);
    }

    // ── SMS Templates (Feature 11) ──────────────────────────────────
    if (route === 'kpsc-sms-templates') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      if (method === 'GET' && !param)  return await getSmsTemplates(DB);
      if (method === 'POST' && !param) return await createSmsTemplate(DB, body, auth);
      if (method === 'PUT' && param)   return await updateSmsTemplate(DB, param, body);
      if (method === 'DELETE' && param) return await deleteSmsTemplate(DB, param);
    }

    // ── Scheduled SMS Blast (Feature 10) ────────────────────────────
    if (route === 'kpsc-scheduled-sms') {
      const auth = await requireKpscRole(DB, request, KPSC_WRITE_ROLES);
      if (auth instanceof Response) return auth;
      if (method === 'GET' && !param)   return await getScheduledSms(DB);
      if (method === 'POST' && !param)  return await createScheduledSms(DB, body, auth);
      if (method === 'DELETE' && param) return await deleteScheduledSms(DB, param);
    }

    // ── KPSC Policy: public read + admin write ──────────────────
    if (route === 'kpsc-policy') {
      // Public GET current version — no auth needed
      if (method === 'GET' && !param) {
        const type = url.searchParams.get('type') || '';
        if (type !== 'welfare' && type !== 'byelaw') return err('type must be welfare or byelaw', 400);
        return await getPolicyCurrentVersion(DB, type);
      }
      // Public GET summary strings for login page cards — no auth
      if (method === 'GET' && param === 'summary') {
        return await getPolicySummaries(DB);
      }
      // Admin: GET version history
      if (method === 'GET' && param === 'versions') {
        const auth = await requireKpscRole(DB, request, ['acting_chairman', 'it_admin', 'general_secretary']);
        if (auth instanceof Response) return auth;
        const type = url.searchParams.get('type') || '';
        return await getPolicyVersionHistory(DB, type);
      }
      // Admin: Publish new version
      if (method === 'POST' && !param) {
        const auth = await requireKpscRole(DB, request, ['acting_chairman', 'it_admin', 'general_secretary']);
        if (auth instanceof Response) return auth;
        return await publishPolicyVersion(DB, body, auth);
      }
      // Admin: Rollback to a previous version (creates new version)
      if (method === 'POST' && param === 'rollback') {
        const auth = await requireKpscRole(DB, request, ['acting_chairman', 'it_admin', 'general_secretary']);
        if (auth instanceof Response) return auth;
        return await rollbackPolicyVersion(DB, body, auth);
      }
      // Admin: AI format raw text into structured markdown
      if (method === 'POST' && param === 'ai-format') {
        const auth = await requireKpscRole(DB, request, ['acting_chairman', 'it_admin', 'general_secretary']);
        if (auth instanceof Response) return auth;
        return await aiFormatPolicyText(DB, env, body);
      }
      // Fetch a public URL and extract readable text for import
      if (method === 'POST' && param === 'fetch-url') {
        const auth = await requireKpscRole(DB, request, ['acting_chairman', 'it_admin', 'general_secretary']);
        if (auth instanceof Response) return auth;
        return await fetchPolicyUrl(body);
      }
    }

    // ── KPSC Amendment workflow ─────────────────────────────────
    if (route === 'kpsc-amendment-preview' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_ADMIN_ROLES);
      if (auth instanceof Response) return auth;
      return await amendmentPreview(DB, env, body);
    }
    if (route === 'kpsc-amendment-apply' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_ADMIN_ROLES);
      if (auth instanceof Response) return auth;
      return await amendmentApply(DB, env, body, auth);
    }
    if (route === 'kpsc-amendment-proofread' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_ADMIN_ROLES);
      if (auth instanceof Response) return auth;
      return await amendmentProofread(DB, env, body);
    }

    // ── B6: scheduled_for field on ai-secretary-meetings ───────
    // (handled inline in updateAiSecretaryMeeting via body.scheduledFor)

    // ── /api/kpsc-income-review  (GET — income awaiting confirmation + cash in hand) ──
    if (route === 'kpsc-income-review' && method === 'GET') {
      const auth = await requireKpscRole(DB, request, KPSC_FINANCE_ROLES);
      if (auth instanceof Response) return auth;
      return await getKpscIncomeReview(DB);
    }

    // ── /api/kpsc-finance-confirm  (POST — Acting Chairman / Treasurer sign off on income entries) ──
    if (route === 'kpsc-finance-confirm' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_INCOME_REVIEW_ROLES);
      if (auth instanceof Response) return auth;
      return await confirmKpscFinanceEntries(DB, body, auth);
    }

    // ── /api/kpsc-cash-deposit  (POST — Acting Chairman / Treasurer mark a holder's cash as banked) ──
    if (route === 'kpsc-cash-deposit' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_INCOME_REVIEW_ROLES);
      if (auth instanceof Response) return auth;
      return await depositKpscCashForHolder(DB, body, auth);
    }

    // ── "Where the money is": investments / money owed, bank position, alert matches ──
    if (route === 'kpsc-holdings' && method === 'GET') {
      const auth = await requireKpscRole(DB, request, KPSC_FINANCE_ROLES);
      if (auth instanceof Response) return auth;
      return await listKpscHoldings(DB);
    }
    if (route === 'kpsc-holdings' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_INCOME_REVIEW_ROLES);
      if (auth instanceof Response) return auth;
      return await saveKpscHolding(DB, body, auth);
    }
    if (route === 'kpsc-holdings-delete' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_INCOME_REVIEW_ROLES);
      if (auth instanceof Response) return auth;
      return await deleteKpscHolding(DB, body, auth);
    }
    if (route === 'kpsc-bank-position' && method === 'GET') {
      const auth = await requireKpscRole(DB, request, KPSC_FINANCE_ROLES);
      if (auth instanceof Response) return auth;
      return await getKpscBankPosition(DB);
    }
    if (route === 'kpsc-bank-balance' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_INCOME_REVIEW_ROLES);
      if (auth instanceof Response) return auth;
      return await saveKpscManualBankBalance(DB, body, auth);
    }
    if (route === 'kpsc-alert-matches' && method === 'GET') {
      const auth = await requireKpscRole(DB, request, KPSC_FINANCE_ROLES);
      if (auth instanceof Response) return auth;
      return await getKpscAlertMatches(DB);
    }
    if (route === 'kpsc-bank-attention' && method === 'GET') {
      const auth = await requireKpscRole(DB, request, KPSC_FINANCE_ROLES);
      if (auth instanceof Response) return auth;
      return await getKpscAlertsNeedingAttention(DB);
    }
    if (route === 'kpsc-bank-attention-done' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_INCOME_REVIEW_ROLES);
      if (auth instanceof Response) return auth;
      return await dismissKpscAlert(DB, body, auth);
    }


    // ── /api/kpsc-signoff-correction  (POST — reverse an incorrect sign-off; see
    //    applyKpscSignoffCorrection. Explicit invocation only; never runs on sign-in) ──
    if (route === 'kpsc-signoff-correction' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_INCOME_REVIEW_ROLES);
      if (auth instanceof Response) return auth;
      const result = await applyKpscSignoffCorrection(DB, body, auth.name);
      if (result.error) return err(result.error, 400);
      return ok(result);
    }

    // ── /api/kpsc-cash-reassign  (POST — reassign a lot to a different holder) ──
    if (route === 'kpsc-cash-reassign' && method === 'POST') {
      const auth = await requireKpscRole(DB, request, KPSC_FINANCE_ROLES);
      if (auth instanceof Response) return auth;
      return await reassignCashHolder(DB, body, auth);
    }

    // ── /api/partnership-og-image  (public — serves stored OG image) ──
    if (route === 'partnership-og-image' && method === 'GET') {
      return await serveStoredImage(DB, 'partnership_og_image', '/icons/og-partnership.png');
    }

    // ── /api/partnership-favicon  (public — serves stored favicon) ────
    if (route === 'partnership-favicon' && method === 'GET') {
      return await serveStoredImage(DB, 'partnership_favicon', '/kpsc/icons/icon.svg');
    }

    // ── /api/partnership-pledge  (public POST — log WhatsApp pledge intent) ──
    if (route === 'partnership-pledge' && method === 'POST') {
      const { name, phone, location, amount, public_listing } = body || {};
      if (!name || !phone) return err('name and phone are required', 400);
      const pledgeId = newId('pl');
      await DB.prepare(
        `INSERT INTO kpsc_partnership_pledges (id, full_name, phone, location, amount, public_listing, created_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
      ).bind(pledgeId, String(name).trim(), String(phone).trim(), String(location || '').trim(),
             parseFloat(amount) || 0, public_listing ? 1 : 0).run();
      return ok({ ok: true });
    }

    // ── /api/partnership-pledges  (KPSC auth GET — read pledge inbox) ────
    if (route === 'partnership-pledges' && method === 'GET') {
      const auth = await requireKpscRole(DB, request, KPSC_READ_ROLES);
      if (auth instanceof Response) return auth;
      const { results } = await DB.prepare(
        `SELECT id, full_name, phone, location, amount, public_listing, created_at
         FROM kpsc_partnership_pledges ORDER BY created_at DESC LIMIT 200`
      ).all();
      return ok({ pledges: results || [] });
    }

    // ── /api/partnership-feedback  (public POST — feedback/suggestions) ──
    if (route === 'partnership-feedback' && method === 'POST') {
      const { message, name, contact } = body || {};
      if (!message || !String(message).trim()) return err('message is required', 400);
      const fbId = newId('fb');
      await DB.prepare(
        `INSERT INTO kpsc_partnership_feedback (id, message, name, contact, created_at) VALUES (?, ?, ?, ?, datetime('now'))`
      ).bind(fbId, String(message).trim().slice(0, 1000), String(name || '').trim().slice(0, 200), String(contact || '').trim().slice(0, 100)).run();
      return ok({ ok: true });
    }

    // ── /api/partnership-feedback  (KPSC auth GET — read feedback inbox) ──
    if (route === 'partnership-feedback' && method === 'GET') {
      const auth = await requireKpscRole(DB, request, KPSC_READ_ROLES);
      if (auth instanceof Response) return auth;
      const { results } = await DB.prepare(
        `SELECT id, message, name, contact, created_at FROM kpsc_partnership_feedback ORDER BY created_at DESC LIMIT 200`
      ).all();
      return ok({ feedback: results || [] });
    }

    // ── /api/report-share ─────────────────────────────────────
    if (route === 'report-share') {
      if (method === 'POST' && !param) return await createSharedReport(DB, body);
      if (method === 'GET'  &&  param) return await getSharedReport(DB, param);
    }

    // ── /api/automations/{health,config} ─────────────────────────
    if (route === 'automations') return await handleAutomations(env, authz, method, param, body);

    // ── /api/bank-recon/{entries,statement} ───────────────────────
    if (route === 'bank-recon') return await handleBankRecon(DB, env, authz, method, parts, body);

    return err(`Route not found: ${method} /api/${path}`, 404);

  } catch (e) {
    console.error(`[API Error] ${method} /api/${path}:`, e.message, e.stack);
    return err(`Server error: ${e.message}`);
  }
}

// ── AUTOMATIONS (server-side proxy to the Clerk Watchdog Worker) ──────
// The box's watchdog token (env.CLERK_WATCHDOG_TOKEN, a secret) is attached
// to every Worker call here and never returned to the browser. it_admin gets
// full read/write; accountant gets read-only, with /config filtered down to
// their own people/routing rows. Everyone else — including the automation
// read-key and KPSC sessions, neither of which carries a Finance role — is
// refused before any Worker call is made.
const CLERK_WATCHDOG_DEFAULT_URL = 'https://clerk-watchdog.decan-inv.workers.dev';
const CLERK_WATCHDOG_TIMEOUT_MS = 10000;

async function callClerkWatchdog(env, path, { method = 'GET', body } = {}) {
  const token = String(env?.CLERK_WATCHDOG_TOKEN || '').trim();
  if (!token) return { errorResponse: err('The Clerk box service is not configured for this deployment.', 503) };
  const base = String(env?.CLERK_WATCHDOG_URL || CLERK_WATCHDOG_DEFAULT_URL).replace(/\/$/, '');
  const headers = { 'x-watchdog-token': token };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(CLERK_WATCHDOG_TIMEOUT_MS) : undefined,
    });
    // A 401 here means the Worker rejected OUR token; passing it through would
    // look like the user's own sign-in expired.
    if (res.status === 401) {
      return { errorResponse: err('The Clerk box service did not accept this app\'s key. Check CLERK_WATCHDOG_TOKEN.', 502) };
    }
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (data === null) return { errorResponse: err('The Clerk box service sent an unreadable reply. Try again in a minute.', 502) };
    return { status: res.status, data };
  } catch (e) {
    return { errorResponse: err('Could not reach the Clerk box service. Try again in a minute.', 502) };
  }
}

function passThroughWorkerJson(result) {
  return new Response(JSON.stringify(result.data), { status: result.status, headers: CORS_HEADERS });
}

// Accountant view of GET /config: only their own people/routing rows, the
// automations block dropped entirely, parishes unchanged, marked read_only.
function filterAutomationsConfigForRole(workerData, role) {
  const cfg = (workerData && typeof workerData.config === 'object' && workerData.config) || {};
  const people = Array.isArray(cfg.people) ? cfg.people.filter(p => p && p.app_role === role) : [];
  const keys = new Set(people.map(p => p.key));
  const srcRouting = (cfg.routing && typeof cfg.routing === 'object') ? cfg.routing : {};
  const routing = {};
  for (const [msgType, perPerson] of Object.entries(srcRouting)) {
    const filtered = {};
    if (perPerson && typeof perPerson === 'object') {
      for (const [personKey, val] of Object.entries(perPerson)) {
        if (keys.has(personKey)) filtered[personKey] = val;
      }
    }
    routing[msgType] = filtered;
  }
  return {
    ...workerData,
    config: {
      people,
      parishes: Array.isArray(cfg.parishes) ? cfg.parishes : [],
      routing,
      read_only: true,
    },
  };
}

async function handleAutomations(env, authz, method, param, body) {
  // The automation read-key and KPSC sessions never carry a Finance role.
  if (!authz?.finance) {
    return err('Automations are only available to signed-in Finance users.', 403);
  }
  if (param !== 'health' && param !== 'config' && param !== 'test-alert') {
    return err(`Route not found: ${method} /api/automations/${param || ''}`, 404);
  }
  const role = authz.finance.role;
  if (role !== 'it_admin' && role !== 'accountant') {
    return err('Your role is not permitted to view automations.', 403);
  }

  if (param === 'health') {
    if (method !== 'GET') return err(`Route not found: ${method} /api/automations/health`, 404);
    const r = await callClerkWatchdog(env, '/health');
    if (r.errorResponse) return r.errorResponse;
    return passThroughWorkerJson(r);
  }

  if (param === 'test-alert') {
    if (method !== 'POST') return err(`Route not found: ${method} /api/automations/test-alert`, 404);
    if (role !== 'it_admin') return err('Only the IT administrator can send a test alert.', 403);
    const r = await callClerkWatchdog(env, '/test-alert', { method: 'POST' });
    if (r.errorResponse) return r.errorResponse;
    return passThroughWorkerJson(r);
  }

  // param === 'config'
  if (method === 'GET') {
    const r = await callClerkWatchdog(env, '/config');
    if (r.errorResponse) return r.errorResponse;
    if (r.status !== 200 || role === 'it_admin') return passThroughWorkerJson(r);
    return ok(filterAutomationsConfigForRole(r.data, role));
  }
  if (method === 'PUT') {
    if (role !== 'it_admin') return err('Only the IT administrator can change automations settings.', 403);
    const r = await callClerkWatchdog(env, '/config', {
      method: 'PUT',
      body: { config: body?.config, base_version: body?.base_version },
    });
    if (r.errorResponse) return r.errorResponse;
    return passThroughWorkerJson(r);
  }
  return err(`Route not found: ${method} /api/automations/config`, 404);
}

// ── INIT ─────────────────────────────────────────────────────────
async function handleInit(DB) {
  // All CREATE TABLE statements — safe to run multiple times (IF NOT EXISTS)
  const createTables = [
    APP_SECRETS_DDL,
    AUTH_THROTTLE_DDL,
    `CREATE TABLE IF NOT EXISTS users (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      role        TEXT NOT NULL,
      pin         TEXT NOT NULL,
      email       TEXT DEFAULT '',
      created_at  TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS income (
      id                    TEXT PRIMARY KEY,
      date                  TEXT NOT NULL,
      members_tithe         REAL DEFAULT 0,
      ministers_tithe       REAL DEFAULT 0,
      thanksgiving          REAL DEFAULT 0,
      sunday_school         REAL DEFAULT 0,
      slo                   REAL DEFAULT 0,
      crm                   REAL DEFAULT 0,
      workers_offering      REAL DEFAULT 0,
      first_fruit           REAL DEFAULT 0,
      children_offering     REAL DEFAULT 0,
      weekend_offering      REAL DEFAULT 0,
      holy_communion_offering REAL DEFAULT 0,
      custom_collections    TEXT DEFAULT '',
      total_collection      REAL DEFAULT 0,
      bank_transfer_amount  REAL DEFAULT 0,
      direct_petty_cash     REAL DEFAULT 0,
      source                TEXT DEFAULT 'sunday_collection',
      payment_method        TEXT DEFAULT '',
      donor_name            TEXT DEFAULT '',
      usher                 TEXT DEFAULT '',
      recorded_by           TEXT DEFAULT '',
      deposit_confirmed     INTEGER DEFAULT 0,
      teller_no             TEXT DEFAULT '',
      deposited_by          TEXT DEFAULT '',
      deposit_date          TEXT DEFAULT '',
      notes                 TEXT DEFAULT '',
      created_at            TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS expenses (
      id               TEXT PRIMARY KEY,
      date             TEXT NOT NULL,
      category         TEXT NOT NULL DEFAULT '',
      subcategory      TEXT DEFAULT '',
      description      TEXT NOT NULL DEFAULT '',
      amount           REAL DEFAULT 0,
      receipt_no       TEXT DEFAULT '',
      receipt_image    TEXT DEFAULT '',
      receipt_file_name TEXT DEFAULT '',
      payment_method   TEXT DEFAULT 'petty_cash',
      notes            TEXT DEFAULT '',
      recorded_by      TEXT DEFAULT '',
      petty_ref        TEXT DEFAULT '',
      status           TEXT DEFAULT 'approved',
      bank_amount      REAL DEFAULT 0,
      cash_amount      REAL DEFAULT 0,
      petty_amount     REAL DEFAULT 0,
      no_receipt       INTEGER DEFAULT 0,
      created_at       TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS petty_cash (
      id                TEXT PRIMARY KEY,
      type              TEXT DEFAULT 'request',
      purpose           TEXT NOT NULL DEFAULT '',
      amount            REAL DEFAULT 0,
      actual_amount     REAL DEFAULT 0,
      original_amount   REAL DEFAULT 0,
      category          TEXT DEFAULT '',
      date_needed       TEXT DEFAULT '',
      notes             TEXT DEFAULT '',
      requested_by      TEXT DEFAULT '',
      approved_by       TEXT DEFAULT '',
      approved_at       TEXT DEFAULT '',
      rejected_by       TEXT DEFAULT '',
      rejection_reason  TEXT DEFAULT '',
      rejected_at       TEXT DEFAULT '',
      receipt_no        TEXT DEFAULT '',
      settled_at        TEXT DEFAULT '',
      settled_by        TEXT DEFAULT '',
      change_returned   REAL DEFAULT 0,
      vendor            TEXT DEFAULT '',
      reference         TEXT DEFAULT '',
      authorized_by     TEXT DEFAULT '',
      status            TEXT DEFAULT 'pending_approval',
      payment_method    TEXT DEFAULT '',
      bank_amount       REAL DEFAULT 0,
      cash_amount       REAL DEFAULT 0,
      expense_refs      TEXT DEFAULT '',
      no_receipt        INTEGER DEFAULT 0,
      created_at        TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS petty_config (
      id            TEXT PRIMARY KEY DEFAULT 'main',
      float_amount  REAL DEFAULT 50000,
      max_float     REAL DEFAULT 50000
    )`,
    `CREATE TABLE IF NOT EXISTS remittances (
      id            TEXT PRIMARY KEY,
      label         TEXT NOT NULL DEFAULT '',
      amount        REAL DEFAULT 0,
      paid_date     TEXT DEFAULT '',
      reference     TEXT DEFAULT '',
      authorized_by TEXT DEFAULT '',
      status        TEXT DEFAULT 'paid',
      bank_amount   REAL DEFAULT 0,
      cash_amount   REAL DEFAULT 0,
      satellite_fund_ref TEXT DEFAULT '',
      created_at    TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS cash_transactions (
      id                TEXT PRIMARY KEY,
      type              TEXT NOT NULL DEFAULT '',
      date              TEXT NOT NULL DEFAULT '',
      amount            REAL DEFAULT 0,
      description       TEXT DEFAULT '',
      reference         TEXT DEFAULT '',
      authorized_by     TEXT DEFAULT '',
      recorded_by       TEXT DEFAULT '',
      deposit_method    TEXT DEFAULT '',
      income_ref        TEXT DEFAULT '',
      destination       TEXT DEFAULT '',
      created_at        TEXT DEFAULT (datetime('now'))
    )`,
    // Satellite / zone pass-through fund: money the parish receives from and remits
    // on behalf of its three satellite parishes (Province remittance contributions +
    // joint area/zone payments). This is custodial/agency money — never this parish's
    // own income or expense — so it lives in its own table, entirely separate from
    // `income` and `expenses`, and is never summed into either total. One combined
    // pool (no per-satellite-parish balances); `note` carries a free-text trail
    // (e.g. "Parish A – July remittance"). `bank_ref` links to the mirrored
    // cash_transactions row so the bank balance stays accurate — see satellite-funds
    // endpoints below.
    `CREATE TABLE IF NOT EXISTS satellite_funds (
      id            TEXT PRIMARY KEY,
      date          TEXT NOT NULL DEFAULT '',
      direction     TEXT NOT NULL DEFAULT 'in',
      amount        REAL DEFAULT 0,
      purpose       TEXT DEFAULT 'other',
      note          TEXT DEFAULT '',
      reference     TEXT DEFAULT '',
      recorded_by   TEXT DEFAULT '',
      bank_ref      TEXT DEFAULT '',
      channel       TEXT DEFAULT 'bank',
      petty_ref     TEXT DEFAULT '',
      created_at    TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS audit_log (
      id        TEXT PRIMARY KEY,
      type      TEXT NOT NULL DEFAULT '',
      detail    TEXT NOT NULL DEFAULT '',
      by_user   TEXT DEFAULT '',
      ts        TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS attendance_weeks (
      id            TEXT PRIMARY KEY,
      week_end      TEXT NOT NULL UNIQUE,
      week_start    TEXT NOT NULL,
      status        TEXT DEFAULT 'draft',
      data          TEXT DEFAULT '{}',
      updated_by    TEXT DEFAULT '',
      updated_at    TEXT DEFAULT '',
      submitted_by  TEXT DEFAULT '',
      submitted_at  TEXT DEFAULT '',
      locked_at     TEXT DEFAULT '',
      locked_by     TEXT DEFAULT '',
      income_ref    TEXT DEFAULT '',
      created_at    TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS attendance_further (
      period_end   TEXT PRIMARY KEY,
      period_start TEXT DEFAULT '',
      data         TEXT DEFAULT '{}',
      updated_by   TEXT DEFAULT '',
      updated_at   TEXT DEFAULT '',
      created_at   TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT ''
    )`,
    `CREATE TABLE IF NOT EXISTS notifications (
      id      TEXT PRIMARY KEY,
      title   TEXT NOT NULL DEFAULT '',
      body    TEXT NOT NULL DEFAULT '',
      type    TEXT DEFAULT 'info',
      is_read INTEGER DEFAULT 0,
      ts      TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS ai_secretary_meetings (
      id                TEXT PRIMARY KEY,
      title             TEXT NOT NULL DEFAULT '',
      meeting_type      TEXT DEFAULT 'routine',
      meeting_date      TEXT DEFAULT '',
      status            TEXT DEFAULT 'draft',
      participants_json TEXT DEFAULT '[]',
      transcript_text   TEXT DEFAULT '',
      summary_short     TEXT DEFAULT '',
      summary_long      TEXT DEFAULT '',
      minutes_markdown  TEXT DEFAULT '',
      resolutions_json  TEXT DEFAULT '[]',
      action_items_json TEXT DEFAULT '[]',
      policy_flags_json TEXT DEFAULT '[]',
      suggested_projects_json TEXT DEFAULT '[]',
      plain_english_minutes_md TEXT DEFAULT '',
      created_by        TEXT DEFAULT '',
      created_by_account_id TEXT DEFAULT '',
      started_at        TEXT DEFAULT '',
      ended_at          TEXT DEFAULT '',
      scheduled_for     TEXT,
      pre_brief_markdown TEXT,
      pre_brief_generated_at TEXT,
      reviewed_at       TEXT DEFAULT '',
      reviewed_by       TEXT DEFAULT '',
      public_share_token TEXT DEFAULT '',
      processed_at      TEXT DEFAULT '',
      venue             TEXT DEFAULT '',
      created_at        TEXT DEFAULT (datetime('now')),
      deleted_at        TEXT DEFAULT '',
      deleted_by        TEXT DEFAULT ''
    )`,
    `CREATE TABLE IF NOT EXISTS kpsc_accounts (
      id                TEXT PRIMARY KEY,
      name              TEXT NOT NULL,
      role              TEXT NOT NULL DEFAULT 'committee_viewer',
      pin               TEXT NOT NULL,
      status            TEXT NOT NULL DEFAULT 'active',
      must_change_pin   INTEGER DEFAULT 1,
      last_login_at     TEXT DEFAULT '',
      created_at        TEXT DEFAULT (datetime('now')),
      updated_at        TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS kpsc_partners (
      id                  TEXT PRIMARY KEY,
      full_name           TEXT NOT NULL DEFAULT '',
      phone               TEXT DEFAULT '',
      partnership_type    TEXT NOT NULL DEFAULT 'gods_kingdom_partner',
      start_date          TEXT DEFAULT '',
      monthly_pledge      REAL DEFAULT 0,
      status              TEXT NOT NULL DEFAULT 'active',
      reminder_preference TEXT DEFAULT 'sms',
      notes               TEXT DEFAULT '',
      created_by          TEXT DEFAULT '',
      created_at          TEXT DEFAULT (datetime('now')),
      updated_at          TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS kpsc_partner_payments (
      id            TEXT PRIMARY KEY,
      partner_id    TEXT NOT NULL,
      year          INTEGER NOT NULL,
      month         INTEGER NOT NULL,
      amount        REAL DEFAULT 0,
      expected_amount REAL DEFAULT 0,
      payment_type  TEXT NOT NULL DEFAULT 'monthly_pledge',
      source        TEXT DEFAULT 'partnership',
      paid          INTEGER DEFAULT 1,
      paid_at       TEXT DEFAULT '',
      reference     TEXT DEFAULT '',
      recorded_by   TEXT DEFAULT '',
      notes         TEXT DEFAULT '',
      created_at    TEXT DEFAULT (datetime('now')),
      updated_at    TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS kpsc_finance_entries (
      id               TEXT PRIMARY KEY,
      date             TEXT NOT NULL DEFAULT '',
      entry_type       TEXT NOT NULL DEFAULT 'income',
      category         TEXT NOT NULL DEFAULT '',
      sub_category     TEXT DEFAULT '',
      amount           REAL DEFAULT 0,
      payment_method   TEXT DEFAULT '',
      reference        TEXT DEFAULT '',
      narration        TEXT DEFAULT '',
      partner_id       TEXT DEFAULT '',
      recorded_by      TEXT DEFAULT '',
      approved_by      TEXT DEFAULT '',
      approval_status  TEXT DEFAULT 'recorded',
      attachment_name  TEXT DEFAULT '',
      created_at       TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS kpsc_reminders (
      id            TEXT PRIMARY KEY,
      partner_id    TEXT NOT NULL DEFAULT '',
      channel       TEXT NOT NULL DEFAULT 'sms',
      message       TEXT NOT NULL DEFAULT '',
      status        TEXT NOT NULL DEFAULT 'queued',
      year          INTEGER NOT NULL,
      month         INTEGER NOT NULL,
      sent_by       TEXT DEFAULT '',
      sent_at       TEXT DEFAULT '',
      created_at    TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS kpsc_reconciliation_runs (
      id                TEXT PRIMARY KEY,
      statement_year    INTEGER NOT NULL,
      statement_month   INTEGER NOT NULL,
      statement_items_json TEXT DEFAULT '[]',
      result_json       TEXT DEFAULT '{}',
      created_by        TEXT DEFAULT '',
      created_at        TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS kpsc_projects (
      id               TEXT PRIMARY KEY,
      title            TEXT NOT NULL DEFAULT '',
      description      TEXT DEFAULT '',
      estimated_cost   REAL DEFAULT 0,
      actual_cost      REAL DEFAULT 0,
      status           TEXT DEFAULT 'proposed',
      priority         TEXT DEFAULT 'medium',
      target_date      TEXT DEFAULT '',
      source_meeting_id TEXT DEFAULT '',
      source           TEXT DEFAULT 'manual',
      notes            TEXT DEFAULT '',
      created_by       TEXT DEFAULT '',
      created_at       TEXT DEFAULT (datetime('now')),
      updated_at       TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS kpsc_sessions (
      id          TEXT PRIMARY KEY,
      account_id  TEXT NOT NULL,
      expires_at  INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS kpsc_members (
      id                    TEXT PRIMARY KEY,
      name                  TEXT NOT NULL DEFAULT '',
      grp                   TEXT NOT NULL DEFAULT 'men',
      position              TEXT DEFAULT '',
      azureSpeakerProfileId TEXT DEFAULT '',
      voice_embedding       BLOB,
      voice_enrolled_at     TEXT,
      voice_sample_count    INTEGER DEFAULT 0
    )`,
    // B5: follow-up nudge queue
    `CREATE TABLE IF NOT EXISTS kpsc_followups (
      id               TEXT PRIMARY KEY,
      meeting_id       TEXT NOT NULL,
      action_id        TEXT NOT NULL,
      assignee         TEXT,
      task             TEXT,
      due_date         TEXT,
      draft_message    TEXT NOT NULL DEFAULT '',
      status           TEXT NOT NULL DEFAULT 'pending',
      generated_at     TEXT DEFAULT (datetime('now')),
      approved_at      TEXT,
      approved_by      TEXT,
      UNIQUE(meeting_id, action_id)
    )`,
    `CREATE TABLE IF NOT EXISTS kpsc_action_items (
      id          TEXT PRIMARY KEY,
      task        TEXT NOT NULL,
      assignee    TEXT DEFAULT '',
      created_by  TEXT DEFAULT '',
      meeting_id  TEXT DEFAULT '',
      due_date    TEXT DEFAULT '',
      status      TEXT DEFAULT 'pending',
      priority    TEXT DEFAULT 'medium',
      notes       TEXT DEFAULT '',
      project_id  TEXT DEFAULT '',
      created_at  TEXT DEFAULT (datetime('now')),
      updated_at  TEXT DEFAULT (datetime('now'))
    )`,
    // ── Agenda Builder ──────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS kpsc_agenda_notes (
      id          TEXT PRIMARY KEY,
      text        TEXT NOT NULL DEFAULT '',
      source      TEXT DEFAULT 'typed',
      tag         TEXT DEFAULT 'general',
      is_used     INTEGER DEFAULT 0,
      created_by  TEXT DEFAULT '',
      created_at  TEXT DEFAULT (datetime('now')),
      updated_at  TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS kpsc_whatsapp_drafts (
      id                  TEXT PRIMARY KEY,
      agenda_items_json   TEXT DEFAULT '[]',
      meeting_title       TEXT DEFAULT '',
      meeting_date        TEXT DEFAULT '',
      meeting_time        TEXT DEFAULT '',
      venue               TEXT DEFAULT '',
      urgency             TEXT DEFAULT 'normal',
      tag_all             INTEGER DEFAULT 0,
      message_text        TEXT DEFAULT '',
      status              TEXT DEFAULT 'draft',
      linked_meeting_id   TEXT DEFAULT '',
      created_by          TEXT DEFAULT '',
      created_at          TEXT DEFAULT (datetime('now')),
      updated_at          TEXT DEFAULT (datetime('now'))
    )`,
    // Agenda Templates: reusable agenda structures for recurring meetings
    `CREATE TABLE IF NOT EXISTS kpsc_agenda_templates (
      id          TEXT PRIMARY KEY,
      title       TEXT NOT NULL DEFAULT '',
      items_json  TEXT DEFAULT '[]',
      created_by  TEXT DEFAULT '',
      created_at  TEXT DEFAULT (datetime('now')),
      updated_at  TEXT DEFAULT (datetime('now'))
    )`,
    // SMS Templates library: named reusable message templates with {{variable}} support
    `CREATE TABLE IF NOT EXISTS kpsc_sms_templates (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL DEFAULT '',
      body        TEXT NOT NULL DEFAULT '',
      created_by  TEXT DEFAULT '',
      created_at  TEXT DEFAULT (datetime('now')),
      updated_at  TEXT DEFAULT (datetime('now'))
    )`,
    // Cron run log: one row per automated SMS job invocation, so the portal can
    // show whether the scheduler actually fired, whether today was a send day,
    // and what the outcome was (sent/failed/skipped + reason).
    `CREATE TABLE IF NOT EXISTS kpsc_cron_runs (
      id            TEXT PRIMARY KEY,
      job           TEXT NOT NULL DEFAULT '',
      ran_at        TEXT NOT NULL DEFAULT '',
      is_send_day   INTEGER DEFAULT 0,
      window_ok     INTEGER DEFAULT 1,
      sent          INTEGER DEFAULT 0,
      failed        INTEGER DEFAULT 0,
      skipped       INTEGER DEFAULT 0,
      total         INTEGER DEFAULT 0,
      trigger       TEXT DEFAULT 'cron',
      reason        TEXT DEFAULT '',
      created_at    TEXT DEFAULT (datetime('now'))
    )`,
    // Scheduled SMS blasts: a composer queue that the cron fires at the right time
    `CREATE TABLE IF NOT EXISTS kpsc_scheduled_sms (
      id            TEXT PRIMARY KEY,
      message       TEXT NOT NULL DEFAULT '',
      send_at       TEXT NOT NULL DEFAULT '',
      recipients    TEXT DEFAULT 'all_members',
      status        TEXT DEFAULT 'pending',
      sent_count    INTEGER DEFAULT 0,
      failed_count  INTEGER DEFAULT 0,
      created_by    TEXT DEFAULT '',
      created_at    TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS kpsc_partnership_pledges (
      id             TEXT PRIMARY KEY,
      full_name      TEXT NOT NULL DEFAULT '',
      phone          TEXT NOT NULL DEFAULT '',
      location       TEXT DEFAULT '',
      amount         REAL DEFAULT 0,
      public_listing INTEGER DEFAULT 0,
      created_at     TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS kpsc_partnership_feedback (
      id         TEXT PRIMARY KEY,
      message    TEXT NOT NULL DEFAULT '',
      name       TEXT DEFAULT '',
      contact    TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS kpsc_finance_report_tokens (
      id         TEXT PRIMARY KEY,
      year       INTEGER NOT NULL,
      months     TEXT NOT NULL DEFAULT '[]',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS kpsc_policy_versions (
      id             TEXT PRIMARY KEY,
      policy_type    TEXT NOT NULL,
      version_num    INTEGER NOT NULL,
      content_md     TEXT NOT NULL DEFAULT '',
      change_summary TEXT DEFAULT '',
      approved_by    TEXT DEFAULT '',
      approved_by_id TEXT DEFAULT '',
      effective_date TEXT DEFAULT '',
      is_current     INTEGER DEFAULT 0,
      created_at     TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS kpsc_byelaw_amendment_log (
      id                TEXT PRIMARY KEY,
      meeting_id        TEXT DEFAULT '',
      insight_text      TEXT DEFAULT '',
      old_text          TEXT DEFAULT '',
      new_text          TEXT DEFAULT '',
      approved_by       TEXT DEFAULT '',
      approved_by_id    TEXT DEFAULT '',
      policy_version_id TEXT DEFAULT '',
      ai_confidence     TEXT DEFAULT 'manual',
      created_at        TEXT NOT NULL
    )`,
    // Retired (see the handover_id migration note below) — kept only so any
    // historical rows from before the income-review feature still read back cleanly.
    `CREATE TABLE IF NOT EXISTS kpsc_cash_handovers (
      id              TEXT PRIMARY KEY,
      amount          REAL    DEFAULT 0,
      payment_count   INTEGER DEFAULT 0,
      transferred_by  TEXT    DEFAULT '',
      transferred_at  TEXT    DEFAULT '',
      notes           TEXT    DEFAULT '',
      created_by      TEXT    DEFAULT '',
      created_at      TEXT    DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS shared_reports (
      token       TEXT PRIMARY KEY,
      period_from TEXT NOT NULL,
      period_to   TEXT NOT NULL,
      church_name TEXT DEFAULT '',
      data_json   TEXT NOT NULL,
      created_by  TEXT DEFAULT '',
      created_at  TEXT DEFAULT (datetime('now'))
    )`,
    // Public "Share to WhatsApp" links for the Budget page — one row per month,
    // keyed by a readable slug (e.g. 'october-2026'). data_json is the plain
    // snapshot the browser built (see functions/budget/[slug].js); image_png is
    // the base64 preview image drawn on a <canvas> when Share is pressed.
    `CREATE TABLE IF NOT EXISTS budget_shares (
      slug        TEXT PRIMARY KEY,
      month_key   TEXT NOT NULL,
      data_json   TEXT NOT NULL,
      image_png   TEXT DEFAULT '',
      created_by  TEXT DEFAULT '',
      updated_at  TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS email_ingest_log (
      id               TEXT PRIMARY KEY,
      message_id       TEXT DEFAULT '',
      subject          TEXT DEFAULT '',
      from_addr        TEXT DEFAULT '',
      body_text        TEXT DEFAULT '',
      outcome          TEXT DEFAULT 'pending',
      ai_response      TEXT DEFAULT '',
      finance_entry_id TEXT DEFAULT '',
      error_detail     TEXT DEFAULT '',
      created_at       TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS church_bank_ingest_log (
      id               TEXT PRIMARY KEY,
      message_id       TEXT DEFAULT '',
      subject          TEXT DEFAULT '',
      from_addr        TEXT DEFAULT '',
      body_text        TEXT DEFAULT '',
      outcome          TEXT DEFAULT 'pending',
      ai_response      TEXT DEFAULT '',
      expense_id       TEXT DEFAULT '',
      error_detail     TEXT DEFAULT '',
      created_at       TEXT DEFAULT (datetime('now'))
    )`,
    // "Where the money is" (KPSC Finance): investments/debts, every bank alert, manual balance.
    ...KPSC_POSITION_DDL,
    `CREATE TABLE IF NOT EXISTS bank_balance_snapshots (
      id          TEXT PRIMARY KEY,
      date        TEXT NOT NULL,
      balance     REAL NOT NULL,
      narration   TEXT DEFAULT '',
      message_id  TEXT DEFAULT '',
      created_at  TEXT DEFAULT (datetime('now'))
    )`,
    // Bank reconciliation (Finance portal, PR 3 of 4): one row per real bank balance
    // movement (from the periodic sweep) or statement line (from an uploaded photo),
    // classified against the church's own records by matchBalanceMovement. Dedupe is by
    // balance_history_id in application code (see runBankReconciliationSweep) rather than
    // a unique index, since a statement-derived row uses a synthetic 'stmt:<uuid>' id that
    // never collides anyway.
    `CREATE TABLE IF NOT EXISTS bank_recon_entries (
      id                  TEXT PRIMARY KEY,
      balance_history_id  TEXT NOT NULL,
      date                TEXT NOT NULL,
      amount              REAL NOT NULL,
      direction           TEXT NOT NULL,
      status              TEXT NOT NULL DEFAULT 'auto',
      matched_refs_json   TEXT DEFAULT '[]',
      candidates_json      TEXT DEFAULT '[]',
      narration           TEXT DEFAULT '',
      resolved_by         TEXT DEFAULT '',
      resolved_at         TEXT DEFAULT '',
      created_at          TEXT DEFAULT (datetime('now')),
      rejected_refs_json  TEXT DEFAULT '[]'
    )`,
  ];

  // Run all CREATE TABLE statements first
  for (const sql of createTables) {
    await DB.prepare(sql).run();
  }

  // Run migrations: add new columns to existing tables.
  // ALTER TABLE throws if a column already exists — catch and ignore.
  const migrations = [
    // Income columns (added in earlier schema version)
    `ALTER TABLE income ADD COLUMN bank_transfer_amount REAL DEFAULT 0`,
    `ALTER TABLE income ADD COLUMN direct_petty_cash REAL DEFAULT 0`,
    `ALTER TABLE income ADD COLUMN source TEXT DEFAULT 'sunday_collection'`,
    `ALTER TABLE income ADD COLUMN payment_method TEXT DEFAULT ''`,
    `ALTER TABLE income ADD COLUMN donor_name TEXT DEFAULT ''`,
    `ALTER TABLE income ADD COLUMN first_fruit REAL DEFAULT 0`,
    `ALTER TABLE income ADD COLUMN training_weekend REAL DEFAULT 0`,
    `ALTER TABLE income RENAME COLUMN training_weekend TO weekend_offering`,
    `ALTER TABLE income ADD COLUMN bank_transfer_details TEXT DEFAULT ''`,
    `ALTER TABLE income ADD COLUMN holy_communion_offering REAL DEFAULT 0`,
    // Amounts for admin-defined collection types (Admin → Collection Types), stored as
    // a {customKey: amount} JSON map so a new type never needs its own column.
    `ALTER TABLE income ADD COLUMN custom_collections TEXT DEFAULT ''`,
    // Users: forced PIN change at first sign-in (new ushers / admin assistants get a default PIN)
    `ALTER TABLE users ADD COLUMN must_change_pin INTEGER DEFAULT 0`,
    // Monthly report: who confirmed it (it is submitted together with the period's last week)
    `ALTER TABLE attendance_further ADD COLUMN further_submitted_by TEXT DEFAULT ''`,
    `ALTER TABLE attendance_further ADD COLUMN further_submitted_at TEXT DEFAULT ''`,
    // Expense columns
    `ALTER TABLE expenses ADD COLUMN receipt_image TEXT DEFAULT ''`,
    `ALTER TABLE expenses ADD COLUMN receipt_file_name TEXT DEFAULT ''`,
    `ALTER TABLE expenses ADD COLUMN bank_amount REAL DEFAULT 0`,
    `ALTER TABLE expenses ADD COLUMN cash_amount REAL DEFAULT 0`,
    `ALTER TABLE expenses ADD COLUMN petty_amount REAL DEFAULT 0`,
    `ALTER TABLE expenses ADD COLUMN no_receipt INTEGER DEFAULT 0`,
    // Petty cash columns
    `ALTER TABLE petty_cash ADD COLUMN payment_method TEXT DEFAULT ''`,
    `ALTER TABLE petty_cash ADD COLUMN bank_amount REAL DEFAULT 0`,
    `ALTER TABLE petty_cash ADD COLUMN cash_amount REAL DEFAULT 0`,
    `ALTER TABLE petty_cash ADD COLUMN expense_refs TEXT DEFAULT ''`,
    `ALTER TABLE petty_cash ADD COLUMN no_receipt INTEGER DEFAULT 0`,
    `ALTER TABLE petty_cash ADD COLUMN original_amount REAL DEFAULT 0`,
    // Remittance columns
    `ALTER TABLE remittances ADD COLUMN period_from TEXT DEFAULT ''`,
    `ALTER TABLE remittances ADD COLUMN period_to TEXT DEFAULT ''`,
    `ALTER TABLE remittances ADD COLUMN payment_method TEXT DEFAULT 'bank_transfer'`,
    `ALTER TABLE remittances ADD COLUMN notes TEXT DEFAULT ''`,
    `ALTER TABLE remittances ADD COLUMN submitted_by TEXT DEFAULT ''`,
    `ALTER TABLE remittances ADD COLUMN approved_by TEXT DEFAULT ''`,
    `ALTER TABLE remittances ADD COLUMN approved_at TEXT DEFAULT ''`,
    `ALTER TABLE remittances ADD COLUMN bank_amount REAL DEFAULT 0`,
    `ALTER TABLE remittances ADD COLUMN cash_amount REAL DEFAULT 0`,
    `ALTER TABLE remittances ADD COLUMN due_at_time_of_payment REAL DEFAULT 0`,
    `ALTER TABLE remittances ADD COLUMN part TEXT DEFAULT ''`,
    `ALTER TABLE remittances ADD COLUMN breakdown_snapshot TEXT DEFAULT ''`,
    `ALTER TABLE remittances ADD COLUMN area_total_paid REAL DEFAULT 0`,
    `ALTER TABLE remittances ADD COLUMN other_parishes_amount REAL DEFAULT 0`,
    // Links a Part A "Area Payment" remittance to the satellite_funds 'out' row
    // auto-created for the satellite-parish overage (otherParishesAmount) — see
    // submitRemittance/createRemittance and deleteRemittance's reversal of it.
    `ALTER TABLE remittances ADD COLUMN satellite_fund_ref TEXT DEFAULT ''`,
    `ALTER TABLE cash_transactions ADD COLUMN photo_data TEXT DEFAULT ''`,
    // Bank reconciliation: records the user unmatched from a line (see ensureBankReconColumns).
    `ALTER TABLE bank_recon_entries ADD COLUMN rejected_refs_json TEXT DEFAULT '[]'`,
    // Soft-delete for AI secretary meeting drafts.
    `ALTER TABLE ai_secretary_meetings ADD COLUMN deleted_at TEXT DEFAULT ''`,
    `ALTER TABLE ai_secretary_meetings ADD COLUMN deleted_by TEXT DEFAULT ''`,
    `ALTER TABLE ai_secretary_meetings ADD COLUMN created_by_account_id TEXT DEFAULT ''`,
    // Plain English minutes cache
    `ALTER TABLE ai_secretary_meetings ADD COLUMN plain_english_minutes_md TEXT DEFAULT ''`,
    // Wave 3 VF-2: voice fingerprinting columns on kpsc_members.
    `ALTER TABLE kpsc_members ADD COLUMN voice_embedding BLOB`,
    `ALTER TABLE kpsc_members ADD COLUMN voice_enrolled_at TEXT`,
    `ALTER TABLE kpsc_members ADD COLUMN voice_sample_count INTEGER DEFAULT 0`,
    // Suggested projects extracted during AI minutes generation (pending secretary approval).
    `ALTER TABLE ai_secretary_meetings ADD COLUMN suggested_projects_json TEXT DEFAULT '[]'`,
    // B6: scheduling + pre-meeting brief on ai_secretary_meetings.
    `ALTER TABLE ai_secretary_meetings ADD COLUMN scheduled_for TEXT`,
    `ALTER TABLE ai_secretary_meetings ADD COLUMN pre_brief_markdown TEXT`,
    `ALTER TABLE ai_secretary_meetings ADD COLUMN pre_brief_generated_at TEXT`,
    `ALTER TABLE ai_secretary_meetings ADD COLUMN reviewed_at TEXT DEFAULT ''`,
    `ALTER TABLE ai_secretary_meetings ADD COLUMN reviewed_by TEXT DEFAULT ''`,
    `ALTER TABLE ai_secretary_meetings ADD COLUMN public_share_token TEXT DEFAULT ''`,
    `ALTER TABLE ai_secretary_meetings ADD COLUMN venue TEXT DEFAULT ''`,
    // Soft-delete audit columns for KPSC finance, partners, partner payments, and projects.
    `ALTER TABLE kpsc_finance_entries ADD COLUMN deleted_at TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_finance_entries ADD COLUMN deleted_by TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_partners ADD COLUMN deleted_at TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_partners ADD COLUMN deleted_by TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_partner_payments ADD COLUMN deleted_at TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_partner_payments ADD COLUMN deleted_by TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_projects ADD COLUMN deleted_at TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_projects ADD COLUMN deleted_by TEXT DEFAULT ''`,
    // Agenda Builder: structured agenda attached to a meeting
    `ALTER TABLE ai_secretary_meetings ADD COLUMN agenda_text TEXT DEFAULT ''`,
    // Agenda Templates (additional features): prep checklist state on drafts
    `ALTER TABLE kpsc_whatsapp_drafts ADD COLUMN prep_checklist_json TEXT DEFAULT '[]'`,
    // Recurring agenda items: track which notes are pinned recurring items + how often each is used
    `ALTER TABLE kpsc_agenda_notes ADD COLUMN is_recurring INTEGER DEFAULT 0`,
    `ALTER TABLE kpsc_agenda_notes ADD COLUMN usage_count INTEGER DEFAULT 0`,
    // Post-meeting closure: outcome statuses for each agenda item (discussed/carry_forward/not_discussed)
    `ALTER TABLE kpsc_whatsapp_drafts ADD COLUMN agenda_outcomes_json TEXT DEFAULT '[]'`,
    // SMS delivery tracking: Termii webhook updates these after send
    `ALTER TABLE kpsc_reminders ADD COLUMN delivery_status TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_reminders ADD COLUMN message_id TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_reminders ADD COLUMN reminder_type TEXT DEFAULT 'reminder'`,
    // SMS outbox visibility: record failed/skipped attempts with the reason and
    // the destination number, so the SMS Logs page can show + retry them.
    `ALTER TABLE kpsc_reminders ADD COLUMN error_text TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_reminders ADD COLUMN phone TEXT DEFAULT ''`,
    // Partner DND / opt-out flags
    `ALTER TABLE kpsc_partners ADD COLUMN dnd_flagged INTEGER DEFAULT 0`,
    `ALTER TABLE kpsc_partners ADD COLUMN opted_out INTEGER DEFAULT 0`,
    `ALTER TABLE kpsc_partners ADD COLUMN last_sms_sent_at TEXT DEFAULT ''`,
    // Link finance entries to their source partner payment for two-way sync
    `ALTER TABLE kpsc_finance_entries ADD COLUMN partner_payment_id TEXT DEFAULT ''`,
    // Partnership public landing page: partner opt-in for public wall + location display
    `ALTER TABLE kpsc_partners ADD COLUMN public_listing INTEGER DEFAULT 0`,
    `ALTER TABLE kpsc_partners ADD COLUMN location TEXT DEFAULT ''`,
    // Projects: track funds raised toward active projects
    `ALTER TABLE kpsc_projects ADD COLUMN raised_amount REAL DEFAULT 0`,
    // Cash handover (retired — superseded by deposited_by/deposited_at below, which
    // replaced the tick-specific-payments-and-type-an-amount transfer flow with a
    // one-tap "mark this holder's cash as deposited"). Columns/table kept only so any
    // historical handover rows already in a live database still read back cleanly.
    `ALTER TABLE kpsc_finance_entries ADD COLUMN handover_id TEXT DEFAULT ''`,
    // Cash collection v2: per-holder custody and cash-box expenses
    `ALTER TABLE kpsc_finance_entries ADD COLUMN cash_holder TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_finance_entries ADD COLUMN cash_box_expense INTEGER DEFAULT 0`,
    `ALTER TABLE kpsc_cash_handovers ADD COLUMN holder TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_cash_handovers ADD COLUMN collected_total REAL DEFAULT 0`,
    `ALTER TABLE kpsc_cash_handovers ADD COLUMN expense_total REAL DEFAULT 0`,
    // Income review: bank-signatory sign-off (Acting Chairman / Treasurer) that bank
    // transfer / POS / cheque income arrived (confirmed_*), and that cash income —
    // plus the cash-box expenses spent out of it — was deposited (deposited_*).
    `ALTER TABLE kpsc_finance_entries ADD COLUMN confirmed_by TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_finance_entries ADD COLUMN confirmed_at TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_finance_entries ADD COLUMN deposited_by TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_finance_entries ADD COLUMN deposited_at TEXT DEFAULT ''`,
    // Group ID to link split records from the same bulk deposit action for consolidated display
    `ALTER TABLE cash_transactions ADD COLUMN group_id TEXT DEFAULT ''`,
    `ALTER TABLE cash_transactions ADD COLUMN verification_status TEXT DEFAULT ''`,
    `ALTER TABLE cash_transactions ADD COLUMN ai_extracted_amount REAL DEFAULT 0`,
    `ALTER TABLE cash_transactions ADD COLUMN ai_extracted_reference TEXT DEFAULT ''`,
    `ALTER TABLE cash_transactions ADD COLUMN ai_notes TEXT DEFAULT ''`,
    // Direct cash-pool linkage: each cash/split expense now records which income record
    // its cash came from so the income modal and deposit form can use exact attribution
    // instead of the FIFO date-window heuristic.
    `ALTER TABLE expenses ADD COLUMN income_ref TEXT DEFAULT ''`,
    // Keep Termii's own wording alongside our normalized delivery_status bucket, so the
    // SMS log can always show the carrier's exact reported status, not just our label.
    `ALTER TABLE kpsc_reminders ADD COLUMN delivery_status_raw TEXT DEFAULT ''`,
    // Tracks when a row was last checked against Termii's status API, so the
    // reconciler can rotate fairly through the backlog instead of favoring one end.
    `ALTER TABLE kpsc_reminders ADD COLUMN delivery_checked_at TEXT DEFAULT ''`,
    // Tri-state: NULL = not yet answered (legacy rows), 1 = yes recorded in the
    // physical partnership card, 0 = no, still pending manual card entry.
    `ALTER TABLE kpsc_partner_payments ADD COLUMN card_recorded INTEGER DEFAULT NULL`,
    // Satellite pass-through "in" receipts can now arrive as cash (with the accountant)
    // instead of only a bank deposit — see createSatelliteFund/calcChurchBalance.
    `ALTER TABLE satellite_funds ADD COLUMN channel TEXT DEFAULT 'bank'`,
    // Satellite pass-through "out" payouts can now be funded via Petty Cash instead of
    // only a bank withdrawal — petty_ref links to the mirrored petty_cash disbursement
    // row (analogous to bank_ref for the bank mirror) — see createSatelliteFund.
    `ALTER TABLE satellite_funds ADD COLUMN petty_ref TEXT DEFAULT ''`,
    // Partial pledge payments: what the month was expected to bring in, snapshotted
    // when the first installment is recorded. Raising a partner's monthly_pledge must
    // not retroactively turn already-settled months into shortfalls.
    `ALTER TABLE kpsc_partner_payments ADD COLUMN expected_amount REAL DEFAULT 0`,
    // Backfill: every pre-existing row was treated as a complete month, so snapshot
    // expected = amount to preserve that meaning. Without this, any partner whose
    // pledge was raised since would silently flip to "partial" across their history.
    `UPDATE kpsc_partner_payments SET expected_amount = amount WHERE COALESCE(expected_amount,0) = 0`,
    // Loans (money lent out / borrowed). Never income: see the Loans section further down.
    `CREATE TABLE IF NOT EXISTS loans (
      id TEXT PRIMARY KEY, person TEXT NOT NULL DEFAULT '', direction TEXT NOT NULL DEFAULT 'lent',
      amount REAL DEFAULT 0, date TEXT DEFAULT '', due_date TEXT DEFAULT '', purpose TEXT DEFAULT '',
      note TEXT DEFAULT '', reference TEXT DEFAULT '', channel TEXT DEFAULT 'cash', status TEXT DEFAULT 'pending',
      recorded_by_id TEXT DEFAULT '', recorded_by_name TEXT DEFAULT '', recorded_by_role TEXT DEFAULT '',
      acknowledged_by_id TEXT DEFAULT '', acknowledged_by_name TEXT DEFAULT '', acknowledged_at TEXT DEFAULT '',
      rejected_reason TEXT DEFAULT '', bank_ref TEXT DEFAULT '', settled_at TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')))`,
    `CREATE TABLE IF NOT EXISTS loan_repayments (
      id TEXT PRIMARY KEY, loan_id TEXT NOT NULL DEFAULT '', amount REAL DEFAULT 0, date TEXT DEFAULT '',
      channel TEXT DEFAULT 'cash', reference TEXT DEFAULT '', note TEXT DEFAULT '', status TEXT DEFAULT 'pending',
      recorded_by_id TEXT DEFAULT '', recorded_by_name TEXT DEFAULT '',
      acknowledged_by_id TEXT DEFAULT '', acknowledged_by_name TEXT DEFAULT '', acknowledged_at TEXT DEFAULT '',
      rejected_reason TEXT DEFAULT '', bank_ref TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')))`,
    `CREATE TABLE IF NOT EXISTS loan_forgiveness (
      id TEXT PRIMARY KEY, loan_id TEXT NOT NULL, amount REAL NOT NULL CHECK(amount > 0),
      status TEXT NOT NULL DEFAULT 'pending', reason TEXT NOT NULL, requested_by_id TEXT NOT NULL,
      requested_by_name TEXT NOT NULL, requested_at TEXT NOT NULL, confirmed_by_id TEXT DEFAULT '',
      confirmed_by_name TEXT DEFAULT '', confirmed_at TEXT DEFAULT '', date TEXT DEFAULT '', decision_reason TEXT DEFAULT '')`,
    `CREATE TABLE IF NOT EXISTS loan_forgiveness_corrections (
      id TEXT PRIMARY KEY, forgiveness_id TEXT NOT NULL, loan_id TEXT NOT NULL, amount REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', reason TEXT NOT NULL, requested_by_id TEXT NOT NULL,
      requested_by_name TEXT NOT NULL, requested_at TEXT NOT NULL, confirmed_by_id TEXT DEFAULT '',
      confirmed_by_name TEXT DEFAULT '', confirmed_at TEXT DEFAULT '', date TEXT DEFAULT '', decision_reason TEXT DEFAULT '')`,
    `CREATE UNIQUE INDEX IF NOT EXISTS loan_forgiveness_one_correction ON loan_forgiveness_corrections(forgiveness_id) WHERE status IN ('pending','confirmed')`,
    `CREATE UNIQUE INDEX IF NOT EXISTS loan_forgiveness_one_pending ON loan_forgiveness(loan_id) WHERE status='pending'`,
    `ALTER TABLE loans ADD COLUMN petty_ref TEXT DEFAULT ''`,
    `ALTER TABLE loan_repayments ADD COLUMN petty_ref TEXT DEFAULT ''`,
    `ALTER TABLE notifications ADD COLUMN roles TEXT DEFAULT ''`,
    `ALTER TABLE loans ADD COLUMN bank_line TEXT DEFAULT ''`,
    `ALTER TABLE loan_repayments ADD COLUMN bank_line TEXT DEFAULT ''`,
    `CREATE TABLE IF NOT EXISTS loan_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_type TEXT NOT NULL, owner_id INTEGER NOT NULL, photo_data TEXT, photo_hash TEXT, ai_status TEXT DEFAULT '', ai_amount REAL, ai_reference TEXT DEFAULT '', ai_notes TEXT DEFAULT '', created_by TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_loan_receipts_owner ON loan_receipts (owner_type, owner_id)`,
    `ALTER TABLE loans ADD COLUMN receipt_status TEXT DEFAULT ''`,
    `ALTER TABLE loan_repayments ADD COLUMN receipt_status TEXT DEFAULT ''`,
  ];
  for (const m of migrations) {
    try { await DB.prepare(m).run(); } catch { /* column already exists — safe to ignore */ }
  }

  // Attendance gate start: Sunday collections from this week on need the week's
  // attendance submitted first. Seeded once, to the Monday of the week the feature went
  // live, so collections recorded before it are never blocked.
  try {
    const today = todayWat();
    const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
    const monday = ymdAddDays(today, dow === 0 ? -6 : 1 - dow);
    await DB.prepare(`INSERT OR IGNORE INTO settings (key,value) VALUES ('attendanceGateFrom',?)`).bind(monday).run();
  } catch { /* safe to skip — without the setting the gate is simply off */ }

  // A month can now hold several installments, so the old one-row-per-period unique
  // index has to go. The lookup pattern is unchanged, hence the same columns.
  try { await DB.prepare(`DROP INDEX IF EXISTS idx_kpsc_partner_payment_period`).run(); } catch { /* safe */ }
  await DB.prepare(`CREATE INDEX IF NOT EXISTS idx_kpsc_partner_payment_month ON kpsc_partner_payments(partner_id, year, month, payment_type)`).run();
  try { await DB.prepare(`CREATE INDEX IF NOT EXISTS idx_followups_status ON kpsc_followups(status)`).run(); } catch { /* safe */ }

  // Migrate legacy: remove goFishing from saved quotas setting
  try {
    const row = await DB.prepare(`SELECT value FROM settings WHERE key='quotas'`).first();
    if (row) {
      const q = JSON.parse(row.value || '{}');
      if ('goFishing' in q) {
        delete q.goFishing;
        await DB.prepare(`UPDATE settings SET value=? WHERE key='quotas'`).bind(JSON.stringify(q)).run();
      }
    }
  } catch { /* safe to skip */ }

  // Put back any custom-type amounts that were accepted into a record's total but had
  // no column to be stored in. Runs BEFORE the duplicate merge below, which recomputes
  // total_collection from the per-type figures — consolidating a record whose breakdown
  // is still incomplete would turn a recoverable gap into money missing from the total.
  try { await backfillCustomCollectionsFromNotes(DB); } catch { /* best-effort repair */ }

  // Merge historical duplicate Sunday Collection rows (same date, recorded across more
  // than one submission before auto-merge existed) into a single record each. Safe to
  // re-run — once a date is consolidated there is nothing left to merge next time.
  try { await mergeDuplicateSundayCollections(DB); } catch { /* best-effort cleanup */ }

  try { await settleKpscIncomeReviewHistory(DB); } catch { /* best-effort — also retried on first income-review call */ }

  // Seed petty config (once)
  await DB.prepare(
    `INSERT OR IGNORE INTO petty_config (id, float_amount, max_float) VALUES ('main', 50000, 50000)`
  ).run();

  // Seed default settings (once each)
  const defaultSettings = {
    churchName:       'RCCG Kingdom Parish, Aguleri',
    bankName:         '',
    accountNo:        '',
    pettyMax:         '50000',
    quotas:           JSON.stringify({ volunteer:2000, csr:3000, camp:5000, rmf:5000, edu:2000, mummy:8000 }),
    remittanceRates:  JSON.stringify({
      membersTithe:    { natl:0.58, local:0.42 },
      ministersTithe:  { natl:0.62, local:0.38 },
      sundaySchool:    { natl:1.00, local:0.00 },
      slo:             { natl:0.30, local:0.70 },
      crm:             { natl:0.60, local:0.40 },
      workersOffering: { natl:0.25, local:0.75 },
      firstFruit:      { natl:1.00, local:0.00 },
      childrenOffering:{ natl:0.35, local:0.65 },
      weekendOffering: { natl:1.00, local:0.00 },
      holyCommunionOffering: { natl:1.00, local:0.00 },
      tgNational:0.75, tgArea:0.05, tgPastor:0.10, tgMinisters:0.09, tgSeed:0.01,
      provinceRebate:0.20,
      crmAddon:0.25, coastline:0.01, insuranceGenTithe:0.0125, insuranceMinTithe:0.0125
    }),
    // Admin-defined Sunday collection types (Admin → Collection Types). Empty by
    // default — the eleven built-in RCCG types are hard-coded in the client.
    customIncomeTypes: JSON.stringify([]),
    kpsc_default_pin: '1234',
    // Default to the mini variant — ~half the cost of gpt-4o-transcribe
    // with very similar accuracy on typical meeting-room speech. The
    // Settings UI exposes the full transcribe model for tougher audio.
    ai_transcription_model: 'gpt-4o-mini-transcribe',
    ai_ocr_model: 'gpt-6-luna',
    kpsc_partnership_types: JSON.stringify([
      { key: 'gods_kingdom_partner', label: "God's Kingdom Partner" },
      { key: 'covenant_partner', label: 'Covenant Partner' },
    ]),
    kpsc_income_categories: JSON.stringify([
      'partnership_payment',
      'one_time_donation',
      'wealth_development_offering',
      'other_income',
    ]),
    kpsc_expense_categories: JSON.stringify([
      'projects',
      'welfare',
      'rent',
      'church_support',
      'committee_operations',
    ]),
    kpsc_reminder_template: 'Dear {{name}}, this is a reminder to pay your {{month}} partnership pledge. God bless you.',
    // ── Termii SMS settings ──────────────────────────────────────────
    kpsc_termii_api_key:             '',         // set in KPSC Settings → SMS
    kpsc_termii_sender_id:           'RCCG-KP', // max 11 chars, for member/staff SMS
    kpsc_termii_partner_sender_id:   '',         // optional separate sender ID for partner SMS
    kpsc_termii_welcome_sms:  '1',         // send welcome SMS on partner add
    kpsc_termii_payment_sms:  '1',         // send thank-you SMS on payment record
    kpsc_termii_newmonth_sms: '1',         // send Happy New Month SMS on 1st
    kpsc_termii_reminder_day: '10',          // day of month to send payment reminders
    kpsc_termii_reminder_freq: 'monthly',   // monthly | biweekly | weekly
    kpsc_termii_reminder_mode: 'day_of_month', // day_of_month | sat_before_last_sun
    // Advanced SMS feature settings (features 3,4,5,6,7,8,9,17)
    kpsc_sms_send_window_start:   '08:00', // WAT hour to start sending (quiet hours - feature 3)
    kpsc_sms_send_window_end:     '18:00', // WAT hour to stop sending (quiet hours - feature 3)
    kpsc_termii_anniversary_sms:  '1',    // partner anniversary SMS (feature 4)
    kpsc_termii_milestone_sms:    '1',    // 6/12-month milestone SMS (feature 5)
    kpsc_termii_lapsed_sms:       '1',    // tone-based lapsed re-engagement (feature 6)
    kpsc_termii_premeeting_sms:   '1',    // pre-meeting SMS to members 24h ahead (feature 7)
    kpsc_termii_actionitem_sms:   '1',    // SMS assignees after outcomes saved (feature 8)
    kpsc_termii_deadline_sms:     '1',    // action item 3-day deadline reminder (feature 9)
    kpsc_sms_freq_cap:            '3',    // max SMS per partner per 7 days (feature 17)
    kpsc_sms_cooloff_days:        '7',    // min days between reminders (feature 17)
    // System SMS message text templates (editable in Settings)
    kpsc_sms_text_welcome:    '',         // defaults to built-in text when empty
    kpsc_sms_text_payment:    '',
    kpsc_sms_text_newmonth:   '',
    kpsc_sms_text_anniversary:'',
    kpsc_sms_text_milestone6: '',
    kpsc_sms_text_milestone12:'',
    kpsc_sms_text_premeeting: '',
    kpsc_sms_text_deadline:   '',
    kpsc_sms_text_reminder:   '',
    // Partnership public landing page settings
    partnership_annual_goal:   '',   // ₦ number — empty means hide goal bar
    partnership_logo_url:      '',   // URL to logo image (optional)
    kpsc_welfare_cases_ytd:    '0',  // manually updated by KPSC each year
    partnership_whatsapp_number: '4740944059',
    partnership_illu_hero:     '',   // Hero section illustration URL
    partnership_illu_vision:   '',   // Vision section illustration URL
    partnership_illu_step1:    '',   // How It Works Step 1 illustration URL
    partnership_illu_step2:    '',   // How It Works Step 2 illustration URL
    partnership_illu_step3:    '',   // How It Works Step 3 illustration URL
    partnership_og_title:      '',   // Custom OG/preview title
    partnership_og_description:'',   // Custom OG/preview description
    partnership_og_image:      '',   // Custom OG image (data URL or external URL)
    partnership_favicon:       '',   // Custom favicon (data URL or external URL)
    // SMS wallet recharge bank account details (shown in the Recharge SMS Wallet pop-up)
    kpsc_recharge_bank1_name:         '',
    kpsc_recharge_bank1_number:       '',
    kpsc_recharge_bank1_account_name: '',
    kpsc_recharge_bank2_name:         '',
    kpsc_recharge_bank2_number:       '',
    kpsc_recharge_bank2_account_name: '',
    kpsc_recharge_min_amount:         '',
  };
  for (const [key, value] of Object.entries(defaultSettings)) {
    await DB.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`).bind(key, value).run();
  }

  // Seed default users ONLY into an empty table (brand-new database). Once any
  // user exists, deleted default accounts are never re-created with their
  // well-known PINs.
  const userCount = await DB.prepare(`SELECT COUNT(*) AS n FROM users`).first();
  const seedUsers = Number(userCount?.n || 0) === 0;
  const defaultUsers = [
    { id:'u1', name:'IT Administrator',     role:'it_admin',      pin:'0000', email:'it@kpaguleri.org' },
    { id:'u2', name:'Rev. Emmanuel Obi',    role:'pastor',        pin:'1111', email:'pastor@kpaguleri.org' },
    { id:'u3', name:'Bro. Chukwuemeka Nze', role:'accountant',    pin:'2222', email:'accounts@kpaguleri.org' },
    { id:'u4', name:'Sis. Adaeze Okonkwo',  role:'admin_officer', pin:'3333', email:'admin@kpaguleri.org' },
    { id:'u5', name:'Elder Paul Okafor',    role:'signatory',     pin:'4444', email:'elder1@kpaguleri.org' },
    { id:'u6', name:'Elder James Eze',      role:'signatory',     pin:'4444', email:'elder2@kpaguleri.org' },
    { id:'u7', name:'Visitor Access',       role:'viewer',        pin:'9999', email:'' },
  ];
  for (const u of (seedUsers ? defaultUsers : [])) {
    const hashedPin = await hashPin(u.pin);
    await DB.prepare(
      `INSERT OR IGNORE INTO users (id, name, role, pin, email) VALUES (?, ?, ?, ?, ?)`
    ).bind(u.id, u.name, u.role, hashedPin, u.email).run();
  }

  const seededKpscDefaultPin = String(defaultSettings.kpsc_default_pin || '1234');
  const defaultKpscAccounts = [
    { id: 'ka1', name: 'Acting Chairman', role: 'acting_chairman', pin: seededKpscDefaultPin },
    { id: 'ka2', name: 'General Secretary', role: 'general_secretary', pin: seededKpscDefaultPin },
    { id: 'ka3', name: 'Financial Secretary', role: 'financial_secretary', pin: seededKpscDefaultPin },
    { id: 'ka4', name: 'Treasurer', role: 'treasurer', pin: seededKpscDefaultPin },
    { id: 'ka5', name: 'Committee Viewer', role: 'committee_viewer', pin: seededKpscDefaultPin },
    { id: 'ka6', name: 'IT Administrator', role: 'it_admin', pin: seededKpscDefaultPin },
  ];
  const kpscCount = await DB.prepare(`SELECT COUNT(*) AS n FROM kpsc_accounts`).first();
  for (const acct of (Number(kpscCount?.n || 0) === 0 ? defaultKpscAccounts : [])) {
    const hashedPin = await hashPin(acct.pin);
    await DB.prepare(
      `INSERT OR IGNORE INTO kpsc_accounts (id,name,role,pin,status,must_change_pin) VALUES (?,?,?,?,?,?)`
    ).bind(acct.id, acct.name, acct.role, hashedPin, 'active', 1).run();
  }

  return ok({
    success: true,
    message: seedUsers ? 'Database initialised. All tables created and default users seeded.' : 'Database initialised. All tables up to date.',
    tables: ['users','income','expenses','petty_cash','petty_config','remittances','satellite_funds','cash_transactions','audit_log','settings','notifications','ai_secretary_meetings','kpsc_accounts','kpsc_partners','kpsc_partner_payments','kpsc_finance_entries','kpsc_reminders','kpsc_reconciliation_runs'],
  });
}

// ── USERS ─────────────────────────────────────────────────────────
async function getUsers(DB) {
  await ensureUserParishColumn(DB);
  const { results } = await DB.prepare(`SELECT id,name,role,email,parish_code FROM users ORDER BY role, name`).all();
  return ok((results || []).map(publicUser));
}

async function createUser(DB, data) {
  const { name, role, pin, email = '' } = data;
  if (!name || !role || !pin) return err('name, role, and pin are required', 400);
  if (!isValidPin(pin)) return err('pin must be 4-6 digits', 400);
  const parishCode = role === SATELLITE_ROLE ? String(data.parishCode || '').trim() : '';
  if (role === SATELLITE_ROLE && !SAT_CODE_RE.test(parishCode)) return err('A satellite parish user needs its parish code', 400);
  const id = newId('u');
  const hashedPin = await hashPin(pin);
  await DB.prepare(`INSERT INTO users (id,name,role,pin,email) VALUES (?,?,?,?,?)`)
    .bind(id, name, role, hashedPin, email).run();
  if (parishCode) await setUserParish(DB, id, parishCode);
  // A default PIN handed out by the IT Admin must be replaced at first sign-in.
  if (data.mustChangePin) await setUserMustChangePin(DB, id, true);
  return ok(publicUser({ id, name, role, email, parish_code: parishCode }));
}

async function updateUser(DB, id, data) {
  const row = await DB.prepare(`SELECT * FROM users WHERE id=?`).bind(id).first();
  if (!row) return err('User not found', 404);
  const name  = data.name  || row.name;
  const role  = data.role  || row.role;
  const email = data.email ?? row.email;
  const pinReset = !!(data.pin && isValidPin(data.pin));
  const pin   = pinReset ? await hashPin(data.pin) : row.pin;
  await DB.prepare(`UPDATE users SET name=?,role=?,email=?,pin=? WHERE id=?`)
    .bind(name, role, email, pin, id).run();
  // A PIN reset by the IT Admin is a new default PIN — make the user choose their own.
  if (pinReset && data.mustChangePin !== false) await setUserMustChangePin(DB, id, true);
  let parishCode = row.parish_code || '';
  if (role !== SATELLITE_ROLE) parishCode = '';
  else if (data.parishCode !== undefined) parishCode = String(data.parishCode || '').trim();
  if (role === SATELLITE_ROLE && !SAT_CODE_RE.test(parishCode)) return err('A satellite parish user needs its parish code', 400);
  if (parishCode !== (row.parish_code || '')) await setUserParish(DB, id, parishCode);
  return ok(publicUser({ id, name, role, email, parish_code: parishCode }));
}

// must_change_pin is read/written with its own statements (and never fatally) so a
// database that has not yet run the /api/init migration keeps signing people in.
async function getUserMustChangePin(DB, id) {
  try {
    const r = await DB.prepare(`SELECT must_change_pin FROM users WHERE id=?`).bind(id).first();
    return Number(r?.must_change_pin || 0) === 1;
  } catch { return false; }
}
async function setUserMustChangePin(DB, id, on) {
  try { await DB.prepare(`UPDATE users SET must_change_pin=? WHERE id=?`).bind(on ? 1 : 0, id).run(); }
  catch (e) { console.error('[users] must_change_pin update failed:', e?.message || e); }
}

async function findLoginUser(DB, role, userId) {
  if (userId) {
    const row = await DB.prepare(`SELECT id,name,role,email,pin FROM users WHERE id=? AND role=?`).bind(userId, role).first();
    return { row: row || null };
  }
  const { results } = await DB.prepare(`SELECT id,name,role,email,pin FROM users WHERE role=? ORDER BY name`).bind(role).all();
  const users = results || [];
  if (users.length > 1) return { ambiguous: true };
  return { row: users[0] || null };
}

async function usersTableIsEmpty(DB) {
  try {
    const r = await DB.prepare(`SELECT COUNT(*) AS n FROM users`).first();
    return Number(r?.n || 0) === 0;
  } catch (e) {
    return /no such table/i.test(String(e?.message || e));
  }
}

async function loginUser(DB, data, request, env) {
  const role = String(data?.role || '').trim();
  const pin = String(data?.pin || '').trim();
  const userId = String(data?.userId || '').trim();
  if (!role || !pin) return err('role and pin are required', 400);

  let found;
  try {
    found = await findLoginUser(DB, role, userId);
  } catch (e) {
    if (!/no such table/i.test(String(e?.message || e))) throw e;
    found = { row: null };
  }
  // Brand-new database only: /api/init now needs a signed-in user, so the very
  // first sign-in creates the schema and default users. Never runs once any
  // user exists (handleInit itself also refuses to re-seed a non-empty table).
  if (!found.row && !found.ambiguous && await usersTableIsEmpty(DB)) {
    await handleInit(DB);
    found = await findLoginUser(DB, role, userId);
  }
  if (found.ambiguous) return err('Please select your name', 400);
  let row = found.row;

  const throttleKey = `fin:${row ? row.id : 'role:' + role}:${clientIp(request)}`;
  const attempt = await throttleAttempt(DB, throttleKey);
  if (attempt.lockedMinutes) return lockedResponse(attempt.lockedMinutes);

  if (!row) { await throttleFailed(DB, throttleKey, attempt); return err('Invalid credentials', 401); }
  const validPin = await verifyPin(row.pin, pin);
  if (!validPin) { await throttleFailed(DB, throttleKey, attempt); return err('Invalid credentials', 401); }
  if (!isHashedPin(row.pin)) {
    const upgraded = await hashPin(pin);
    await DB.prepare(`UPDATE users SET pin=? WHERE id=?`).bind(upgraded, row.id).run();
    row = { ...row, pin: upgraded };   // token's PIN fingerprint must match what's now stored
  }
  await throttleReset(DB, throttleKey);
  const token = await issueFinanceToken(DB, env, row);
  const mustChangePin = await getUserMustChangePin(DB, row.id);
  return ok(mustChangePin ? { ...publicUser(row), mustChangePin: true, token } : { ...publicUser(row), token });
}

// Names for the login screen's "select your name" list (signatories share a role).
// Public, so it returns only id, name and role — no emails.
async function getLoginOptions(DB) {
  await ensureUserParishColumn(DB);
  const { results } = await DB.prepare(`SELECT id,name,role,parish_code FROM users ORDER BY role, name`).all();
  let parishes = [];
  try { parishes = safeJsonParse((await DB.prepare(`SELECT value FROM settings WHERE key='satParishes'`).first())?.value, []) || []; } catch { parishes = []; }
  const pname = code => (parishes.find(p => String(p?.code) === String(code)) || {}).name || '';
  return ok((results || []).map(r => ({ id: r.id, name: r.name, role: r.role, parishCode: r.parish_code || '',
    ...(r.parish_code ? { parishName: pname(r.parish_code) } : {}) })));
}

async function deleteUser(DB, id) {
  await DB.prepare(`DELETE FROM users WHERE id=?`).bind(id).run();
  return ok({ deleted: id });
}

async function changeUserPin(DB, data, request, env, authz) {
  const userId = String(data?.userId || '').trim();
  const currentPin = String(data?.currentPin || '').trim();
  const newPin = String(data?.newPin || '').trim();
  if (!userId || !currentPin || !newPin) {
    return err('userId, currentPin, and newPin are required', 400);
  }
  if (!isValidPin(newPin)) {
    return err('New PIN must be 4-6 digits', 400);
  }
  // A signed-in user may only change their own PIN (IT admin resets others via Users).
  if (authz?.finance && authz.finance.id !== userId) return err('You can only change your own PIN', 403);
  const row = await DB.prepare(`SELECT id, role, pin FROM users WHERE id=?`).bind(userId).first();
  if (!row) return err('User not found', 404);
  const throttleKey = `fin:${row.id}:${clientIp(request)}`;
  const attempt = await throttleAttempt(DB, throttleKey);
  if (attempt.lockedMinutes) return lockedResponse(attempt.lockedMinutes);
  const validCurrentPin = await verifyPin(row.pin, currentPin);
  if (!validCurrentPin) { await throttleFailed(DB, throttleKey, attempt); return err('Current PIN is incorrect', 401); }
  // The current PIN was right, so this attempt no longer counts towards a lock.
  await throttleReset(DB, throttleKey);
  if (newPin === currentPin) return err('Choose a new PIN that is different from your current PIN', 400);
  const newHash = await hashPin(newPin);
  await DB.prepare(`UPDATE users SET pin=? WHERE id=?`).bind(newHash, userId).run();
  await setUserMustChangePin(DB, userId, false);
  // This device keeps working with a fresh token; the user's other devices are
  // asked for the new PIN at their next 12-hour re-check.
  const token = await issueFinanceToken(DB, env, { id: row.id, role: row.role, pin: newHash });
  return ok({ success: true, id: userId, token });
}

const KPSC_ROLES = new Set(['acting_chairman', 'general_secretary', 'financial_secretary', 'treasurer', 'committee_viewer', 'it_admin']);

function publicKpscAccount(row) {
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    status: row.status,
    mustChangePin: Number(row.must_change_pin || 0) === 1,
    lastLoginAt: row.last_login_at || '',
  };
}

function normalizeKpscRole(role) {
  const normalized = String(role || '').trim().toLowerCase().replace(/\s+/g, '_');
  return KPSC_ROLES.has(normalized) ? normalized : 'committee_viewer';
}

function normalizeKpscAccountStatus(status) {
  return String(status || '').toLowerCase() === 'inactive' ? 'inactive' : 'active';
}

function normalizeMonth(value) {
  const month = Number.parseInt(value, 10);
  if (!Number.isFinite(month)) return null;
  return Math.min(12, Math.max(1, month));
}

function normalizeOptionalMonth(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return 0;
  const month = Number.parseInt(raw, 10);
  if (!Number.isFinite(month)) return 0;
  return Math.min(12, Math.max(1, month));
}

function normalizeYear(value) {
  const year = Number.parseInt(value, 10);
  const currentYear = new Date().getUTCFullYear();
  if (!Number.isFinite(year)) return currentYear;
  return Math.min(2099, Math.max(2000, year));
}

async function getKpscLoginOptions(DB) {
  const { results } = await DB.prepare(`
    SELECT id,name,role,status,must_change_pin,last_login_at
    FROM kpsc_accounts
    WHERE status='active'
    ORDER BY name
  `).all();
  return ok((results || []).map(publicKpscAccount));
}

async function getKpscAccounts(DB) {
  const { results } = await DB.prepare(`
    SELECT id,name,role,status,must_change_pin,last_login_at,created_at
    FROM kpsc_accounts
    ORDER BY name
  `).all();
  return ok((results || []).map(row => ({
    ...publicKpscAccount(row),
    createdAt: row.created_at || '',
  })));
}

async function createKpscAccount(DB, data) {
  const name = String(data?.name || '').trim();
  const role = normalizeKpscRole(data?.role);
  const status = normalizeKpscAccountStatus(data?.status);
  const pin = String(data?.pin || '').trim();
  if (!name || !pin) return err('name and pin are required', 400);
  if (!isValidPin(pin)) return err('pin must be 4-6 digits', 400);
  const id = newId('ka');
  await DB.prepare(`
    INSERT INTO kpsc_accounts (id,name,role,pin,status,must_change_pin,updated_at)
    VALUES (?,?,?,?,?,?,?)
  `).bind(
    id,
    name,
    role,
    await hashPin(pin),
    status,
    Number(data?.mustChangePin !== false),
    new Date().toISOString(),
  ).run();
  return ok({ id, name, role, status, mustChangePin: Number(data?.mustChangePin !== false) === 1 });
}

async function updateKpscAccount(DB, id, data) {
  const existing = await DB.prepare(`SELECT * FROM kpsc_accounts WHERE id=?`).bind(id).first();
  if (!existing) return err('KPSC account not found', 404);
  const name = data?.name !== undefined ? String(data.name || '').trim() : existing.name;
  const role = data?.role !== undefined ? normalizeKpscRole(data.role) : existing.role;
  const status = data?.status !== undefined ? normalizeKpscAccountStatus(data.status) : existing.status;
  const mustChangePin = data?.mustChangePin !== undefined ? Number(!!data.mustChangePin) : Number(existing.must_change_pin || 0);
  const rawPin = String(data?.pin || '').trim();
  let pin = existing.pin;
  if (rawPin) {
    if (!isValidPin(rawPin)) return err('pin must be 4-6 digits', 400);
    pin = await hashPin(rawPin);
  }
  if (!name) return err('name is required', 400);
  await DB.prepare(`
    UPDATE kpsc_accounts
    SET name=?, role=?, status=?, pin=?, must_change_pin=?, updated_at=?
    WHERE id=?
  `).bind(name, role, status, pin, mustChangePin, new Date().toISOString(), id).run();
  const updated = await DB.prepare(`SELECT id,name,role,status,must_change_pin,last_login_at FROM kpsc_accounts WHERE id=?`).bind(id).first();
  return ok(publicKpscAccount(updated));
}

async function deleteKpscAccount(DB, id, callerAccount) {
  const target = await DB.prepare(`SELECT id,name,role FROM kpsc_accounts WHERE id=?`).bind(id).first();
  if (!target) return err('KPSC account not found', 404);
  // Refuse self-delete
  if (callerAccount.id === id) return err('You cannot delete your own account', 409);
  // Refuse to delete the last acting_chairman
  if (target.role === 'acting_chairman') {
    const { results } = await DB.prepare(
      `SELECT id FROM kpsc_accounts WHERE role='acting_chairman' AND status='active'`
    ).all();
    if ((results || []).length <= 1) {
      return err('Cannot delete the last acting_chairman account', 409);
    }
  }
  await DB.prepare(`DELETE FROM kpsc_accounts WHERE id=?`).bind(id).run();
  await DB.prepare(`DELETE FROM kpsc_sessions WHERE account_id=?`).bind(id).run();
  return ok({ success: true, id });
}

async function kpscLoginUser(DB, data, request) {
  const accountId = String(data?.accountId || '').trim();
  const pin = String(data?.pin || '').trim();
  if (!accountId || !pin) return err('accountId and pin are required', 400);
  const throttleKey = `kpsc:${accountId}:${clientIp(request)}`;
  const attempt = await throttleAttempt(DB, throttleKey);
  if (attempt.lockedMinutes) return lockedResponse(attempt.lockedMinutes);
  const row = await DB.prepare(`SELECT * FROM kpsc_accounts WHERE id=? AND status='active'`).bind(accountId).first();
  if (!row) { await throttleFailed(DB, throttleKey, attempt); return err('Invalid credentials', 401); }
  const valid = await verifyPin(row.pin, pin);
  if (!valid) { await throttleFailed(DB, throttleKey, attempt); return err('Invalid credentials', 401); }
  await throttleReset(DB, throttleKey);
  if (!isHashedPin(row.pin)) {
    await DB.prepare(`UPDATE kpsc_accounts SET pin=?, updated_at=? WHERE id=?`).bind(await hashPin(pin), new Date().toISOString(), row.id).run();
  }
  const now = new Date().toISOString();
  await DB.prepare(`UPDATE kpsc_accounts SET last_login_at=?, updated_at=? WHERE id=?`).bind(now, now, row.id).run();
  // Create a server-side session token so subsequent requests can be authenticated.
  // Use crypto.randomUUID() for cryptographically secure session token generation.
  const sessionToken = crypto.randomUUID();
  const expiresAt = Date.now() + KPSC_SESSION_TTL_MS;
  await DB.prepare(`INSERT INTO kpsc_sessions (id, account_id, expires_at) VALUES (?,?,?)`).bind(sessionToken, row.id, expiresAt).run();
  return ok({ ...publicKpscAccount({ ...row, last_login_at: now }), sessionType: 'kpsc', sessionToken });
}

async function kpscLogout(DB, data) {
  const token = String(data?.sessionToken || '').trim();
  if (token) {
    await DB.prepare(`DELETE FROM kpsc_sessions WHERE id=?`).bind(token).run();
  }
  return ok({ success: true });
}

async function changeKpscPin(DB, data, request) {
  const accountId = String(data?.accountId || '').trim();
  const currentPin = String(data?.currentPin || '').trim();
  const newPin = String(data?.newPin || '').trim();
  if (!accountId || !currentPin || !newPin) return err('accountId, currentPin, and newPin are required', 400);
  if (!isValidPin(newPin)) return err('New PIN must be 4-6 digits', 400);
  const row = await DB.prepare(`SELECT id,pin FROM kpsc_accounts WHERE id=?`).bind(accountId).first();
  if (!row) return err('KPSC account not found', 404);
  const throttleKey = `kpsc:${accountId}:${clientIp(request)}`;
  const attempt = await throttleAttempt(DB, throttleKey);
  if (attempt.lockedMinutes) return lockedResponse(attempt.lockedMinutes);
  if (!(await verifyPin(row.pin, currentPin))) { await throttleFailed(DB, throttleKey, attempt); return err('Current PIN is incorrect', 401); }
  await throttleReset(DB, throttleKey);
  await DB.prepare(`UPDATE kpsc_accounts SET pin=?, must_change_pin=0, updated_at=? WHERE id=?`)
    .bind(await hashPin(newPin), new Date().toISOString(), accountId).run();
  return ok({ success: true, id: accountId, mustChangePin: false });
}

function inferIncomePaymentMethod(row) {
  if (row.payment_method) return row.payment_method;
  // Backward compatibility for old rows that predate income.payment_method.
  // Missing source values are also treated as legacy Sunday collections.
  // Sunday uses split cash/bank fields, so there is no single payment method
  // and we return an empty string.
  if (!row.source || row.source === 'sunday_collection') return '';
  const total = Number(row.total_collection || 0);
  const bank  = Number(row.bank_transfer_amount || 0);
  if (total <= 0) return '';
  return bank >= total ? 'bank_transfer' : 'cash';
}

// ── INCOME ────────────────────────────────────────────────────────
async function getIncome(DB) {
  const { results } = await DB.prepare(`SELECT * FROM income ORDER BY date DESC, created_at DESC`).all();
  return ok((results || []).map(row => ({
    // Admin-defined collection types are flattened onto the record as ordinary
    // top-level fields (see parseCustomCollections) so every consumer that reads
    // record[typeKey] handles them exactly like the built-in types. Spread first
    // so a built-in field can never be shadowed by stored JSON.
    ...parseCustomCollections(row.custom_collections),
    id:                  row.id,
    date:                row.date,
    membersTithe:        row.members_tithe,
    ministersTithe:      row.ministers_tithe,
    thanksgiving:        row.thanksgiving,
    sundaySchool:        row.sunday_school,
    slo:                 row.slo,
    crm:                 row.crm,
    workersOffering:     row.workers_offering,
    firstFruit:          row.first_fruit,
    childrenOffering:    row.children_offering,
    weekendOffering:     row.weekend_offering || 0,
    holyCommunionOffering: row.holy_communion_offering || 0,
    totalCollection:     row.total_collection,
    bankTransferAmount:  row.bank_transfer_amount,
    bankTransferDetails: row.bank_transfer_details || '',
    directPettyCash:     row.direct_petty_cash,
    source:              row.source,
    usher:               row.usher,
    recordedBy:          row.recorded_by,
    depositConfirmed:    row.deposit_confirmed === 1,
    tellerNo:            row.teller_no,
    depositedBy:         row.deposited_by,
    depositDate:         row.deposit_date,
    notes:               row.notes,
    createdAt:           row.created_at,
    paymentMethod:       inferIncomePaymentMethod(row),
    donorName:           row.donor_name || '',
  })));
}

// ── REMITTANCE CUT-OFF WEBHOOK ────────────────────────────────────────
// When a Sunday collection dated on a remittance cut-off Sunday is saved (a new
// record, or more amounts merged into that Sunday's existing record), POST a small
// JSON notice to REMIT_WEBHOOK_URL so an external routine can start preparing the
// month's remittance. Server-side only: the URL and key are Pages secrets and never
// reach the browser. Nothing happens when REMIT_WEBHOOK_URL is unset.
//   REMIT_WEBHOOK_KEY         optional shared secret
//   REMIT_WEBHOOK_KEY_HEADER  header that carries it (default 'Authorization', sent as
//                             'Bearer <key>'; any other header gets the raw key)

/** Add days to a 'YYYY-MM-DD' string (UTC arithmetic, no time-zone drift). */
function addDaysYmd(ymd, days) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The 12 cut-off day numbers for `year`, from remCutoffDatesByYear (or the legacy remCutoffDates). */
function cutoffDaysForYear(settings, year) {
  const byYear = settings?.remCutoffDatesByYear;
  const fromYear = byYear && typeof byYear === 'object' ? byYear[year] : null;
  if (Array.isArray(fromYear) && fromYear.length === 12) return fromYear;
  const legacy = settings?.remCutoffDates;
  if (legacy && Array.isArray(legacy.dates) && legacy.dates.length === 12 && Number(legacy.year) === Number(year)) return legacy.dates;
  return null;
}

/**
 * If `date` (YYYY-MM-DD) is a configured cut-off date, return its remittance period
 * { periodStart, periodEnd } using the same rule as the app's computeRemPeriodDates:
 * the day after the previous month's cut-off (or the 1st of the month when that isn't
 * set) through the cut-off itself. Returns null when `date` is not a cut-off date.
 */
/** The two settings rows that hold the remittance cut-off dates, parsed. */
async function readRemCutoffSettings(DB) {
  const { results } = await DB.prepare(
    `SELECT key, value FROM settings WHERE key IN ('remCutoffDatesByYear','remCutoffDates')`
  ).all();
  const settings = {};
  for (const row of (results || [])) settings[row.key] = safeJsonParse(row.value, null);
  return settings;
}

function remCutoffPeriodForDate(settings, date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  if (!m) return null;
  const year = Number(m[1]), month = Number(m[2]) - 1, day = Number(m[3]);
  const days = cutoffDaysForYear(settings, year);
  if (!days || Number(days[month]) !== day) return null;
  const prevMonth = month === 0 ? 11 : month - 1;
  const prevYear  = month === 0 ? year - 1 : year;
  const prevDay   = Number((cutoffDaysForYear(settings, prevYear) || [])[prevMonth]);
  const periodStart = Number.isInteger(prevDay) && prevDay > 0
    ? addDaysYmd(`${prevYear}-${String(prevMonth + 1).padStart(2, '0')}-${String(prevDay).padStart(2, '0')}`, 1)
    : `${m[1]}-${m[2]}-01`;
  return { periodStart, periodEnd: `${m[1]}-${m[2]}-${m[3]}` };
}

// remitWebhookHeaders(env) (JSON + the shared key header) lives in ../_lib/remit-action-token.js,
// shared with the /remit-action confirm page so both authenticate the same way.
//
// Each payload also carries signed one-tap links (see ../_lib/remit-action-token.js and
// functions/remit-action.js): links.<person>.{generate_rrr,refresh,refresh_attendance,refresh_both} for each person with buttons on
// in Automations → People (David and Bro. Divine when the settings can't be read). They are null
// when REMIT_WEBHOOK_KEY is unset (nothing to sign with).

/** Origin of the incoming request (e.g. https://app.example), or '' if it can't be read. */
function requestOrigin(request) {
  try { return new URL(request.url).origin; } catch { return ''; }
}

async function sendCutoffCollectionWebhook(DB, env, data, result, origin = '', satParish = null) {
  if (!result || !result.ok) return;
  const saved = await result.clone().json().catch(() => null);
  if (!saved || !saved.id) return;
  const collectionDate = String(saved.date || data?.date || new Date().toISOString().split('T')[0]).slice(0, 10);
  const settings = await readRemCutoffSettings(DB);
  const period = remCutoffPeriodForDate(settings, collectionDate);
  if (!period) return;

  const month = period.periodEnd.slice(0, 7);          // remittance month = month of the cut-off Sunday
  const exp = remitActionExpForCutoff(period.periodEnd);
  const links = satParish ? null
    : await buildRemitActionLinks(env, origin, { month, exp, people: Object.keys((await actionButtonPeople(env)).people) });
  const payload = {
    event: 'cutoff_collection_saved',
    collectionDate,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    action: saved.merged ? 'updated' : 'created',
    recordId: saved.id,
    savedAt: new Date().toISOString(),
    parish: satParish || REMIT_ACTION_PARISH,
    month,
    links,
    linksExpireAt: links ? new Date(exp * 1000).toISOString() : null,
  };
  if (satParish) { payload.satellite = true; payload.links = null; payload.linksExpireAt = null; }  // the box sends a satellite's own buttons
  // One shared start marker per parish and period (Kingdom: the cut-off job's own marker; a satellite: its filing-button marker), so
  // the Sunday save, the cut-off date job and the Filing buttons never start the same run twice. Claimed ATOMICALLY before sending
  // (pending), then marked sent, or released to failed when the send is not accepted. A save that is a re-save of the Sunday's own
  // earlier start (marker sent:...|sunday) goes out as before. If the marker cannot be written, nothing is sent (the box's own
  // periodic look is the safety net), same rule as the cut-off date job.
  const sharedKey = satParish ? remitManualMarkerKey(satParish, month) : cutoffSignalMarkerKey(period.periodEnd);
  const markerDB = satParish ? env.DB : DB;   // markers live in Kingdom's database (a satellite request runs against its own)
  const prior = markerDB ? await getSettingValue(markerDB, sharedKey) : '';
  const ownResave = prior.startsWith('sent:') && prior.endsWith('|sunday');
  let claimed = false;
  if (!ownResave) {
    const claim = !markerDB ? 'error' : await claimCutoffSignal(markerDB, sharedKey, new Date().toISOString());
    if (claim !== 'claimed') {
      console.error(`[remit-webhook] cut-off notice for ${collectionDate} not sent: ${claim === 'error' ? 'could not write the start marker' : 'the month-end run was already started (or is starting) by the cut-off job or a button'}`);
      return;
    }
    claimed = true;
  }
  // To the Clerk AI or the Clerk box, whichever runs the month-end (Automations → Month-end run by).
  let sent;
  try { sent = await deliverMonthEndEvent(env, payload); } catch { sent = { ok: false }; }
  if (!sent.ok) {
    console.error(`[remit-webhook] cut-off notice for ${collectionDate} (${payload.action} ${saved.id}) not accepted by ${sent.to || 'anyone'}`);
  }
  if (claimed) {
    const done = await finishCutoffSignal(markerDB, sharedKey, sent.ok ? 'sent' : 'failed', new Date().toISOString() + (sent.ok ? '|sunday' : ''));
    if (!done) console.error(`[remit-webhook] ${collectionDate}: start marker could not be finalised; it stays pending for up to 30 minutes`);
  }
}

/** Fire-and-forget: a Sunday record went in — tell the Clerk box at once, so its WhatsApp post is immediate.
 * Box only, and it never delays or fails the save. The box's own periodic look stays as the safety net. */
function queueSundayRecordSignal(context, env, payload) {
  try {
    if (!monthEndConfigured(env)) return;
    const job = postSundayRecord(env, payload)
      .then(ok => { if (!ok) console.error(`[whatsapp] Sunday record signal for ${payload?.date || '?'} (${payload?.kind || '?'}) not accepted by the box`); })
      .catch(e => console.error('[whatsapp] Sunday record signal failed:', e?.message || e));
    if (typeof context?.waitUntil === 'function') context.waitUntil(job);
  } catch (e) {
    console.error('[whatsapp] could not queue the Sunday record signal:', e?.message || e);
  }
}

/** A saved Sunday collection: signal the box with that date. */
function queueSundayCollectionSignal(context, DB, env, data, result) {
  try {
    if (!monthEndConfigured(env) || !isSundayCollectionSource(data?.source)) return;
    const job = result.clone().json().catch(() => null).then(saved => {
      const date = String(saved?.date || data?.date || '').slice(0, 10);
      if (date) return postSundayRecord(env, { kind: 'collection', date, recordId: saved?.id || '' }).then(ok => {
        if (!ok) console.error(`[whatsapp] Sunday collection signal for ${date} not accepted by the box`);
      });
    }).catch(e => console.error('[whatsapp] Sunday collection signal failed:', e?.message || e));
    if (typeof context?.waitUntil === 'function') context.waitUntil(job);
  } catch (e) {
    console.error('[whatsapp] could not queue the Sunday collection signal:', e?.message || e);
  }
}

/** Fire-and-forget wrapper: never throws, never delays the response to the user. */
function queueCutoffCollectionWebhook(context, DB, env, data, result) {
  try {
    if (!monthEndConfigured(env) || !isSundayCollectionSource(data?.source)) return;
    const job = sendCutoffCollectionWebhook(DB, env, data, result, requestOrigin(context?.request), context?.satParish || null)
      .catch(e => console.error('[remit-webhook] notify failed:', e?.message || e));
    if (typeof context?.waitUntil === 'function') context.waitUntil(job);
  } catch (e) {
    console.error('[remit-webhook] could not queue notification:', e?.message || e);
  }
}

// ── REMITTANCE WEBHOOK TEST ───────────────────────────────────────────
// POST /api/remit-webhook-test (KPSC admin session). Sends ONE harmless ping to
// REMIT_WEBHOOK_URL with the same key header as the cut-off webhook, so an admin can
// confirm the secrets and the receiving routine work without saving a collection.
// The event is 'webhook_test' (never 'cutoff_collection_saved'), so the routine treats
// it as a ping and does not touch the RCCG portal. The URL and key never leave the
// server: the response carries only a masked host.
const REMIT_WEBHOOK_TEST_TIMEOUT_MS = 10000;
const REMIT_WEBHOOK_NOT_CONFIGURED = 'Webhook secrets REMIT_WEBHOOK_URL / REMIT_WEBHOOK_KEY are not set for this deployment';

/** 'hooks.example.com' -> 'hoo…e.com' (enough to recognise, never the full URL). */
function maskWebhookHost(rawUrl) {
  let host = '';
  try { host = new URL(rawUrl).hostname; } catch { return ''; }
  if (host.length <= 8) return `${host.slice(0, 2)}…`;
  return `${host.slice(0, 3)}…${host.slice(-5)}`;
}

/** Remove the webhook URL and key from any text that is about to be shown or logged. */
function scrubRemitWebhookSecrets(text, env) {
  let out = String(text ?? '');
  for (const secret of [env?.REMIT_WEBHOOK_URL, env?.REMIT_WEBHOOK_KEY]) {
    const s = String(secret || '').trim();
    if (s.length >= 4) out = out.split(s).join('***');
  }
  return out;
}

async function sendRemitWebhookTest(env, account, origin = '') {
  const url = String(env?.REMIT_WEBHOOK_URL || '').trim();
  const key = String(env?.REMIT_WEBHOOK_KEY || '').trim();
  const sentAt = new Date().toISOString();
  if (!url || !key) {
    return ok({ configured: false, ok: false, httpStatus: null, responseSnippet: '', elapsedMs: 0, sentAt, error: REMIT_WEBHOOK_NOT_CONFIGURED });
  }
  // Test links: marked test:true (Church Clerk only answers them with a chat ping to David)
  // and valid for 24 hours. The month is the current month; nothing is done for it.
  const month = sentAt.slice(0, 7);
  const exp = Math.floor(Date.now() / 1000) + REMIT_ACTION_TEST_TTL_S;
  const links = await buildRemitActionLinks(env, origin, { month, exp, test: true, people: Object.keys((await actionButtonPeople(env)).people) });
  const payload = {
    event: 'webhook_test',
    test: true,
    requestedBy: String(account?.name || '').trim() || 'admin',
    sentAt,
    app: 'rccg-kingdom-parish-app',
    parish: REMIT_ACTION_PARISH,
    month,
    links,
    linksExpireAt: links ? new Date(exp * 1000).toISOString() : null,
  };
  const target = maskWebhookHost(url);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: 'POST', headers: remitWebhookHeaders(env), body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REMIT_WEBHOOK_TEST_TIMEOUT_MS),
    });
    const text = await res.text().catch(() => '');
    const elapsedMs = Date.now() - started;
    const snippet = scrubRemitWebhookSecrets(text, env).replace(/\s+/g, ' ').trim().slice(0, 300);
    console.log(`[remit-webhook-test] HTTP ${res.status} in ${elapsedMs} ms (requested by ${payload.requestedBy})`);
    return ok({
      configured: true, ok: res.ok, httpStatus: res.status, responseSnippet: snippet, elapsedMs, sentAt, target,
      error: res.ok ? null : `The webhook answered HTTP ${res.status}`,
    });
  } catch (e) {
    const elapsedMs = Date.now() - started;
    const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    const error = timedOut
      ? `No answer within ${REMIT_WEBHOOK_TEST_TIMEOUT_MS / 1000} seconds`
      : `Could not reach the webhook: ${scrubRemitWebhookSecrets(e?.message || e, env).slice(0, 200)}`;
    console.error(`[remit-webhook-test] failed after ${elapsedMs} ms: ${error}`);
    return ok({ configured: true, ok: false, httpStatus: null, responseSnippet: '', elapsedMs, sentAt, target, error });
  }
}

async function createIncome(DB, data) {
  const id = data.id || newId('INC-');
  const hasSplitCols  = await tableHasColumns(DB, 'income', ['bank_transfer_amount', 'direct_petty_cash', 'source']);
  const hasMetaCols   = await tableHasColumns(DB, 'income', ['payment_method', 'donor_name']);
  const hasFirstFruit = await tableHasColumns(DB, 'income', ['first_fruit']);
  const hasWeekendOffering = await tableHasColumns(DB, 'income', ['weekend_offering']);
  const hasHolyCommunion = await tableHasColumns(DB, 'income', ['holy_communion_offering']);
  const canMergeSchema = hasSplitCols && hasMetaCols && hasFirstFruit && hasWeekendOffering && hasHolyCommunion;

  // A Sunday's collection is often entered in more than one sitting (e.g. Holy Communion
  // Offering counted and recorded separately, later, from the main offering). Rather than
  // creating a second row for the same date — which would split cash-with-accountant,
  // deposit-tracking and remittance figures across two records — fold the new amounts into
  // the existing same-date Sunday Collection row instead of inserting a duplicate.
  if (canMergeSchema && isSundayCollectionSource(data.source) && data.date && !data.id) {
    const existing = await DB.prepare(
      `SELECT * FROM income WHERE date=? AND (source='sunday_collection' OR source IS NULL OR source='') ORDER BY created_at ASC LIMIT 1`
    ).bind(data.date).first();
    if (existing) return mergeIntoIncome(DB, existing, data);
  }

  if (hasSplitCols && hasMetaCols && hasFirstFruit && hasWeekendOffering && hasHolyCommunion) {
    await DB.prepare(`
      INSERT INTO income
        (id,date,members_tithe,ministers_tithe,thanksgiving,sunday_school,
         slo,crm,workers_offering,first_fruit,children_offering,weekend_offering,holy_communion_offering,total_collection,
         bank_transfer_amount,direct_petty_cash,source,payment_method,donor_name,
         usher,recorded_by,notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).bind(
      id,
      data.date                 || new Date().toISOString().split('T')[0],
      data.membersTithe         || 0,
      data.ministersTithe       || 0,
      data.thanksgiving         || 0,
      data.sundaySchool         || 0,
      data.slo                  || 0,
      data.crm                  || 0,
      data.workersOffering      || 0,
      data.firstFruit           || 0,
      data.childrenOffering     || 0,
      data.weekendOffering      || 0,
      data.holyCommunionOffering|| 0,
      data.totalCollection      || 0,
      data.bankTransferAmount   || 0,
      data.directPettyCash      || 0,
      data.source               || 'sunday_collection',
      data.paymentMethod        || '',
      data.donorName            || '',
      data.usher                || '',
      data.recordedBy           || '',
      data.notes                || '',
    ).run();
  } else if (hasSplitCols && hasMetaCols && hasFirstFruit && hasWeekendOffering) {
    await DB.prepare(`
      INSERT INTO income
        (id,date,members_tithe,ministers_tithe,thanksgiving,sunday_school,
         slo,crm,workers_offering,first_fruit,children_offering,weekend_offering,total_collection,
         bank_transfer_amount,direct_petty_cash,source,payment_method,donor_name,
         usher,recorded_by,notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).bind(
      id,
      data.date                 || new Date().toISOString().split('T')[0],
      data.membersTithe         || 0,
      data.ministersTithe       || 0,
      data.thanksgiving         || 0,
      data.sundaySchool         || 0,
      data.slo                  || 0,
      data.crm                  || 0,
      data.workersOffering      || 0,
      data.firstFruit           || 0,
      data.childrenOffering     || 0,
      data.weekendOffering      || 0,
      data.totalCollection      || 0,
      data.bankTransferAmount   || 0,
      data.directPettyCash      || 0,
      data.source               || 'sunday_collection',
      data.paymentMethod        || '',
      data.donorName            || '',
      data.usher                || '',
      data.recordedBy           || '',
      data.notes                || '',
    ).run();
  } else if (hasSplitCols && hasMetaCols && hasFirstFruit) {
    await DB.prepare(`
      INSERT INTO income
        (id,date,members_tithe,ministers_tithe,thanksgiving,sunday_school,
         slo,crm,workers_offering,first_fruit,children_offering,total_collection,
         bank_transfer_amount,direct_petty_cash,source,payment_method,donor_name,
         usher,recorded_by,notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).bind(
      id,
      data.date                 || new Date().toISOString().split('T')[0],
      data.membersTithe         || 0,
      data.ministersTithe       || 0,
      data.thanksgiving         || 0,
      data.sundaySchool         || 0,
      data.slo                  || 0,
      data.crm                  || 0,
      data.workersOffering      || 0,
      data.firstFruit           || 0,
      data.childrenOffering     || 0,
      data.totalCollection      || 0,
      data.bankTransferAmount   || 0,
      data.directPettyCash      || 0,
      data.source               || 'sunday_collection',
      data.paymentMethod        || '',
      data.donorName            || '',
      data.usher                || '',
      data.recordedBy           || '',
      data.notes                || '',
    ).run();
  } else if (hasSplitCols && hasMetaCols) {
    await DB.prepare(`
      INSERT INTO income
        (id,date,members_tithe,ministers_tithe,thanksgiving,sunday_school,
         slo,crm,workers_offering,children_offering,total_collection,
         bank_transfer_amount,direct_petty_cash,source,payment_method,donor_name,
         usher,recorded_by,notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).bind(
      id,
      data.date                 || new Date().toISOString().split('T')[0],
      data.membersTithe         || 0,
      data.ministersTithe       || 0,
      data.thanksgiving         || 0,
      data.sundaySchool         || 0,
      data.slo                  || 0,
      data.crm                  || 0,
      data.workersOffering      || 0,
      data.childrenOffering     || 0,
      data.totalCollection      || 0,
      data.bankTransferAmount   || 0,
      data.directPettyCash      || 0,
      data.source               || 'sunday_collection',
      data.paymentMethod        || '',
      data.donorName            || '',
      data.usher                || '',
      data.recordedBy           || '',
      data.notes                || '',
    ).run();
  } else if (hasSplitCols) {
    await DB.prepare(`
      INSERT INTO income
        (id,date,members_tithe,ministers_tithe,thanksgiving,sunday_school,
         slo,crm,workers_offering,children_offering,total_collection,
         bank_transfer_amount,direct_petty_cash,source,
         usher,recorded_by,notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).bind(
      id,
      data.date                 || new Date().toISOString().split('T')[0],
      data.membersTithe         || 0,
      data.ministersTithe       || 0,
      data.thanksgiving         || 0,
      data.sundaySchool         || 0,
      data.slo                  || 0,
      data.crm                  || 0,
      data.workersOffering      || 0,
      data.childrenOffering     || 0,
      data.totalCollection      || 0,
      data.bankTransferAmount   || 0,
      data.directPettyCash      || 0,
      data.source               || 'sunday_collection',
      data.usher                || '',
      data.recordedBy           || '',
      data.notes                || '',
    ).run();
  } else {
    // Backward-compatible insert for databases that haven't run /api/init migration yet.
    await DB.prepare(`
      INSERT INTO income
        (id,date,members_tithe,ministers_tithe,thanksgiving,sunday_school,
         slo,crm,workers_offering,children_offering,total_collection,
         usher,recorded_by,notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).bind(
      id,
      data.date || new Date().toISOString().split('T')[0],
      data.membersTithe    || 0,
      data.ministersTithe  || 0,
      data.thanksgiving    || 0,
      data.sundaySchool    || 0,
      data.slo             || 0,
      data.crm             || 0,
      data.workersOffering || 0,
      data.childrenOffering|| 0,
      data.totalCollection || 0,
      data.usher           || '',
      data.recordedBy      || '',
      data.notes           || '',
    ).run();
  }
  // Save individual bank transfer details (JSON) if provided
  if (data.bankTransferDetails) {
    try { await DB.prepare(`UPDATE income SET bank_transfer_details=? WHERE id=?`).bind(data.bankTransferDetails, id).run(); } catch(e){}
  }
  // Amounts for admin-defined collection types live in their own JSON column, so they
  // are written after the insert — this keeps every legacy-schema INSERT branch above
  // untouched and degrades to a no-op on a DB that hasn't run the migration yet.
  const customAmounts = extractCustomCollections(data);
  if (Object.keys(customAmounts).length) await saveCustomCollections(DB, id, customAmounts);
  return ok({ ...data, id });
}async function updateIncome(DB, id, data) {
  // Used for confirming bank deposit
  if (data.depositConfirmed !== undefined) {
    await DB.prepare(`
      UPDATE income SET deposit_confirmed=?,teller_no=?,deposited_by=?,deposit_date=? WHERE id=?
    `).bind(
      data.depositConfirmed ? 1 : 0,
      data.tellerNo   || '',
      data.depositedBy|| '',
      data.depositDate|| '',
      id
    ).run();
  }
  // Used by IT Admin bank-ledger edit/delete to correct or zero-out the bank
  // transfer portion of an income record without touching the rest of it.
  if (data.bankTransferAmount !== undefined) {
    await DB.prepare(`UPDATE income SET bank_transfer_amount=? WHERE id=?`).bind(data.bankTransferAmount, id).run();
  }
  return ok({ id, updated: true });
}

async function deleteIncome(DB, id) {
  // Fetch the income row so we can reverse linked records.
  const row = await DB.prepare(`SELECT date, direct_petty_cash FROM income WHERE id=?`).bind(id).first();

  // 1. Remove cash deposit transactions linked to this income record.
  await DB.prepare(`DELETE FROM cash_transactions WHERE income_ref=?`).bind(id).run();

  // 2. Reverse any petty-cash refill that was auto-created from this income.
  //    The refill reference is "From Sunday collection <formatted-date>".
  //    Re-produce that same formatted date so we can match the row.
  if (row && Number(row.direct_petty_cash) > 0) {
    const fmtDate = new Intl.DateTimeFormat('en-NG', {
      day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Africa/Lagos'
    }).format(new Date(row.date + 'T12:00:00Z'));
    const expectedRef = `From Sunday collection ${fmtDate}`;

    await DB.prepare(
      `DELETE FROM petty_cash WHERE type='refill' AND reference=?`
    ).bind(expectedRef).run();

    // Restore the petty float.
    const cfg = await DB.prepare(`SELECT float_amount FROM petty_config WHERE id='main'`).first();
    if (cfg) {
      const newFloat = Number(cfg.float_amount) - Number(row.direct_petty_cash);
      await DB.prepare(`UPDATE petty_config SET float_amount=? WHERE id='main'`).bind(newFloat).run();
    }
  }

  // 3. Delete the income record itself.
  await DB.prepare(`DELETE FROM income WHERE id=?`).bind(id).run();
  return ok({ id, deleted: true });
}

// ── EXPENSES ──────────────────────────────────────────────────────
// By default the base64 receipt image is NOT returned — it can be hundreds of KB
// per row and made the all-rows list (and the Dashboard batch) balloon to multiple
// MB, which stalled first load on slow links. The client gets a lightweight
// `hasReceiptImage` flag and fetches the actual image on demand via
// /api/expense-receipt/:id. Pass includeImages=true (?full=1) for full backups.
async function getExpenses(DB, includeImages = false) {
  const sql = includeImages
    ? `SELECT * FROM expenses ORDER BY date DESC, created_at DESC`
    : `SELECT id,date,category,subcategory,description,amount,receipt_no,receipt_file_name,
              payment_method,notes,recorded_by,petty_ref,status,bank_amount,cash_amount,
              petty_amount,no_receipt,income_ref,created_at,
              (receipt_image IS NOT NULL AND receipt_image != '') AS has_receipt_image
         FROM expenses ORDER BY date DESC, created_at DESC`;
  const { results } = await DB.prepare(sql).all();
  return ok((results || []).map(row => ({
    id:              row.id,
    date:            row.date,
    category:        row.category,
    subCategory:     row.subcategory,
    description:     row.description,
    amount:          row.amount,
    receiptNo:       row.receipt_no,
    receiptImage:    includeImages ? row.receipt_image : undefined,
    hasReceiptImage: includeImages ? !!row.receipt_image : row.has_receipt_image === 1,
    receiptFileName: row.receipt_file_name,
    paymentMethod:   row.payment_method,
    notes:           row.notes,
    recordedBy:      row.recorded_by,
    pettyRef:        row.petty_ref,
    status:          row.status,
    bankAmount:      row.bank_amount  || 0,
    cashAmount:      row.cash_amount  || 0,
    pettyAmount:     row.petty_amount || 0,
    noReceipt:       row.no_receipt === 1,
    incomeRef:       row.income_ref || '',
    createdAt:       row.created_at,
  })));
}

// Lazy fetch of a single expense's receipt image (kept out of the list payloads).
async function getExpenseReceipt(DB, id) {
  const row = await DB.prepare(`SELECT receipt_image, receipt_file_name FROM expenses WHERE id=?`).bind(id).first();
  if (!row) return err('Expense not found', 404);
  return ok({ receiptImage: row.receipt_image || '', receiptFileName: row.receipt_file_name || '' });
}

// opts.silent = no notification (restore/import). opts.noPush = in-app notification only, no phone buzz (bulk imports).
async function createExpense(DB, data, opts = {}) {
  const id = data.id || newId('EXP-');
  const insertStmt = DB.prepare(`
    INSERT INTO expenses
      (id,date,category,subcategory,description,amount,receipt_no,receipt_image,receipt_file_name,
       payment_method,notes,recorded_by,petty_ref,status,bank_amount,cash_amount,petty_amount,no_receipt,income_ref)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).bind(
    id,
    data.date            || new Date().toISOString().split('T')[0],
    data.category        || '',
    data.subCategory     || '',
    data.description     || '',
    data.amount          || 0,
    data.receiptNo       || '',
    data.receiptImage    || '',
    data.receiptFileName || '',
    data.paymentMethod   || 'petty_cash',
    data.notes           || '',
    data.recordedBy      || '',
    data.pettyRef        || '',
    data.status          || 'approved',
    data.bankAmount      || 0,
    data.cashAmount      || 0,
    data.pettyAmount     || 0,
    data.noReceipt       ? 1 : 0,
    data.incomeRef       || '',
  );

  const pettyDeduction = Number(data.pettyAmount) || 0;
  if (pettyDeduction > 0) {
    const deductStmt = DB.prepare(
      `UPDATE petty_config SET float_amount = float_amount - ? WHERE id='main'`
    ).bind(pettyDeduction);
    await DB.batch([insertStmt, deductStmt]);
  } else {
    await insertStmt.run();
  }
  // Every expense that is recorded shows in the bell and (unless noPush) buzzes phones. Never fails the save.
  if (!opts.silent) {
    try {
      const amt = Math.round((Number(data.amount) || 0) * 100) / 100;
      const what = [data.category, data.subCategory].filter(Boolean).join(' / ');
      const note = String(data.description || '').trim().slice(0, 80);
      await createNotification(DB, {
        title: 'Expense Recorded',
        body: `₦${amt.toLocaleString('en-US', { maximumFractionDigits: 2 })}${what ? ` — ${what}` : ''}${note ? ` (${note})` : ''}`,
        type: 'info',
        push: opts.noPush ? false : undefined,
      });
    } catch (e) { console.warn('[notify] expense notification skipped:', e?.message || e); }
  }
  return ok({ ...data, id, pettyDeducted: pettyDeduction > 0 });
}

async function updateExpense(DB, id, data) {
  const fieldMap = {
    date:            'date',
    category:        'category',
    subCategory:     'subcategory',
    description:     'description',
    amount:          'amount',
    receiptNo:       'receipt_no',
    receiptImage:    'receipt_image',
    receiptFileName: 'receipt_file_name',
    paymentMethod:   'payment_method',
    notes:           'notes',
    recordedBy:      'recorded_by',
    pettyRef:        'petty_ref',
    status:          'status',
    bankAmount:      'bank_amount',
    cashAmount:      'cash_amount',
    pettyAmount:     'petty_amount',
    noReceipt:       'no_receipt',
    incomeRef:       'income_ref',
  };
  const sets = [];
  const vals = [];
  for (const [jsKey, dbCol] of Object.entries(fieldMap)) {
    if (data[jsKey] !== undefined && data[jsKey] !== null) {
      sets.push(`${dbCol}=?`);
      vals.push(jsKey === 'noReceipt' ? (data[jsKey] ? 1 : 0) : data[jsKey]);
    }
  }
  if (sets.length === 0) return ok({ id, updated: false, reason: 'No fields to update' });
  vals.push(id);
  await DB.prepare(`UPDATE expenses SET ${sets.join(',')} WHERE id=?`).bind(...vals).run();
  return ok({ id, updated: true });
}

async function deleteExpense(DB, id) {
  const row = await DB.prepare(`SELECT petty_amount FROM expenses WHERE id=?`).bind(id).first();
  const pettyAmount = Number(row?.petty_amount) || 0;

  const deleteStmt = DB.prepare(`DELETE FROM expenses WHERE id=?`).bind(id);
  if (pettyAmount > 0) {
    const restoreStmt = DB.prepare(
      `UPDATE petty_config SET float_amount = float_amount + ? WHERE id='main'`
    ).bind(pettyAmount);
    await DB.batch([deleteStmt, restoreStmt]);
  } else {
    await deleteStmt.run();
  }
  return ok({ id, deleted: true, pettyRestored: pettyAmount });
}

// ── PETTY CASH ────────────────────────────────────────────────────
async function getPettyConfig(DB) {
  const row = await DB.prepare(`SELECT * FROM petty_config WHERE id='main'`).first();
  return ok({ float: row?.float_amount ?? 50000, max: row?.max_float ?? 50000 });
}

async function updatePettyConfig(DB, data) {
  await DB.prepare(`UPDATE petty_config SET float_amount=?,max_float=? WHERE id='main'`)
    .bind(data.float, data.max).run();
  return ok({ float: data.float, max: data.max });
}

async function recalcPettyFloat(DB) {
  const cfg = await DB.prepare(`SELECT float_amount, max_float FROM petty_config WHERE id='main'`).first();

  // Sum petty deductions from all expense records
  const expRow = await DB.prepare(`
    SELECT COALESCE(SUM(petty_amount), 0) AS total
    FROM expenses WHERE petty_amount > 0
  `).first();
  const totalExpenseDeductions = expRow?.total || 0;

  // Sum all petty cash history float movements (refills, advances, settlements)
  const { results: pettyRows } = await DB.prepare(`SELECT * FROM petty_cash`).all();
  let historyDelta = 0;
  for (const h of (pettyRows || [])) {
    if (h.type === 'refill' && (h.status === 'approved' || h.status === 'settled')) {
      historyDelta += Number(h.amount) || 0;
    }
    if (h.type === 'advance' && (h.status === 'approved' || h.status === 'settled')) {
      historyDelta -= Number(h.amount) || 0;
      if (h.status === 'settled') {
        historyDelta += Number(h.change_returned) || 0;
        historyDelta -= Number(h.extra_spent) || 0;
      }
    }
    if (h.type === 'disbursement' && h.status === 'approved') {
      historyDelta -= Number(h.amount) || 0;
    }
    // Petty cash deposited into the bank leaves the float — must mirror the
    // client-side pettyFloatEvents() branch for this type exactly, or every
    // Petty Cash page load "self-heals" the float back UP as if the deposit
    // never happened, silently re-inflating the balance.
    if (h.type === 'petty_to_bank' && (h.status === 'approved' || h.status === 'settled')) {
      historyDelta -= Number(h.amount) || 0;
    }
  }

  // Start from 0 — refills add cash, expenses/advances remove it.
  // max_float is only the approved spending limit, not a starting balance.
  const correctFloat = historyDelta - totalExpenseDeductions;
  const currentFloat = cfg?.float_amount ?? 0;
  const drift = correctFloat - currentFloat;

  await DB.prepare(`UPDATE petty_config SET float_amount=? WHERE id='main'`).bind(correctFloat).run();

  return ok({
    previousFloat: currentFloat,
    correctedFloat: correctFloat,
    drift,
    breakdown: { totalExpenseDeductions, historyDelta }
  });
}

async function getPetty(DB) {
  const { results } = await DB.prepare(`SELECT * FROM petty_cash ORDER BY created_at DESC`).all();
  return ok((results || []).map(row => ({
    id:               row.id,
    type:             row.type,
    purpose:          row.purpose,
    amount:           row.amount,
    actualAmount:     row.actual_amount  || 0,
    originalAmount:   row.original_amount || 0,
    category:         row.category,
    dateNeeded:       row.date_needed,
    notes:            row.notes,
    requestedBy:      row.requested_by,
    approvedBy:       row.approved_by,
    approvedAt:       row.approved_at,
    rejectedBy:       row.rejected_by,
    rejectionReason:  row.rejection_reason,
    rejectedAt:       row.rejected_at,
    receiptNo:        row.receipt_no,
    settledAt:        row.settled_at,
    settledBy:        row.settled_by,
    changeReturned:   row.change_returned,
    vendor:           row.vendor,
    reference:        row.reference,
    authorizedBy:     row.authorized_by,
    status:           row.status,
    paymentMethod:    row.payment_method || '',
    bankAmount:       row.bank_amount    || 0,
    cashAmount:       row.cash_amount    || 0,
    expenseRefs:      safeJsonParse(row.expense_refs, []),
    noReceipt:        row.no_receipt === 1,
    createdAt:        row.created_at,
  })));
}

async function createPettyEntry(DB, data) {
  const id = data.id || newId('PC-');
  await DB.prepare(`
    INSERT INTO petty_cash
      (id,type,purpose,amount,category,date_needed,notes,requested_by,reference,authorized_by,
       status,payment_method,bank_amount,cash_amount,expense_refs,no_receipt)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).bind(
    id,
    data.type         || 'request',
    data.purpose      || '',
    data.amount       || 0,
    data.category     || '',
    data.dateNeeded   || '',
    data.notes        || '',
    data.requestedBy  || '',
    data.reference    || '',
    data.authorizedBy || '',
    data.status       || 'pending_approval',
    data.paymentMethod|| '',
    data.bankAmount   || 0,
    data.cashAmount   || 0,
    data.expenseRefs  ? JSON.stringify(data.expenseRefs) : '',
    data.noReceipt    ? 1 : 0,
  ).run();
  return ok({ ...data, id });
}

async function updatePettyEntry(DB, id, data) {
  // Build SET clause dynamically — only update fields that are provided
  const fieldMap = {
    status:           'status',
    amount:           'amount',
    notes:            'notes',
    paymentMethod:    'payment_method',
    bankAmount:       'bank_amount',
    cashAmount:       'cash_amount',
    approvedBy:       'approved_by',
    approvedAt:       'approved_at',
    rejectedBy:       'rejected_by',
    rejectionReason:  'rejection_reason',
    rejectedAt:       'rejected_at',
    receiptNo:        'receipt_no',
    settledAt:        'settled_at',
    settledBy:        'settled_by',
    actualAmount:     'actual_amount',
    originalAmount:   'original_amount',
    reference:        'reference',
    changeReturned:   'change_returned',
    vendor:           'vendor',
  };
  const sets = [];
  const vals = [];
  for (const [jsKey, dbCol] of Object.entries(fieldMap)) {
    if (data[jsKey] !== undefined && data[jsKey] !== null) {
      sets.push(`${dbCol}=?`);
      vals.push(data[jsKey]);
    }
  }
  if (sets.length === 0) return ok({ id, updated: false, reason: 'No fields to update' });
  vals.push(id);
  await DB.prepare(`UPDATE petty_cash SET ${sets.join(',')} WHERE id=?`).bind(...vals).run();
  return ok({ id, updated: true });
}

async function deletePettyEntry(DB, id) {
  const row = await DB.prepare(`SELECT type, amount, status FROM petty_cash WHERE id=?`).bind(id).first();
  if (!row) return err('Petty cash entry not found', 404);

  // Adjust the petty float to reverse the effect of this entry.
  const cfg = await DB.prepare(`SELECT float_amount FROM petty_config WHERE id='main'`).first();
  if (cfg) {
    let delta = 0;
    if (row.type === 'refill') {
      // Refill added to the float — reverse it.
      delta = -Number(row.amount);
    } else if (row.status === 'settled') {
      // A settled advance reduced the float — restore it.
      delta = Number(row.amount);
    }
    if (delta !== 0) {
      const newFloat = Number(cfg.float_amount) + delta;
      await DB.prepare(`UPDATE petty_config SET float_amount=? WHERE id='main'`).bind(newFloat).run();
    }
  }

  await DB.prepare(`DELETE FROM petty_cash WHERE id=?`).bind(id).run();
  return ok({ id, deleted: true });
}

// ── REMITTANCES ───────────────────────────────────────────────────
async function getRemittances(DB) {
  const { results } = await DB.prepare(`SELECT * FROM remittances ORDER BY paid_date DESC, created_at DESC`).all();
  return ok((results || []).map(row => ({
    id:            row.id,
    label:         row.label,
    amount:        row.amount,
    paidDate:      row.paid_date,
    reference:     row.reference,
    authorizedBy:  row.authorized_by,
    status:        row.status,
    periodFrom:    row.period_from  || '',
    periodTo:      row.period_to    || '',
    paymentMethod: row.payment_method || 'bank_transfer',
    notes:         row.notes        || '',
    submittedBy:   row.submitted_by || '',
    approvedBy:    row.approved_by  || '',
    approvedAt:    row.approved_at  || '',
    bankAmount:           row.bank_amount            || 0,
    cashAmount:           row.cash_amount            || 0,
    dueAtTimeOfPayment:   row.due_at_time_of_payment || 0,
    part:                 row.part || '',
    breakdownSnapshot:    row.breakdown_snapshot || '',
    areaTotalPaid:        row.area_total_paid || 0,
    otherParishesAmount:  row.other_parishes_amount || 0,
    satelliteFundRef:     row.satellite_fund_ref || '',
    createdAt:     row.created_at,
  })));
}

async function createRemittance(DB, data) {
  const id = data.id || newId('REM-');
  await DB.prepare(`
    INSERT INTO remittances
      (id, label, amount, paid_date, reference, authorized_by, status,
       period_from, period_to, payment_method, notes, submitted_by, bank_amount, cash_amount,
       due_at_time_of_payment, part, breakdown_snapshot, area_total_paid, other_parishes_amount, satellite_fund_ref)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).bind(
    id,
    data.label               || '',
    data.amount              || 0,
    data.paidDate            || '',
    data.reference           || '',
    data.authorizedBy        || '',
    data.status              || 'paid',
    data.periodFrom          || '',
    data.periodTo            || '',
    data.paymentMethod       || 'bank_transfer',
    data.notes               || '',
    data.submittedBy         || '',
    data.bankAmount          || 0,
    data.cashAmount          || 0,
    data.dueAtTimeOfPayment  || 0,
    data.part                || '',
    data.breakdownSnapshot   || '',
    data.areaTotalPaid       || 0,
    data.otherParishesAmount || 0,
    data.satelliteFundRef    || '',
  ).run();

  // Part A Area Payment overage: the linked satellite_funds 'out' entry (created
  // just before this remittance — see submitRemittance in src/js/app.js) was given
  // a normal bank mirror like any other pool payout. But this specific satellite
  // share never actually left the bank a second time — it's already fully carried
  // by the remittance's own bank_amount above (the one real wire transfer covers
  // parish share + satellite share together), so that duplicate mirror must be
  // removed. Only now, with a real persisted remittance row to check against, can
  // the server verify that safely — never trust a bare client-supplied flag for
  // this (a raw boolean on the satellite-funds endpoint could suppress the mirror
  // for an unrelated standalone payout too). Verification requires an exact match
  // on direction/channel/purpose/amount against this remittance's own
  // otherParishesAmount; anything that doesn't match is left untouched — failing
  // toward the safe side, since a leftover mirror double-counts an outflow, it
  // never hides one.
  if (data.part === 'a' && data.satelliteFundRef && (data.otherParishesAmount || 0) > 0) {
    try {
      const sat = await DB.prepare(`SELECT * FROM satellite_funds WHERE id=?`).bind(data.satelliteFundRef).first();
      if (sat && sat.direction === 'out' && sat.channel === 'bank' && sat.purpose === 'province_remittance'
          && sat.bank_ref && Math.abs((sat.amount || 0) - data.otherParishesAmount) < 0.5) {
        await DB.batch([
          DB.prepare(`DELETE FROM cash_transactions WHERE id=?`).bind(sat.bank_ref),
          DB.prepare(`UPDATE satellite_funds SET bank_ref='' WHERE id=?`).bind(data.satelliteFundRef),
        ]);
      }
    } catch (e) { /* leave the mirror in place — safe fallback, see comment above */ }
  }

  return ok({ ...data, id });
}

async function updateRemittance(DB, id, data) {
  const row = await DB.prepare(`SELECT * FROM remittances WHERE id=?`).bind(id).first();
  if (!row) return err('Remittance not found', 404);
  const status      = data.status      || row.status;
  const approvedBy  = data.approvedBy  || row.approved_by  || '';
  const approvedAt  = data.approvedAt  || row.approved_at  || '';
  const notes       = data.notes       !== undefined ? data.notes : (row.notes || '');
  const amount      = data.amount      !== undefined ? data.amount    : row.amount;
  const reference   = data.reference   !== undefined ? data.reference : (row.reference || '');
  await DB.prepare(
    `UPDATE remittances SET status=?, approved_by=?, approved_at=?, notes=?, amount=?, reference=? WHERE id=?`
  ).bind(status, approvedBy, approvedAt, notes, amount, reference, id).run();
  return ok({ id, status, approvedBy, approvedAt, amount, reference });
}

async function deleteRemittance(DB, id, force = false) {
  const row = await DB.prepare(`SELECT * FROM remittances WHERE id=?`).bind(id).first();
  if (!row) return err('Remittance not found', 404);
  if (row.status !== 'pending_approval' && !force) return err('Only pending remittances can be deleted', 403);

  // Reverse the linked satellite_funds 'out' entry (Part A "Area Payment" satellite
  // overage — see createRemittance/submitRemittance in src/js/app.js) BEFORE the
  // remittance row itself is gone. deleteSatelliteFund reverses whichever bank/petty
  // mirror that entry created, exactly like any standalone satellite_funds deletion —
  // non-fatal to this remittance delete if it's already gone for some reason.
  if (row.satellite_fund_ref) {
    try { await deleteSatelliteFund(DB, row.satellite_fund_ref); } catch (e) { /* already gone — non-fatal */ }
  }

  const stmts = [DB.prepare(`DELETE FROM remittances WHERE id=?`).bind(id)];
  // Clear the matching unread pending-approval notification so it doesn't linger
  if (row.submitted_by) {
    stmts.push(
      DB.prepare(
        `DELETE FROM notifications WHERE title='Remittance Pending Approval' AND body LIKE ? AND is_read=0`
      ).bind(`%${row.submitted_by}%`)
    );
  }
  await DB.batch(stmts);
  return ok({ id, deleted: true, label: row.label, amount: row.amount, submittedBy: row.submitted_by });
}

// ── SATELLITE / ZONE PASS-THROUGH FUND ─────────────────────────────
// Money the parish receives from and remits on behalf of its satellite parishes
// (Province remittance contributions + joint area/zone payments). This is
// custodial/agency money, never this parish's own income or expense, so it is
// kept entirely out of the `income` and `expenses` tables and never feeds their
// totals. This table is the SINGLE SOURCE OF TRUTH for the held-for-satellites
// balance (see calcChurchBalance in src/js/app.js): held = sum(in) − sum(out) −
// sum(transfer_out).
//
// `direction` is one of:
//   'in'           — money received from a satellite parish. Mirrored into
//                     cash_transactions as a cash_deposit (destination=
//                     'satellite_passthrough') so the bank balance matches the
//                     real bank statement.
//   'out'          — money forwarded to Province / joint area-zone on the
//                     satellites' behalf. Mirrored as a withdrawal (same
//                     destination tag) — leaves the bank for real.
//   'transfer_out' — reclassifies some of the ALREADY-HELD balance as the
//                     parish's own money (reasons in `purpose`: 'gift',
//                     'reimbursement', 'correction'). The cash is already
//                     sitting in the bank (it arrived via an 'in' deposit,
//                     which already raised bankBalance) — a transfer must
//                     create NO bank movement, so it has no bank_ref/mirror.
//                     Reducing `held` by X alone is the complete balance
//                     effect; see calcChurchBalance. Reporting layers may
//                     additionally surface purpose='gift' transfers as parish
//                     income (see summarizeSatelliteFunds in src/js/app.js) —
//                     that is a display/report classification only and must
//                     never touch the `income` table.
async function getSatelliteFunds(DB) {
  const { results } = await DB.prepare(`SELECT * FROM satellite_funds ORDER BY date DESC, created_at DESC`).all();
  return ok((results || []).map(row => ({
    id:         row.id,
    date:       row.date,
    direction:  row.direction,
    amount:     row.amount,
    purpose:    row.purpose,
    note:       row.note,
    reference:  row.reference,
    recordedBy: row.recorded_by,
    bankRef:    row.bank_ref || '',
    channel:    row.channel || 'bank',
    pettyRef:   row.petty_ref || '',
    createdAt:  row.created_at,
  })));
}

async function createSatelliteFund(DB, data) {
  const id        = data.id || newId('SAT-');
  const direction = ['out', 'transfer_out'].includes(data.direction) ? data.direction : 'in';
  const amount    = data.amount || 0;
  const date      = data.date || new Date().toISOString().split('T')[0];
  const purpose   = data.purpose || 'other';
  const note      = data.note || '';
  const reference = data.reference || '';
  const recordedBy = data.recordedBy || '';
  // channel: for direction='in', a satellite parish can hand the money to the
  // accountant as cash instead of sending it straight to the bank ('bank'|'cash').
  // For direction='out', the officer paying on the satellites' behalf may fund it
  // from the bank, Petty Cash, or the Accountant's own cash ('bank'|'petty_cash'|
  // 'cash_accountant') — see calcChurchBalance/renderBank in src/js/app.js for how
  // each funding source enters the balance. 'transfer_out' ignores channel entirely
  // (no funding source — it never moves real cash, see below).
  const channel = direction === 'in'
    ? (data.channel === 'cash' ? 'cash' : 'bank')
    : direction === 'out'
      ? (['petty_cash', 'cash_accountant'].includes(data.channel) ? data.channel : 'bank')
      : 'bank';

  let bankRefId = '';
  let pettyRefId = '';
  if ((direction === 'in' && channel === 'bank') || (direction === 'out' && channel === 'bank')) {
    // Mirror into the bank ledger via the same mechanism the Bank module's normal
    // deposit/withdrawal flows use, so the bank balance reflects this real cash
    // movement. Both use destination='satellite_passthrough' — a marker that (a)
    // keeps deposits from being mistaken for the accountant's own cash reaching the
    // bank (see cashDepositedFromAccountant in calcChurchBalance) and (b) keeps
    // withdrawals from triggering the accountant_cash/admin_petty_cash/direct_expense
    // side effects a normal bank withdrawal has — see submitBankWithdrawal.
    bankRefId = newId('CTX-');
    const description = `Satellite/Zone Pass-Through Fund — ${purpose.replace(/_/g, ' ')}${note ? ': ' + note : ''}`;
    const bankTxData = direction === 'in'
      ? { id: bankRefId, type: 'cash_deposit', date, amount, description, reference, recordedBy, depositMethod: 'bank_transfer', incomeRef: '', destination: 'satellite_passthrough' }
      : { id: bankRefId, type: 'withdrawal', date, amount, description, reference, recordedBy, authorizedBy: recordedBy, destination: 'satellite_passthrough' };
    await createCashTransaction(DB, bankTxData);
  } else if (direction === 'out' && channel === 'petty_cash') {
    // Fund the payout from the Petty Cash float instead of the bank — mirrors an
    // ordinary petty disbursement (see createPettyEntry) so calcPettyFloatFromLedger
    // picks it up via pettyFloatEvents' type==='disbursement'&&status==='approved'
    // branch automatically, with no formula changes needed there.
    pettyRefId = newId('PC-');
    const purposeText = `Satellite/Zone Pool payout — ${purpose.replace(/_/g, ' ')}`;
    await createPettyEntry(DB, {
      id: pettyRefId, type: 'disbursement', status: 'approved', amount, date,
      purpose: purposeText, notes: note, requestedBy: recordedBy, authorizedBy: recordedBy,
      reference,
    });
  }
  // direction === 'transfer_out' (never moves cash — see comment below), OR
  // direction==='in' with channel==='cash', OR direction==='out' with
  // channel==='cash_accountant': deliberately NO bank/petty mirror. A cash-channel
  // 'in' receipt sits with the accountant instead of the bank (calcChurchBalance's
  // satelliteCashIn term) until deposited via the normal accountant cash-deposit
  // flow. A cash_accountant-channel 'out' payout is funded straight from the
  // accountant's own cash on hand — see calcChurchBalance's satelliteCashAccountantOut
  // term, which subtracts it from cashWithAccountantRaw the same way satelliteCashIn
  // adds to it.

  await DB.prepare(`
    INSERT INTO satellite_funds
      (id, date, direction, amount, purpose, note, reference, recorded_by, bank_ref, channel, petty_ref)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `).bind(id, date, direction, amount, purpose, note, reference, recordedBy, bankRefId, channel, pettyRefId).run();

  return ok({ id, date, direction, amount, purpose, note, reference, recordedBy, bankRef: bankRefId, channel, pettyRef: pettyRefId });
}

async function deleteSatelliteFund(DB, id) {
  const row = await DB.prepare(`SELECT * FROM satellite_funds WHERE id=?`).bind(id).first();
  if (!row) return err('Satellite fund entry not found', 404);
  // Reverse whichever mirror this entry created — exactly one of bank_ref/petty_ref
  // is ever set (or neither, for a cash_accountant-funded 'out' or a 'transfer_out'),
  // so the bank balance / petty float stay accurate after the delete.
  if (row.bank_ref) {
    await DB.prepare(`DELETE FROM cash_transactions WHERE id=?`).bind(row.bank_ref).run();
  } else if (row.petty_ref) {
    await DB.prepare(`DELETE FROM petty_cash WHERE id=?`).bind(row.petty_ref).run();
  }
  await DB.prepare(`DELETE FROM satellite_funds WHERE id=?`).bind(id).run();
  return ok({ id, deleted: true, direction: row.direction, amount: row.amount });
}

// ── LOANS (money lent out / borrowed) ─────────────────────────────────
// A loan is never income and never part of a remittance: it only moves money between
// "in hand" and "owed" (see calcChurchBalance in src/js/app.js). One person records it,
// a DIFFERENT person acknowledges it, and only then does it change any balance.
// Bank-channel loans mirror into the bank ledger the same way satellite pass-through
// money does (destination 'satellite_passthrough' keeps it out of collection deposits);
// cash-channel loans have no mirror and are counted on the accountant's cash line.
const LOAN_ROLES = ['it_admin', 'accountant', 'admin_officer', 'pastor'];
const LOAN_EPS = 0.005;
const loanCents = v => Math.round(Number(v || 0) * 100);
const forgivenessSchemaReady = new WeakSet();
async function ensureForgivenessSchema(DB) {
  if (forgivenessSchemaReady.has(DB)) return;
  const statements = [
    `CREATE TABLE IF NOT EXISTS loan_forgiveness (
      id TEXT PRIMARY KEY, loan_id TEXT NOT NULL, amount REAL NOT NULL CHECK(amount > 0),
      status TEXT NOT NULL DEFAULT 'pending', reason TEXT NOT NULL, requested_by_id TEXT NOT NULL,
      requested_by_name TEXT NOT NULL, requested_at TEXT NOT NULL, confirmed_by_id TEXT DEFAULT '',
      confirmed_by_name TEXT DEFAULT '', confirmed_at TEXT DEFAULT '', date TEXT DEFAULT '', decision_reason TEXT DEFAULT '')`,
    `CREATE TABLE IF NOT EXISTS loan_forgiveness_corrections (
      id TEXT PRIMARY KEY, forgiveness_id TEXT NOT NULL, loan_id TEXT NOT NULL, amount REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', reason TEXT NOT NULL, requested_by_id TEXT NOT NULL,
      requested_by_name TEXT NOT NULL, requested_at TEXT NOT NULL, confirmed_by_id TEXT DEFAULT '',
      confirmed_by_name TEXT DEFAULT '', confirmed_at TEXT DEFAULT '', date TEXT DEFAULT '', decision_reason TEXT DEFAULT '')`,
    `CREATE UNIQUE INDEX IF NOT EXISTS loan_forgiveness_one_correction ON loan_forgiveness_corrections(forgiveness_id) WHERE status IN ('pending','confirmed')`,
    `CREATE UNIQUE INDEX IF NOT EXISTS loan_forgiveness_one_pending ON loan_forgiveness(loan_id) WHERE status='pending'`,
  ];
  for (const sql of statements) await DB.prepare(sql).run();
  forgivenessSchemaReady.add(DB);
}



async function loanActor(DB, authz) {
  const u = authz?.finance;
  if (!u) return err('Sign in to use Loans.', 401);
  if (!LOAN_ROLES.includes(u.role)) return err(`Role '${u.role}' may not record or acknowledge loans.`, 403);
  let name = u.name;
  if (!name) {
    const row = await DB.prepare(`SELECT name FROM users WHERE id=?`).bind(u.id).first();
    name = row?.name || String(u.id);
  }
  return { id: String(u.id), role: u.role, name };
}

const loanChannel = v => (v === 'bank' ? 'bank' : v === 'petty' ? 'petty' : 'cash');   // cash = Cash with the Accountant

// People who may see names, purposes and notes. Everyone else only ever gets amounts and status (for the balance).
function loanSanitize(loans) {
  const people = new Map();
  const alias = name => {
    const k = String(name || '').trim().toLowerCase();
    if (!people.has(k)) people.set(k, `Person ${people.size + 1}`);
    return people.get(k);
  };
  return loans.map(l => ({
    id: l.id, person: alias(l.person), direction: l.direction, amount: l.amount, date: l.date, dueDate: '', purpose: '', note: '',
    reference: '', channel: l.channel, status: l.status, recordedById: '', recordedByName: '', recordedByRole: '',
    acknowledgedByName: '', acknowledgedAt: '', rejectedReason: '', bankRef: '', settledAt: l.settledAt, createdAt: l.createdAt,
    repaid: l.repaid, outstanding: l.outstanding, forgiven: l.forgiven,
    forgivenessCorrections:(l.forgivenessCorrections || []).map(c => ({amount:c.amount,status:c.status,date:c.date})),
    forgiveness: (l.forgiveness || []).map(f => ({ amount:f.amount, status:f.status, date:f.date })),
    repayments: (l.repayments || []).map(r => ({ id: r.id, loanId: r.loanId, amount: r.amount, date: r.date, channel: r.channel, status: r.status,
      reference: '', note: '', recordedById: '', recordedByName: '', acknowledgedByName: '', acknowledgedAt: '', rejectedReason: '', bankRef: '', createdAt: r.createdAt })),
  }));
}

function loanDateOrToday(v) {
  const d = String(v || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : new Date().toISOString().split('T')[0];
}

function mapRepayment(r) {
  return {
    id: r.id, loanId: r.loan_id, amount: r.amount, date: r.date, channel: r.channel || 'cash',
    reference: r.reference || '', note: r.note || '', status: r.status,
    recordedById: r.recorded_by_id || '', recordedByName: r.recorded_by_name || '',
    acknowledgedByName: r.acknowledged_by_name || '', acknowledgedAt: r.acknowledged_at || '',
    rejectedReason: r.rejected_reason || '', bankRef: r.bank_ref || '', bankLine: r.bank_line || '',
    confirmedBy: loanConfirmedBy(r),
    ...loanReceiptFields(r),
    createdAt: r.created_at,
  };
}

const loanConfirmedBy = r => r.acknowledged_by_id === 'bank-match' ? 'bank' : r.acknowledged_by_id === 'holder' ? 'holder'
  : r.acknowledged_by_id === 'receipt-ai' ? 'receipt' : (r.acknowledged_at ? 'person' : '');
// Never the photo itself: only the status, and the AI's note when it flagged the receipt.
function loanReceiptFields(r) {
  const receiptStatus = r.receipt_status || '';
  const f = { receiptStatus, hasReceipt: !!receiptStatus };
  if (receiptStatus === 'flagged') f.receiptNote = String(r.receipt_note || '').slice(0, 300);
  return f;
}

function mapForgiveness(r) {
  return { id:r.id, loanId:r.loan_id, amount:r.amount, status:r.status, reason:r.reason,
    requestedById:r.requested_by_id, requestedByName:r.requested_by_name, requestedAt:r.requested_at,
    confirmedById:r.confirmed_by_id, confirmedByName:r.confirmed_by_name, confirmedAt:r.confirmed_at,
    date:r.date, decisionReason:r.decision_reason };
}
function mapLoan(row, repayments, forgiveness = [], corrections = []) {
  const mine = repayments.filter(r => r.loan_id === row.id).map(mapRepayment);
  const repaid = mine.filter(r => r.status === 'confirmed').reduce((s,r) => s + loanCents(r.amount),0) / 100;
  const history = forgiveness.filter(f => f.loan_id === row.id).map(mapForgiveness);
  const correctionHistory = corrections.filter(c => c.loan_id === row.id).map(c => ({...mapForgiveness(c),forgivenessId:c.forgiveness_id}));
  const forgiven = (history.filter(f => f.status === 'confirmed').reduce((t,f) => t + loanCents(f.amount),0) - correctionHistory.filter(c => c.status === 'confirmed').reduce((t,c) => t + loanCents(c.amount),0)) / 100;
  return {
    id: row.id, person: row.person, direction: row.direction, amount: row.amount, date: row.date,
    dueDate: row.due_date || '', purpose: row.purpose || '', note: row.note || '', reference: row.reference || '',
    channel: row.channel || 'cash', status: row.status,
    recordedById: row.recorded_by_id || '', recordedByName: row.recorded_by_name || '', recordedByRole: row.recorded_by_role || '',
    acknowledgedByName: row.acknowledged_by_name || '', acknowledgedAt: row.acknowledged_at || '',
    rejectedReason: row.rejected_reason || '', bankRef: row.bank_ref || '', pettyRef: row.petty_ref || '', settledAt: row.settled_at || '',
    bankLine: row.bank_line || '',
    confirmedBy: loanConfirmedBy(row),
    ...loanReceiptFields(row),
    createdAt: row.created_at, repayments: mine, repaid, forgiveness: history, forgivenessCorrections:correctionHistory, forgiven,
    outstanding: row.status === 'active' ? Math.max(0,loanCents(row.amount) - loanCents(repaid) - loanCents(forgiven))/100 : 0,
  };
}

async function getLoans(DB, authz) {
  await ensureForgivenessSchema(DB);
  const [{ results: loans }, { results: reps }, { results: forgiveness }, { results: corrections }] = await Promise.all([
    DB.prepare(`SELECT * FROM loans ORDER BY date DESC, created_at DESC`).all(),
    DB.prepare(`SELECT * FROM loan_repayments ORDER BY date ASC, created_at ASC`).all(),
    DB.prepare(`SELECT * FROM loan_forgiveness ORDER BY requested_at ASC`).all(),
    DB.prepare(`SELECT * FROM loan_forgiveness_corrections ORDER BY requested_at ASC`).all(),
  ]);
  // AI notes of flagged receipts only (never photo_data) so an acknowledger sees why it was flagged.
  const { results: notes } = await DB.prepare(`SELECT owner_type, owner_id, ai_notes FROM loan_receipts WHERE ai_status='flagged' ORDER BY id ASC`).all();
  const noteOf = new Map((notes || []).map(n => [`${n.owner_type}:${n.owner_id}`, n.ai_notes]));
  for (const l of loans || []) l.receipt_note = noteOf.get(`loan:${l.id}`) || '';
  for (const r of reps || []) r.receipt_note = noteOf.get(`repayment:${r.id}`) || '';
  const mapped = (loans || []).map(l => mapLoan(l, reps || [], forgiveness || [], corrections || []));
  const seesDetails = !!authz?.finance && LOAN_ROLES.includes(authz.finance.role);
  return ok(seesDetails ? mapped : loanSanitize(mapped));
}

// ── Receipt photo as proof ───────────────────────────────────────────────────────────────────────────
// A receipt photo that the AI reads and matches (amount, date, not reused) is enough to confirm a loan or
// repayment with no second person. Anything doubtful stays pending for a person; an unavailable AI never blocks.
const LOAN_PHOTO_MAX = 2000000;
const loanPhotoProblem = p => (p == null || p === '') ? null
  : (typeof p !== 'string' || !p.startsWith('data:image/')) ? err('The receipt must be a photo.', 400)
  : p.length > LOAN_PHOTO_MAX ? err('That photo is too large. Take a smaller one.', 400) : null;
const RECEIPT_AI = { id: 'receipt-ai', name: 'Receipt check (AI)', role: 'receipt' };

async function verifyLoanReceiptAI(DB, env, { photoData, amount, date }, attempt = 1) {
  const pending = aiNotes => ({ status: 'pending', aiAmount: null, aiReference: '', aiNotes });
  try {
    const apiKey = await resolveOpenAiKey(env, DB);
    if (!apiKey) return pending('No AI key is set up, so a person needs to check this receipt.');
    const base64 = photoData.includes(',') ? photoData.split(',')[1] : photoData;
    const mediaType = photoData.startsWith('data:image/png') ? 'image/png' : 'image/jpeg';
    const retry = async why => {
      if (attempt < 2) { await new Promise(r => setTimeout(r, 300)); return verifyLoanReceiptAI(DB, env, { photoData, amount, date }, attempt + 1); }
      return pending(`${why}, so a person needs to check this receipt.`);
    };
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: [
          { type: 'image_url', image_url: { url: `data:${mediaType};base64,${base64}`, detail: 'auto' } },
          { type: 'text', text: `Analyze this image. Determine if it is a payment receipt: a bank transfer confirmation, POS receipt, bank teller slip, or a signed or written cash receipt. The money may have been paid to or from a person. Respond ONLY with valid JSON (no markdown, no backticks):

{"is_receipt": <true or false>, "amount": <number or null>, "reference": "<teller/reference/transaction number or null>", "date": "<date in YYYY-MM-DD format or null>", "bank": "<bank name or null>", "confidence": "<high|medium|low>", "notes": "<any relevant observation>"}

- If this is NOT a financial receipt (random photo, screenshot of something else), set is_receipt to false
- If you cannot read the image clearly, set confidence to "low"` },
        ] }],
        max_tokens: 300, temperature: 0,
      }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) return await retry('The AI check was not available');
    let p;
    try { p = JSON.parse(String(data?.choices?.[0]?.message?.content || '').replace(/```json|```/g, '').trim()); } catch { return await retry('The AI answer could not be read'); }
    if (!p || typeof p !== 'object') return await retry('The AI answer could not be read');

    const aiAmount = p.amount != null && Number.isFinite(Number(p.amount)) ? Number(p.amount) : null;
    const aiReference = p.reference && p.reference !== 'null' ? String(p.reference).slice(0, 100) : '';
    const recorded = Number(amount) || 0;
    const flags = [];
    if (p.is_receipt !== true) flags.push('The photo does not look like a payment receipt.');
    if (!['high', 'medium'].includes(String(p.confidence || '').toLowerCase())) flags.push('The receipt is hard to read.');
    if (aiAmount == null) flags.push('The amount on the receipt could not be read.');
    else if (Math.abs(aiAmount - recorded) > Math.max(recorded * 0.02, 50)) {
      flags.push(`The receipt shows ₦${aiAmount.toLocaleString('en-NG')} but ₦${recorded.toLocaleString('en-NG')} was recorded.`);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(p.date || '')) && /^\d{4}-\d{2}-\d{2}/.test(String(date || ''))) {
      const days = (Date.parse(String(date).slice(0, 10)) - Date.parse(p.date)) / 86400000;
      const today = Date.parse(new Date().toISOString().slice(0, 10));
      if (days > 14) flags.push(`The receipt is dated ${p.date}, more than 14 days before this entry.`);
      if (Date.parse(p.date) > today + 86400000) flags.push(`The receipt is dated ${p.date}, which is in the future.`);
    }
    const extra = String(p.notes || '').slice(0, 150);
    return { status: flags.length ? 'flagged' : 'verified', aiAmount, aiReference,
      aiNotes: (flags.length ? flags.join(' ') : 'Receipt matches the amount and date.') + (extra ? ` AI note: ${extra}` : '') };
  } catch (e) {
    if (attempt < 2) { await new Promise(r => setTimeout(r, 300)); return verifyLoanReceiptAI(DB, env, { photoData, amount, date }, attempt + 1); }
    return pending('The AI check could not be reached, so a person needs to check this receipt.');
  }
}

// Store the photo, check it (and that it was not used before), save the outcome. Returns 'verified'|'flagged'|'pending'.
async function storeAndCheckLoanReceipt(DB, env, { ownerType, ownerId, photoData, amount, date, actor }) {
  const table = ownerType === 'loan' ? 'loans' : 'loan_repayments';
  let status = 'pending';
  try {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(photoData));
    const hash = [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
    await DB.prepare(`INSERT INTO loan_receipts (owner_type, owner_id, photo_data, photo_hash, created_by) VALUES (?,?,?,?,?)`)
      .bind(ownerType, ownerId, photoData, hash, actor.name).run();
    const used = 'This receipt was already used on another entry.';
    let r;
    if (await DB.prepare(`SELECT id FROM loan_receipts WHERE photo_hash=? AND NOT (owner_type=? AND owner_id=?) LIMIT 1`).bind(hash, ownerType, ownerId).first()) {
      r = { status: 'flagged', aiAmount: null, aiReference: '', aiNotes: used };
    } else {
      r = await verifyLoanReceiptAI(DB, env, { photoData, amount, date });
      if (r.aiReference && r.aiAmount != null && await DB.prepare(
        `SELECT id FROM loan_receipts WHERE ai_reference=? AND ABS(ai_amount-?)<=0.5 AND NOT (owner_type=? AND owner_id=?) LIMIT 1`)
        .bind(r.aiReference, r.aiAmount, ownerType, ownerId).first()) r = { ...r, status: 'flagged', aiNotes: used };
    }
    status = r.status;
    await DB.prepare(`UPDATE loan_receipts SET ai_status=?, ai_amount=?, ai_reference=?, ai_notes=? WHERE owner_type=? AND owner_id=?`)
      .bind(r.status, r.aiAmount, r.aiReference, r.aiNotes, ownerType, ownerId).run();
  } catch (e) { console.error('loan receipt check failed:', e.message); }
  try { await DB.prepare(`UPDATE ${table} SET receipt_status=? WHERE id=?`).bind(status, ownerId).run(); } catch { /* column missing: ignore */ }
  return status;
}

async function getLoanReceipt(DB, url, authz) {
  const actor = await loanActor(DB, authz);
  if (actor instanceof Response) return actor;
  const kind = url.searchParams.get('kind') === 'repayment' ? 'repayment' : url.searchParams.get('kind') === 'loan' ? 'loan' : '';
  const id = url.searchParams.get('id') || '';
  if (!kind || !id) return err('Say which entry (kind and id).', 400);
  const row = await DB.prepare(`SELECT photo_data, ai_status, ai_amount, ai_reference, ai_notes FROM loan_receipts WHERE owner_type=? AND owner_id=? ORDER BY id DESC LIMIT 1`).bind(kind, id).first();
  if (!row) return err('No receipt on this entry.', 404);
  return ok({ photoData: row.photo_data || '', aiStatus: row.ai_status || '', aiAmount: row.ai_amount, aiReference: row.ai_reference || '', aiNotes: row.ai_notes || '' });
}

async function createLoan(DB, data, authz, env) {
  const actor = await loanActor(DB, authz);
  if (actor instanceof Response) return actor;
  const person = String(data.person || '').trim().slice(0, 100);
  const direction = data.direction === 'borrowed' ? 'borrowed' : data.direction === 'lent' ? 'lent' : '';
  const amount = Number(data.amount);
  const channel = loanChannel(data.channel);
  if (!person) return err('Who is the loan with? Enter a name.', 400);
  if (!direction) return err("Choose whether we lent the money or borrowed it.", 400);
  if (!Number.isFinite(amount) || amount <= 0) return err('Enter an amount greater than zero.', 400);
  const photoData = data.photoData || '';
  const badPhoto = loanPhotoProblem(photoData);
  if (badPhoto) return badPhoto;
  const id = newId('LN-');
  const date = loanDateOrToday(data.date);
  const dueRaw = String(data.dueDate || '').slice(0, 10);
  const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(dueRaw) ? dueRaw : '';
  await DB.prepare(`
    INSERT INTO loans (id, person, direction, amount, date, due_date, purpose, note, reference, channel, status,
                       recorded_by_id, recorded_by_name, recorded_by_role)
    VALUES (?,?,?,?,?,?,?,?,?,?, 'pending', ?,?,?)
  `).bind(id, person, direction, amount, date, dueDate, String(data.purpose || '').slice(0, 200),
    String(data.note || '').slice(0, 500), String(data.reference || '').slice(0, 100), channel,
    actor.id, actor.name, actor.role).run();
  await writeAuditLog(DB, 'loan_recorded',
    `${actor.name} (${actor.role}) recorded a loan ${direction === 'lent' ? 'to' : 'from'} ${person} of ₦${amount.toLocaleString('en-NG')} (${channel}). Awaiting acknowledgement.`, actor.name);
  const receiptStatus = photoData ? await storeAndCheckLoanReceipt(DB, env, { ownerType: 'loan', ownerId: id, photoData, amount, date, actor }) : '';
  const extra = photoData ? { receiptStatus } : {};
  const notify = () => createNotification(DB, { title: 'Loan awaiting acknowledgement',
    body: `${actor.name} recorded a loan ${direction === 'lent' ? 'to' : 'from'} ${person}. A different person must acknowledge it.`, type: 'info', roles: LOAN_ROLES });
  if (!photoData) await notify();
  if (channel === 'bank') {
    await autoConfirmBankLoans(DB);
    const after = await DB.prepare(`SELECT status FROM loans WHERE id=?`).bind(id).first();
    if (after?.status === 'active') return ok({ id, status: 'active', ...extra });
  }
  if (receiptStatus === 'verified') {
    const loan = await DB.prepare(`SELECT * FROM loans WHERE id=?`).bind(id).first();
    const res = await confirmLoanRow(DB, loan, RECEIPT_AI, { auditType: 'loan_confirmed_by_receipt',
      auditText: w => `Confirmed by the receipt check: the receipt photo for the loan ${w} of ₦${amount.toLocaleString('en-NG')} matches the amount and date. No second person needed.` });
    if (res.ok) return ok({ id, status: 'active', confirmedBy: 'receipt', ...extra });
  }
  if (photoData) await notify();
  return ok({ id, status: 'pending', ...extra });
}

// Mirror a loan or repayment into the ledger of the money used. `moneyIn` = money comes into the church.
//  bank  -> a bank entry (pass-through marker keeps it out of collection deposits)
//  petty -> a petty cash entry: money out is a disbursement, money in is a refill paid by 'loan' (so it is not
//           taken from the bank or the accountant)
//  cash  -> no entry; Cash with the Accountant is worked out from the loans themselves in calcChurchBalance
async function loanMirror(DB, { channel, moneyIn, date, amount, description, reference, actor }) {
  if (channel === 'bank') {
    const id = newId('CTX-');
    const tx = moneyIn
      ? { id, type: 'cash_deposit', date, amount, description, reference, recordedBy: actor.name, depositMethod: 'bank_transfer', incomeRef: '', destination: 'satellite_passthrough' }
      : { id, type: 'withdrawal', date, amount, description, reference, recordedBy: actor.name, authorizedBy: actor.name, destination: 'satellite_passthrough' };
    await createCashTransaction(DB, tx);
    return { bankRef: id, pettyRef: '' };
  }
  if (channel === 'petty') {
    const id = newId('PC-');
    await createPettyEntry(DB, {
      id, type: moneyIn ? 'refill' : 'disbursement', status: 'approved', amount, date, dateNeeded: date,
      purpose: description, notes: moneyIn ? 'Loan money (not from the bank or the accountant)' : '',
      requestedBy: actor.name, authorizedBy: actor.name, reference, paymentMethod: moneyIn ? 'loan' : '',
    });
    return { bankRef: '', pettyRef: id };
  }
  return { bankRef: '', pettyRef: '' };
}

// Undo a mirror (used when an IT admin reverses an entry): the ledger line is removed like a satellite entry delete.
async function loanUnmirror(DB, row) {
  if (row.bank_line) await releaseBankLine(DB, row.bank_line);   // a bank match is undone too, so the line can match again
  if (row.bank_ref) await DB.prepare(`DELETE FROM cash_transactions WHERE id=?`).bind(row.bank_ref).run();
  if (row.petty_ref) await DB.prepare(`DELETE FROM petty_cash WHERE id=?`).bind(row.petty_ref).run();
}

// ── How a loan or repayment becomes "confirmed" ─────────────────────────────────────────────────────
// Three ways, all through the same two routines below so the money moves exactly once and the same rules apply:
//  1. a DIFFERENT person acknowledges it (always possible);
//  2. the bank match: a bank-channel entry for which the bank itself shows one matching real movement (money in or out;
//     a withdrawal already needs cheques signed by several people, so no second person is needed);
//  3. the holder: the accountant recording a repayment received into Cash with the Accountant, or the admin officer
//     recording one received into Petty Cash. The person holding the money has just taken responsibility for it.
// Cash and petty cash entries that do not fit rule 3 always need a second person.
const LOAN_MATCH_DAYS = 7;   // same window the bank reconciliation uses by default
const BANK_CONFIRMER = { id: 'bank-match', name: 'Bank match', role: 'bank' };

function holderConfirms(actor, channel, loanDirection) {
  if (loanDirection !== 'lent') return false;   // money coming back to the church
  return (channel === 'cash' && actor.role === 'accountant') || (channel === 'petty' && actor.role === 'admin_officer');
}

async function releaseBankLine(DB, lineId) {
  if (!lineId) return;
  await DB.prepare(`UPDATE bank_recon_entries SET status='unrecorded', matched_refs_json='[]', candidates_json='[]', resolved_by='', resolved_at=NULL WHERE id=? AND status='resolved'`).bind(lineId).run();
}

async function confirmLoanRow(DB, loan, who, { auditType, auditText, bankLine = '' }) {
  const now = new Date().toISOString();
  const where = loan.direction === 'lent' ? `to ${loan.person}` : `from ${loan.person}`;
  const claim = await DB.prepare(`UPDATE loans SET status='active', acknowledged_by_id=?, acknowledged_by_name=?, acknowledged_at=?, bank_line=? WHERE id=? AND status='pending'`)
    .bind(who.id, who.name, now, bankLine, loan.id).run();
  if (!claim?.meta?.changes) return { error: 'This loan was already handled.', status: 409 };
  let m = { bankRef: '', pettyRef: '' };
  if (loan.channel === 'bank' || loan.channel === 'petty') {
    try {
      m = await loanMirror(DB, {
        channel: loan.channel, moneyIn: loan.direction === 'borrowed', date: loan.date, amount: loan.amount,
        description: `Loan ${where}${loan.purpose ? ': ' + loan.purpose : ''}`, reference: loan.reference, actor: who });
      await DB.prepare(`UPDATE loans SET bank_ref=?, petty_ref=? WHERE id=?`).bind(m.bankRef, m.pettyRef, loan.id).run();
    } catch (e) {
      await DB.prepare(`UPDATE loans SET status='pending', acknowledged_by_id='', acknowledged_by_name='', acknowledged_at='', bank_line='' WHERE id=?`).bind(loan.id).run();
      return { error: 'Could not record the ledger entry. Nothing was changed. Try again.', status: 500 };
    }
  }
  await writeAuditLog(DB, auditType, auditText(where), who.name);
  return { ok: true, bankRef: m.bankRef };
}

// Recompute in a single SQL statement. No amount read before an await may decide settlement.
async function refreshLoanSettlement(DB,id,now) {
  const paid=`(SELECT COALESCE(SUM(CAST(ROUND(amount*100) AS INTEGER)),0) FROM loan_repayments WHERE loan_id=loans.id AND status='confirmed')`;
  const forgiven=`(SELECT COALESCE(SUM(CAST(ROUND(amount*100) AS INTEGER)),0) FROM loan_forgiveness WHERE loan_id=loans.id AND status='confirmed')`;
  const restored=`(SELECT COALESCE(SUM(CAST(ROUND(amount*100) AS INTEGER)),0) FROM loan_forgiveness_corrections WHERE loan_id=loans.id AND status='confirmed')`;
  // Pure write-off completion stays active internally, preserving acknowledged cash history.
  const settled=`${paid}>0 AND ${paid}+${forgiven}-${restored}>=CAST(ROUND(amount*100) AS INTEGER)`;
  await DB.prepare(`UPDATE loans SET status=CASE WHEN ${settled} THEN 'settled' ELSE 'active' END,
    settled_at=CASE WHEN ${settled} THEN ? ELSE '' END WHERE id=? AND status IN ('active','settled')`).bind(now,id).run();
  return (await DB.prepare(`SELECT status FROM loans WHERE id=?`).bind(id).first())?.status === 'settled';
}

async function confirmRepaymentRow(DB, rep, loan, who, { auditType, auditText, bankLine = '' }) {
  await ensureForgivenessSchema(DB);
  const now = new Date().toISOString();
  const where = loan.direction === 'lent' ? `to ${loan.person}` : `from ${loan.person}`;
  if (loan.status !== 'active') return { error:'This loan is no longer active.',status:409 };
  const { total: forgiven } = await DB.prepare(`SELECT (SELECT COALESCE(SUM(amount),0) FROM loan_forgiveness WHERE loan_id=? AND status='confirmed') - (SELECT COALESCE(SUM(amount),0) FROM loan_forgiveness_corrections WHERE loan_id=? AND status='confirmed') total`).bind(loan.id,loan.id).first();
  // Two repayments recorded side by side must not together exceed the loan: check against what is already confirmed.
  const { results: done } = await DB.prepare(`SELECT amount FROM loan_repayments WHERE loan_id=? AND status='confirmed'`).bind(loan.id).all();
  const confirmedSoFar = (done || []).reduce((t, r) => t + (r.amount || 0), 0);
  if (loanCents(confirmedSoFar) + loanCents(rep.amount) > loanCents(loan.amount) - loanCents(forgiven)) {
    return { error: 'Confirming this would repay more than the loan. Reject it or correct the earlier repayment first.', status: 409 };
  }
  const claim = await DB.prepare(`UPDATE loan_repayments SET status='confirmed', acknowledged_by_id=?, acknowledged_by_name=?, acknowledged_at=?, bank_line=? WHERE id=? AND status='pending'
    AND EXISTS (SELECT 1 FROM loans l WHERE l.id=loan_repayments.loan_id AND l.status='active'
      AND CAST(ROUND(l.amount*100) AS INTEGER)
       - COALESCE((SELECT SUM(CAST(ROUND(r.amount*100) AS INTEGER)) FROM loan_repayments r WHERE r.loan_id=l.id AND r.status='confirmed'),0)
       - COALESCE((SELECT SUM(CAST(ROUND(f.amount*100) AS INTEGER)) FROM loan_forgiveness f WHERE f.loan_id=l.id AND f.status='confirmed'),0)
       + COALESCE((SELECT SUM(CAST(ROUND(c.amount*100) AS INTEGER)) FROM loan_forgiveness_corrections c WHERE c.loan_id=l.id AND c.status='confirmed'),0) >= CAST(ROUND(loan_repayments.amount*100) AS INTEGER))
    AND NOT EXISTS (SELECT 1 FROM loan_forgiveness f WHERE f.loan_id=loan_repayments.loan_id AND f.status='pending')`)
    .bind(who.id, who.name, now, bankLine, rep.id).run();
  if (!claim?.meta?.changes) return { error: 'This repayment was already handled.', status: 409 };
  if (rep.channel === 'bank' || rep.channel === 'petty') {
    try {
      const m = await loanMirror(DB, {
        channel: rep.channel, moneyIn: loan.direction === 'lent', date: rep.date, amount: rep.amount,
        description: `Loan repayment ${loan.direction === 'lent' ? 'from' : 'to'} ${loan.person}`, reference: rep.reference, actor: who });
      await DB.prepare(`UPDATE loan_repayments SET bank_ref=?, petty_ref=? WHERE id=?`).bind(m.bankRef, m.pettyRef, rep.id).run();
      rep.__bankRef = m.bankRef;
    } catch (e) {
      await DB.prepare(`UPDATE loan_repayments SET status='pending', acknowledged_by_id='', acknowledged_by_name='', acknowledged_at='', bank_line='' WHERE id=?`).bind(rep.id).run();
      return { error: 'Could not record the ledger entry. Nothing was changed. Try again.', status: 500 };
    }
  }
  const settled = await refreshLoanSettlement(DB,loan.id,now);
  await writeAuditLog(DB, auditType, auditText(where, settled), who.name);
  return { ok: true, settled, bankRef: rep.__bankRef || '' };
}

// Pending bank-channel entries waiting for the bank to show the money, as one list.
async function pendingBankItems(DB) {
  const { results: loans } = await DB.prepare(`SELECT * FROM loans WHERE status='pending' AND channel='bank'`).all();
  const { results: reps } = await DB.prepare(`
    SELECT r.*, l.direction AS loan_direction, l.person AS loan_person FROM loan_repayments r JOIN loans l ON l.id = r.loan_id
    WHERE r.status='pending' AND r.channel='bank' AND l.status='active'`).all();
  return [
    ...(loans || []).map(l => ({ kind: 'loan', row: l, amount: l.amount, date: l.date, direction: l.direction === 'lent' ? 'out' : 'in' })),
    ...(reps || []).map(r => ({ kind: 'repayment', row: r, amount: r.amount, date: r.date, direction: r.loan_direction === 'lent' ? 'in' : 'out' })),
  ];
}

// The one real bank line (from the balance sweep) that this entry can only be, or null when it is not clear-cut.
async function uniqueBankLineFor(DB, item, allPending) {
  const { results: lines } = await DB.prepare(`SELECT id, date, amount, direction FROM bank_recon_entries WHERE status='unrecorded' AND direction=?`).bind(item.direction).all();
  const near = (lines || []).filter(l => Math.abs((l.amount || 0) - item.amount) <= RECON_AMOUNT_EPSILON && dateDistanceInDays(l.date, item.date) <= LOAN_MATCH_DAYS);
  if (near.length !== 1) return null;
  const line = near[0];
  // another waiting loan or repayment that the same line could belong to: unclear, leave to a person
  const rivalWaiting = allPending.some(o => o !== item && o.direction === item.direction
    && Math.abs(o.amount - item.amount) <= RECON_AMOUNT_EPSILON && dateDistanceInDays(o.date, line.date) <= LOAN_MATCH_DAYS);
  if (rivalWaiting) return null;
  // any other recorded item (income transfer, expense, remittance, deposit, petty) that the line could belong to
  const pool = await fetchReconciliationCandidatePool(DB);
  const used = await bankReconUsedRefKeys(DB);
  const rivalRecorded = pool.some(c => c.direction === item.direction && Math.abs(c.amount - item.amount) <= RECON_AMOUNT_EPSILON
    && dateDistanceInDays(c.date, line.date) <= LOAN_MATCH_DAYS && !used.has(bankReconRefKey(c)));
  return rivalRecorded ? null : line;
}

async function tryBankConfirm(DB, item, allPending) {
  const line = await uniqueBankLineFor(DB, item, allPending);
  if (!line) return false;
  const now = new Date().toISOString();
  // take the bank line first, so it can only ever confirm one entry
  const took = await DB.prepare(`UPDATE bank_recon_entries SET status='resolved', matched_refs_json='[]', candidates_json='[]', resolved_by='Bank match (loan)', resolved_at=? WHERE id=? AND status='unrecorded'`)
    .bind(now, line.id).run();
  if (!took?.meta?.changes) return false;
  const amountText = Number(item.amount).toLocaleString('en-NG');
  let res;
  if (item.kind === 'loan') {
    res = await confirmLoanRow(DB, item.row, BANK_CONFIRMER, { bankLine: line.id, auditType: 'loan_confirmed_by_bank',
      auditText: where => `Confirmed by the bank match: the loan ${where} of ₦${amountText} matches the real bank movement on ${line.date}. No second person needed.` });
  } else {
    const loan = await DB.prepare(`SELECT * FROM loans WHERE id=?`).bind(item.row.loan_id).first();
    res = await confirmRepaymentRow(DB, item.row, loan, BANK_CONFIRMER, { bankLine: line.id, auditType: 'loan_repayment_confirmed_by_bank',
      auditText: (where, settled) => `Confirmed by the bank match: a repayment of ₦${amountText} on the loan ${where} matches the real bank movement on ${line.date}${settled ? '. The loan is now settled.' : '.'}` });
  }
  if (!res.ok) { await releaseBankLine(DB, line.id); return false; }
  if (res.bankRef) {
    await DB.prepare(`UPDATE bank_recon_entries SET matched_refs_json=? WHERE id=?`)
      .bind(JSON.stringify([{ sourceTable: 'cash_transactions', sourceId: res.bankRef }]), line.id).run();
  }
  return true;
}

// Called when an entry is recorded and again after each bank balance check. Never throws: a person can always acknowledge.
async function autoConfirmBankLoans(DB) {
  try {
    let confirmed = 0;
    for (let guard = 0; guard < 50; guard++) {
      const pending = await pendingBankItems(DB);
      let progressed = false;
      for (const item of pending) {
        if (await tryBankConfirm(DB, item, pending)) { confirmed++; progressed = true; break; }
      }
      if (!progressed) break;
    }
    return confirmed;
  } catch (e) {
    return 0;
  }
}
export const __loanTesting = { autoConfirmBankLoans };

async function forgivenessCorrectionAction(DB,id,action,data,authz) {
  await ensureForgivenessSchema(DB);
  const actor=await loanActor(DB,authz);
  if(actor instanceof Response) return actor;
  const c=await DB.prepare(`SELECT * FROM loan_forgiveness_corrections WHERE id=?`).bind(id).first();
  if(!c) return err('Correction not found.',404);
  if(c.status !== 'pending') return err('This correction was already handled.',409);
  if(action === 'confirm' && c.requested_by_id === actor.id) return err('A different person must confirm this correction.',403);
  if(!['confirm','reject','cancel'].includes(action)) return err('Unknown correction action.',404);
  if(action === 'cancel' && c.requested_by_id !== actor.id) return err('Only the requester can cancel.',403);
  if(action === 'reject' && c.requested_by_id === actor.id) return err('Cancel your own correction instead.',403);
  const reason=String(data.reason || '').trim().slice(0,500);
  if(action !== 'confirm' && !reason) return err('Give a reason.',400);
  const status=action==='confirm'?'confirmed':action==='cancel'?'cancelled':'rejected',now=new Date().toISOString();
  const claim=await DB.prepare(`UPDATE loan_forgiveness_corrections SET status=?,confirmed_by_id=?,confirmed_by_name=?,confirmed_at=?,date=?,decision_reason=? WHERE id=? AND status='pending'
    AND EXISTS (SELECT 1 FROM loan_forgiveness f WHERE f.id=forgiveness_id AND f.status='confirmed')`)
    .bind(status,actor.id,actor.name,now,action==='confirm'?now.slice(0,10):'',reason,id).run();
  if(!claim?.meta?.changes) return err('The correction was already handled or its source changed.',409);
  if(action==='confirm') await refreshLoanSettlement(DB,c.loan_id,now);
  await writeAuditLog(DB,'loan_forgiveness_correction_'+status,`${actor.name} ${status} correction ${id} linked to forgiveness ${c.forgiveness_id}; ${c.amount} noncash debt restoration: ${c.reason}`,actor.name);
  return ok({id,status});
}

// Noncash write-offs are separate from repayments and expenses. Never call bank/receipt/holder confirmation.
async function forgivenessAction(DB, id, action, data, authz) {
  await ensureForgivenessSchema(DB);
  const actor = await loanActor(DB, authz);
  if (actor instanceof Response) return actor;
  const f = await DB.prepare(`SELECT * FROM loan_forgiveness WHERE id=?`).bind(id).first();
  if (!f) return err('Forgiveness request not found.', 404);
  if (action === 'correct') {
    if (f.status !== 'confirmed') return err('Only confirmed forgiveness can be corrected.',409);
    const reason=String(data.reason || '').trim().slice(0,500);
    if (!reason) return err('Give a correction reason.',400);
    const cid=newId('LFC-'),now=new Date().toISOString();
    const inserted=await DB.prepare(`INSERT INTO loan_forgiveness_corrections (id,forgiveness_id,loan_id,amount,status,reason,requested_by_id,requested_by_name,requested_at)
      SELECT ?,id,loan_id,amount,'pending',?,?,?,? FROM loan_forgiveness f WHERE f.id=? AND f.status='confirmed'
      AND NOT EXISTS (SELECT 1 FROM loan_forgiveness_corrections c WHERE c.forgiveness_id=f.id AND c.status IN ('pending','confirmed'))`)
      .bind(cid,reason,actor.id,actor.name,now,id).run();
    if (!inserted?.meta?.changes) return err('A correction already exists for this forgiveness.',409);
    await writeAuditLog(DB,'loan_forgiveness_correction_requested',`${actor.name} requested correction of forgiveness ${id}: ${reason}`,actor.name);
    await createNotification(DB,{title:'Forgiveness correction awaiting confirmation',body:'A different person must review a noncash debt restoration.',type:'info',roles:LOAN_ROLES});
    return ok({id:cid,status:'pending'});
  }
  if (f.status !== 'pending') return err('This request was already handled.', 409);
  const now = new Date().toISOString();
  if (action === 'confirm') {
    if (f.requested_by_id === actor.id) return err('A different person must confirm forgiveness. You requested it.', 403);
    const claim = await DB.prepare(`UPDATE loan_forgiveness SET status='confirmed', confirmed_by_id=?, confirmed_by_name=?, confirmed_at=?, date=?
      WHERE id=? AND status='pending' AND requested_by_id<>?
      AND EXISTS (SELECT 1 FROM loans l WHERE l.id=loan_id AND l.status='active'
        AND CAST(ROUND(l.amount*100) AS INTEGER) - COALESCE((SELECT SUM(CAST(ROUND(r.amount*100) AS INTEGER)) FROM loan_repayments r WHERE r.loan_id=l.id AND r.status='confirmed'),0)
        - COALESCE((SELECT SUM(CAST(ROUND(w.amount*100) AS INTEGER)) FROM loan_forgiveness w WHERE w.loan_id=l.id AND w.status='confirmed'),0)
        + COALESCE((SELECT SUM(CAST(ROUND(c.amount*100) AS INTEGER)) FROM loan_forgiveness_corrections c WHERE c.loan_id=l.id AND c.status='confirmed'),0) >= ?)
      AND NOT EXISTS (SELECT 1 FROM loan_repayments r WHERE r.loan_id=loan_forgiveness.loan_id AND r.status='pending')`)
      .bind(actor.id, actor.name, now, now.slice(0,10), id, actor.id, loanCents(f.amount)).run();
    if (!claim?.meta?.changes) return err('The balance changed or this request was already handled. Reload Loans.', 409);
    await writeAuditLog(DB, 'loan_debt_forgiven', `${actor.name} confirmed noncash debt forgiveness of ${f.amount} on loan ${f.loan_id}, requested by ${f.requested_by_name}: ${f.reason}`, actor.name);
    return ok({ id, status:'confirmed' });
  }
  if (action === 'reject' || action === 'cancel') {
    if (action === 'cancel' && f.requested_by_id !== actor.id) return err('Only the requester can cancel this request.', 403);
    if (action === 'reject' && f.requested_by_id === actor.id) return err('Cancel your own request instead.', 403);
    const reason = String(data.reason || '').trim().slice(0,500);
    if (!reason) return err('Give a reason.',400);
    const status = action === 'cancel' ? 'cancelled' : 'rejected';
    const claim = await DB.prepare(`UPDATE loan_forgiveness SET status=?, confirmed_by_id=?, confirmed_by_name=?, confirmed_at=?, decision_reason=? WHERE id=? AND status='pending'`)
      .bind(status,actor.id,actor.name,now,reason,id).run();
    if (!claim?.meta?.changes) return err('This request was already handled.',409);
    await writeAuditLog(DB, 'loan_forgiveness_'+status, `${actor.name} ${status} forgiveness request ${id}: ${reason}`,actor.name);
    return ok({ id, status });
  }
  return err('Unknown forgiveness action.',404);
}

async function loanAction(DB, id, action, data, authz, env) {
  await ensureForgivenessSchema(DB);
  const actor = await loanActor(DB, authz);
  if (actor instanceof Response) return actor;
  const loan = await DB.prepare(`SELECT * FROM loans WHERE id=?`).bind(id).first();
  if (!loan) return err('Loan not found', 404);
  const now = new Date().toISOString();
  const where = loan.direction === 'lent' ? `to ${loan.person}` : `from ${loan.person}`;

  if (action === 'forgive') {
    if (loan.status !== 'active') return err('Only active debt can be forgiven.',409);
    const amount = Number(data.amount);
    const reason = String(data.reason || '').trim().slice(0,500);
    if (!Number.isFinite(amount) || amount <= 0 || Math.round(amount*100)/100 !== amount) return err('Enter a positive amount with at most two decimal places.',400);
    if (!reason) return err('Give a reason for forgiveness.',400);
    const fid = newId('LF-');
    const inserted = await DB.prepare(`INSERT INTO loan_forgiveness (id,loan_id,amount,status,reason,requested_by_id,requested_by_name,requested_at)
      SELECT ?,?,?,'pending',?,?,?,? FROM loans l WHERE l.id=? AND l.status='active'
      AND CAST(ROUND(l.amount*100) AS INTEGER) - COALESCE((SELECT SUM(CAST(ROUND(amount*100) AS INTEGER)) FROM loan_repayments WHERE loan_id=l.id AND status='confirmed'),0)
       - COALESCE((SELECT SUM(CAST(ROUND(amount*100) AS INTEGER)) FROM loan_forgiveness WHERE loan_id=l.id AND status='confirmed'),0)
       + COALESCE((SELECT SUM(CAST(ROUND(amount*100) AS INTEGER)) FROM loan_forgiveness_corrections WHERE loan_id=l.id AND status='confirmed'),0) >= ?
      AND NOT EXISTS (SELECT 1 FROM loan_repayments WHERE loan_id=l.id AND status='pending')
      AND NOT EXISTS (SELECT 1 FROM loan_forgiveness WHERE loan_id=l.id AND status='pending')`)
      .bind(fid,id,amount,reason,actor.id,actor.name,now,id,loanCents(amount)).run();
    if (!inserted?.meta?.changes) return err('The amount exceeds the available debt, or another repayment/forgiveness is waiting. Reload Loans.',409);
    await writeAuditLog(DB,'loan_forgiveness_requested',`${actor.name} requested noncash forgiveness of ${amount} on loan ${id}: ${reason}`,actor.name);
    await createNotification(DB,{ title:'Debt forgiveness awaiting confirmation',body:`${actor.name} requested debt forgiveness. A different person must confirm.`,type:'info',roles:LOAN_ROLES });
    return ok({ id:fid,status:'pending' });
  }

  if (action === 'acknowledge') {
    if (loan.status !== 'pending') return err('This loan is not waiting for acknowledgement.', 409);
    if (loan.recorded_by_id === actor.id) return err('A different person must acknowledge this loan. You recorded it.', 403);
    const res = await confirmLoanRow(DB, loan, actor, { auditType: 'loan_acknowledged',
      auditText: w => `${actor.name} (${actor.role}) acknowledged the loan ${w} of ₦${Number(loan.amount).toLocaleString('en-NG')} recorded by ${loan.recorded_by_name}.` });
    if (!res.ok) return err(res.error, res.status);
    return ok({ id, status: 'active', bankRef: res.bankRef });
  }

  if (action === 'reject') {
    if (loan.status !== 'pending') return err('Only a loan waiting for acknowledgement can be rejected.', 409);
    const reason = String(data.reason || '').trim().slice(0, 300);
    if (!reason) return err('Give a reason.', 400);
    const claim = await DB.prepare(`UPDATE loans SET status='rejected', rejected_reason=?, acknowledged_by_id=?, acknowledged_by_name=?, acknowledged_at=? WHERE id=? AND status='pending'`)
      .bind(reason, actor.id, actor.name, now, id).run();
    if (!claim?.meta?.changes) return err('This loan was already handled.', 409);
    await writeAuditLog(DB, 'loan_rejected', `${actor.name} (${actor.role}) rejected the loan ${where} of ₦${Number(loan.amount).toLocaleString('en-NG')}: ${reason}`, actor.name);
    return ok({ id, status: 'rejected' });
  }

  if (action === 'reverse') {
    if (actor.role !== 'it_admin') return err('Only the IT administrator can reverse a loan.', 403);
    if (loan.status !== 'active' && loan.status !== 'settled') return err('Only an acknowledged loan can be reversed.', 409);
    const reason = String(data.reason || '').trim().slice(0, 300);
    if (!reason) return err('Give a reason.', 400);
    const wf = await DB.prepare(`SELECT f.id FROM loan_forgiveness f WHERE f.loan_id=? AND (f.status='pending' OR (f.status='confirmed' AND NOT EXISTS (SELECT 1 FROM loan_forgiveness_corrections c WHERE c.forgiveness_id=f.id AND c.status='confirmed')))`).bind(id).first();
    if (wf) return err('This loan has pending or confirmed forgiveness and cannot be reversed.',409);
    const { results: reps } = await DB.prepare(`SELECT status FROM loan_repayments WHERE loan_id=?`).bind(id).all();
    if ((reps || []).some(r => r.status === 'confirmed')) return err('This loan has confirmed repayments. Reverse those first.', 409);
    const claim = await DB.prepare(`UPDATE loans SET status='reversed', rejected_reason=? WHERE id=? AND status IN ('active','settled') AND NOT EXISTS (SELECT 1 FROM loan_forgiveness f WHERE f.loan_id=loans.id AND (f.status='pending' OR (f.status='confirmed' AND NOT EXISTS (SELECT 1 FROM loan_forgiveness_corrections c WHERE c.forgiveness_id=f.id AND c.status='confirmed'))))`).bind(reason, id).run();
    if (!claim?.meta?.changes) return err('This loan was already handled.', 409);
    await DB.prepare(`UPDATE loan_repayments SET status='rejected', rejected_reason='Loan reversed' WHERE loan_id=? AND status='pending'`).bind(id).run();
    await loanUnmirror(DB, loan);
    await writeAuditLog(DB, 'loan_reversed', `${actor.name} (${actor.role}) reversed the loan ${where} of ₦${Number(loan.amount).toLocaleString('en-NG')}: ${reason}`, actor.name);
    return ok({ id, status: 'reversed' });
  }

  if (action === 'repay') {
    if (loan.status !== 'active') return err('Repayments can only be added to an active loan.', 409);
    const wf = await DB.prepare(`SELECT id FROM loan_forgiveness WHERE loan_id=? AND status='pending'`).bind(id).first();
    if (wf) return err('Resolve the pending forgiveness request first.',409);
    const { total: forgiven } = await DB.prepare(`SELECT (SELECT COALESCE(SUM(amount),0) FROM loan_forgiveness WHERE loan_id=? AND status='confirmed') - (SELECT COALESCE(SUM(amount),0) FROM loan_forgiveness_corrections WHERE loan_id=? AND status='confirmed') total`).bind(id,id).first();
    const amount = Number(data.amount);
    if (!Number.isFinite(amount) || amount <= 0) return err('Enter an amount greater than zero.', 400);
    const { results: reps } = await DB.prepare(`SELECT amount, status FROM loan_repayments WHERE loan_id=?`).bind(id).all();
    const taken = (reps || []).filter(r => r.status === 'confirmed' || r.status === 'pending').reduce((s, r) => s + (r.amount || 0), 0);
    if (loanCents(amount) > loanCents(loan.amount) - loanCents(taken) - loanCents(forgiven)) {
      return err(`That is more than is still owed (₦${Math.max(0, (loan.amount || 0) - taken - forgiven).toLocaleString('en-NG')}, counting repayments waiting for acknowledgement).`, 400);
    }
    const photoData = data.photoData || '';
    const badPhoto = loanPhotoProblem(photoData);
    if (badPhoto) return badPhoto;
    const rid = newId('LR-');
    const repDate = loanDateOrToday(data.date);
    const inserted = await DB.prepare(`
      INSERT INTO loan_repayments (id, loan_id, amount, date, channel, reference, note, status, recorded_by_id, recorded_by_name)
      SELECT ?,?,?,?,?,?,?,'pending',?,? FROM loans l WHERE l.id=? AND l.status='active'
      AND NOT EXISTS (SELECT 1 FROM loan_forgiveness WHERE loan_id=l.id AND status='pending')
      AND CAST(ROUND(l.amount*100) AS INTEGER) - COALESCE((SELECT SUM(CAST(ROUND(amount*100) AS INTEGER)) FROM loan_repayments WHERE loan_id=l.id AND status IN ('pending','confirmed')),0)
       - COALESCE((SELECT SUM(CAST(ROUND(amount*100) AS INTEGER)) FROM loan_forgiveness WHERE loan_id=l.id AND status='confirmed'),0)
       + COALESCE((SELECT SUM(CAST(ROUND(amount*100) AS INTEGER)) FROM loan_forgiveness_corrections WHERE loan_id=l.id AND status='confirmed'),0) >= ?
    `).bind(rid, id, amount, repDate, loanChannel(data.channel),
      String(data.reference || '').slice(0, 100), String(data.note || '').slice(0, 500), actor.id, actor.name,id,loanCents(amount)).run();
    if (!inserted?.meta?.changes) return err('The debt changed or forgiveness is waiting. Reload Loans.',409);
    await writeAuditLog(DB, 'loan_repayment_recorded', `${actor.name} (${actor.role}) recorded a repayment of ₦${amount.toLocaleString('en-NG')} on the loan ${where}. Awaiting acknowledgement.`, actor.name);
    const receiptStatus = photoData ? await storeAndCheckLoanReceipt(DB, env, { ownerType: 'repayment', ownerId: rid, photoData, amount, date: repDate, actor }) : '';
    const extra = photoData ? { receiptStatus } : {};
    const recorded = await DB.prepare(`SELECT * FROM loan_repayments WHERE id=?`).bind(rid).first();
    const channel = loanChannel(data.channel);
    if (holderConfirms(actor, channel, loan.direction)) {
      const holder = { id: 'holder', name: `${actor.name} (holds the money)`, role: actor.role };
      const res = await confirmRepaymentRow(DB, recorded, loan, holder, { auditType: 'loan_repayment_confirmed_by_holder',
        auditText: (w, settled) => `${actor.name} (${actor.role}) recorded and confirmed a repayment of ₦${amount.toLocaleString('en-NG')} on the loan ${w}, received into ${channel === 'petty' ? 'Petty Cash' : 'Cash with the Accountant'}. The person holding the money confirms it; no second person needed${settled ? '. The loan is now settled.' : '.'}` });
      if (res.ok) return ok({ id: rid, status: 'confirmed', loanSettled: res.settled, ...extra });
    }
    if (channel === 'bank') {
      await autoConfirmBankLoans(DB);
      const after = await DB.prepare(`SELECT status FROM loan_repayments WHERE id=?`).bind(rid).first();
      if (after?.status === 'confirmed') return ok({ id: rid, status: 'confirmed', ...extra });
    }
    if (receiptStatus === 'verified') {
      const freshLoan = await DB.prepare(`SELECT * FROM loans WHERE id=?`).bind(id).first();
      const res = await confirmRepaymentRow(DB, recorded, freshLoan, RECEIPT_AI, { auditType: 'loan_repayment_confirmed_by_receipt',
        auditText: (w, settled) => `Confirmed by the receipt check: the receipt photo for a repayment of ₦${amount.toLocaleString('en-NG')} on the loan ${w} matches the amount and date. No second person needed${settled ? '. The loan is now settled.' : '.'}` });
      if (res.ok) return ok({ id: rid, status: 'confirmed', confirmedBy: 'receipt', loanSettled: res.settled, ...extra });
    }
    await createNotification(DB, { title: 'Loan repayment awaiting acknowledgement', body: `${actor.name} recorded a repayment on the loan ${where}.`, type: 'info', roles: LOAN_ROLES });
    return ok({ id: rid, status: 'pending', ...extra });
  }

  return err('Unknown loan action', 404);
}

async function loanRepaymentAction(DB, id, action, data, authz) {
  await ensureForgivenessSchema(DB);
  const actor = await loanActor(DB, authz);
  if (actor instanceof Response) return actor;
  const rep = await DB.prepare(`SELECT * FROM loan_repayments WHERE id=?`).bind(id).first();
  if (!rep) return err('Repayment not found', 404);
  const loan = await DB.prepare(`SELECT * FROM loans WHERE id=?`).bind(rep.loan_id).first();
  if (!loan) return err('Loan not found', 404);
  const now = new Date().toISOString();
  const where = loan.direction === 'lent' ? `to ${loan.person}` : `from ${loan.person}`;
  if (action === 'reverse') {
    if (actor.role !== 'it_admin') return err('Only the IT administrator can reverse a repayment.', 403);
    const wf = await DB.prepare(`SELECT f.id FROM loan_forgiveness f WHERE f.loan_id=? AND (f.status='pending' OR (f.status='confirmed' AND NOT EXISTS (SELECT 1 FROM loan_forgiveness_corrections c WHERE c.forgiveness_id=f.id AND c.status='confirmed')))`).bind(loan.id).first();
    if (wf) return err('Repayments on a loan with forgiveness cannot be reversed.',409);
    if (rep.status !== 'confirmed') return err('Only a confirmed repayment can be reversed.', 409);
    const reason = String(data.reason || '').trim().slice(0, 300);
    if (!reason) return err('Give a reason.', 400);
    const claim = await DB.prepare(`UPDATE loan_repayments SET status='reversed', rejected_reason=? WHERE id=? AND status='confirmed' AND NOT EXISTS (SELECT 1 FROM loan_forgiveness f WHERE f.loan_id=loan_repayments.loan_id AND (f.status='pending' OR (f.status='confirmed' AND NOT EXISTS (SELECT 1 FROM loan_forgiveness_corrections c WHERE c.forgiveness_id=f.id AND c.status='confirmed'))))`).bind(reason, id).run();
    if (!claim?.meta?.changes) return err('This repayment was already handled.', 409);
    await loanUnmirror(DB, rep);
    if (loan.status === 'settled') await DB.prepare(`UPDATE loans SET status='active', settled_at='' WHERE id=?`).bind(loan.id).run();
    await writeAuditLog(DB, 'loan_repayment_reversed', `${actor.name} (${actor.role}) reversed a repayment of ₦${Number(rep.amount).toLocaleString('en-NG')} on the loan ${where}: ${reason}`, actor.name);
    return ok({ id, status: 'reversed' });
  }
  if (rep.status !== 'pending') return err('This repayment was already handled.', 409);

  if (action === 'acknowledge') {
    if (rep.recorded_by_id === actor.id) return err('A different person must acknowledge this repayment. You recorded it.', 403);
    const res = await confirmRepaymentRow(DB, rep, loan, actor, { auditType: 'loan_repayment_acknowledged',
      auditText: (w, settled) => `${actor.name} (${actor.role}) acknowledged a repayment of ₦${Number(rep.amount).toLocaleString('en-NG')} on the loan ${w}${settled ? '. The loan is now settled.' : '.'}` });
    if (!res.ok) return err(res.error, res.status);
    return ok({ id, status: 'confirmed', loanSettled: res.settled });
  }

  if (action === 'reject') {
    const reason = String(data.reason || '').trim().slice(0, 300);
    if (!reason) return err('Give a reason.', 400);
    const claim = await DB.prepare(`UPDATE loan_repayments SET status='rejected', rejected_reason=?, acknowledged_by_id=?, acknowledged_by_name=?, acknowledged_at=? WHERE id=? AND status='pending'`)
      .bind(reason, actor.id, actor.name, now, id).run();
    if (!claim?.meta?.changes) return err('This repayment was already handled.', 409);
    await writeAuditLog(DB, 'loan_repayment_rejected', `${actor.name} (${actor.role}) rejected a repayment on the loan ${where}: ${reason}`, actor.name);
    return ok({ id, status: 'rejected' });
  }
  return err('Unknown repayment action', 404);
}

// ── CASH TRANSACTIONS ─────────────────────────────────────────────
// The base64 deposit-slip photo (photo_data) is excluded by default for the same
// reason as expense receipts — see getExpenses. Client gets a `hasPhoto` flag and
// fetches the image on demand via /api/cash-photo/:id. ?full=1 includes it.
async function getCashTransactions(DB, includeImages = false) {
  const sql = includeImages
    ? `SELECT * FROM cash_transactions ORDER BY date DESC, created_at DESC`
    : `SELECT id,type,date,amount,description,reference,authorized_by,recorded_by,
              deposit_method,income_ref,destination,created_at,group_id,
              verification_status,ai_extracted_amount,ai_extracted_reference,ai_notes,
              (photo_data IS NOT NULL AND photo_data != '') AS has_photo
         FROM cash_transactions ORDER BY date DESC, created_at DESC`;
  const { results } = await DB.prepare(sql).all();
  return ok((results || []).map(row => ({
    id:            row.id,
    type:          row.type,
    date:          row.date,
    amount:        row.amount,
    description:   row.description,
    reference:     row.reference,
    authorizedBy:  row.authorized_by,
    recordedBy:    row.recorded_by,
    depositMethod: row.deposit_method,
    incomeRef:     row.income_ref,
    destination:   row.destination,
    photoData:     includeImages ? row.photo_data : undefined,
    hasPhoto:      includeImages ? !!row.photo_data : row.has_photo === 1,
    createdAt:     row.created_at,
    groupId:       row.group_id || '',
    verificationStatus: row.verification_status || '',
    aiExtractedAmount: row.ai_extracted_amount || 0,
    aiExtractedReference: row.ai_extracted_reference || '',
    aiNotes: row.ai_notes || '',
  })));
}

// Lazy fetch of a single cash transaction's deposit-slip photo.
async function getCashPhoto(DB, id) {
  const row = await DB.prepare(`SELECT photo_data FROM cash_transactions WHERE id=?`).bind(id).first();
  if (!row) return err('Transaction not found', 404);
  return ok({ photoData: row.photo_data || '' });
}

// Aggregated first-load payload for the Dashboard. The client otherwise fires
// seven full-table GETs in parallel; on a weak parish link those saturate the
// connection and a single dropped one blanks the page. Serving them in one
// response (server-side parallel D1 queries) collapses seven round-trips into
// one while keeping the EXACT per-endpoint shapes — we reuse the same getters
// and reparse their JSON, so the batch can never drift from the individual
// endpoints. getRemRates is derived from settings on the client, so it needs
// no entry here.
// Scoped read feed for the authorized church WhatsApp loan/deposit notices. No purpose, notes or credentials.
async function getWhatsappFinanceEvents(DB, authz) {
  if (!authz?.automation && !LOAN_ROLES.includes(authz?.finance?.role)) return err('Finance access required.', 403);
  const [loanRes, cashRes, poolRes] = await Promise.all([getLoans(DB, {finance:{role:'it_admin'}}), getCashTransactions(DB), getAccountantCashPool(DB)]);
  if (![loanRes,cashRes,poolRes].every(r=>r.ok)) throw new Error('WhatsApp finance source unavailable');
  const [loans,cash,pool] = await Promise.all([loanRes.json(),cashRes.json(),poolRes.json()]);
  // One query for the bank lines, then exact-id maps (no substring matching: id 12 must not match 123).
  const { results: bankRows } = await DB.prepare(`SELECT date,status,matched_refs_json,candidates_json FROM bank_recon_entries WHERE direction='in' AND status IN ('auto','resolved','needs_attention')`).all();
  const matchedOn = new Map(), inReview = new Set();
  const cashIds = (json) => (safeJsonParse(json, []) || []).filter(r => r && r.sourceTable === 'cash_transactions' && r.sourceId != null).map(r => String(r.sourceId));
  for (const b of bankRows || []) {
    if (b.status === 'needs_attention') cashIds(b.candidates_json).forEach(id => inReview.add(id));
    else cashIds(b.matched_refs_json).forEach(id => { if (!matchedOn.has(id)) matchedOn.set(id, String(b.date || '').slice(0, 10)); });
  }
  const isoUtc = (s) => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(s || '') ? s.replace(' ', 'T') + 'Z' : '';
  const response = ok({
    loans:loans.map(l=>({id:l.id,person:l.person,direction:l.direction,amount:l.amount,date:l.date,channel:l.channel,status:l.status,
      repayments:l.repayments.map(r=>({id:r.id,amount:r.amount,date:r.date,channel:r.channel,status:r.status}))})),
    deposits:cash.filter(t=>t.type==='cash_deposit'&&t.destination!=='satellite_passthrough').map(t=>({id:t.id,groupId:t.groupId,date:t.date,amount:t.amount,recordedBy:t.recordedBy,verificationStatus:t.verificationStatus,
      recordedAt:isoUtc(t.createdAt),bankMatch:matchedOn.has(String(t.id))?'matched':inReview.has(String(t.id))?'review':'none',bankDate:matchedOn.get(String(t.id))||''})),
    pool
  });
  response.headers.set('Cache-Control','no-store');
  return response;
}

// Same budget and spent figures as the Dashboard's "This Period's Budget" (app.js computeAvailableForNewSpending):
// plan = saved plan for the month (any status) else the previous month's v2 plan; cushion via the engine.
async function getBudgetSummary(DB, authz, url) {
  if (!authz?.automation && !LOAN_ROLES.includes(authz?.finance?.role)) return err('Finance access required.', 403);
  const q = k => url.searchParams.get(k) || '';
  const monthKey = q('month'), from = q('from'), to = q('to'), weekFrom = q('weekFrom'), weekTo = q('weekTo');
  const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!isValidMonthKey(monthKey) || !isDay(from) || !isDay(to) || (weekFrom || weekTo) && !(isDay(weekFrom) && isDay(weekTo))) {
    return err('month=YYYY-MM, from and to=YYYY-MM-DD are required (weekFrom/weekTo optional, both or neither).', 400);
  }
  const [expRes, setRes, budgets] = await Promise.all([getExpenses(DB), getSettings(DB), loadMonthlyBudgets(DB)]);
  const [expenses, settings] = await Promise.all([expRes.json(), setRes.json()]);
  const [y, m] = monthKey.split('-').map(Number);
  const prevKey = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
  let plan = budgets[monthKey] || null, planSource = 'saved';
  if (!plan) {
    const prev = budgets[prevKey];
    if (prev && prev.version === 2) { plan = prev; planSource = 'previous'; } else planSource = 'none';
  }
  let normalMonthly = null, cushion = null, budgetTotal = null;
  if (plan) {
    const cfg = budgetConfig(settings);
    normalMonthly = plan.normalMonthly || 0;
    cushion = budgetSafetyCushion({
      mode: cfg.safetyMode, percent: cfg.safetyPercent, periodTotals: plan.periodTotals || [],
      normal: normalMonthly, floorPercent: cfg.cushionFloorPercent, minPeriods: cfg.cushionMinPeriods,
    });
    budgetTotal = normalMonthly + Math.round(cushion);
  }
  const spentIn = (a, b) => budgetSumExpensesByCategory((expenses || []).filter(e => {
    const d = String(e?.date || e?.createdAt || '').slice(0, 10);
    return d && d >= a && d <= b && budgetIsCountableExpense(e, { mode: 'tracking' });
  })).total;
  const response = ok({ monthKey, planSource, budgetTotal, normalMonthly, cushion, spent: spentIn(from, to),
    spentWeek: weekFrom ? spentIn(weekFrom, weekTo) : null });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

async function getAccountantCashPool(DB) {
  const [income, expenses, petty, settings, remittances, cashTx, satelliteFunds, loans] = await Promise.all([
    getIncome(DB), getExpenses(DB), getPetty(DB), getSettings(DB), getRemittances(DB), getCashTransactions(DB),
    getSatelliteFunds(DB), getLoans(DB, { automation: true }),
  ].map(p => p.then(r => { if (!r.ok) throw new Error('Cash-pool source unavailable'); return r.json(); })));
  const pool = computeAccountantCashPool(income, cashTx, expenses, petty, satelliteFunds, remittances,
    settings.remittanceRates || {}, null, accountantLoanCashMovements(loans));
  if (!Number.isFinite(pool.balance)) throw new Error('Invalid accountant cash-pool balance');
  const response = ok({ cashWithAccountant: Math.round(Math.max(0, pool.balance) * 100) / 100,
    rawBalance: Math.round(pool.balance * 100) / 100, asOf: new Date().toISOString(), calculation: 'accountant-cash-pool-v1' });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

async function getDashboardBatch(DB) {
  const [income, expenses, petty, settings, remittances, pettyConfig, cashTransactions] =
    await Promise.all([
      getIncome(DB), getExpenses(DB), getPetty(DB), getSettings(DB),
      getRemittances(DB), getPettyConfig(DB), getCashTransactions(DB),
    ].map(p => p.then(r => r.json())));
  return ok({ income, expenses, petty, settings, remittances, pettyConfig, cashTransactions });
}

async function createCashTransaction(DB, data) {
  const id = data.id || newId('CTX-');
  await DB.prepare(`
    INSERT INTO cash_transactions
      (id,type,date,amount,description,reference,authorized_by,recorded_by,deposit_method,income_ref,destination,photo_data,group_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).bind(
    id,
    data.type          || '',
    data.date          || new Date().toISOString().split('T')[0],
    data.amount        || 0,
    data.description   || '',
    data.reference     || '',
    data.authorizedBy  || '',
    data.recordedBy    || '',
    data.depositMethod || '',
    data.incomeRef     || '',
    data.destination   || '',
    data.photoData     || '',
    data.groupId       || '',
  ).run();
  // Set verification status if provided (for AI-verified deposits)
  if (data.verificationStatus) {
    try { await DB.prepare(`UPDATE cash_transactions SET verification_status=? WHERE id=?`).bind(data.verificationStatus, id).run(); } catch(e){}
  }
  return ok({ ...data, id });
}

async function updateCashTransaction(DB, id, data) {
  const cols = [], vals = [];
  if (data.amount !== undefined)              { cols.push('amount=?');               vals.push(data.amount); }
  if (data.date !== undefined)                { cols.push('date=?');                 vals.push(data.date); }
  if (data.description !== undefined)         { cols.push('description=?');          vals.push(data.description); }
  if (data.verificationStatus !== undefined)  { cols.push('verification_status=?');   vals.push(data.verificationStatus); }
  if (data.aiExtractedAmount !== undefined)   { cols.push('ai_extracted_amount=?');   vals.push(data.aiExtractedAmount); }
  if (data.aiExtractedReference !== undefined){ cols.push('ai_extracted_reference=?');vals.push(data.aiExtractedReference); }
  if (data.aiNotes !== undefined)             { cols.push('ai_notes=?');             vals.push(data.aiNotes); }
  if (data.reference !== undefined)           { cols.push('reference=?');            vals.push(data.reference); }
  if (data.photoData !== undefined)            { cols.push('photo_data=?');            vals.push(data.photoData); }
  if (!cols.length) return ok({ id });
  vals.push(id);
  await DB.prepare(`UPDATE cash_transactions SET ${cols.join(',')} WHERE id=?`).bind(...vals).run();
  return ok({ id });
}

// ── AUDIT LOG ─────────────────────────────────────────────────────
async function getAudit(DB, authz) {
  const { results } = await DB.prepare(`SELECT * FROM audit_log ORDER BY ts DESC LIMIT 500`).all();
  const seesLoanDetails=LOAN_ROLES.includes(authz?.finance?.role);
  const visible=(results || []).filter(row => seesLoanDetails || !(String(row.type).startsWith('loan_forgiveness') || row.type === 'loan_debt_forgiven'));
  return ok(visible.map(row => ({
    id:     row.id,
    type:   row.type,
    detail: row.detail,
    by:     row.by_user,
    ts:     row.ts,
  })));
}

async function createAuditEntry(DB, data) {
  const id = newId('A');
  await DB.prepare(`INSERT INTO audit_log (id,type,detail,by_user,ts) VALUES (?,?,?,?,?)`)
    .bind(id, data.type || '', data.detail || '', data.by || 'System', new Date().toISOString()).run();
  return ok({ id });
}

// ── SETTINGS ──────────────────────────────────────────────────────

function maskedKeyStatus(value) {
  const key = String(value || '').trim();
  if (!key) return { configured: false, masked: '', message: 'Missing' };
  const start = key.slice(0, 5);
  const end = key.length > 9 ? key.slice(-4) : '';
  return { configured: true, masked: `${start}…${end}`, message: 'Configured' };
}

function getApiStatus(env) {
  const openai = maskedKeyStatus(env.OPENAI_API_KEY);
  return ok({
    liveTranscription: {
      configured: openai.configured,
      active: openai.configured,
      provider: 'OpenAI',
      model: OPENAI_REALTIME_TRANSCRIPTION_MODEL,
      keyName: 'OPENAI_API_KEY',
      masked: openai.masked,
      message: openai.configured
        ? `OPENAI_API_KEY is configured. Live transcription will use ${OPENAI_REALTIME_TRANSCRIPTION_MODEL}.`
        : 'OPENAI_API_KEY is missing. Add it in Cloudflare Pages → Settings → Environment Variables.',
    },
    diarization: {
      ...maskedKeyStatus(env.DEEPGRAM_API_KEY),
      keyName: 'DEEPGRAM_API_KEY',
    },
    speakerRecognition: (() => {
      const tokenStatus = maskedKeyStatus(env.VOICE_FP_TOKEN);
      const url = String(env.VOICE_FP_URL || '').trim();
      const configured = tokenStatus.configured && url.length > 0;
      return {
        configured,
        active: configured,
        masked: tokenStatus.masked,
        keyName: 'VOICE_FP_TOKEN',
        url,
        message: configured
          ? 'VOICE_FP_TOKEN and VOICE_FP_URL are configured.'
          : !tokenStatus.configured
            ? 'VOICE_FP_TOKEN is missing. Speaker recognition will not work.'
            : 'VOICE_FP_URL is missing. Speaker recognition will not work.',
      };
    })(),
  });
}

// ── AI Deposit Verification ──────────────────────────────────────
async function verifyDepositWithAI(DB, env, body, attempt=1) {
  const MAX_ATTEMPTS = 3;
  const { transactionId, photoData, recordedAmount } = body || {};
  if (!transactionId || !photoData) return err('Missing transactionId or photoData', 400);

  // OpenAI only — DeepSeek's chat completions API rejects image_url content
  // ("unknown variant `image_url`, expected `text`") regardless of model name,
  // confirmed in production. Do not re-add DeepSeek here without first
  // verifying against the live API, not vendor blog claims.
  let apiKey = '', apiUrl = '', model = '';

  apiKey = await resolveOpenAiKey(env, DB);
  apiUrl = 'https://api.openai.com/v1/chat/completions';
  model = 'gpt-4o-mini';

  if (!apiKey) {
    const reason = 'No OpenAI API key configured';
    await DB.prepare(`UPDATE cash_transactions SET verification_status='pending', ai_notes=? WHERE id=?`)
      .bind(`${reason} — requires manual review`, transactionId).run();
    return ok({ verified: false, status: 'pending', reason });
  }

  const provider = 'OpenAI';
  try {
    const base64 = photoData.includes(',') ? photoData.split(',')[1] : photoData;
    const mediaType = photoData.startsWith('data:image/png') ? 'image/png' : 'image/jpeg';

    const resp = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [{
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `data:${mediaType};base64,${base64}`, detail: 'auto' } },
            { type: 'text', text: `Analyze this image. Determine if it is a valid Nigerian bank deposit receipt, transfer confirmation, POS receipt, or bank teller slip. Extract information and respond ONLY with valid JSON (no markdown, no backticks):

{"is_receipt": <true or false>, "amount": <number or null>, "reference": "<teller/reference/transaction number or null>", "date": "<date in YYYY-MM-DD format or null>", "bank": "<bank name or null>", "recipient_name": "<recipient/beneficiary account name or null>", "recipient_account": "<recipient/beneficiary account number or null>", "confidence": "<high|medium|low>", "notes": "<any relevant observation>"}

IMPORTANT CHECKS:
- The recipient/beneficiary bank account should be "RCCG KINGDOM PARISH ACCOUNT" or similar church name, account number 1473624487
- If the recipient is a different person or account, flag it in notes
- If this is NOT a financial receipt (e.g. random photo, screenshot, etc), set is_receipt to false
- If you cannot read the image clearly, set confidence to "low"` }
          ]
        }],
        max_tokens: 300,
        temperature: 0,
      }),
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const errMsg = data?.error?.message || data?.error?.code || `HTTP ${resp.status}`;
      const errType = resp.status === 429 ? 'Rate limited' : resp.status === 401 ? 'API key invalid/expired' : resp.status === 402 ? 'Billing exceeded' : resp.status >= 500 ? 'Server downtime' : 'API error';
      const fullErr = `${provider} ${errType}: ${errMsg} (attempt ${attempt}/${MAX_ATTEMPTS})`;

      if (attempt < MAX_ATTEMPTS) {
        await new Promise(r => setTimeout(r, attempt * 2000));
        return verifyDepositWithAI(DB, env, body, attempt + 1);
      }
      await DB.prepare(`UPDATE cash_transactions SET verification_status='pending', ai_notes=? WHERE id=?`)
        .bind(`${fullErr} — requires manual review`, transactionId).run();
      return ok({ verified: false, status: 'pending', reason: fullErr });
    }

    const aiText = (data?.choices?.[0]?.message?.content || '').trim();
    let parsed;
    try { parsed = JSON.parse(aiText.replace(/```json|```/g, '').trim()); } catch (e) {
      const parseErr = `${provider}: Could not parse AI response (attempt ${attempt}/${MAX_ATTEMPTS})`;
      if (attempt < MAX_ATTEMPTS) {
        await new Promise(r => setTimeout(r, attempt * 2000));
        return verifyDepositWithAI(DB, env, body, attempt + 1);
      }
      await DB.prepare(`UPDATE cash_transactions SET verification_status='pending', ai_notes=? WHERE id=?`)
        .bind(`${parseErr} — requires manual review. Raw: ${aiText.slice(0, 200)}`, transactionId).run();
      return ok({ verified: false, status: 'pending', reason: parseErr });
    }

    const aiAmount = parsed.amount != null ? Number(parsed.amount) : null;
    const aiRef = parsed.reference || '';
    const isReceipt = parsed.is_receipt !== false;
    const recipientName = (parsed.recipient_name || '').toUpperCase();
    const recipientAcct = (parsed.recipient_account || '').replace(/\s/g, '');
    const aiDate = parsed.date || '';
    const recorded = Number(recordedAmount) || 0;

    // Build flag reasons
    const flags = [];
    if (!isReceipt) flags.push('Image is not a valid financial receipt');
    if (aiAmount != null && recorded > 0) {
      const tolerance = Math.max(recorded * 0.02, 50);
      if (Math.abs(aiAmount - recorded) > tolerance) flags.push(`Amount mismatch: receipt shows ${aiAmount} but ${recorded} was recorded`);
    }
    // Recipient check — lenient for partial/masked names and account numbers
    // Church bank: Access Bank, RCCG Kingdom Parish Account, 1473624487
    if (recipientName || recipientAcct) {
      const nameMatch = !recipientName || recipientName.includes('RCCG') || recipientName.includes('KINGDOM') || recipientName.includes('PARISH') || recipientName.includes('1473');
      // Account matching: exact, starts with 147, ends with 4487 or 87, or too short to verify
      const acctDigits = recipientAcct.replace(/[^0-9]/g, '');
      const acctMatch = !acctDigits || acctDigits.length < 5 || acctDigits === '1473624487' || acctDigits.startsWith('147') || acctDigits.endsWith('4487') || acctDigits.endsWith('87');
      if (!nameMatch && !acctMatch) {
        flags.push(`Wrong recipient: "${parsed.recipient_name}" (${recipientAcct||'?'}) — expected RCCG Kingdom Parish Account (1473624487)`);
      }
    }
    // Bank name check — church bank is Access Bank
    // No bank name visible → pass. Access Bank → pass. Different bank → flag.
    const bankName = (parsed.bank || '').toUpperCase();
    if (bankName && !bankName.includes('ACCESS')) {
      flags.push(`Wrong bank: "${parsed.bank}" — church account is with Access Bank`);
    }
    // Date check — receipt date must be on or after the last Sunday before the deposit date.
    // Cash is collected on Sunday, so a receipt dated before that Sunday is an old/wrong receipt.
    // If receipt date is between last Sunday and deposit date (e.g. deposited next day), auto-correct the date.
    let autoCorrectDate = '';
    if (aiDate && body.depositDate) {
      const receiptDate = new Date(aiDate + 'T00:00:00');
      const depositDate = new Date(body.depositDate + 'T00:00:00');
      // Find the last Sunday on or before the deposit date
      const lastSunday = new Date(depositDate);
      lastSunday.setDate(lastSunday.getDate() - lastSunday.getDay());
      if (receiptDate < lastSunday) {
        flags.push(`Old receipt: dated ${aiDate} which is before last Sunday (${lastSunday.toISOString().split('T')[0]}). Cash was not yet collected.`);
      } else if (aiDate !== body.depositDate) {
        autoCorrectDate = aiDate;
      }
    }

    let status = flags.length > 0 ? 'flagged' : (aiAmount != null && recorded > 0 ? 'verified' : 'auto_approved');
    const aiNotes = `${provider} (${model}) | ${parsed.bank || ''} | ${aiDate} | To: ${parsed.recipient_name||'?'} (${recipientAcct||'?'}) | Confidence: ${parsed.confidence || 'unknown'}${flags.length ? ' | FLAGS: ' + flags.join('; ') : ''}${autoCorrectDate ? ' | Date auto-corrected to ' + autoCorrectDate : ''} | ${parsed.notes || ''}`.trim();

    await DB.prepare(`UPDATE cash_transactions SET verification_status=?, ai_extracted_amount=?, ai_extracted_reference=?, ai_notes=? WHERE id=?`)
      .bind(status, aiAmount || 0, aiRef, aiNotes, transactionId).run();

    // Auto-correct deposit date if receipt date is valid but different (regardless of flag status)
    if (autoCorrectDate) {
      await DB.prepare(`UPDATE cash_transactions SET date=? WHERE id=?`).bind(autoCorrectDate, transactionId).run();
    }

    if (aiRef) {
      await DB.prepare(`UPDATE cash_transactions SET reference=CASE WHEN reference='' OR reference IS NULL THEN ? ELSE reference END WHERE id=?`)
        .bind(aiRef, transactionId).run();
    }

    return ok({ verified: status !== 'flagged', status, aiAmount, aiRef, aiNotes, recorded });
  } catch (e) {
    const netErr = `${provider} network error: ${e.message} (attempt ${attempt}/${MAX_ATTEMPTS})`;
    if (attempt < MAX_ATTEMPTS) {
      await new Promise(r => setTimeout(r, attempt * 2000));
      return verifyDepositWithAI(DB, env, body, attempt + 1);
    }
    await DB.prepare(`UPDATE cash_transactions SET verification_status='pending', ai_notes=? WHERE id=?`)
      .bind(`${netErr} — requires manual review`, transactionId).run();
    return ok({ verified: false, status: 'pending', reason: netErr });
  }
}

async function testDeepseekKey(DB, body) {
  let key = String(body?.key || '').trim();
  if (!key) {
    try {
      const row = await DB.prepare(`SELECT value FROM settings WHERE key='ai_deepseek_key'`).first();
      key = row?.value ? String(row.value).trim() : '';
    } catch (_) {}
  }
  if (!key) return ok({ ok: false, message: 'No DeepSeek API key provided or saved.' });

  try {
    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
      body: JSON.stringify({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'Hi' }], max_tokens: 1 }),
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok) return ok({ ok: true, message: 'Connected — DeepSeek key is valid and working.' });
    const reason = data?.error?.message || data?.error?.code || `HTTP ${resp.status}`;
    return ok({ ok: false, message: `DeepSeek error: ${reason}` });
  } catch (e) {
    return ok({ ok: false, message: `Connection failed: ${e.message}` });
  }
}

async function testOpenaiKey(DB, env, body) {
  let key = String(body?.key || '').trim();
  if (!key) key = await resolveOpenAiKey(env, DB);
  if (!key) return ok({ ok: false, message: 'No OpenAI API key provided or saved.' });

  try {
    const resp = await fetch('https://api.openai.com/v1/models', {
      headers: { 'Authorization': `Bearer ${key}` },
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok) return ok({ ok: true, message: 'Connected — OpenAI key is valid and working.' });
    const reason = data?.error?.message || data?.error?.code || `HTTP ${resp.status}`;
    return ok({ ok: false, message: `OpenAI error: ${reason}` });
  } catch (e) {
    return ok({ ok: false, message: `Connection failed: ${e.message}` });
  }
}

async function getSettings(DB) {
  const { results } = await DB.prepare(`SELECT key,value FROM settings`).all();
  const out = {};
  for (const row of (results || [])) {
    try   { out[row.key] = JSON.parse(row.value); }
    catch { out[row.key] = row.value; }
  }
  // Ensure defaults are always present
  if (!out.quotas)          out.quotas          = { rmf:5000, csr:3000, edu:2000, camp:5000, mummy:8000, volunteer:2000 };
  // Migrate: remove legacy goFishing from saved quotas
  if (out.quotas && 'goFishing' in out.quotas) { delete out.quotas.goFishing; }
  if (!out.remittanceRates) out.remittanceRates = null; // frontend uses DEFAULT_REMITTANCE_RATES as fallback

  // Never send the raw OpenAI/DeepSeek API keys to the client. This endpoint
  // has no auth (see the route comment) and used to return these in
  // plaintext to any caller — replace with a "_set" flag the UI uses to
  // show a configured/not-configured badge instead of the real value.
  out.ai_openai_key_set   = !!String(out.ai_openai_key   || '').trim();
  out.ai_deepseek_key_set = !!String(out.ai_deepseek_key || '').trim();
  delete out.ai_openai_key;
  delete out.ai_deepseek_key;
  // Same for the Termii SMS key (SMS is sent server-side via getTermiiSettings)
  // and the seeded default KPSC PIN, which no browser code needs.
  out.kpsc_termii_api_key_set = !!String(out.kpsc_termii_api_key || '').trim();
  delete out.kpsc_termii_api_key;
  // Claude wake-up key: never sent to the browser, only whether it is set and its last 4 characters.
  {
    const wake = String(out.kpsc_claude_routine_token || '').trim();
    out.kpsc_claude_routine_token_set = !!wake;
    out.kpsc_claude_routine_token_last4 = wake ? wake.slice(-4) : '';
    out.kpsc_claude_routine_url_set = !!String(out.kpsc_claude_routine_url || '').trim();
    delete out.kpsc_claude_routine_token;
    delete out.kpsc_claude_routine_url;
    delete out.kpsc_zoho_webhook_key;
  }
  delete out.kpsc_default_pin;

  return ok(out);
}

// Keys only an admin may change: Finance IT admin, or a KPSC admin role.
const SENSITIVE_SETTING_KEYS = new Set([
  'kpsc_termii_api_key', 'kpsc_claude_routine_token', 'kpsc_claude_routine_url', 'kpsc_zoho_webhook_key', 'ai_openai_key', 'ai_deepseek_key', 'kpsc_default_pin',
  'rolePermissions', 'kpsc_role_permissions', 'kpsc_write_permissions', 'kpsc_delete_permissions',
  'googleDriveClientId',   // which Google app "Restore from Google Drive" signs in to
]);
// Read-only flags computed by getSettings — never stored.
const DERIVED_SETTING_KEYS = new Set(['kpsc_termii_api_key_set', 'ai_openai_key_set', 'ai_deepseek_key_set', 'kpsc_claude_routine_token_set', 'kpsc_claude_routine_token_last4', 'kpsc_claude_routine_url_set']);

function canonicalSettingValue(v) {
  const stored = (v !== null && typeof v === 'object') ? JSON.stringify(v) : String(v ?? '');
  try { return JSON.stringify(JSON.parse(stored)); } catch { return stored; }
}

async function saveSettingsAuthorized(DB, data, authz) {
  const privileged = authz?.finance ? authz.finance.role === 'it_admin'
    : authz?.kpsc ? KPSC_ADMIN_ROLES.includes(authz.kpsc.role) : false;
  const input = (data && typeof data === 'object') ? data : {};
  const toSave = {};
  const sensitive = [];
  for (const [key, value] of Object.entries(input)) {
    if (DERIVED_SETTING_KEYS.has(key)) continue;
    if (SENSITIVE_SETTING_KEYS.has(key) && !privileged) { sensitive.push([key, value]); continue; }
    toSave[key] = value;
  }
  // The Finance app saves settings as read-modify-write of the whole object, so
  // non-admin saves carry the permission maps unchanged. Unchanged values are
  // simply skipped; only an actual change is refused.
  if (sensitive.length) {
    const keys = sensitive.map(([k]) => k);
    const { results } = await DB.prepare(`SELECT key, value FROM settings WHERE key IN (${keys.map(() => '?').join(',')})`).bind(...keys).all();
    const stored = {};
    for (const r of (results || [])) stored[r.key] = r.value;
    for (const [key, value] of sensitive) {
      if (!(key in stored) || canonicalSettingValue(stored[key]) !== canonicalSettingValue(value)) {
        return err(`Only an administrator can change this setting (${key}).`, 403);
      }
    }
  }
  // A blank Termii key sent together with other SMS settings is the masked
  // "leave unchanged" field (older cached pages send it blank too) — keep the
  // stored key. Clearing is explicit: "Remove key" sends that key on its own.
  // Claude wake-up box: a blank field sent with other settings means "keep";
  // Remove sends both fields blank on their own. A link must be a routine fire URL.
  {
    const others = Object.keys(toSave).some(k => !k.startsWith('kpsc_claude_routine_'));
    for (const k of ['kpsc_claude_routine_token', 'kpsc_claude_routine_url']) {
      if (k in toSave && !String(toSave[k] ?? '').trim() && others) delete toSave[k];
    }
    if ('kpsc_claude_routine_url' in toSave) {
      const u = String(toSave.kpsc_claude_routine_url ?? '').trim();
      if (u && !KPSC_ROUTINE_URL_RE.test(u)) return err('The task link must start with https://api.anthropic.com/v1/claude_code/routines/ and end in /fire.', 400);
      toSave.kpsc_claude_routine_url = u;
    }
    if ('kpsc_claude_routine_token' in toSave) toSave.kpsc_claude_routine_token = String(toSave.kpsc_claude_routine_token ?? '').trim();
  }
  if ('kpsc_termii_api_key' in toSave && !String(toSave.kpsc_termii_api_key ?? '').trim() && Object.keys(toSave).length > 1) {
    delete toSave.kpsc_termii_api_key;
  }
  return saveSettings(DB, toSave);
}

async function saveSettings(DB, data) {
  for (const [key, value] of Object.entries(data)) {
    const clean = key === 'customIncomeTypes' ? normalizeCustomIncomeTypeDefs(value) : value;
    const stored = typeof clean === 'object' ? JSON.stringify(clean) : String(clean);
    await DB.prepare(`INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)`).bind(key, stored).run();
  }
  return ok({ saved: true });
}

function isValidMonthKey(value) {
  return /^\d{4}-\d{2}$/.test(String(value || ''));
}

async function loadMonthlyBudgets(DB) {
  try {
    const row = await DB.prepare(`SELECT value FROM settings WHERE key='monthlyBudgets'`).first();
    const parsed = safeJsonParse(row?.value || '{}', {});
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function writeMonthlyBudgets(DB, budgets) {
  const stored = JSON.stringify(budgets && typeof budgets === 'object' ? budgets : {});
  await DB.prepare(`INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)`).bind('monthlyBudgets', stored).run();
}

async function writeAuditLog(DB, type, detail, by = 'System') {
  await DB.prepare(`INSERT INTO audit_log (id,type,detail,by_user,ts) VALUES (?,?,?,?,?)`)
    .bind(newId('A'), type, detail, by, new Date().toISOString()).run();
}

// Who to credit in the audit log for a budget write. Every write request body
// carries `by` (user name) and `role` (user role); the server writes
// "${by} (${role})", never "System", falling back to "Finance Portal" only
// when no name was sent at all (B3).
function budgetAuditActor(data) {
  const by = String(data?.by || '').trim();
  const role = String(data?.role || '').trim();
  if (!by) return 'Finance Portal';
  return role ? `${by} (${role})` : by;
}

function budgetActorName(data) {
  return String(data?.by || '').trim() || 'Finance Portal';
}

const BUDGET_MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function budgetFormatMonthLabel(key) {
  const match = String(key || '').match(/^(\d{4})-(\d{2})$/);
  if (!match) return '';
  const idx = parseInt(match[2], 10) - 1;
  return `${BUDGET_MONTH_NAMES[idx] || ''} ${match[1]}`.trim();
}

function budgetStatusPhrase(statusLabel, shortBy) {
  if (statusLabel === 'short') return `Short by ₦${Math.max(0, Math.round(Number(shortBy || 0))).toLocaleString('en-NG')}`;
  if (statusLabel === 'tight') return 'Tight';
  return 'Enough';
}

// v2 pack shape (contract): { periods:[{key,from,to,sundayIncome,otherIncome,
// remittanceDue,items:[{id,date,category,subcategory,description,amount,status}]}],
// labels:{...}, knownBills:[{name,amount,lastPaid,dueDate,itemId?}] }.
// The server recomputes everything from periods[] itself and never trusts a
// client-supplied total.
function normalizeBudgetPack(pack, monthKeyValue, lookbackPeriods = 12) {
  const periods = (Array.isArray(pack?.periods) ? pack.periods : [])
    .filter(period => period && isValidMonthKey(period.key))
    .map(period => ({
      key: period.key,
      from: String(period?.from || ''),
      to: String(period?.to || ''),
      sundayIncome: Math.max(0, Math.round(Number(period?.sundayIncome || 0))),
      otherIncome: Math.max(0, Math.round(Number(period?.otherIncome || 0))),
      remittanceDue: Math.max(0, Math.round(Number(period?.remittanceDue || 0))),
      items: (Array.isArray(period?.items) ? period.items : []).map(item => ({
        id: String(item?.id || ''),
        date: String(item?.date || ''),
        category: String(item?.category || 'other').trim() || 'other',
        subcategory: String(item?.subcategory || item?.subCategory || ''),
        description: String(item?.description || ''),
        amount: Math.max(0, Math.round(Number(item?.amount || 0))),
        status: String(item?.status || ''),
      })),
    }))
    .sort((a, b) => a.key.localeCompare(b.key))
    .slice(-Math.max(1, Math.round(Number(lookbackPeriods) || 12)));
  const labels = pack?.labels && typeof pack.labels === 'object' ? pack.labels : {};
  const knownBills = (Array.isArray(pack?.knownBills) ? pack.knownBills : [])
    .map(bill => ({
      name: String(bill?.name || '').trim(),
      amount: Math.max(0, Math.round(Number(bill?.amount || 0))),
      lastPaid: String(bill?.lastPaid || ''),
      dueDate: String(bill?.dueDate || ''),
      itemId: bill?.itemId ? String(bill.itemId) : '',
    }))
    .filter(bill => bill.name && bill.amount > 0);
  return { monthKey: monthKeyValue, periods, labels, knownBills };
}

// Budget rules are always read fresh from the settings table — a request body
// is never trusted to carry its own config (a stale client or a bad actor
// could otherwise smuggle in a friendlier safety cushion or protected list).
async function loadBudgetConfig(DB) {
  try {
    const { results } = await DB.prepare(
      `SELECT key,value FROM settings WHERE key IN ('budgetRules','budgetSafetyMode','budgetSafetyPercent')`
    ).all();
    const s = {};
    for (const row of (results || [])) {
      let value = row?.value;
      try { value = JSON.parse(value); } catch { /* not JSON — keep the raw string */ }
      s[row.key] = value;
    }
    return budgetConfig(s);
  } catch {
    return budgetConfig({});
  }
}

function budgetPreviousMonthKey(key) {
  const match = String(key || '').match(/^(\d{4})-(\d{2})$/);
  if (!match) return '';
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1));
  d.setUTCMonth(d.getUTCMonth() - 1);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// Plain median (no outlier handling — that's only used for income, per contract).
function budgetMedian(values) {
  const nums = (Array.isArray(values) ? values : [])
    .map(value => Number(value) || 0)
    .filter(value => value > 0)
    .sort((a, b) => a - b);
  if (!nums.length) return 0;
  const mid = Math.floor(nums.length / 2);
  return Math.round(nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2);
}

// AI writes the plain-English summary ONLY — it never sees or touches amounts.
// The figures are already final by the time this prompt is built, and the page
// itself already shows the totals, status, income and every line's amount, so
// the AI must add something the page does not already say, or say nothing.
function budgetGeneratePrompt(figures, churchName) {
  return `You are writing a very short note about the ${figures.monthKey} budget for ${churchName || 'this parish'}.

This note appears ABOVE a budget page that already shows, in full: the total normal spending, known bills, expected income, the status (enough/tight/short), and every budget line's amount. Do NOT repeat any of that — the reader already sees it.

Reply with STRICT JSON only, in this shape:
{ "summary": "at most 2 short plain sentences" }

Only mention something if it is genuinely useful on top of what the page shows:
- a budget line that changed meaningfully compared with last period, or
- a notable one-off item excluded from the regular plan.

If nothing is worth flagging, reply exactly { "summary": "" }. Never invent numbers, never restate totals/status/income/line amounts, and never write more than 2 sentences.

This period's budget lines (for reference only — already shown on the page):
${JSON.stringify(figures.lines.map(line => ({ key: line.key, label: line.label, amount: line.amount })))}

Previous period's budget lines (empty if there was no previous plan):
${JSON.stringify((figures.previousLines || []).map(line => ({ key: line.key, label: line.label, amount: line.amount })))}

One-off items excluded from this period's plan (spikes, not the regular monthly pattern):
${JSON.stringify(figures.oneOffs.map(item => ({ label: item.label, amount: item.amount, description: item.description })))}`;
}

// Budget advisor calls are pinned to a fixed DeepSeek model — the global
// ai_deepseek_model setting (used everywhere else) is deliberately ignored
// here, though the API key is still read the normal way.
const BUDGET_ADVISOR_DEEPSEEK_MODEL = 'deepseek-v4-flash';

async function callBudgetAdvisorJson(DB, env, prompt, fallbackValue) {
  const errors = [];
  const { key: deepseekKey } = await loadDeepseekSettings(DB);
  if (deepseekKey) {
    try {
      const resp = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + deepseekKey },
        body: JSON.stringify({
          model: BUDGET_ADVISOR_DEEPSEEK_MODEL,
          messages: [{ role: 'user', content: prompt }],
          response_format: { type: 'json_object' },
          // temperature 0.2: keep the advisor's most consistent mode so pressing
          // Regenerate doesn't swing the wording each time. DeepSeek only —
          // OpenAI's gpt-6-luna fallback rejects custom temperatures.
          temperature: 0.2,
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data?.error?.message || `DeepSeek API error ${resp.status}`);
      const raw = String(data?.choices?.[0]?.message?.content || '').replace(/```json|```/gi, '').trim();
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { parsed = null; }
      if (parsed && typeof parsed === 'object') {
        return { provider: 'deepseek', model: BUDGET_ADVISOR_DEEPSEEK_MODEL, data: parsed, usable: true };
      }
      errors.push('DeepSeek: reply was not valid JSON');
    } catch (error) {
      errors.push(`DeepSeek: ${error.message}`);
    }
  } else {
    errors.push('DeepSeek: no API key configured');
  }
  const openaiKey = await resolveOpenAiKey(env, DB);
  if (openaiKey) {
    try {
      const resp = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + openaiKey },
        body: JSON.stringify({
          model: 'gpt-6-luna',
          response_format: { type: 'json_object' },
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data?.error?.message || `OpenAI API error ${resp.status}`);
      const raw = String(data?.choices?.[0]?.message?.content || '').replace(/```json|```/gi, '').trim();
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { parsed = null; }
      if (parsed && typeof parsed === 'object') {
        return { provider: 'openai', model: 'gpt-6-luna', data: parsed, usable: true };
      }
      errors.push('OpenAI: reply was not valid JSON');
    } catch (error) {
      errors.push(`OpenAI: ${error.message}`);
    }
  } else {
    errors.push('OpenAI: no API key configured');
  }
  return { provider: 'deterministic', model: '', data: fallbackValue, error: errors.join(' | '), usable: false };
}

// Used only when there is no AI (aiSummary off / no key configured) or the AI's
// reply was unusable. Biggest line change vs the previous period's plan wins
// when it's both meaningful (≥20%) and material (≥₦5,000); otherwise, when
// spending is short, point at the cuts; otherwise nothing is worth saying.
function budgetFallbackSummary(statusLabel, lines, previousLines) {
  const prevByKey = new Map((Array.isArray(previousLines) ? previousLines : []).map(line => [line.key, line]));
  let biggest = null;
  for (const line of (Array.isArray(lines) ? lines : [])) {
    const prev = prevByKey.get(line.key);
    if (!prev) continue;
    const change = Math.round(Number(line.amount || 0)) - Math.round(Number(prev.amount || 0));
    if (Math.abs(change) < 5000) continue;
    const pct = prev.amount > 0 ? Math.abs(change) / prev.amount : Infinity;
    if (pct < 0.2) continue;
    if (!biggest || Math.abs(change) > Math.abs(biggest.change)) biggest = { line, change };
  }
  if (biggest) {
    const direction = biggest.change > 0 ? 'up' : 'down';
    return `${biggest.line.label} is ${direction} ₦${Math.abs(biggest.change).toLocaleString('en-NG')} on last period.`;
  }
  if (statusLabel === 'short') return 'Spending is more than expected income — see the suggested cuts.';
  return '';
}

async function getMonthlyBudget(DB, requestedMonthKey) {
  if (!isValidMonthKey(requestedMonthKey)) return err('month query parameter must be YYYY-MM', 400);
  const budgets = await loadMonthlyBudgets(DB);
  return ok({ plan: budgets[requestedMonthKey] || null });
}

async function generateMonthlyBudget(DB, env, data) {
  const targetMonthKey = String(data?.monthKey || '').trim();
  if (!isValidMonthKey(targetMonthKey)) return err('monthKey must be YYYY-MM', 400);
  const budgets = await loadMonthlyBudgets(DB);
  const existingPlan = budgets[targetMonthKey] || null;
  const requestedSource = data?.source === 'auto' ? 'auto' : 'manual';

  // An accepted plan is locked, whatever the request source. Reopen it first.
  if (existingPlan?.status === 'accepted') return err('This plan is accepted. Reopen it first.', 409);

  if (existingPlan) {
    if (requestedSource === 'auto' && existingPlan.version === 2) {
      // Automatic generation never overwrites a current-format draft — it only
      // fills in when nothing exists yet. Old-format (pre-v2) drafts are replaced.
      return ok({ plan: existingPlan, skipped: true });
    }
    if (requestedSource === 'auto') {
      // fall through: upgrade an old-format draft to the v2 calculation
    } else {
    const reason = String(data?.reason || '').trim();
    if (!data?.rebuild || reason.length < 3) {
      return err('A plan already exists — use Rebuild with a reason.', 409);
    }
    }
  }

  // Config is always read fresh from settings — never trust rules the request
  // body might carry.
  const cfg = await loadBudgetConfig(DB);

  const pack = normalizeBudgetPack(data?.pack || {}, targetMonthKey, cfg.lookbackPeriods);
  const hasHistory = pack.periods.some(period =>
    (Array.isArray(period.items) && period.items.length > 0) || period.sundayIncome > 0 || period.otherIncome > 0
  );
  if (!pack.periods.length || !hasHistory) {
    return err('Not enough past period records yet — record at least one period of income and expenses first.', 400);
  }

  const knownBillItemIds = pack.knownBills.map(bill => bill.itemId).filter(Boolean);
  const avg = budgetCategoryAverages(pack.periods, {
    knownBillItemIds,
    knownBills: pack.knownBills,
    oneOffMin: cfg.oneOffMin,
    oneOffMult: cfg.oneOffMult,
  });
  const inc = budgetExpectedIncome(pack.periods);
  const bills = budgetKnownBillSchedule(pack.knownBills, new Date());

  // Running-cost lines: one per category with a positive average, sorted by size.
  const lines = Object.entries(avg.byCategory)
    .filter(([, entry]) => entry.average > 0)
    .map(([key, entry]) => {
      const label = pack.labels[key] || key;
      let why = `Average of ${avg.periodsUsed} period${avg.periodsUsed === 1 ? '' : 's'}`;
      if (entry.oneOffs.length) {
        why += ` (excludes ${entry.oneOffs.length} one-off item${entry.oneOffs.length === 1 ? '' : 's'})`;
      }
      return { key, label, amount: entry.average, kind: 'running', why };
    })
    .sort((a, b) => b.amount - a.amount);
  if (avg.rccgAverage > 0) {
    lines.push({
      key: BUDGET_RCCG_DEMANDS_KEY,
      label: pack.labels[BUDGET_RCCG_DEMANDS_KEY] || 'RCCG demands (besides remittance)',
      amount: avg.rccgAverage,
      kind: 'rccg',
      why: `Average of ${avg.periodsUsed} period${avg.periodsUsed === 1 ? '' : 's'} (remittance excluded)`,
    });
  }

  // Automatic savings: which lines carry over unspent money into future
  // periods, and how much (contract v3 §1 savingCategories / §2 server rule).
  const savings = budgetSavingCategories(avg, { overrides: cfg.savingOverrides, lines });
  for (const line of lines) {
    const decision = savings[line.key];
    line.saves = decision ? decision.saves : false;
    line.saveCap = decision ? decision.cap : 0;
    line.saveReason = decision ? decision.reason : '';
  }

  // One-off items, flattened across categories, for the "not in the monthly budget" list.
  const oneOffs = Object.entries(avg.byCategory)
    .flatMap(([key, entry]) => entry.oneOffs.map(item => ({
      category: key,
      label: pack.labels[key] || key,
      date: item.date,
      amount: item.amount,
      description: item.description,
    })))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));

  // Per-period totals (running excl. one-offs + RCCG), stored so the client can
  // work out the safety cushion without recomputing the whole history.
  const periodTotals = [];
  for (let i = 0; i < avg.periodsUsed; i++) {
    let total = avg.rccgPerPeriod[i] || 0;
    for (const entry of Object.values(avg.byCategory)) total += entry.perPeriod[i] || 0;
    periodTotals.push(Math.round(total));
  }

  const normalMonthly = avg.normalMonthly;
  const knownBillsMonthly = bills.totals.monthly;
  const status = budgetPlanStatus({ normalMonthly, knownBillsMonthly, expectedIncome: inc.total, enoughRatio: cfg.enoughPercent / 100 });
  const suggestedCuts = status.status === 'short'
    ? budgetSuggestCuts(lines, 0, inc.total - knownBillsMonthly, { protectedKeys: cfg.protectedKeys }).cuts
    : [];
  const expectedRemittance = budgetMedian(pack.periods.map(period => period.remittanceDue));

  // The previous period's plan (if any) is what the fallback/AI compare against
  // for "what changed" — never the current request body.
  const previousPlan = budgets[budgetPreviousMonthKey(targetMonthKey)] || null;
  const previousLines = Array.isArray(previousPlan?.lines) ? previousPlan.lines : [];

  const figures = {
    monthKey: targetMonthKey,
    normalMonthly,
    knownBillsMonthly,
    expectedIncome: inc.total,
    statusLabel: status.status,
    shortBy: status.shortBy,
    periodsUsed: avg.periodsUsed,
    lines,
    previousLines,
    oneOffs,
  };
  let ai;
  if (cfg.aiSummary === false) {
    // AI summary is switched off in Budget rules — skip the call entirely,
    // no fetch to any provider.
    ai = { provider: 'deterministic', model: '', data: { summary: '' }, error: '', usable: false };
  } else {
    ai = await callBudgetAdvisorJson(
      DB, env,
      budgetGeneratePrompt(figures, data?.churchName),
      { summary: '' }
    );
  }
  // A valid-but-empty AI summary ("nothing notable") is kept as empty — the
  // deterministic fallback only steps in when there was no AI at all
  // (aiSummary off / no key configured) or the AI's reply was unusable.
  const summary = (ai.provider === 'deterministic' || !ai.usable)
    ? budgetFallbackSummary(status.status, lines, previousLines)
    : String(ai.data?.summary ?? '').trim();

  const now = new Date().toISOString();
  const by = budgetActorName(data);
  const role = String(data?.role || '').trim();
  const history = Array.isArray(existingPlan?.history) ? [...existingPlan.history] : [];
  if (existingPlan && requestedSource === 'manual' && data?.rebuild) {
    history.push({ at: now, action: 'rebuilt', by, role, reason: String(data?.reason || '').trim() });
  }

  const plan = {
    version: 2,
    monthKey: targetMonthKey,
    status: 'draft',
    source: requestedSource,
    lines,
    knownBills: bills.items,
    expectedIncome: inc,
    expectedRemittance,
    normalMonthly,
    knownBillsMonthly,
    statusLabel: status.status,
    ratio: status.ratio,
    shortBy: status.shortBy,
    suggestedCuts,
    oneOffs,
    periodsUsed: avg.periodsUsed,
    periodTotals,
    summary,
    model: ai.provider !== 'deterministic' ? (ai.model || '') : '',
    config: cfg,
    createdAt: existingPlan?.createdAt || now,
    createdBy: by,
    acceptedAt: '',
    acceptedBy: '',
    history,
    affordLog: Array.isArray(existingPlan?.affordLog) ? existingPlan.affordLog : [],
  };
  budgets[targetMonthKey] = plan;
  await writeMonthlyBudgets(DB, budgets);

  const actor = budgetAuditActor(data);
  const detail = requestedSource === 'auto'
    ? `Created automatically for ${targetMonthKey} (${plan.statusLabel})`
    : (data?.rebuild
      ? `Rebuilt: ${String(data?.reason || '').trim()}`
      : `Monthly budget draft generated for ${targetMonthKey} (${plan.statusLabel})`);
  await writeAuditLog(DB, 'budget_generated', detail, actor);
  return ok({ plan, provider: ai.provider, providerError: ai.error || '' });
}

async function saveMonthlyBudget(DB, data) {
  const targetMonthKey = String(data?.monthKey || '').trim();
  if (!isValidMonthKey(targetMonthKey)) return err('monthKey must be YYYY-MM', 400);
  const budgets = await loadMonthlyBudgets(DB);
  const plan = budgets[targetMonthKey];
  if (!plan) return err('No budget plan found for that month', 404);
  if (plan.status === 'accepted') return err('This plan is accepted. Reopen it first.', 409);

  const rawLines = Array.isArray(data?.lines) ? data.lines : [];
  // C1: percentage remittance / fixed quotas are already deducted at the top and
  // can never be entered here again. RCCG Payments (rccg_proj) is exempt — it is
  // the right place for levies, programmes and upcoming demands.
  for (const line of rawLines) {
    const key = String(line?.key || '').trim();
    const label = String(line?.label || '').trim();
    if (key === BUDGET_LEGACY_REMITTANCE_CATEGORY) {
      return err('Zonal / Area Joint is a remittance line and cannot be entered here.', 400);
    }
    if (key !== BUDGET_RCCG_DEMANDS_KEY && /\b(remittance|quota)\b/i.test(label)) {
      return err('Remittance and quota lines are worked out separately and cannot be entered here.', 400);
    }
  }

  // Config is always read fresh from settings — never trust rules the request
  // body might carry.
  const cfg = await loadBudgetConfig(DB);
  const existingLinesByKey = new Map((Array.isArray(plan.lines) ? plan.lines : []).map(line => [line.key, line]));

  const lines = rawLines
    .map(line => {
      const key = String(line?.key || '').trim() || 'other';
      const existingLine = existingLinesByKey.get(key);
      return {
        key,
        label: String(line?.label || line?.key || 'Item').trim(),
        amount: Math.max(0, Math.round(Number(line?.amount || 0))),
        kind: line?.key === BUDGET_RCCG_DEMANDS_KEY ? 'rccg' : 'running',
        why: String(line?.why || ''),
        // A key that already existed keeps its saves/saveCap decision; a brand
        // new line has no saving decision computed for it yet.
        saves: existingLine ? !!existingLine.saves : false,
        saveCap: existingLine ? Math.max(0, Math.round(Number(existingLine.saveCap || 0))) : 0,
        saveReason: existingLine?.saveReason || '',
      };
    })
    .filter(line => line.amount > 0);
  // save recomputes status with planStatus (normalMonthly = Σ line amounts);
  // knownBills / knownBillsMonthly are untouched — they are server-owned.
  const normalMonthly = lines.reduce((sum, line) => sum + line.amount, 0);
  const knownBillsMonthly = Math.round(Number(plan.knownBillsMonthly || 0));
  const status = budgetPlanStatus({ normalMonthly, knownBillsMonthly, expectedIncome: Number(plan.expectedIncome?.total || 0), enoughRatio: cfg.enoughPercent / 100 });
  const suggestedCuts = status.status === 'short'
    ? budgetSuggestCuts(lines, 0, Number(plan.expectedIncome?.total || 0) - knownBillsMonthly, { protectedKeys: cfg.protectedKeys }).cuts
    : [];

  const actor = budgetAuditActor(data);
  const nowIso = new Date().toISOString();
  budgets[targetMonthKey] = {
    ...plan,
    lines,
    normalMonthly,
    statusLabel: status.status,
    ratio: status.ratio,
    shortBy: status.shortBy,
    suggestedCuts,
    config: cfg,
    editedBy: budgetActorName(data),
    editedAt: nowIso,
  };
  await writeMonthlyBudgets(DB, budgets);
  await writeAuditLog(DB, 'budget_edited', `Monthly budget edited for ${targetMonthKey}`, actor);

  const warning = status.status === 'short'
    ? `Short by ₦${Math.max(0, Math.round(status.shortBy)).toLocaleString('en-NG')}`
    : undefined;
  return ok({ plan: budgets[targetMonthKey], ...(warning ? { warning } : {}) });
}

async function acceptMonthlyBudget(DB, data) {
  const targetMonthKey = String(data?.monthKey || '').trim();
  if (!isValidMonthKey(targetMonthKey)) return err('monthKey must be YYYY-MM', 400);
  const budgets = await loadMonthlyBudgets(DB);
  const plan = budgets[targetMonthKey];
  if (!plan) return err('No budget plan found for that month', 404);
  if (plan.status === 'accepted') return ok({ plan });
  const acceptedBy = budgetActorName(data);
  budgets[targetMonthKey] = {
    ...plan,
    status: 'accepted',
    acceptedAt: new Date().toISOString(),
    acceptedBy,
  };
  await writeMonthlyBudgets(DB, budgets);
  await writeAuditLog(DB, 'budget_accepted', `Monthly budget accepted for ${targetMonthKey}`, budgetAuditActor(data));
  return ok({ plan: budgets[targetMonthKey] });
}

async function reopenMonthlyBudget(DB, data) {
  const targetMonthKey = String(data?.monthKey || '').trim();
  if (!isValidMonthKey(targetMonthKey)) return err('monthKey must be YYYY-MM', 400);
  const budgets = await loadMonthlyBudgets(DB);
  const plan = budgets[targetMonthKey];
  if (!plan) return err('No budget plan found for that month', 404);
  if (plan.status !== 'accepted') return err('Only an accepted plan can be reopened', 400);
  const reason = String(data?.reason || '').trim();
  if (!reason) return err('A reason is required to reopen an accepted plan', 400);

  const by = budgetActorName(data);
  const role = String(data?.role || '').trim();
  const nowIso = new Date().toISOString();
  const historyEntry = {
    at: nowIso,
    action: 'reopened',
    by,
    role,
    reason,
    previouslyAcceptedBy: plan.acceptedBy || '',
    previouslyAcceptedAt: plan.acceptedAt || '',
  };
  budgets[targetMonthKey] = {
    ...plan,
    status: 'draft',
    acceptedAt: '',
    acceptedBy: '',
    history: [...(Array.isArray(plan.history) ? plan.history : []), historyEntry],
  };
  await writeMonthlyBudgets(DB, budgets);
  await writeAuditLog(DB, 'budget_reopened', `Monthly budget reopened for ${targetMonthKey}: ${reason}`, budgetAuditActor(data));
  return ok({ plan: budgets[targetMonthKey] });
}

// ── Budget "Share to WhatsApp" public links (functions/budget/[slug].js serves them) ──

const BUDGET_SHARE_MAX_SNAPSHOT_BYTES = 100 * 1024;
const BUDGET_SHARE_MAX_IMAGE_BASE64_BYTES = 400 * 1024;
const BUDGET_SHARE_PNG_SIGNATURE = 'iVBORw0KGgo'; // base64 of the PNG magic bytes

/** 'YYYY-MM' → 'october-2026' — mirrors the client-side slug builder verbatim. */
export function budgetShareSlug(monthKey) {
  const match = String(monthKey || '').match(/^(\d{4})-(\d{2})$/);
  if (!match) return '';
  const idx = parseInt(match[2], 10) - 1;
  const name = (BUDGET_MONTH_NAMES[idx] || '').toLowerCase();
  if (!name) return '';
  return `${name}-${match[1]}`;
}

/** Strips an optional `data:image/png;base64,` prefix and validates a PNG payload. */
function decodeBudgetShareImage(imagePng) {
  let b64 = String(imagePng || '').trim();
  const commaIdx = b64.indexOf(',');
  if (b64.startsWith('data:') && commaIdx !== -1) b64 = b64.slice(commaIdx + 1);
  if (!b64 || !b64.startsWith(BUDGET_SHARE_PNG_SIGNATURE)) return null;
  if (b64.length > BUDGET_SHARE_MAX_IMAGE_BASE64_BYTES) return null;
  return b64;
}

async function shareBudget(DB, data) {
  const monthKey = String(data?.monthKey || '').trim();
  if (!isValidMonthKey(monthKey)) return err('monthKey must be YYYY-MM', 400);
  const slug = budgetShareSlug(monthKey);
  if (!slug) return err('monthKey must be YYYY-MM', 400);

  const snapshotJson = JSON.stringify(data?.snapshot && typeof data.snapshot === 'object' ? data.snapshot : {});
  if (snapshotJson === '{}') return err('snapshot is required', 400);
  if (snapshotJson.length > BUDGET_SHARE_MAX_SNAPSHOT_BYTES) return err('snapshot is too large', 400);

  const imageB64 = decodeBudgetShareImage(data?.imagePng);
  if (!imageB64) return err('imagePng must be a base64 PNG under 400KB', 400);

  const nowIso = new Date().toISOString();
  const by = budgetActorName(data);
  await DB.prepare(
    `INSERT OR REPLACE INTO budget_shares (slug, month_key, data_json, image_png, created_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(slug, monthKey, snapshotJson, imageB64, by, nowIso).run();

  await writeAuditLog(DB, 'budget_shared', `Shared ${slug} publicly`, budgetAuditActor(data));

  const version = nowIso.replace(/\D/g, '');
  return ok({ slug, url: `/budget/${slug}`, version });
}

async function unshareBudget(DB, data) {
  const monthKey = String(data?.monthKey || '').trim();
  if (!isValidMonthKey(monthKey)) return err('monthKey must be YYYY-MM', 400);
  const slug = budgetShareSlug(monthKey);
  if (!slug) return err('monthKey must be YYYY-MM', 400);

  const existing = await DB.prepare(`SELECT slug FROM budget_shares WHERE slug=?`).bind(slug).first();
  await DB.prepare(`DELETE FROM budget_shares WHERE slug=?`).bind(slug).run();
  if (existing) {
    await writeAuditLog(DB, 'budget_unshared', `Stopped sharing ${slug}`, budgetAuditActor(data));
  }
  return ok({ removed: !!existing });
}

// Never selects data_json/image_png — this is the status line the Budget page
// polls, not the public payload itself.
async function getBudgetShareStatus(DB, monthKey) {
  if (!isValidMonthKey(monthKey)) return err('month query parameter must be YYYY-MM', 400);
  const slug = budgetShareSlug(monthKey);
  const row = await DB.prepare(
    `SELECT slug, updated_at, created_by FROM budget_shares WHERE slug=?`
  ).bind(slug).first();
  if (!row) return ok({ share: null });
  return ok({ share: { slug: row.slug, url: `/budget/${row.slug}`, updatedAt: row.updated_at, sharedBy: row.created_by } });
}

async function getKpscPartners(DB) {
  const { results } = await DB.prepare(`
    SELECT *
    FROM kpsc_partners
    WHERE COALESCE(deleted_at,'') = ''
    ORDER BY full_name
  `).all();
  return ok((results || []).map(row => ({
    id: row.id,
    fullName: row.full_name,
    phone: row.phone || '',
    partnershipType: row.partnership_type || 'gods_kingdom_partner',
    startDate: row.start_date || '',
    monthlyPledge: Number(row.monthly_pledge || 0),
    status: row.status || 'active',
    reminderPreference: row.reminder_preference || 'sms',
    notes: row.notes || '',
    dndFlagged: Number(row.dnd_flagged || 0) === 1,
    optedOut: Number(row.opted_out || 0) === 1,
    lastSmsSentAt: row.last_sms_sent_at || '',
    location: row.location || '',
    publicListing: Number(row.public_listing || 0) === 1,
    createdBy: row.created_by || '',
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  })));
}

async function createKpscPartner(DB, data) {
  const fullName = String(data?.fullName || '').trim();
  if (!fullName) return err('fullName is required', 400);
  const id = newId('kp');
  const phone = String(data?.phone || '').trim();
  await DB.prepare(`
    INSERT INTO kpsc_partners (
      id,full_name,phone,partnership_type,start_date,monthly_pledge,status,reminder_preference,notes,location,public_listing,created_by,updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).bind(
    id,
    fullName,
    phone,
    String(data?.partnershipType || 'gods_kingdom_partner').trim(),
    String(data?.startDate || '').trim(),
    Math.max(0, Number(data?.monthlyPledge || 0)),
    normalizeKpscAccountStatus(data?.status),
    String(data?.reminderPreference || 'sms').trim() || 'sms',
    String(data?.notes || '').trim(),
    String(data?.location || '').trim(),
    data?.publicListing ? 1 : 0,
    String(data?.createdBy || '').trim(),
    new Date().toISOString(),
  ).run();

  // ── Welcome SMS (fire-and-forget) ────────────────────────────────
  if (phone) {
    try {
      const t = await getTermiiSettings(DB);
      if (t.apiKey && t.welcomeSms) {
        const typeLabel = String(data?.partnershipType || '').toLowerCase().includes('covenant')
          ? "Covenant Partner" : "God's Kingdom Partner";
        const welcomeMsg = t.welcomeText
          .replace(/\{\{name\}\}/g, fullName)
          .replace(/\{\{partnerType\}\}/g, typeLabel);
        const wsid = t.partnerSenderId || t.senderId;
        const wsResult = await sendTermiiSms(t.apiKey, wsid, phone, welcomeMsg, t.channel);
        if (wsResult.ok) {
          const wsNow = new Date();
          await DB.prepare(
            `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
          ).bind(newId('krm'), id, 'sms', welcomeMsg, 'sent', 'pending', wsResult.messageId || '', 'welcome', wsNow.getUTCFullYear(), wsNow.getUTCMonth() + 1, 'auto', wsNow.toISOString()).run().catch(() => {});
        }
      }
    } catch { /* swallow — SMS failure must not break partner creation */ }
  }

  const row = await DB.prepare(`SELECT * FROM kpsc_partners WHERE id=?`).bind(id).first();
  return ok({
    id: row.id,
    fullName: row.full_name,
    phone: row.phone || '',
    partnershipType: row.partnership_type,
    startDate: row.start_date || '',
    monthlyPledge: Number(row.monthly_pledge || 0),
    status: row.status || 'active',
    reminderPreference: row.reminder_preference || 'sms',
    notes: row.notes || '',
    dndFlagged: Number(row.dnd_flagged || 0) === 1,
    optedOut: Number(row.opted_out || 0) === 1,
    lastSmsSentAt: row.last_sms_sent_at || '',
    location: row.location || '',
    publicListing: Number(row.public_listing || 0) === 1,
    createdBy: row.created_by || '',
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  });
}

async function updateKpscPartner(DB, id, data) {
  const row = await DB.prepare(`SELECT * FROM kpsc_partners WHERE id=?`).bind(id).first();
  if (!row) return err('KPSC partner not found', 404);
  const fullName = data?.fullName !== undefined ? String(data.fullName || '').trim() : row.full_name;
  if (!fullName) return err('fullName is required', 400);
  await DB.prepare(`
    UPDATE kpsc_partners
    SET full_name=?, phone=?, partnership_type=?, start_date=?, monthly_pledge=?, status=?, reminder_preference=?, notes=?, location=?, public_listing=?, opted_out=?, dnd_flagged=?, updated_at=?
    WHERE id=?
  `).bind(
    fullName,
    data?.phone !== undefined ? String(data.phone || '').trim() : row.phone,
    data?.partnershipType !== undefined ? String(data.partnershipType || 'gods_kingdom_partner').trim() : row.partnership_type,
    data?.startDate !== undefined ? String(data.startDate || '').trim() : row.start_date,
    data?.monthlyPledge !== undefined ? Math.max(0, Number(data.monthlyPledge || 0)) : Number(row.monthly_pledge || 0),
    data?.status !== undefined ? normalizeKpscAccountStatus(data.status) : row.status,
    data?.reminderPreference !== undefined ? String(data.reminderPreference || 'sms').trim() : row.reminder_preference,
    data?.notes !== undefined ? String(data.notes || '').trim() : row.notes,
    data?.location !== undefined ? String(data.location || '').trim() : (row.location || ''),
    data?.publicListing !== undefined ? (data.publicListing ? 1 : 0) : Number(row.public_listing || 0),
    data?.optedOut !== undefined ? (data.optedOut ? 1 : 0) : Number(row.opted_out || 0),
    data?.dndFlagged !== undefined ? (data.dndFlagged ? 1 : 0) : Number(row.dnd_flagged || 0),
    new Date().toISOString(),
    id,
  ).run();
  return await createKpscPartnerResponse(DB, id);
}

async function createKpscPartnerResponse(DB, id) {
  const row = await DB.prepare(`SELECT * FROM kpsc_partners WHERE id=?`).bind(id).first();
  if (!row) return err('KPSC partner not found', 404);
  return ok({
    id: row.id,
    fullName: row.full_name,
    phone: row.phone || '',
    partnershipType: row.partnership_type,
    startDate: row.start_date || '',
    monthlyPledge: Number(row.monthly_pledge || 0),
    status: row.status || 'active',
    reminderPreference: row.reminder_preference || 'sms',
    notes: row.notes || '',
    dndFlagged: Number(row.dnd_flagged || 0) === 1,
    optedOut: Number(row.opted_out || 0) === 1,
    lastSmsSentAt: row.last_sms_sent_at || '',
    location: row.location || '',
    publicListing: Number(row.public_listing || 0) === 1,
    createdBy: row.created_by || '',
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  });
}

async function getKpscPartnerPayments(DB, url) {
  const year = normalizeYear(url.searchParams.get('year'));
  const month = normalizeOptionalMonth(url.searchParams.get('month'));
  const filters = ['p.year=?'];
  const binds = [year];
  if (month) {
    filters.push('p.month=?');
    binds.push(month);
  }
  const { results } = await DB.prepare(`
    SELECT p.*, kp.full_name AS partner_name, kp.partnership_type, kp.status AS partner_status
    FROM kpsc_partner_payments p
    LEFT JOIN kpsc_partners kp ON kp.id = p.partner_id
    WHERE ${filters.join(' AND ')} AND COALESCE(p.deleted_at,'') = ''
    ORDER BY p.year DESC, p.month DESC, partner_name
  `).bind(...binds).all();
  return ok((results || []).map(row => ({
    id: row.id,
    partnerId: row.partner_id,
    partnerName: row.partner_name || '',
    partnershipType: row.partnership_type || '',
    partnerStatus: row.partner_status || '',
    year: Number(row.year || 0),
    month: Number(row.month || 0),
    amount: Number(row.amount || 0),
    expectedAmount: Number(row.expected_amount || 0),
    paymentType: row.payment_type || 'monthly_pledge',
    source: row.source || 'partnership',
    paid: Number(row.paid || 0) === 1,
    paidAt: row.paid_at || '',
    reference: row.reference || '',
    recordedBy: row.recorded_by || '',
    notes: row.notes || '',
    cardRecorded: row.card_recorded === null || row.card_recorded === undefined ? null : Number(row.card_recorded) === 1,
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  })));
}

async function upsertKpscPartnerPayment(DB, data) {
  const partnerId = String(data?.partnerId || '').trim();
  const year = normalizeYear(data?.year);
  const month = normalizeMonth(data?.month);
  if (!partnerId || !month) return err('partnerId, year, and month are required', 400);
  const amount = Number(data?.amount || 0);
  if (!Number.isFinite(amount) || amount < 0) return err('amount must be zero or greater', 400);
  const paymentType = String(data?.paymentType || 'monthly_pledge').trim() || 'monthly_pledge';

  // A month can hold several installments, so identity is explicit rather than
  // inferred from the period: an `id` means "correct this installment", no `id`
  // means "record another one".
  const requestedId = String(data?.id || '').trim();
  const existing = requestedId
    ? await DB.prepare(
        `SELECT id, card_recorded, expected_amount FROM kpsc_partner_payments WHERE id=? AND COALESCE(deleted_at,'')=''`
      ).bind(requestedId).first()
    : null;
  if (requestedId && !existing) return err('Partner payment not found', 404);
  const id = existing?.id || newId('kpp');

  // What this month was expected to bring in, snapshotted so a later pledge
  // change cannot rewrite history. Fall back to the month's existing snapshot,
  // then to the partner's current pledge.
  let expectedAmount = Number(data?.expectedAmount);
  if (!Number.isFinite(expectedAmount) || expectedAmount < 0) expectedAmount = NaN;
  if (!Number.isFinite(expectedAmount)) {
    const snapshot = await DB.prepare(`
      SELECT MAX(expected_amount) AS expected FROM kpsc_partner_payments
      WHERE partner_id=? AND year=? AND month=? AND payment_type=? AND COALESCE(deleted_at,'')=''
    `).bind(partnerId, year, month, paymentType).first().catch(() => null);
    expectedAmount = Number(snapshot?.expected || 0);
    if (!(expectedAmount > 0)) {
      const pledgeRow = await DB.prepare(`SELECT monthly_pledge FROM kpsc_partners WHERE id=?`).bind(partnerId).first().catch(() => null);
      expectedAmount = Number(pledgeRow?.monthly_pledge || 0);
    }
  }

  const paid = Number(data?.paid !== false);
  const paidAt = data?.paidAt !== undefined ? String(data.paidAt || '').trim() : (paid ? new Date().toISOString() : '');
  // Preserve the existing card_recorded answer on edits that don't touch it
  // (e.g. amount/method corrections) — only overwrite when the caller explicitly sends it.
  let cardRecorded = null;
  if (data?.cardRecorded !== undefined) {
    cardRecorded = data.cardRecorded === null ? null : (data.cardRecorded ? 1 : 0);
  } else if (existing?.id) {
    cardRecorded = existing.card_recorded ?? null;
  }

  if (existing) {
    await DB.prepare(`
      UPDATE kpsc_partner_payments
      SET partner_id=?,year=?,month=?,amount=?,expected_amount=?,payment_type=?,source=?,paid=?,paid_at=?,
          reference=?,recorded_by=?,notes=?,card_recorded=?,updated_at=?
      WHERE id=?
    `).bind(
      partnerId, year, month, amount, expectedAmount, paymentType,
      String(data?.source || 'partnership').trim() || 'partnership',
      paid, paidAt,
      String(data?.reference || '').trim(),
      String(data?.recordedBy || '').trim(),
      String(data?.notes || '').trim(),
      cardRecorded,
      new Date().toISOString(),
      id,
    ).run();
  } else {
    await DB.prepare(`
      INSERT INTO kpsc_partner_payments
      (id,partner_id,year,month,amount,expected_amount,payment_type,source,paid,paid_at,reference,recorded_by,notes,card_recorded,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),?)
    `).bind(
      id,
      partnerId,
      year,
      month,
      amount,
      expectedAmount,
      paymentType,
      String(data?.source || 'partnership').trim() || 'partnership',
      paid,
      paidAt,
      String(data?.reference || '').trim(),
      String(data?.recordedBy || '').trim(),
      String(data?.notes || '').trim(),
      cardRecorded,
      new Date().toISOString(),
    ).run();
  }

  // Where the month stands once this installment is in — drives the "part
  // payment" narration on the income entry and the balance line in the SMS.
  const monthTotalRow = await DB.prepare(`
    SELECT COALESCE(SUM(amount),0) AS collected FROM kpsc_partner_payments
    WHERE partner_id=? AND year=? AND month=? AND payment_type=? AND paid=1 AND COALESCE(deleted_at,'')=''
  `).bind(partnerId, year, month, paymentType).first().catch(() => ({ collected: amount }));
  const monthStatus = monthPaymentStatus({ collected: Number(monthTotalRow?.collected || 0), expected: expectedAmount });

  // ── Thank-you SMS when payment is marked paid (fire-and-forget) ──
  // skipSms=true means the caller will send a batch SMS (e.g. multi-month recording)
  if (paid && !data?.skipSms) {
    try {
      const t = await getTermiiSettings(DB);
      if (t.apiKey && t.paymentSms) {
        const partner = await DB.prepare(`SELECT full_name, phone, COALESCE(opted_out,0) AS opted_out, COALESCE(dnd_flagged,0) AS dnd_flagged FROM kpsc_partners WHERE id=?`).bind(partnerId).first();
        if (partner?.phone && !Number(partner.opted_out) && !Number(partner.dnd_flagged)) {
          const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];
          const monthName = MONTH_NAMES[(month - 1)] || '';
          const amtText = amount > 0 ? ` of N${amount.toLocaleString('en-NG')}` : '';
          // Part payment: tell them what is still outstanding on the month, so
          // the thank-you doesn't read as though the pledge is settled.
          const balanceText = monthStatus.status === 'partial'
            ? ` Balance on ${monthName}: N${Math.round(monthStatus.balance).toLocaleString('en-NG')}.`
            : '';
          // Rotating template: pick A/B/C based on (paid payment count - 1) % 3
          const payCount = await DB.prepare(
            `SELECT COUNT(*) AS cnt FROM kpsc_partner_payments WHERE partner_id=? AND paid=1 AND COALESCE(deleted_at,'')=''`
          ).bind(partnerId).first().catch(() => ({ cnt: 0 }));
          const tidx = ((Number(payCount?.cnt || 0) - 1) % 3 + 3) % 3;
          const ptTemplates = [t.paymentTextA, t.paymentTextB, t.paymentTextC];
          const msg = (ptTemplates[tidx] || t.paymentText)
            .replace(/\{\{name\}\}/g, partner.full_name)
            .replace(/\{\{month\}\}/g, monthName)
            .replace(/\{\{amtText\}\}/g, amtText)
            .replace(/\{\{balanceText\}\}/g, balanceText)
            // Templates written before part payments existed end at {{amtText}};
            // append the balance rather than let it go unsaid.
            + ((balanceText && !/\{\{balanceText\}\}/.test(ptTemplates[tidx] || t.paymentText)) ? balanceText : '');
          const sid = t.partnerSenderId || t.senderId;
          const ptResult = await sendTermiiSms(t.apiKey, sid, partner.phone, msg, t.channel);
          if (ptResult.ok) {
            const ptNow = new Date();
            await DB.prepare(
              `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
            ).bind(newId('krm'), partnerId, 'sms', msg, 'sent', 'pending', ptResult.messageId || '', 'payment', year, month, 'auto', ptNow.toISOString()).run().catch(() => {});
          }
        }
      }

      // Feature 5: Milestone SMS — check 6 and 12 consecutive months paid
      if (t.apiKey && t.milestoneSms) {
        const partner = await DB.prepare(`SELECT full_name, phone, COALESCE(opted_out,0) AS opted_out, COALESCE(dnd_flagged,0) AS dnd_flagged FROM kpsc_partners WHERE id=?`).bind(partnerId).first();
        if (partner?.phone && !Number(partner.opted_out) && !Number(partner.dnd_flagged)) {
          // Count how many consecutive months paid ending at current month.
          // Only fully-settled months count — a part payment does not extend a streak.
          const { results: allPaid } = await DB.prepare(`
            SELECT year, month FROM (${FULLY_PAID_MONTHS_SQL}) fp
            WHERE fp.partner_id=?
            ORDER BY year DESC, month DESC
          `).bind(partnerId).all();
          const paidSet = new Set((allPaid || []).map(r => `${r.year}-${r.month}`));
          let consecutive = 0;
          let cy = year; let cm = month;
          while (paidSet.has(`${cy}-${cm}`)) {
            consecutive++;
            cm--; if (cm < 1) { cm = 12; cy--; }
            if (consecutive > 13) break;
          }
          let milestoneMsg = '';
          if (consecutive === 6) {
            milestoneMsg = t.milestone6Text.replace(/\{\{name\}\}/g, partner.full_name);
          } else if (consecutive === 12) {
            milestoneMsg = t.milestone12Text.replace(/\{\{name\}\}/g, partner.full_name);
          }
          if (milestoneMsg) {
            const sid = t.partnerSenderId || t.senderId;
            const msResult = await sendTermiiSms(t.apiKey, sid, partner.phone, milestoneMsg, t.channel);
            if (msResult.ok) {
              const msNow = new Date();
              await DB.prepare(
                `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
              ).bind(newId('krm'), partnerId, 'sms', milestoneMsg, 'sent', 'pending', msResult.messageId || '', 'milestone', year, month, 'auto', msNow.toISOString()).run().catch(() => {});
            }
          }
        }
      }
    } catch { /* swallow — SMS failure must not break payment recording */ }
  }

  // ── Sync to finance entries (create or update linked income record) ──
  if (paid) {
    try {
      const MONTH_NAMES_FIN = ['January','February','March','April','May','June','July','August','September','October','November','December'];
      const monthLabel = MONTH_NAMES_FIN[(month - 1)] || '';
      const partnerRow = await DB.prepare(`SELECT full_name FROM kpsc_partners WHERE id=?`).bind(partnerId).first();
      const partnerName = partnerRow?.full_name || '';
      // Each installment keeps its own income line (its own date, collector and
      // cash lot) — flag the ones that don't settle the month on their own so the
      // ledger reads honestly.
      const isPartPayment = expectedAmount > 0 && amount > 0 && amount < expectedAmount - PLEDGE_EPSILON;
      const narration = `${monthLabel} ${year} partnership pledge${isPartPayment ? ' (part payment)' : ''}${partnerName ? ' — ' + partnerName : ''}`;
      const paymentMethod = String(data?.reference || '').trim() === 'transfer' ? 'bank_transfer' : (String(data?.reference || '').trim() || 'cash');
      await ensureKpscConfirmColumns(DB);
      const existingFin = await DB.prepare(
        `SELECT id, amount, payment_method FROM kpsc_finance_entries WHERE partner_payment_id=? AND COALESCE(deleted_at,'')=''`
      ).bind(id).first();
      if (existingFin) {
        // A corrected amount or method voids any sign-off on the old figures; re-sending
        // the same values (e.g. ticking "recorded in physical card") must not. The
        // original recorder is kept.
        const moneyChanged = Math.abs(Number(existingFin.amount || 0) - amount) > 0.005
          || (existingFin.payment_method || '') !== paymentMethod;
        const signoffReset = moneyChanged ? `, confirmed_by='', confirmed_at='', deposited_by='', deposited_at=''` : '';
        await DB.prepare(`
          UPDATE kpsc_finance_entries SET amount=?, payment_method=?, narration=?${signoffReset} WHERE id=?
        `).bind(amount, paymentMethod, narration, existingFin.id).run();
      } else {
        const finId = newId('kfe');
        const dateStr = paidAt ? paidAt.slice(0, 10) : new Date().toISOString().slice(0, 10);
        const cashHolder = paymentMethod === 'cash' ? String(data?.recordedBy || '').trim() : '';
        await DB.prepare(`
          INSERT INTO kpsc_finance_entries
          (id,date,entry_type,category,sub_category,amount,payment_method,reference,narration,partner_id,recorded_by,approved_by,approval_status,attachment_name,partner_payment_id,cash_holder)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `).bind(
          finId, dateStr, 'income', 'partnership_pledge', paymentType === 'monthly_pledge' ? 'monthly_pledge' : paymentType,
          amount, paymentMethod, '', narration, partnerId,
          String(data?.recordedBy || '').trim(), '', 'recorded', '', id, cashHolder
        ).run();
      }
    } catch (e) {
      // Must not break payment recording — but log it, since a silent failure here
      // leaves the Finance ledger disagreeing with the Partners page.
      console.error(`[kpsc] finance sync failed for partner payment ${id}:`, e?.message);
    }
  }

  const row = await DB.prepare(`SELECT * FROM kpsc_partner_payments WHERE id=?`).bind(id).first();
  return ok({
    id: row.id,
    partnerId: row.partner_id,
    year: Number(row.year || 0),
    month: Number(row.month || 0),
    amount: Number(row.amount || 0),
    expectedAmount: Number(row.expected_amount || 0),
    monthStatus: monthStatus.status,
    monthBalance: monthStatus.balance,
    paymentType: row.payment_type || 'monthly_pledge',
    source: row.source || 'partnership',
    paid: Number(row.paid || 0) === 1,
    paidAt: row.paid_at || '',
    reference: row.reference || '',
    recordedBy: row.recorded_by || '',
    notes: row.notes || '',
    cardRecorded: row.card_recorded === null || row.card_recorded === undefined ? null : Number(row.card_recorded) === 1,
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  });
}

async function deleteKpscPartnerPayment(DB, id, auth) {
  const existing = await DB.prepare(`SELECT id FROM kpsc_partner_payments WHERE id=?`).bind(id).first();
  if (!existing) return err('Partner payment not found', 404);
  const now = new Date().toISOString();
  await DB.prepare(
    `UPDATE kpsc_partner_payments SET deleted_at=?, deleted_by=? WHERE id=?`
  ).bind(now, auth.name, id).run();
  // Cascade soft-delete to the linked finance entry if present
  await DB.prepare(
    `UPDATE kpsc_finance_entries SET deleted_at=?, deleted_by=? WHERE partner_payment_id=? AND COALESCE(deleted_at,'')=''`
  ).bind(now, auth.name, id).run();
  return ok({ deleted: id });
}

// Payments that were recorded as paid but explicitly marked "not yet in the
// physical card" (card_recorded=0). Legacy rows with card_recorded=NULL are
// excluded — we only flag what was explicitly answered "No".
async function getKpscPendingCardPayments(DB) {
  const { results } = await DB.prepare(`
    SELECT p.id, p.partner_id, p.year, p.month, kp.full_name AS partner_name
    FROM kpsc_partner_payments p
    LEFT JOIN kpsc_partners kp ON kp.id = p.partner_id
    WHERE p.paid = 1 AND p.card_recorded = 0 AND COALESCE(p.deleted_at,'') = ''
    ORDER BY kp.full_name, p.year DESC, p.month DESC
  `).all();
  const byPartner = new Map();
  for (const row of results || []) {
    const pid = row.partner_id;
    if (!byPartner.has(pid)) {
      byPartner.set(pid, { partnerId: pid, partnerName: row.partner_name || 'Unknown', count: 0, months: [] });
    }
    const entry = byPartner.get(pid);
    entry.count++;
    entry.months.push({ paymentId: row.id, month: Number(row.month), year: Number(row.year) });
  }
  return ok([...byPartner.values()]);
}

async function sendPartnerBatchPaymentSms(DB, data) {
  const partnerId = String(data?.partnerId || '').trim();
  const months    = Array.isArray(data?.months) ? data.months.map(Number).filter(m => m >= 1 && m <= 12) : [];
  const year      = Number(data?.year || new Date().getUTCFullYear());
  const amount    = Number(data?.amount || 0);
  if (!partnerId || !months.length) return err('partnerId and months are required', 400);

  try {
    const t = await getTermiiSettings(DB);
    if (!t.apiKey || !t.paymentSms) return ok({ sent: false, reason: 'SMS disabled or no API key' });

    const partner = await DB.prepare(
      `SELECT full_name, phone, COALESCE(opted_out,0) AS opted_out, COALESCE(dnd_flagged,0) AS dnd_flagged FROM kpsc_partners WHERE id=?`
    ).bind(partnerId).first();
    if (!partner?.phone || Number(partner.opted_out) || Number(partner.dnd_flagged)) {
      return ok({ sent: false, reason: 'Partner opted out, DND flagged, or no phone' });
    }

    const MONTH_SHORT = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const sortedMonths = [...months].sort((a, b) => a - b);
    const n = sortedMonths.length;

    // Months can now be recorded at different amounts (a lump sum allocated
    // oldest-first), so the caller sends the true total. `amount` stays supported
    // for older callers that recorded one flat amount per month.
    const total = Number.isFinite(Number(data?.total)) && Number(data?.total) > 0
      ? Number(data.total)
      : amount * n;

    let monthLabel, amtText;
    if (n === 1) {
      monthLabel = `${MONTH_SHORT[sortedMonths[0] - 1]} ${year}`;
      amtText = total > 0 ? ` of N${total.toLocaleString('en-NG')}` : '';
    } else {
      const first = MONTH_SHORT[sortedMonths[0] - 1];
      const last  = MONTH_SHORT[sortedMonths[n - 1] - 1];
      monthLabel = `${first} - ${last} ${year} (${n} months)`;
      amtText = total > 0 ? ` totalling N${total.toLocaleString('en-NG')}` : '';
    }

    // Any of those months still short after this batch? Read it back from the DB
    // rather than trusting the caller's arithmetic.
    let balanceText = '';
    try {
      const placeholders = sortedMonths.map(() => '?').join(',');
      const { results: shortRows } = await DB.prepare(`
        SELECT p.month,
               COALESCE(SUM(p.amount),0) AS collected,
               COALESCE(NULLIF(MAX(p.expected_amount),0), (SELECT monthly_pledge FROM kpsc_partners WHERE id=p.partner_id), 0) AS expected
        FROM kpsc_partner_payments p
        WHERE p.partner_id=? AND p.year=? AND p.month IN (${placeholders})
          AND p.payment_type='monthly_pledge' AND p.paid=1 AND COALESCE(p.deleted_at,'')=''
        GROUP BY p.month
      `).bind(partnerId, year, ...sortedMonths).all();
      const outstanding = (shortRows || []).reduce(
        (sum, r) => sum + monthPaymentStatus({ collected: Number(r.collected || 0), expected: Number(r.expected || 0) }).balance,
        0
      );
      if (outstanding > 0) {
        balanceText = ` Balance outstanding: N${Math.round(outstanding).toLocaleString('en-NG')}.`;
      }
    } catch { /* a missing balance line must not stop the thank-you going out */ }

    // Rotating template: pick A/B/C based on (paid payment count - 1) % 3
    const bpPayCount = await DB.prepare(
      `SELECT COUNT(*) AS cnt FROM kpsc_partner_payments WHERE partner_id=? AND paid=1 AND COALESCE(deleted_at,'')=''`
    ).bind(partnerId).first().catch(() => ({ cnt: 0 }));
    const bpTidx = ((Number(bpPayCount?.cnt || 0) - 1) % 3 + 3) % 3;
    const bpTemplates = [t.paymentTextA, t.paymentTextB, t.paymentTextC];
    const bpTemplate = bpTemplates[bpTidx] || t.paymentText;
    const msg = bpTemplate
      .replace(/\{\{name\}\}/g, partner.full_name)
      .replace(/\{\{month\}\}/g, monthLabel)
      .replace(/\{\{amtText\}\}/g, amtText)
      .replace(/\{\{balanceText\}\}/g, balanceText)
      + ((balanceText && !/\{\{balanceText\}\}/.test(bpTemplate)) ? balanceText : '');

    const sid = t.partnerSenderId || t.senderId;
    const bpResult = await sendTermiiSms(t.apiKey, sid, partner.phone, msg, t.channel);
    if (bpResult.ok) {
      const bpNow = new Date();
      await DB.prepare(
        `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(newId('krm'), partnerId, 'sms', msg, 'sent', 'pending', bpResult.messageId || '', 'payment', year, sortedMonths[sortedMonths.length - 1], 'auto', bpNow.toISOString()).run().catch(() => {});
    }
    return ok({ sent: bpResult.ok });
  } catch (e) {
    return ok({ sent: false, reason: String(e?.message || e) });
  }
}

async function deleteKpscPartner(DB, id, auth) {
  const existing = await DB.prepare(`SELECT id FROM kpsc_partners WHERE id=?`).bind(id).first();
  if (!existing) return err('Partner not found', 404);
  const now = new Date().toISOString();
  // Cascade soft-delete to the partner's payments. Reminders are transient queued items —
  // hard-delete them as they are no longer actionable for a deleted partner.
  await DB.prepare(
    `UPDATE kpsc_partner_payments SET deleted_at=?, deleted_by=? WHERE partner_id=? AND COALESCE(deleted_at,'')=''`
  ).bind(now, auth.name, id).run();
  await DB.prepare(`DELETE FROM kpsc_reminders WHERE partner_id=?`).bind(id).run();
  await DB.prepare(
    `UPDATE kpsc_partners SET deleted_at=?, deleted_by=? WHERE id=?`
  ).bind(now, auth.name, id).run();
  return ok({ deleted: id });
}

async function deleteKpscFinanceEntry(DB, id, auth) {
  const existing = await DB.prepare(
    `SELECT id,date,entry_type,category,amount FROM kpsc_finance_entries WHERE id=?`
  ).bind(id).first();
  if (!existing) return err('Finance entry not found', 404);
  const now = new Date().toISOString();
  await DB.prepare(
    `UPDATE kpsc_finance_entries SET deleted_at=?, deleted_by=? WHERE id=?`
  ).bind(now, auth.name, id).run();
  await DB.prepare(
    `INSERT INTO notifications (id,title,body,type,ts) VALUES (?,?,?,?,?)`
  ).bind(
    newId('N'),
    'KPSC finance entry deleted',
    `"${String(existing.category || existing.entry_type || 'finance entry').replace(/"/g, '\\"')}" on ${existing.date || 'unknown date'} for ₦${Number(existing.amount || 0).toLocaleString('en-NG')} was deleted by ${auth.name} (${auth.role}).`,
    'warn',
    now,
  ).run();
  return ok({ deleted: id });
}

// Only /api/init runs the full migration list, and only a fresh sign-in calls that
// route — a browser/PWA session restored from localStorage never did (see
// saveCustomCollections above for the same gotcha on the older income table). A
// parish already signed in when this feature deployed would otherwise hit "no such
// column" on confirmed_by/deposited_by forever. Self-heal here instead, once per
// warm isolate.
let _kpscConfirmColumnsEnsured = false;
async function ensureKpscConfirmColumns(DB) {
  if (_kpscConfirmColumnsEnsured) return;
  const stmts = [
    `ALTER TABLE kpsc_finance_entries ADD COLUMN confirmed_by TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_finance_entries ADD COLUMN confirmed_at TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_finance_entries ADD COLUMN deposited_by TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_finance_entries ADD COLUMN deposited_at TEXT DEFAULT ''`,
  ];
  for (const sql of stmts) {
    try { await DB.prepare(sql).run(); } catch { /* column already exists */ }
  }
  try { await settleKpscIncomeReviewHistory(DB); } catch { /* retried by /api/init */ }
  _kpscConfirmColumnsEnsured = true;
}

// Sign-offs stamped by the system rather than by the Acting Chairman / Treasurer.
// The UI hides them — they only mark history as settled.
const KPSC_SYSTEM_SIGNOFF = 'System (auto)';
// Income dated before this counts as settled history; anything on or after it goes
// through Acting Chairman / Treasurer confirmation.
const KPSC_REVIEW_START_DATE = '2026-09-01';
// Income paid straight into the bank. The Acting Chairman / Treasurer confirm it
// against the bank alerts. Cash is never "confirmed" — instead they confirm its
// deposit once someone has paid it in (deposited_by).
const KPSC_BANK_CONFIRM_METHODS_SQL = `('bank_transfer','pos','cheque')`;

// One-time settling of rows that predate the income-review feature. Replaces an
// earlier backfill that stamped EVERY row as confirmed and deposited — including
// September income nobody had reviewed, and cash still physically with its holder
// (never banked through the old Transfer to Bank flow, so handover_id is empty).
// Written so it's correct both on a database where that earlier backfill already
// ran and on one where it never did, and it only ever touches system stamps —
// never a confirmation or deposit made by a person.
async function settleKpscIncomeReviewHistory(DB) {
  const done = await DB.prepare(`SELECT value FROM settings WHERE key='kpsc_income_review_history_v2'`).first();
  if (done) return;
  await DB.prepare(`
    UPDATE kpsc_finance_entries SET confirmed_by=?, confirmed_at=datetime('now')
    WHERE entry_type='income' AND COALESCE(confirmed_by,'')='' AND date < ?
  `).bind(KPSC_SYSTEM_SIGNOFF, KPSC_REVIEW_START_DATE).run();
  await DB.prepare(`
    UPDATE kpsc_finance_entries SET confirmed_by='', confirmed_at=''
    WHERE confirmed_by=? AND date >= ?
  `).bind(KPSC_SYSTEM_SIGNOFF, KPSC_REVIEW_START_DATE).run();
  await DB.prepare(`
    UPDATE kpsc_finance_entries SET deposited_by='', deposited_at=''
    WHERE deposited_by=? AND COALESCE(handover_id,'')=''
  `).bind(KPSC_SYSTEM_SIGNOFF).run();
  await DB.prepare(`
    UPDATE kpsc_finance_entries SET deposited_by=?, deposited_at=datetime('now')
    WHERE COALESCE(deposited_by,'')='' AND COALESCE(handover_id,'')<>''
  `).bind(KPSC_SYSTEM_SIGNOFF).run();
  await DB.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('kpsc_income_review_history_v2', '1')`).run();
}

// ── Sign-off correction (explicit, privileged, fail-closed) ──
// Occasionally a recorded sign-off (a bank confirmation or a cash deposit)
// turns out to be wrong and must be reversed without altering the entry
// itself. There is deliberately no per-entry undo in the UI and no automatic
// pass on sign-in: a correction runs ONLY when an Acting Chairman / Treasurer
// posts an exact specification here. The spec travels in the request body and
// is never stored; the audit_log row is the only lasting record.
// Narrow by construction: it can only (a) clear the deposit stamp on cash
// income rows that still carry the named stamp, and (b) flag one cash expense
// as paid from the cash pool. It cannot edit amounts, dates, narrations,
// methods, or any bank entry, and it writes nothing when any expected row has
// drifted.
async function applyKpscSignoffCorrection(DB, spec, byUser) {
  const lotIds    = Array.isArray(spec?.lotIds) ? [...new Set(spec.lotIds.map(s => String(s)))].slice(0, 200) : [];
  const stampBy   = String(spec?.stampBy || '');
  const stampAt   = String(spec?.stampAt || '');
  const expenseId = String(spec?.expenseId || '');
  if (!lotIds.length || !stampBy || !stampAt || !expenseId) {
    return { applied: 0, error: 'Spec must name lotIds, stampBy, stampAt and expenseId.' };
  }
  const ph = lotIds.map(() => '?').join(',');
  const lots = await DB.prepare(
    `SELECT COUNT(*) AS n FROM kpsc_finance_entries WHERE id IN (${ph}) AND entry_type='income' AND payment_method='cash'
       AND deposited_by=? AND deposited_at=? AND COALESCE(deleted_at,'')=''`
  ).bind(...lotIds, stampBy, stampAt).first('n');
  const expense = await DB.prepare(
    `SELECT COUNT(*) AS n FROM kpsc_finance_entries WHERE id=? AND entry_type='expense' AND payment_method='cash'
       AND cash_box_expense=0 AND COALESCE(deposited_by,'')='' AND COALESCE(deleted_at,'')=''`
  ).bind(expenseId).first('n');
  let alertNote = '';
  if (spec?.linkedAlert && typeof spec.linkedAlert === 'object') {
    const a = spec.linkedAlert;
    const alert = await DB.prepare(
      `SELECT COALESCE(auto_status,'') AS st FROM kpsc_bank_alerts
         WHERE direction='credit' AND ABS(amount-?)<0.005 AND alert_at >= ? AND alert_at < ?
         ORDER BY alert_at LIMIT 1`
    ).bind(Number(a.amount), String(a.from), String(a.to)).first();
    if (!alert) return { applied: 0, aborted: 'linked-alert' }; // linked evidence drifted: fail closed
    alertNote = ` The linked bank credit was left untouched (stored status '${alert.st}'); what it was for remains unconfirmed.`;
  }
  if (Number(lots) !== lotIds.length || Number(expense) !== 1) {
    return { applied: 0, aborted: 'expected-rows' }; // fail closed: drift or already applied
  }
  const detail = `Sign-off correction: un-confirmed the deposit of ${lotIds.length} cash entr${lotIds.length === 1 ? 'y' : 'ies'} (${lotIds.join(',')}) stamped '${stampBy}' at '${stampAt}'; flagged expense ${expenseId} as paid from that cash, so the holder's in-hand shows the net remainder.${alertNote}`;
  const auditId = newId('aud');
  await DB.batch([
    DB.prepare(`UPDATE kpsc_finance_entries SET deposited_by='', deposited_at=''
      WHERE id IN (${ph}) AND deposited_by=? AND deposited_at=?`)
      .bind(...lotIds, stampBy, stampAt),
    DB.prepare(`UPDATE kpsc_finance_entries SET cash_box_expense=1 WHERE id=? AND cash_box_expense=0`)
      .bind(expenseId),
    DB.prepare(`INSERT OR IGNORE INTO audit_log (id, type, detail, by_user) VALUES (?, ?, ?, ?)`)
      .bind(auditId, 'kpsc_signoff_correction', detail, byUser),
  ]);
  return { applied: lotIds.length + 1, auditId };
}

async function getKpscIncomeReview(DB) {
  await ensureKpscConfirmColumns(DB);
  const todayStr = new Date().toISOString().slice(0, 10);

  // Bank transfer / POS / cheque income that neither the Acting Chairman nor the
  // Treasurer has yet confirmed arrived in the bank.
  const { results: pending } = await DB.prepare(`
    SELECT f.id, f.date, f.amount, f.category, f.sub_category, f.narration, f.reference,
           f.payment_method, f.partner_id, f.recorded_by, p.full_name AS partner_name
    FROM kpsc_finance_entries f
    LEFT JOIN kpsc_partners p ON p.id = f.partner_id
    WHERE f.entry_type = 'income'
      AND f.payment_method IN ${KPSC_BANK_CONFIRM_METHODS_SQL}
      AND COALESCE(f.confirmed_by, '') = ''
      AND COALESCE(f.deleted_at, '') = ''
    ORDER BY f.date DESC, f.created_at DESC
  `).all();

  const pendingConfirmation = (pending || []).map(r => ({
    id: r.id, date: r.date, amount: Number(r.amount || 0), category: r.category || '',
    subCategory: r.sub_category || '', narration: r.narration || '', reference: r.reference || '',
    paymentMethod: r.payment_method || '', partnerId: r.partner_id || '', partnerName: r.partner_name || '',
    recordedBy: r.recorded_by || 'Unknown', isToday: r.date === todayStr,
  }));
  const awaitingConfirmationTotal = pendingConfirmation.reduce((s, e) => s + e.amount, 0);

  // Cash not yet marked as deposited — every cash income entry, not just partner
  // pledge payments (that used to be a bug: category='partnership_pledge' silently
  // excluded any other cash income category from ever appearing here).
  const { results: lots } = await DB.prepare(`
    SELECT f.id, f.date, f.amount, f.partner_id, f.recorded_by,
           f.category, f.sub_category, f.narration,
           COALESCE(f.cash_holder,'') AS cash_holder,
           p.full_name AS partner_name
    FROM kpsc_finance_entries f
    LEFT JOIN kpsc_partners p ON p.id = f.partner_id
    WHERE f.payment_method = 'cash'
      AND f.entry_type = 'income'
      AND COALESCE(f.deposited_by, '') = ''
      AND COALESCE(f.handover_id, '') = ''
      AND COALESCE(f.deleted_at, '') = ''
    ORDER BY f.date DESC, f.created_at DESC
  `).all();

  // Cash-box expenses paid out of that same undeposited pool.
  const { results: boxExpenses } = await DB.prepare(`
    SELECT f.id, f.date, f.amount, f.narration, f.category, f.recorded_by,
           COALESCE(f.cash_holder,'') AS cash_holder
    FROM kpsc_finance_entries f
    WHERE f.cash_box_expense = 1
      AND f.entry_type = 'expense'
      AND COALESCE(f.deposited_by, '') = ''
      AND COALESCE(f.handover_id, '') = ''
      AND COALESCE(f.deleted_at, '') = ''
    ORDER BY f.date DESC, f.created_at DESC
  `).all();

  const allLots = lots || [];
  const allExpenses = boxExpenses || [];

  // Build per-holder map
  const holderMap = {};
  const getHolder = name => {
    if (!holderMap[name]) holderMap[name] = { name, collected: 0, spent: 0, inHand: 0, lots: [], expenses: [] };
    return holderMap[name];
  };
  for (const lot of allLots) {
    const h = getHolder(lot.cash_holder || lot.recorded_by || 'Unknown');
    h.collected += Number(lot.amount || 0);
    // Label priority: linked partner name > the entry's own narration > a humanized
    // version of its category key.
    let lotName;
    if (lot.partner_id) {
      lotName = lot.partner_name || 'Unknown';
    } else if (lot.narration) {
      lotName = lot.narration;
    } else {
      lotName = String(lot.category || 'Cash income').replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
    }
    h.lots.push({ id: lot.id, date: lot.date, amount: Number(lot.amount || 0), partnerId: lot.partner_id, partnerName: lotName, isToday: lot.date === todayStr });
  }
  for (const exp of allExpenses) {
    const h = getHolder(exp.cash_holder || exp.recorded_by || 'Unknown');
    h.spent += Number(exp.amount || 0);
    h.expenses.push({ id: exp.id, date: exp.date, amount: Number(exp.amount || 0), narration: exp.narration || '', category: exp.category || '' });
  }

  // A holder can show 0 or less in hand if their expenses currently outrun their
  // still-undeposited income (e.g. most of what they collected was already deposited
  // earlier, but a cash-box expense against the same pool was recorded after) — floor
  // at 0 rather than show a confusing negative "cash in hand".
  const holders = Object.values(holderMap)
    .map(h => ({ ...h, inHand: Math.max(0, h.collected - h.spent) }))
    .filter(h => h.inHand > 0 || h.lots.length > 0)
    .sort((a, b) => b.inHand - a.inHand);
  const cashInHandTotal = holders.reduce((s, h) => s + h.inHand, 0);

  return ok({
    awaitingConfirmationTotal, pendingConfirmation,
    cashInHandTotal, holders,
  });
}

async function confirmKpscFinanceEntries(DB, data, auth) {
  await ensureKpscConfirmColumns(DB);
  const ids = Array.isArray(data?.ids) ? [...new Set(data.ids.filter(id => typeof id === 'string' && id.trim()))] : [];
  if (!ids.length) return err('No entries selected', 400);
  const ph = ids.map(() => '?').join(',');
  const { results: rows } = await DB.prepare(
    `SELECT id FROM kpsc_finance_entries WHERE id IN (${ph}) AND entry_type='income' AND payment_method IN ${KPSC_BANK_CONFIRM_METHODS_SQL} AND COALESCE(confirmed_by,'')='' AND COALESCE(deleted_at,'')=''`
  ).bind(...ids).all();
  const validIds = (rows || []).map(r => r.id);
  if (!validIds.length) return err('None of the selected entries are still awaiting confirmation', 400);
  for (let i = 0; i < validIds.length; i += 50) {
    const chunk = validIds.slice(i, i + 50);
    const p = chunk.map(() => '?').join(',');
    await DB.prepare(`UPDATE kpsc_finance_entries SET confirmed_by=?, confirmed_at=datetime('now') WHERE id IN (${p})`)
      .bind(auth.name, ...chunk).run();
  }
  return ok({ confirmed: validIds.length, confirmedBy: auth.name });
}

async function depositKpscCashForHolder(DB, data, auth) {
  await ensureKpscConfirmColumns(DB);
  // holder omitted/empty sweeps every holder's undeposited cash at once ("Deposit All").
  const holder = String(data?.holder || '').trim();
  const holderClause = holder ? `AND (COALESCE(cash_holder,'')=? OR (COALESCE(cash_holder,'')='' AND recorded_by=?))` : '';
  const holderBinds = holder ? [holder, holder] : [];

  const incomeRes = await DB.prepare(`
    UPDATE kpsc_finance_entries SET deposited_by=?, deposited_at=datetime('now')
    WHERE payment_method='cash' AND entry_type='income' AND COALESCE(deposited_by,'')='' AND COALESCE(deleted_at,'')=''
    ${holderClause}
  `).bind(auth.name, ...holderBinds).run();

  const expenseRes = await DB.prepare(`
    UPDATE kpsc_finance_entries SET deposited_by=?, deposited_at=datetime('now')
    WHERE cash_box_expense=1 AND entry_type='expense' AND COALESCE(deposited_by,'')='' AND COALESCE(deleted_at,'')=''
    ${holderClause}
  `).bind(auth.name, ...holderBinds).run();

  const changes = (incomeRes?.meta?.changes ?? incomeRes?.changes ?? 0) + (expenseRes?.meta?.changes ?? expenseRes?.changes ?? 0);
  if (!changes) return err(holder ? `No pending cash found for ${holder}` : 'No pending cash to deposit', 400);
  return ok({ depositedBy: auth.name, holder: holder || 'all holders' });
}

async function reassignCashHolder(DB, data, auth) {
  const paymentId = String(data?.paymentId || '').trim();
  const newHolder = String(data?.holder || '').trim();
  if (!paymentId || !newHolder) return err('paymentId and holder are required', 400);
  const existing = await DB.prepare(
    `SELECT id FROM kpsc_finance_entries WHERE id=? AND payment_method='cash' AND COALESCE(deposited_by,'')='' AND COALESCE(handover_id,'')='' AND COALESCE(deleted_at,'')=''`
  ).bind(paymentId).first();
  if (!existing) return err('Payment not found or already deposited', 404);
  await DB.prepare(`UPDATE kpsc_finance_entries SET cash_holder=? WHERE id=?`).bind(newHolder, paymentId).run();
  return ok({ id: paymentId, holder: newHolder });
}

// ── "Where the money is" ─────────────────────────────────────────────
// Tables are created by /api/init too; this covers a session signed in before deploy.
let _kpscPositionTablesEnsured = false;
async function ensureKpscPositionTables(DB) {
  if (_kpscPositionTablesEnsured) return;
  for (const sql of KPSC_POSITION_DDL) await DB.prepare(sql).run();
  _kpscPositionTablesEnsured = true;
}

// Lagos wall-clock time (UTC+1), the same clock FirstBank alerts are stamped in.
const lagosNowIso = () => new Date(Date.now() + 3600e3).toISOString().slice(0, 19);

async function listKpscHoldings(DB) {
  await ensureKpscPositionTables(DB);
  const { results } = await DB.prepare(
    `SELECT id, kind, label, amount, note, created_by, created_at, updated_by, updated_at
     FROM kpsc_holdings WHERE COALESCE(deleted_at,'')='' ORDER BY kind, created_at`
  ).all();
  return ok((results || []).map(r => ({
    id: r.id, kind: r.kind, label: r.label || '', amount: Number(r.amount || 0), note: r.note || '',
    createdBy: r.created_by || '', createdAt: r.created_at || '', updatedBy: r.updated_by || '', updatedAt: r.updated_at || '',
  })));
}

async function saveKpscHolding(DB, data, auth) {
  await ensureKpscPositionTables(DB);
  const kind = String(data?.kind || '').trim();
  const label = String(data?.label || '').trim().slice(0, 200);
  const note = String(data?.note || '').trim().slice(0, 500);
  const amount = Number(data?.amount);
  if (kind !== 'investment' && kind !== 'debt') return err("kind must be 'investment' or 'debt'", 400);
  if (data?.amount === '' || data?.amount == null || !Number.isFinite(amount) || amount < 0) return err('amount must be 0 or more', 400);
  const id = String(data?.id || '').trim();
  if (id) {
    const res = await DB.prepare(
      `UPDATE kpsc_holdings SET kind=?, label=?, amount=?, note=?, updated_by=?, updated_at=datetime('now')
       WHERE id=? AND COALESCE(deleted_at,'')=''`
    ).bind(kind, label, amount, note, auth.name, id).run();
    if (!(res?.meta?.changes ?? res?.changes)) return err('Holding not found', 404);
    return ok({ id, kind, label, amount, note });
  }
  const newHoldingId = newId('khd');
  await DB.prepare(
    `INSERT INTO kpsc_holdings (id,kind,label,amount,note,created_by) VALUES (?,?,?,?,?,?)`
  ).bind(newHoldingId, kind, label, amount, note, auth.name).run();
  return ok({ id: newHoldingId, kind, label, amount, note });
}

async function deleteKpscHolding(DB, data, auth) {
  await ensureKpscPositionTables(DB);
  const id = String(data?.id || '').trim();
  if (!id) return err('id is required', 400);
  const res = await DB.prepare(
    `UPDATE kpsc_holdings SET deleted_at=datetime('now'), updated_by=? WHERE id=? AND COALESCE(deleted_at,'')=''`
  ).bind(auth.name, id).run();
  if (!(res?.meta?.changes ?? res?.changes)) return err('Holding not found', 404);
  return ok({ id, deleted: true });
}

async function getKpscBankPosition(DB) {
  await ensureKpscPositionTables(DB);
  const [alertRow, manualRow, recent] = await Promise.all([
    DB.prepare(`SELECT alert_at, balance_after FROM kpsc_bank_alerts WHERE balance_after IS NOT NULL ORDER BY alert_at DESC, created_at DESC LIMIT 1`).first(),
    DB.prepare(`SELECT balance, as_of FROM kpsc_bank_balance_manual ORDER BY as_of DESC, created_at DESC LIMIT 1`).first(),
    DB.prepare(`SELECT id, alert_at, direction, amount, narration, balance_after FROM kpsc_bank_alerts ORDER BY alert_at DESC, created_at DESC LIMIT 30`).all(),
  ]);
  let bankBalance = null, bankBalanceAt = null, source = null;
  if (alertRow) { bankBalance = Number(alertRow.balance_after); bankBalanceAt = alertRow.alert_at; source = 'alert'; }
  if (manualRow && (!alertRow || String(manualRow.as_of) > String(alertRow.alert_at))) {
    bankBalance = Number(manualRow.balance); bankBalanceAt = manualRow.as_of; source = 'manual';
  }
  return ok({
    bankBalance, bankBalanceAt, source,
    recentAlerts: (recent?.results || []).map(r => ({
      id: r.id, alertAt: r.alert_at, direction: r.direction, amount: Number(r.amount || 0),
      narration: r.narration || '', balanceAfter: r.balance_after == null ? null : Number(r.balance_after),
    })),
  });
}

async function saveKpscManualBankBalance(DB, data, auth) {
  await ensureKpscPositionTables(DB);
  const balance = Number(data?.balance);
  if (data?.balance === '' || data?.balance == null || !Number.isFinite(balance)) return err('balance must be a number', 400);
  let asOf = String(data?.as_of || '').trim();
  const now = lagosNowIso();
  if (!asOf) asOf = now;
  else if (/^\d{4}-\d{2}-\d{2}$/.test(asOf)) asOf = asOf === now.slice(0, 10) ? now : `${asOf}T23:59:59`;
  else if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(asOf)) return err('as_of must be a date (YYYY-MM-DD)', 400);
  const id = newId('kbm');
  await DB.prepare(`INSERT INTO kpsc_bank_balance_manual (id,balance,as_of,entered_by) VALUES (?,?,?,?)`)
    .bind(id, balance, asOf.slice(0, 19), auth.name).run();
  return ok({ id, balance, asOf: asOf.slice(0, 19) });
}

// Read-only preview: proposes matches, never confirms or changes anything.
async function getKpscAlertMatches(DB) {
  await ensureKpscPositionTables(DB);
  const { results } = await DB.prepare(
    `SELECT id, alert_at, direction, amount, narration FROM kpsc_bank_alerts WHERE alert_at >= ? ORDER BY alert_at DESC`
  ).bind(new Date(Date.now() - 60 * 86400e3).toISOString().slice(0, 10)).all();
  const alerts = (results || []).map(r => ({ id: r.id, alertAt: r.alert_at, direction: r.direction, amount: Number(r.amount || 0), narration: r.narration || '' }));
  const review = await (await getKpscIncomeReview(DB)).json();
  const proposals = matchKpscAlerts(alerts, review.pendingConfirmation || [], kpscCashForMatching(review));
  return ok({ alerts, proposals });
}

function kpscCashForMatching(review) {
  const holders = review.holders || [];
  return {
    holders: holders.map(h => ({ name: h.name, inHand: h.inHand })),
    lots: holders.flatMap(h => (h.lots || []).map(l => ({ id: l.id, date: l.date, amount: l.amount, holder: h.name }))),
    expenses: holders.flatMap(h => (h.expenses || []).map(x => ({ id: x.id, date: x.date, amount: x.amount, holder: h.name }))),
  };
}

// ── Bank-alert automation ────────────────────────────────────────────
// Runs every time a FirstBank alert arrives (ingest route) and on the hourly
// sweep. No AI: plain rules from the Acting Chairman (Dec 2026).
//  - A credit whose amount and (often cut-short) payer name fit exactly one
//    pending transfer entry confirms it.
//  - A credit equal to held Sunday cash (one holder's cash, everyone's cash, or
//    one Sunday's cash) marks that cash deposited — amount only, any depositor.
//  - Bank charges are recorded by the ingest route itself.
//  - Anything else (unknown credit, a debit that isn't a charge, a deposit that
//    doesn't tally) is left untouched and listed for the Acting Chairman.
const KPSC_AUTO_SIGNOFF = 'Auto (bank alert)';
// Alerts up to this day were reconciled by hand; automation starts after it.
const KPSC_AUTO_START = '2026-12-07';
const KPSC_AUTO_RETRY_DAYS = 14;

let _kpscAutoColumnsEnsured = false;
async function ensureKpscAutoColumns(DB) {
  if (_kpscAutoColumnsEnsured) return;
  await ensureKpscPositionTables(DB);
  for (const sql of [
    `ALTER TABLE kpsc_bank_alerts ADD COLUMN auto_status TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_bank_alerts ADD COLUMN auto_note TEXT DEFAULT ''`,
    `ALTER TABLE kpsc_bank_alerts ADD COLUMN auto_at TEXT DEFAULT ''`,
  ]) { try { await DB.prepare(sql).run(); } catch { /* exists */ } }
  await DB.prepare(`UPDATE kpsc_bank_alerts SET auto_status='manual', auto_at=datetime('now')
    WHERE COALESCE(auto_status,'')='' AND alert_at < ?`).bind(KPSC_AUTO_START).run();
  _kpscAutoColumnsEnsured = true;
}

const nairaText = n => `₦${Number(n || 0).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;

async function setKpscAlertAuto(DB, id, status, note) {
  await DB.prepare(`UPDATE kpsc_bank_alerts SET auto_status=?, auto_note=?, auto_at=datetime('now') WHERE id=?`)
    .bind(status, String(note || '').slice(0, 300), id).run();
}

const KPSC_ROUTINE_URL_RE = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/[A-Za-z0-9_-]+\/fire$/;

// Wakes the Acting Chairman's Claude for one alert the rules could not settle.
// Uses the task link and key saved in KPSC Settings (key falls back to the CLAUDE_ROUTINE_TOKEN secret); without them it is skipped.
async function fireKpscClaudeRoutine(DB, env, text) {
  let token = '', url = '';
  try {
    token = await getSettingValue(DB, 'kpsc_claude_routine_token');
    url = await getSettingValue(DB, 'kpsc_claude_routine_url');
  } catch { /* fall back */ }
  if (!token) token = String(env?.CLAUDE_ROUTINE_TOKEN || '').trim();
  if (!token || !KPSC_ROUTINE_URL_RE.test(url)) return false;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-beta': 'experimental-cc-routine-2026-04-01',
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: String(text).slice(0, 500) }),
    });
    if (!res.ok) console.warn('[kpsc-auto] routine fire failed', res.status);
    let keys = [];
    try { const j = await res.json(); keys = j && typeof j === 'object' ? Object.keys(j) : []; } catch { /* not JSON */ }
    return { status: res.status, ok: res.ok, responseKeys: keys };
  } catch (e) { console.warn('[kpsc-auto] routine fire error', e?.message || e); return { status: 0, ok: false, error: 'network' }; }
}

// Zoho Mail outgoing webhook: Zoho posts each new FirstBank alert here the moment it
// arrives, so the app handles it within seconds. The link carries a key saved in
// settings (kpsc_zoho_webhook_key). The mailbox poller stays as a backup; both use
// Zoho's message id, so an alert is never stored twice.
function _timingSafeEqualStr(a, b) {
  a = String(a || ''); b = String(b || '');
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function kpscMailWebhook(DB, env, request, body) {
  const key = new URL(request.url).searchParams.get('key') || '';
  const saved = await getSettingValue(DB, 'kpsc_zoho_webhook_key');
  if (!_timingSafeEqualStr(key, saved)) return err('Unauthorized', 401);
  let data = body && typeof body === 'object' && Object.keys(body).length ? body : null;
  if (!data) {
    try {
      const raw = await request.text();
      try { data = JSON.parse(raw); } catch { data = Object.fromEntries(new URLSearchParams(raw)); }
    } catch { data = {}; }
  }
  const from = String(data.fromAddress || data.sender || data.from || '').trim();
  const html = String(data.html || data.content || data.summary || '').trim();
  const messageId = String(data.messageId || data.message_id || '').trim();
  // Zoho's own test post when the webhook is saved, or any other mail: accept and ignore.
  if (!/firstbanknigeria\.com/i.test(from) || !html || !messageId) return ok({ ok: true, ignored: true });
  return await ingestBankChargeEmail(DB, env, request,
    { subject: String(data.subject || ''), from, messageId, bodyText: html }, true);
}

// Connection test for the wake-up box: fires once with fixed test text using the
// stored link and key. Returns only the HTTP status and the reply's field names.
async function kpscWakeTest(DB, env, request) {
  const authErr = requireEmailIngestSecret(env, request);
  if (authErr) return authErr;
  const r = await fireKpscClaudeRoutine(DB, env,
    'TEST from the parish app: credit ₦1, 11 Dec 2026, narration TEST. This is a connection test, not a real alert.');
  if (r === false) return ok({ configured: false });
  return ok({ configured: true, ...r });
}

async function notifyKpscAttention(DB, env, title, body, wakeText) {
  try {
    await createNotification(DB, { title, body, type: 'warn', roles: ['it_admin'] });
  } catch (e) { console.warn('[kpsc-auto] notification failed', e?.message || e); }
  await fireKpscClaudeRoutine(DB, env, wakeText);
}

async function runKpscBankAutomation(DB, env) {
  await ensureKpscAutoColumns(DB);
  await ensureKpscConfirmColumns(DB);
  const retryFrom = new Date(Date.now() - KPSC_AUTO_RETRY_DAYS * 86400e3).toISOString().slice(0, 10);
  const { results } = await DB.prepare(
    `SELECT id, alert_at, direction, amount, narration, balance_after, COALESCE(auto_status,'') AS auto_status FROM kpsc_bank_alerts
     WHERE alert_at >= ? AND (COALESCE(auto_status,'')='' OR (auto_status='asked' AND alert_at >= ?))
     ORDER BY alert_at ASC`
  ).bind(KPSC_AUTO_START, retryFrom).all();
  const rows = results || [];
  const summary = { checked: rows.length, confirmed: 0, deposited: 0, charges: 0, asked: 0 };
  if (!rows.length) return summary;

  // Debits: charges are filed by the ingest route; anything else needs the Acting Chairman.
  for (const r of rows.filter(x => x.direction === 'debit')) {
    if (isBankChargeNarration(r.narration)) { await setKpscAlertAuto(DB, r.id, 'charge', 'Bank charge'); summary.charges++; continue; }
    const day = String(r.alert_at).slice(0, 10);
    const recorded = await DB.prepare(
      `SELECT id FROM kpsc_finance_entries WHERE entry_type='expense' AND COALESCE(deleted_at,'')='' AND ABS(amount-?)<0.005
       AND date BETWEEN date(?, '-5 days') AND date(?, '+5 days') LIMIT 1`
    ).bind(Number(r.amount), day, day).first();
    if (recorded) { await setKpscAlertAuto(DB, r.id, 'recorded', 'An expense of this amount is recorded'); continue; }
    if (r.auto_status !== 'asked') {
      await setKpscAlertAuto(DB, r.id, 'asked', 'Money went out: what was it for?');
      await notifyKpscAttention(DB, env, 'KPSC: money left the bank', `${nairaText(r.amount)} went out on ${day} (${String(r.narration).slice(0, 80)}). What was it for? Record it in KPSC Finance.`,
        `KPSC FirstBank alert needs you: debit ${nairaText(r.amount)} on ${String(r.alert_at)}, "${String(r.narration).slice(0, 120)}", balance ${nairaText(r.balance_after)}. Not a bank charge and no matching expense is recorded.`);
      summary.asked++;
    }
  }

  const credits = rows.filter(x => x.direction === 'credit')
    .map(r => ({ id: r.id, alertAt: r.alert_at, direction: 'credit', amount: Number(r.amount || 0), narration: r.narration || '', balance: r.balance_after, status: r.auto_status }));
  if (!credits.length) return summary;
  const review = await (await getKpscIncomeReview(DB)).json();
  const proposals = matchKpscAlerts(credits, review.pendingConfirmation || [], kpscCashForMatching(review));
  for (const p of proposals) {
    const a = credits.find(c => c.id === p.alertId);
    const day = String(a.alertAt).slice(0, 10);
    if (p.outcome === 'match' && p.entryIds.length) {
      const ph = p.entryIds.map(() => '?').join(',');
      await DB.prepare(`UPDATE kpsc_finance_entries SET confirmed_by=?, confirmed_at=datetime('now')
        WHERE id IN (${ph}) AND COALESCE(confirmed_by,'')='' AND COALESCE(deleted_at,'')=''`).bind(KPSC_AUTO_SIGNOFF, ...p.entryIds).run();
      await setKpscAlertAuto(DB, a.id, 'confirmed', p.reason);
      summary.confirmed += p.entryIds.length;
    } else if (p.outcome === 'suggest_deposit') {
      const lotIds = p.lotIds || [], expenseIds = p.expenseIds || [];
      if (lotIds.length) {
        await DB.prepare(`UPDATE kpsc_finance_entries SET deposited_by=?, deposited_at=datetime('now')
          WHERE id IN (${lotIds.map(() => '?').join(',')}) AND COALESCE(deposited_by,'')='' AND COALESCE(deleted_at,'')=''`)
          .bind(KPSC_AUTO_SIGNOFF, ...lotIds).run();
        if (expenseIds.length) await DB.prepare(`UPDATE kpsc_finance_entries SET deposited_by=?, deposited_at=datetime('now')
          WHERE id IN (${expenseIds.map(() => '?').join(',')}) AND COALESCE(deposited_by,'')='' AND COALESCE(deleted_at,'')=''`)
          .bind(KPSC_AUTO_SIGNOFF, ...expenseIds).run();
      } else if (p.holder) {
        await depositKpscCashForHolder(DB, { holder: p.holder }, { name: KPSC_AUTO_SIGNOFF });
      }
      await setKpscAlertAuto(DB, a.id, 'deposited', p.reason);
      summary.deposited++;
    } else if (a.status !== 'asked') {
      await setKpscAlertAuto(DB, a.id, 'asked', p.reason);
      await notifyKpscAttention(DB, env, 'KPSC: money came in that I could not match',
        `${nairaText(a.amount)} came in on ${day} from "${String(a.narration).slice(0, 80)}". ${p.reason}. Record or confirm it in KPSC Finance.`,
        `KPSC FirstBank alert needs you: credit ${nairaText(a.amount)} on ${a.alertAt}, "${String(a.narration).slice(0, 120)}", balance ${nairaText(a.balance)}. ${p.reason}.`);
      summary.asked++;
    }
  }
  return summary;
}

// Alerts the automation could not settle, for the KPSC Finance page.
async function getKpscAlertsNeedingAttention(DB) {
  await ensureKpscAutoColumns(DB);
  const { results } = await DB.prepare(
    `SELECT id, alert_at, direction, amount, narration, auto_note FROM kpsc_bank_alerts
     WHERE auto_status='asked' ORDER BY alert_at DESC LIMIT 50`
  ).all();
  return ok((results || []).map(r => ({ id: r.id, alertAt: r.alert_at, direction: r.direction,
    amount: Number(r.amount || 0), narration: r.narration || '', note: r.auto_note || '' })));
}

async function dismissKpscAlert(DB, data, auth) {
  await ensureKpscAutoColumns(DB);
  const id = String(data?.id || '').trim();
  if (!id) return err('id is required', 400);
  const res = await DB.prepare(`UPDATE kpsc_bank_alerts SET auto_status='handled', auto_note=?, auto_at=datetime('now') WHERE id=? AND auto_status='asked'`)
    .bind(`Handled by ${auth.name}`, id).run();
  if (!(res?.meta?.changes ?? res?.changes)) return err('Alert not found or already handled', 404);
  return ok({ id, handled: true });
}

async function getKpscFinanceEntries(DB, url) {
  const month = normalizeOptionalMonth(url.searchParams.get('month'));
  const yearParam = String(url.searchParams.get('year') || '').trim();
  const allTime = yearParam === 'all';
  const year = allTime ? null : normalizeYear(yearParam);
  const entryType = String(url.searchParams.get('entryType') || '').trim().toLowerCase();
  const where = [];
  const binds = [];
  if (!allTime) {
    where.push('strftime(\'%Y\', date)=?');
    binds.push(String(year));
  }
  if (month) {
    where.push(`strftime('%m', date)=?`);
    binds.push(String(month).padStart(2, '0'));
  }
  if (entryType === 'income' || entryType === 'expense') {
    where.push('entry_type=?');
    binds.push(entryType);
  }
  const whereClause = where.length
    ? `WHERE ${where.join(' AND ')} AND COALESCE(f.deleted_at,'') = ''`
    : `WHERE COALESCE(f.deleted_at,'') = ''`;
  const { results } = await DB.prepare(`
    SELECT f.*, p.full_name AS partner_name
    FROM kpsc_finance_entries f
    LEFT JOIN kpsc_partners p ON p.id = f.partner_id
    ${whereClause}
    ORDER BY date DESC, created_at DESC
  `).bind(...binds).all();
  return ok((results || []).map(row => ({
    id: row.id,
    date: row.date,
    entryType: row.entry_type,
    category: row.category || '',
    subCategory: row.sub_category || '',
    amount: Number(row.amount || 0),
    paymentMethod: row.payment_method || '',
    reference: row.reference || '',
    narration: row.narration || '',
    partnerId: row.partner_id || '',
    partnerName: row.partner_name || '',
    recordedBy: row.recorded_by || '',
    approvedBy: row.approved_by || '',
    approvalStatus: row.approval_status || 'recorded',
    attachmentName: row.attachment_name || '',
    createdAt: row.created_at || '',
    confirmedBy: row.confirmed_by || '',
    confirmedAt: row.confirmed_at || '',
    depositedBy: row.deposited_by || '',
    depositedAt: row.deposited_at || '',
  })));
}

async function createFinanceShareToken(DB, body, auth, url) {
  const year = Number(body?.year);
  const months = Array.isArray(body?.months) ? body.months.map(Number).filter(m => m >= 1 && m <= 12) : [];
  if (!year || year < 2000 || year > 2100) return err('Valid year is required', 400);
  if (!months.length) return err('At least one month is required', 400);
  const id = newId('kfr');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
  await DB.prepare(
    `INSERT INTO kpsc_finance_report_tokens (id, year, months, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?)`
  ).bind(id, year, JSON.stringify(months), auth?.name || '', now.toISOString(), expiresAt).run();
  const origin = new URL(url).origin;
  const reportUrl = `${origin}/kpsc/finance-report/?token=${id}`;
  return ok({ token: id, url: reportUrl, expiresAt });
}

async function getFinanceReportByToken(DB, token) {
  const tokenRow = await DB.prepare(
    `SELECT id, year, months, created_by, created_at, expires_at FROM kpsc_finance_report_tokens WHERE id=?`
  ).bind(token).first();
  if (!tokenRow) return err('Report not found or link has expired', 404);
  if (tokenRow.expires_at < new Date().toISOString()) return err('This report link has expired', 410);
  const year = Number(tokenRow.year);
  let months;
  try { months = JSON.parse(tokenRow.months || '[]'); } catch { months = []; }
  if (!months.length) return err('Invalid report token', 400);
  const monthPad = months.map(m => String(m).padStart(2, '0'));
  const placeholders = monthPad.map(() => '?').join(',');

  // Cutoff date = last day of the latest selected month in the selected year
  const lastMonth = Math.max(...months);
  const balanceCutoff = new Date(Date.UTC(year, lastMonth, 0)).toISOString().slice(0, 10);

  // Fetch period entries, all-time-up-to-cutoff entries, and the configured minimum balance in parallel
  const [periodRes, balanceRes, minBalRow] = await Promise.all([
    DB.prepare(`
      SELECT f.*, p.full_name AS partner_name
      FROM kpsc_finance_entries f
      LEFT JOIN kpsc_partners p ON p.id = f.partner_id
      WHERE strftime('%Y', f.date)=?
        AND strftime('%m', f.date) IN (${placeholders})
        AND COALESCE(f.deleted_at,'') = ''
      ORDER BY f.date ASC, f.created_at ASC
    `).bind(String(year), ...monthPad).all(),
    DB.prepare(`
      SELECT entry_type, amount FROM kpsc_finance_entries
      WHERE date <= ? AND COALESCE(deleted_at,'') = ''
    `).bind(balanceCutoff).all(),
    DB.prepare(`SELECT value FROM settings WHERE key='kpsc_minimum_balance'`).first(),
  ]);
  let minimumBalance = 0;
  if (minBalRow?.value) {
    try { minimumBalance = Number(JSON.parse(minBalRow.value)) || 0; }
    catch { minimumBalance = Number(minBalRow.value) || 0; }
  }

  const entries = (periodRes.results || []).map(row => ({
    id: row.id,
    date: row.date,
    entryType: row.entry_type,
    category: row.category || '',
    amount: Number(row.amount || 0),
    paymentMethod: row.payment_method || '',
    reference: row.reference || '',
    narration: row.narration || '',
    partnerName: row.partner_name || '',
    recordedBy: row.recorded_by || '',
  }));

  const balanceRows = balanceRes.results || [];
  const balanceIncome  = balanceRows.filter(r => r.entry_type === 'income').reduce((s, r) => s + Number(r.amount || 0), 0);
  const balanceExpense = balanceRows.filter(r => r.entry_type === 'expense').reduce((s, r) => s + Number(r.amount || 0), 0);
  const currentBalance = balanceIncome - balanceExpense;

  return ok({
    year,
    months,
    createdBy: tokenRow.created_by || '',
    createdAt: tokenRow.created_at || '',
    expiresAt: tokenRow.expires_at || '',
    entries,
    currentBalance,
    balanceCutoff,
    minimumBalance,
  });
}

async function createKpscFinanceEntry(DB, data, auth) {
  const date = String(data?.date || '').trim();
  const entryType = String(data?.entryType || '').trim().toLowerCase();
  const category = String(data?.category || '').trim();
  if (!date || !category || !['income', 'expense'].includes(entryType)) {
    return err('date, category and valid entryType are required', 400);
  }
  const id = newId('kfe');
  const cashBoxExpense = data?.cashBoxExpense ? 1 : 0;
  const cashHolder = cashBoxExpense ? String(data?.cashHolder || auth?.name || '').trim() : '';
  await DB.prepare(`
    INSERT INTO kpsc_finance_entries
    (id,date,entry_type,category,sub_category,amount,payment_method,reference,narration,partner_id,recorded_by,approved_by,approval_status,attachment_name,partner_payment_id,cash_box_expense,cash_holder)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).bind(
    id,
    date,
    entryType,
    category,
    String(data?.subCategory || '').trim(),
    Number(data?.amount || 0),
    String(data?.paymentMethod || '').trim(),
    String(data?.reference || '').trim(),
    String(data?.narration || '').trim(),
    String(data?.partnerId || '').trim(),
    String(auth?.name || data?.recordedBy || '').trim(),
    String(data?.approvedBy || '').trim(),
    String(data?.approvalStatus || 'recorded').trim() || 'recorded',
    String(data?.attachmentName || '').trim(),
    String(data?.partnerPaymentId || '').trim(),
    cashBoxExpense,
    cashHolder,
  ).run();

  // Auto-increment welfare cases count when a welfare expense is recorded
  if (entryType === 'expense' && category === 'welfare') {
    const welfareCount = parseInt(data?.welfareCount || 0, 10);
    if (welfareCount > 0) {
      const existing = await DB.prepare(`SELECT value FROM settings WHERE key='kpsc_welfare_cases_ytd'`).first();
      const currentVal = parseInt(existing?.value || '0', 10) || 0;
      await DB.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('kpsc_welfare_cases_ytd', ?)`)
        .bind(String(currentVal + welfareCount)).run();
    }
  }

  return await getKpscFinanceEntryById(DB, id);
}

async function updateKpscFinanceEntry(DB, id, data, auth) {
  await ensureKpscConfirmColumns(DB);
  const row = await DB.prepare(`SELECT * FROM kpsc_finance_entries WHERE id=?`).bind(id).first();
  if (!row) return err('KPSC finance entry not found', 404);
  const date = data?.date !== undefined ? String(data.date || '').trim() : row.date;
  const entryType = data?.entryType !== undefined ? String(data.entryType || row.entry_type).trim().toLowerCase() : row.entry_type;
  const amount = data?.amount !== undefined ? Number(data.amount || 0) : Number(row.amount || 0);
  const paymentMethod = data?.paymentMethod !== undefined ? String(data.paymentMethod || '').trim() : row.payment_method;
  // A sign-off verified the money, not the wording: only a change to what was
  // received, how, or when voids it. A typo fix in the narration keeps it.
  // confirmed_by/deposited_by are never settable from the client here — only the
  // confirm/deposit endpoints (Acting Chairman / Treasurer) set them.
  const moneyChanged = date !== row.date || entryType !== row.entry_type
    || Math.abs(amount - Number(row.amount || 0)) > 0.005 || paymentMethod !== (row.payment_method || '');
  const signoffReset = moneyChanged ? `, confirmed_by='', confirmed_at='', deposited_by='', deposited_at=''` : '';
  // recorded_by is left alone: an edit must not overwrite who originally recorded it.
  await DB.prepare(`
    UPDATE kpsc_finance_entries
    SET date=?, entry_type=?, category=?, sub_category=?, amount=?, payment_method=?, reference=?, narration=?, partner_id=?, approved_by=?, approval_status=?, attachment_name=?, partner_payment_id=COALESCE(partner_payment_id,'')${signoffReset}
    WHERE id=?
  `).bind(
    date,
    entryType,
    data?.category !== undefined ? String(data.category || '').trim() : row.category,
    data?.subCategory !== undefined ? String(data.subCategory || '').trim() : row.sub_category,
    amount,
    paymentMethod,
    data?.reference !== undefined ? String(data.reference || '').trim() : row.reference,
    data?.narration !== undefined ? String(data.narration || '').trim() : row.narration,
    data?.partnerId !== undefined ? String(data.partnerId || '').trim() : row.partner_id,
    data?.approvedBy !== undefined ? String(data.approvedBy || '').trim() : row.approved_by,
    data?.approvalStatus !== undefined ? String(data.approvalStatus || 'recorded').trim() : row.approval_status,
    data?.attachmentName !== undefined ? String(data.attachmentName || '').trim() : row.attachment_name,
    id,
  ).run();
  return await getKpscFinanceEntryById(DB, id);
}

async function getKpscFinanceEntryById(DB, id) {
  const row = await DB.prepare(`SELECT * FROM kpsc_finance_entries WHERE id=?`).bind(id).first();
  if (!row) return err('KPSC finance entry not found', 404);
  return ok({
    id: row.id,
    date: row.date,
    entryType: row.entry_type,
    category: row.category || '',
    subCategory: row.sub_category || '',
    amount: Number(row.amount || 0),
    paymentMethod: row.payment_method || '',
    reference: row.reference || '',
    narration: row.narration || '',
    partnerId: row.partner_id || '',
    recordedBy: row.recorded_by || '',
    approvedBy: row.approved_by || '',
    approvalStatus: row.approval_status || 'recorded',
    attachmentName: row.attachment_name || '',
    createdAt: row.created_at || '',
    confirmedBy: row.confirmed_by || '',
    confirmedAt: row.confirmed_at || '',
    depositedBy: row.deposited_by || '',
    depositedAt: row.deposited_at || '',
  });
}

async function getKpscReminders(DB, url) {
  const year = normalizeYear(url.searchParams.get('year'));
  const month = normalizeOptionalMonth(url.searchParams.get('month'));
  const { results } = await DB.prepare(`
    SELECT r.*, p.full_name AS partner_name
    FROM kpsc_reminders r
    LEFT JOIN kpsc_partners p ON p.id = r.partner_id
    WHERE r.year=? AND r.month=?
    ORDER BY r.created_at DESC
  `).bind(year, month || (new Date().getUTCMonth() + 1)).all();
  return ok((results || []).map(row => ({
    id: row.id,
    partnerId: row.partner_id,
    partnerName: row.partner_name || '',
    channel: row.channel || 'sms',
    message: row.message || '',
    status: row.status || 'queued',
    deliveryStatus: row.delivery_status || '',
    messageId: row.message_id || '',
    reminderType: row.reminder_type || 'reminder',
    year: Number(row.year || 0),
    month: Number(row.month || 0),
    sentBy: row.sent_by || '',
    sentAt: row.sent_at || '',
    createdAt: row.created_at || '',
  })));
}

// ── SMART REMINDER PERSONALISATION (B4) ──────────────────────────
/**
 * Classify a partner's payment behaviour into a tone bucket.
 * Pure function — exported for unit tests.
 * @param {object} partner  - row from kpsc_partners (must have .id, .full_name)
 * @param {Array}  payments - rows from kpsc_partner_payments for this partner (last 12 months, paid=1)
 * @param {number} currentYear
 * @param {number} currentMonth  (1-12)
 * @returns {string} 'first_miss' | 'chronic' | 'dormant' | 'new' | 'default'
 */
function classifyPartnerTone(partner, payments, currentYear, currentMonth) {
  // Build a set of paid (year, month) tuples for quick lookup
  const paidSet = new Set(payments.map(p => `${p.year}-${p.month}`));

  // Helper: how many of the last N months (not including current) did they pay?
  function paidInLast(n) {
    let count = 0;
    let y = currentYear;
    let m = currentMonth - 1; // start from the month before current
    for (let i = 0; i < n; i++) {
      if (m < 1) { m = 12; y--; }
      if (paidSet.has(`${y}-${m}`)) count++;
      m--;
    }
    return count;
  }

  const totalPaid = payments.length;

  // 'new': fewer than 3 payment records total
  if (totalPaid < 3) return 'new';

  const paidLast6 = paidInLast(6);
  const missedLast6 = 6 - paidLast6;

  // 'chronic': 3+ missed months in the last 6
  if (missedLast6 >= 3) return 'chronic';

  // 'dormant': paid regularly for 6+ consecutive months then stopped for 3+ months
  // "stopped for 3+" means the last 3 months they have not paid
  const paidLast3 = paidInLast(3);
  if (paidLast3 === 0) {
    // Check they had 6+ consecutive paid months before that
    let consecutive = 0;
    let y = currentYear;
    let m = currentMonth - 4; // start 4 months back (skipping the 3 missed)
    for (let i = 0; i < 6; i++) {
      if (m < 1) { m += 12; y--; }
      if (paidSet.has(`${y}-${m}`)) { consecutive++; } else { consecutive = 0; }
      m--;
    }
    if (consecutive >= 6) return 'dormant';
    // Even without exactly 6 consecutive, if they're a long-payer who stopped: dormant
    if (totalPaid >= 6 && paidLast6 >= 4) return 'dormant';
  }

  // 'first_miss': paid at least 80% of expected months, first miss in 6+ months
  if (paidLast3 >= 2 && paidLast6 >= 5) {
    // They've been paying but missed this current month
    if (!paidSet.has(`${currentYear}-${currentMonth}`)) {
      return 'first_miss';
    }
  }

  return 'default';
}

async function personalizeKpscReminder(DB, env, data) {
  const partnerId = String(data?.partnerId || '').trim();
  const year = normalizeYear(data?.year);
  const month = normalizeMonth(data?.month) || (new Date().getUTCMonth() + 1);
  const fallbackTemplate = String(data?.fallbackTemplate || '').trim()
    || 'Dear {{name}}, this is a reminder to pay your {{month}} partnership pledge. God bless you.';

  if (!partnerId) return err('partnerId is required', 400);

  // Load partner
  const partner = await DB.prepare(`SELECT * FROM kpsc_partners WHERE id=?`).bind(partnerId).first();
  if (!partner) return err('Partner not found', 404);

  // Load last 12 months of payments
  let payments = [];
  try {
    // Compute the start year/month for a 12-month window
    let startYear = year;
    let startMonth = month - 11;
    if (startMonth < 1) { startMonth += 12; startYear--; }
    // One row per FULLY-settled month. classifyPartnerTone counts rows as months,
    // so feeding it raw installments would both double-count multi-installment
    // months and credit a part payment as a month kept.
    const { results: payRows } = await DB.prepare(`
      SELECT year, month, collected AS amount
      FROM (${FULLY_PAID_MONTHS_SQL}) fp
      WHERE fp.partner_id=? AND ((fp.year > ?) OR (fp.year = ? AND fp.month >= ?))
      ORDER BY year, month
    `).bind(partnerId, startYear, startYear, startMonth).all();
    payments = payRows || [];
  } catch (_) { payments = []; }

  const toneBucket = classifyPartnerTone(partner, payments, year, month);

  // Build a human-readable payment summary
  const MONTH_ABBR = ['','Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const paidMonths = payments.map(p => `${MONTH_ABBR[p.month] || p.month} ${p.year}`).join(', ') || 'none';
  const partnerName = partner.full_name || 'Partner';
  const monthLabel = MONTH_ABBR[month] || String(month);
  const toneInstructions = {
    first_miss: 'Use a warm, encouraging tone — acknowledge their faithfulness and gently remind them about this one missed month.',
    chronic: 'Use a firm but respectful tone — acknowledge the ongoing gap and appeal to their commitment to the partnership.',
    dormant: 'Use a caring, re-engagement tone — acknowledge their past faithfulness and warmly invite them back.',
    new: 'Use a welcoming, friendly tone — they are relatively new to the partnership.',
    default: 'Use a standard, friendly reminder tone.',
  };

  // Load DeepSeek key + model from settings
  let deepseekKey = '';
  let deepseekModel = 'deepseek-v4-flash';
  try {
    const { results: sr } = await DB.prepare(
      `SELECT key,value FROM settings WHERE key IN ('ai_deepseek_key','ai_deepseek_model')`
    ).all();
    const settings = Object.fromEntries((sr || []).map(r => [r.key, String(r.value || '')]));
    deepseekKey = settings.ai_deepseek_key ? String(settings.ai_deepseek_key).trim() : '';
    deepseekModel = settings.ai_deepseek_model ? String(settings.ai_deepseek_model).trim() : 'deepseek-v4-flash';
    // Auto-migrate legacy DeepSeek model names discontinued 2026-07-24.
    if (deepseekModel === 'deepseek-chat')     deepseekModel = 'deepseek-v4-flash';
    if (deepseekModel === 'deepseek-reasoner') deepseekModel = 'deepseek-v4-pro';
  } catch (_) {}

  if (!deepseekKey) {
    return ok({ variants: [fallbackTemplate], toneBucket, error: 'DeepSeek API key not configured' });
  }

  const prompt = `You are helping a church committee secretary personalise a WhatsApp/SMS payment reminder.

Partner name: ${partnerName}
Month: ${monthLabel} ${year}
Payment history (last 12 months, paid months): ${paidMonths}
Tone bucket: ${toneBucket}
Tone instruction: ${toneInstructions[toneBucket] || toneInstructions.default}
Reference template: "${fallbackTemplate}"

Write exactly 3 short reminder variants (each 1-2 sentences, WhatsApp/SMS-friendly, max 160 characters each). Use {{name}} for the partner's name and {{month}} for the month name. Keep them natural, warm, and church-appropriate.

Respond ONLY with a JSON array of 3 strings, no markdown, no prose. Example: ["variant1","variant2","variant3"]`;

  try {
    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
      body: JSON.stringify({ model: deepseekModel, messages: [{ role: 'user', content: prompt }], max_tokens: 500, temperature: 0.4 }),
    });

    if (!resp.ok) {
      return ok({ variants: [fallbackTemplate], toneBucket, error: `DeepSeek API error: ${resp.status}` });
    }

    const aiData = await resp.json();
    const rawText = String(aiData.choices?.[0]?.message?.content || '').trim();
    const cleaned = rawText.replace(/```json?\s*/gi, '').replace(/```\s*/gi, '').trim();
    const parsed = safeJsonParse(cleaned, null);

    if (Array.isArray(parsed) && parsed.length > 0) {
      const variants = parsed.map(v => String(v || '').trim()).filter(Boolean);
      if (variants.length > 0) return ok({ variants, toneBucket });
    }

    // Parsing failure
    return ok({ variants: [fallbackTemplate], toneBucket, error: 'Could not parse AI response' });
  } catch (e) {
    return ok({ variants: [fallbackTemplate], toneBucket, error: `DeepSeek request failed: ${e.message}` });
  }
}

// ── AGENDA BUILDER: MEMBER SMS DRAFTING (DeepSeek) ─────────────────────
// Moved server-side so the browser never has to fetch the raw DeepSeek key
// (it previously called apiGet('settings') to read ai_deepseek_key, then
// hit api.deepseek.com directly from client JS).
async function loadDeepseekCreds(DB) {
  let deepseekKey = '';
  let deepseekModel = 'deepseek-v4-flash';
  try {
    const { results: sr } = await DB.prepare(
      `SELECT key,value FROM settings WHERE key IN ('ai_deepseek_key','ai_deepseek_model')`
    ).all();
    const settings = Object.fromEntries((sr || []).map(r => [r.key, String(r.value || '')]));
    deepseekKey = settings.ai_deepseek_key ? String(settings.ai_deepseek_key).trim() : '';
    deepseekModel = settings.ai_deepseek_model ? String(settings.ai_deepseek_model).trim() : 'deepseek-v4-flash';
    if (deepseekModel === 'deepseek-chat')     deepseekModel = 'deepseek-v4-flash';
    if (deepseekModel === 'deepseek-reasoner') deepseekModel = 'deepseek-v4-pro';
  } catch (_) { /* ignore — caller handles empty key */ }
  return { deepseekKey, deepseekModel };
}

async function draftAgendaMemberSms(DB, body) {
  const meetingTitle = String(body?.meetingTitle || 'KPSC Committee Meeting').trim() || 'KPSC Committee Meeting';
  const meetingDate = String(body?.meetingDate || '').trim();
  const agendaItems = Array.isArray(body?.agendaItems) ? body.agendaItems.map(i => String(i || '')).filter(Boolean) : [];

  const { deepseekKey, deepseekModel } = await loadDeepseekCreds(DB);
  if (!deepseekKey) return ok({ smsText: '' });

  const itemsList = agendaItems.length
    ? agendaItems.map((it, i) => `${i + 1}. ${it}`).join('\n')
    : '(Agenda items not yet selected)';

  const prompt = `Draft a concise SMS notification for KPSC committee members about an upcoming meeting.
Meeting title: "${meetingTitle}"
Date: "${meetingDate || 'TBC'}"
Agenda items:
${itemsList}

Rules:
- Keep it under 320 characters (2 SMS pages max)
- Church-appropriate, warm but professional tone
- Must include: meeting title, date, and a brief agenda summary
- End with: "— RCCG Kingdom Parish"
- No markdown, no bullet symbols — plain text only
Return only the SMS text, nothing else.`;

  try {
    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
      body: JSON.stringify({ model: deepseekModel, messages: [{ role: 'user', content: prompt }], max_tokens: 200, temperature: 0.4 }),
    });
    if (!resp.ok) return ok({ smsText: '' });
    const data = await resp.json();
    const smsText = String(data.choices?.[0]?.message?.content || '').trim();
    return ok({ smsText });
  } catch (_) {
    return ok({ smsText: '' });
  }
}

async function refineAgendaSms(DB, body) {
  const action = String(body?.action || 'proofread').trim();
  const smsText = String(body?.smsText || '').trim();
  if (!smsText) return err('smsText is required', 400);

  const { deepseekKey, deepseekModel } = await loadDeepseekCreds(DB);
  if (!deepseekKey) return ok({ refined: '', error: 'DeepSeek API key required for AI refinement.' });

  const actionPrompts = {
    proofread: `Proofread and fix grammar/spelling errors in this SMS. Keep length the same. Return only the corrected SMS text:\n\n`,
    shorten: `Shorten this SMS to under 160 characters (1 SMS page) while keeping all key info. Return only the shortened text:\n\n`,
    formal: `Rewrite this SMS in a more formal, professional church tone. Keep it under 320 characters. Return only the text:\n\n`,
  };
  const promptPrefix = actionPrompts[action] || actionPrompts.proofread;

  try {
    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
      body: JSON.stringify({
        model: deepseekModel,
        messages: [{ role: 'user', content: promptPrefix + smsText }],
        max_tokens: 200,
        temperature: 0.3,
      }),
    });
    if (!resp.ok) return ok({ refined: '', error: `DeepSeek API error: ${resp.status}` });
    const data = await resp.json();
    const refined = whatsappDraftMarkup((data.choices?.[0]?.message?.content || '').trim());
    return ok({ refined });
  } catch (e) {
    return ok({ refined: '', error: `Refinement failed: ${e.message}` });
  }
}

async function getKpscDashboard(DB, url) {
  const year = normalizeYear(url.searchParams.get('year'));
  const month = normalizeOptionalMonth(url.searchParams.get('month')) || (new Date().getUTCMonth() + 1);

  const incomeRow = await DB.prepare(`
    SELECT COALESCE(SUM(amount),0) AS total
    FROM kpsc_finance_entries
    WHERE entry_type='income' AND strftime('%Y', date)=? AND strftime('%m', date)=?
  `).bind(String(year), String(month).padStart(2, '0')).first();

  const expenseRow = await DB.prepare(`
    SELECT COALESCE(SUM(amount),0) AS total
    FROM kpsc_finance_entries
    WHERE entry_type='expense' AND strftime('%Y', date)=? AND strftime('%m', date)=?
  `).bind(String(year), String(month).padStart(2, '0')).first();

  const partnersRow = await DB.prepare(`
    SELECT
      COUNT(*) AS total_partners,
      SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active_partners
    FROM kpsc_partners
  `).first();

  // Paid = the month is fully settled. A part payer counts as unpaid here, which
  // is what the dashboard tile means: someone still owes on this month.
  const paidPartnersRow = await DB.prepare(`
    SELECT COUNT(DISTINCT fp.partner_id) AS paid_count
    FROM (${FULLY_PAID_MONTHS_SQL}) fp
    WHERE fp.year=? AND fp.month=?
  `).bind(year, month).first();

  const unpaidPartnersRow = await DB.prepare(`
    SELECT COUNT(*) AS unpaid_count
    FROM kpsc_partners p
    WHERE p.status='active'
      AND p.id NOT IN (
        SELECT fp.partner_id FROM (${FULLY_PAID_MONTHS_SQL}) fp
        WHERE fp.year=? AND fp.month=?
      )
  `).bind(year, month).first();

  const remindersRow = await DB.prepare(`
    SELECT COUNT(*) AS sent_count
    FROM kpsc_reminders
    WHERE year=? AND month=?
  `).bind(year, month).first();

  // Load the next upcoming meeting from whatsapp drafts (saved/finalized with a future date).
  // This powers the "Upcoming Meeting" card shown to all committee members on the dashboard.
  const today = new Date().toISOString().slice(0, 10);
  const upcomingDraft = await DB.prepare(`
    SELECT id, meeting_title, meeting_date, meeting_time, venue, agenda_items_json, linked_meeting_id
    FROM kpsc_whatsapp_drafts
    WHERE status IN ('saved','finalized') AND meeting_date >= ?
    ORDER BY meeting_date ASC
    LIMIT 1
  `).bind(today).first();

  const upcomingMeeting = upcomingDraft ? {
    id: upcomingDraft.id,
    meetingTitle: upcomingDraft.meeting_title || '',
    meetingDate: upcomingDraft.meeting_date || '',
    meetingTime: upcomingDraft.meeting_time || '',
    venue: upcomingDraft.venue || '',
    agendaItems: safeJsonParse(upcomingDraft.agenda_items_json, []),
    linkedMeetingId: upcomingDraft.linked_meeting_id || '',
  } : null;

  // Meeting frequency alert: find the last processed/active KPSC meeting date to compute days since.
  const lastMeetingRow = await DB.prepare(`
    SELECT meeting_date FROM ai_secretary_meetings
    WHERE COALESCE(deleted_at,'') = '' AND status IN ('processed','active','draft')
    ORDER BY meeting_date DESC LIMIT 1
  `).first();
  let daysSinceLastMeeting = null;
  if (lastMeetingRow?.meeting_date) {
    const lastMs = new Date(lastMeetingRow.meeting_date + 'T12:00:00').getTime();
    const nowMs = new Date(today + 'T12:00:00').getTime();
    if (!isNaN(lastMs) && !isNaN(nowMs)) {
      daysSinceLastMeeting = Math.floor((nowMs - lastMs) / (1000 * 60 * 60 * 24));
    }
  }

  return ok({
    month,
    year,
    totals: {
      income: Number(incomeRow?.total || 0),
      expense: Number(expenseRow?.total || 0),
      balance: Number(incomeRow?.total || 0) - Number(expenseRow?.total || 0),
      partners: Number(partnersRow?.total_partners || 0),
      activePartners: Number(partnersRow?.active_partners || 0),
      paidPartners: Number(paidPartnersRow?.paid_count || 0),
      unpaidPartners: Number(unpaidPartnersRow?.unpaid_count || 0),
      remindersSent: Number(remindersRow?.sent_count || 0),
    },
    upcomingMeeting,
    daysSinceLastMeeting,
  });
}

function normalizeStatementItem(item, index) {
  return {
    id: `st-${index + 1}`,
    date: String(item?.date || '').slice(0, 10),
    amount: Math.abs(Number(item?.amount || 0)),
    type: String(item?.type || '').toLowerCase() === 'expense' ? 'expense' : 'income',
    reference: String(item?.reference || '').trim(),
    narration: String(item?.narration || '').trim(),
  };
}

function dateDistanceInDays(dateA, dateB) {
  const a = Date.parse(String(dateA || ''));
  const b = Date.parse(String(dateB || ''));
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Number.POSITIVE_INFINITY;
  return Math.abs(a - b) / (24 * 60 * 60 * 1000);
}

// Ported from src/js/app.js (client-only there; the reconciliation candidate pool below needs
// them server-side too) — keep these three in sync with their client originals if either changes.
function isDepositEffective(t) {
  const vs = t.verificationStatus || '';
  return vs !== 'pending' && vs !== 'flagged' && vs !== 'deleted';
}
function isLoggedExpense(e) {
  if (!e) return false;
  return e.status === 'approved' || e.status === 'pending' || e.status === 'pending_approval';
}
function splitRemittancePaid(r) {
  const amount = r.amount || 0;
  if (r.bankAmount != null || r.cashAmount != null) return { bank: r.bankAmount || 0, cash: r.cashAmount || 0 };
  return r.paymentMethod === 'cash' ? { bank: 0, cash: amount } : { bank: amount, cash: 0 };
}

// ── BANK RECONCILIATION (Finance portal — the main church account; separate from the KPSC
// welfare-fund reconciliation above, which has its own table and its own simple 1:1 matcher).
// Matches one real bank balance movement (amount, direction, date) against combinations of the
// church's own unreconciled records within a date window — "one withdrawal = three expense
// entries added together" and its mirror image. Deterministic subset-sum, not AI: exact
// arithmetic over a bounded set of candidates is something plain code gets right every time,
// which an LLM asked to add up a list of numbers occasionally does not.
const RECON_MAX_CANDIDATES = 20;    // closest-dated candidates considered, to bound the search
const RECON_MAX_COMBO_SIZE = 4;     // "one bank movement = up to N app entries added together"
const RECON_AMOUNT_EPSILON = 0.5;   // naira; absorbs float rounding, not a real discrepancy

/**
 * Every combination of `candidates` (already filtered by the caller to the right direction and
 * date window) whose amounts sum to `targetAmount` within RECON_AMOUNT_EPSILON. Returns combos
 * sorted best-first (closest total date distance, then fewest items). Candidate count is capped
 * at RECON_MAX_CANDIDATES (closest-dated to `anchorDate` first) and combo size at
 * RECON_MAX_COMBO_SIZE, so the search is always bounded (worst case C(20,4) = 4845 sums).
 */
function findMatchingCombinations(targetAmount, candidates, anchorDate) {
  const pool = [...candidates]
    .sort((a, b) => dateDistanceInDays(a.date, anchorDate) - dateDistanceInDays(b.date, anchorDate))
    .slice(0, RECON_MAX_CANDIDATES);
  const results = [];
  const picked = [];
  (function combo(start, sum) {
    if (picked.length > 0 && Math.abs(sum - targetAmount) <= RECON_AMOUNT_EPSILON) {
      const totalDateDistance = picked.reduce((s, c) => s + dateDistanceInDays(c.date, anchorDate), 0);
      results.push({ items: [...picked], totalDateDistance });
    }
    if (picked.length >= RECON_MAX_COMBO_SIZE || sum > targetAmount + RECON_AMOUNT_EPSILON) return;
    for (let i = start; i < pool.length; i++) {
      picked.push(pool[i]);
      combo(i + 1, sum + pool[i].amount);
      picked.pop();
    }
  })(0, 0);
  results.sort((a, b) => a.totalDateDistance - b.totalDateDistance || a.items.length - b.items.length);
  return results;
}

/**
 * Classifies one bank movement against its candidate pool (already filtered by the caller to the
 * right direction and ±match-window days). Returns:
 *   { status: 'unrecorded', matches: [] }                       — nothing adds up; ask David to add it
 *   { status: 'auto', matches: [candidate,...] }                 — one clear combination, tick it off
 *   { status: 'needs_attention', matches: [[candidate,...],...] } — several equally-plausible combinations
 * "Confident" means either there's only one valid combination at all, or the best one is clearly
 * better-fitting (date-wise) than the next-best and not just a reshuffle of the same count of
 * items — anything closer than that is treated as genuinely ambiguous rather than guessed at.
 */
function matchBalanceMovement(movement, candidates) {
  const combos = findMatchingCombinations(movement.amount, candidates, movement.date);
  if (combos.length === 0) return { status: 'unrecorded', matches: [] };
  const [best, runnerUp] = combos;
  const confident = !runnerUp
    || (runnerUp.totalDateDistance - best.totalDateDistance > 2 && runnerUp.items.length !== best.items.length);
  if (combos.length === 1 || confident) return { status: 'auto', matches: best.items };
  return { status: 'needs_attention', matches: combos.slice(0, 5).map(c => c.items) };
}

/**
 * The candidate pool of "things that touch the real bank account" — the exact same line items
 * calcChurchBalance (src/js/app.js) sums into bankBalance, just listed individually instead of
 * netted into one number, so the matcher can never disagree with the balance figure the app
 * already shows. `direction` is 'in' for money arriving, 'out' for money leaving.
 */
function buildReconciliationCandidatePool({ income, expenses, remittances, cashTransactions, pettyHistory }) {
  const pool = [];
  for (const r of income || []) {
    const amt = Number(r.bankTransferAmount || 0);
    if (amt > 0) pool.push({ sourceTable: 'income', sourceId: r.id, date: (r.date || '').slice(0, 10), amount: amt, direction: 'in' });
  }
  for (const t of cashTransactions || []) {
    if (t.type === 'cash_deposit' && isDepositEffective(t)) {
      pool.push({ sourceTable: 'cash_transactions', sourceId: t.id, date: (t.date || '').slice(0, 10), amount: Number(t.amount || 0), direction: 'in' });
    } else if (t.type === 'withdrawal') {
      pool.push({ sourceTable: 'cash_transactions', sourceId: t.id, date: (t.date || '').slice(0, 10), amount: Number(t.amount || 0), direction: 'out' });
    }
  }
  for (const e of (expenses || []).filter(isLoggedExpense)) {
    let amt = 0;
    if (e.paymentMethod === 'bank_transfer') amt = Number(e.amount || 0);
    else if (e.paymentMethod === 'split') amt = Number(e.bankAmount || 0);
    if (amt > 0) pool.push({ sourceTable: 'expenses', sourceId: e.id, date: (e.date || '').slice(0, 10), amount: amt, direction: 'out' });
  }
  for (const r of (remittances || []).filter(rr => rr.status === 'paid')) {
    const amt = splitRemittancePaid(r).bank;
    if (amt > 0) pool.push({ sourceTable: 'remittances', sourceId: r.id, date: (r.paidDate || r.createdAt || '').slice(0, 10), amount: amt, direction: 'out' });
  }
  for (const h of pettyHistory || []) {
    if (h.type === 'refill' && (h.status === 'approved' || h.status === 'settled')) {
      const amt = h.paymentMethod === 'split' ? Number(h.bankAmount || 0) : (h.paymentMethod === 'bank_transfer' ? Number(h.amount || 0) : 0);
      if (amt > 0) pool.push({ sourceTable: 'petty_cash', sourceId: h.id, date: (h.createdAt || '').slice(0, 10), amount: amt, direction: 'out' });
    } else if (h.type === 'petty_to_bank' && (h.status === 'approved' || h.status === 'settled')) {
      pool.push({ sourceTable: 'petty_cash', sourceId: h.id, date: (h.createdAt || '').slice(0, 10), amount: Number(h.amount || 0), direction: 'in' });
    }
  }
  return pool;
}

// ── BANK RECONCILIATION — app routes, the sweep job and the statement upload ─────────────
// Everything above this point (the matching engine) is shared, fully-tested logic that this
// PR must not change. Everything below turns it into real D1 rows, Worker calls and HTTP
// routes for the Finance portal's Bank → Reconciliation page. KPSC's own reconciliation
// table/matcher (below) is untouched and entirely separate.

const BANK_RECON_DEFAULT_MATCH_WINDOW_DAYS = 7;

/** automations.supervisor.balance_match_window_days from the Worker's config, default 7. */
async function bankReconMatchWindowDays(env) {
  try {
    const r = await callClerkWatchdog(env, '/config');
    const w = r?.data?.config?.automations?.supervisor?.balance_match_window_days;
    if (Number.isFinite(w) && w >= 1) return w;
  } catch { /* unreachable Worker: fall back to the default window */ }
  return BANK_RECON_DEFAULT_MATCH_WINDOW_DAYS;
}

/**
 * The same five-table candidate pool buildReconciliationCandidatePool expects, read
 * straight from D1 and mapped from each table's snake_case columns to its camelCase
 * fields (see each table's CREATE TABLE in handleInit). Shared by the balance sweep and
 * the statement-upload path so there is exactly one place that does this mapping.
 */
async function fetchReconciliationCandidatePool(DB) {
  const [incomeRows, expenseRows, remittanceRows, cashRows, pettyRows] = await Promise.all([
    DB.prepare(`SELECT id, date, bank_transfer_amount FROM income`).all(),
    DB.prepare(`SELECT id, date, amount, payment_method, status, bank_amount FROM expenses`).all(),
    DB.prepare(`SELECT id, paid_date, created_at, amount, status, payment_method, bank_amount, cash_amount FROM remittances`).all(),
    DB.prepare(`SELECT id, date, type, amount, verification_status FROM cash_transactions`).all(),
    DB.prepare(`SELECT id, type, payment_method, amount, bank_amount, status, created_at FROM petty_cash`).all(),
  ]);
  return buildReconciliationCandidatePool({
    income: (incomeRows.results || []).map(r => ({
      id: r.id, date: r.date, bankTransferAmount: r.bank_transfer_amount,
    })),
    expenses: (expenseRows.results || []).map(r => ({
      id: r.id, date: r.date, amount: r.amount, paymentMethod: r.payment_method, status: r.status, bankAmount: r.bank_amount,
    })),
    remittances: (remittanceRows.results || []).map(r => ({
      id: r.id, paidDate: r.paid_date, createdAt: r.created_at, amount: r.amount, status: r.status,
      paymentMethod: r.payment_method, bankAmount: r.bank_amount, cashAmount: r.cash_amount,
    })),
    cashTransactions: (cashRows.results || []).map(r => ({
      id: r.id, date: r.date, type: r.type, amount: r.amount, verificationStatus: r.verification_status,
    })),
    pettyHistory: (pettyRows.results || []).map(r => ({
      id: r.id, type: r.type, paymentMethod: r.payment_method, amount: r.amount, bankAmount: r.bank_amount,
      status: r.status, createdAt: r.created_at,
    })),
  });
}

/** Candidates of the movement's own direction, within ±windowDays of its date — the
 * caller-side filtering matchBalanceMovement itself deliberately does not do. */
function bankReconFilterCandidates(pool, direction, date, windowDays) {
  return pool.filter(c => c.direction === direction && dateDistanceInDays(c.date, date) <= windowDays);
}

const BANK_RECON_DAY_MS = 24 * 60 * 60 * 1000;
const RECON_GROUP_OPTIONS_MAX = 5;      // "several bank lines = one record" options kept per record / per line
const BANK_RECON_REMATCH_MAX_PASSES = 10;

/**
 * Indexes `items` (each with .date and .direction) for "same direction, within ±windowDays of a
 * date" lookups — the same test as bankReconFilterCandidates, but sorted once and binary-searched
 * per lookup instead of re-parsing every date every time. Results come back in date order (ties
 * by sourceTable/sourceId/id), so callers always see them in one fixed order.
 */
function bankReconWindowIndex(items, windowDays) {
  const span = windowDays * BANK_RECON_DAY_MS;
  const byDir = new Map();
  for (const it of items || []) {
    const t = Date.parse(String(it?.date || ''));
    if (!it || !Number.isFinite(t)) continue;
    if (!byDir.has(it.direction)) byDir.set(it.direction, []);
    byDir.get(it.direction).push({ t, it, tie: `${it.sourceTable || ''}:${it.sourceId ?? ''}:${it.id ?? ''}` });
  }
  for (const arr of byDir.values()) arr.sort((a, b) => a.t - b.t || (a.tie < b.tie ? -1 : a.tie > b.tie ? 1 : 0));
  return (direction, date) => {
    const arr = byDir.get(direction);
    const t = Date.parse(String(date || ''));
    if (!arr || !Number.isFinite(t)) return [];
    let lo = 0, hi = arr.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid].t < t - span) lo = mid + 1; else hi = mid; }
    const out = [];
    for (let i = lo; i < arr.length && arr[i].t <= t + span; i++) out.push(arr[i].it);
    return out;
  };
}

/**
 * Income records whose bank transfer was typed in as several dated parts
 * (income.bank_transfer_details = [{amount,date},…]) that add up to bank_transfer_amount.
 * Returns [{ sourceTable:'income', sourceId, parts:[{amount,date}] }] — records with fewer than two
 * parts, or parts that do not add up, are left out (the normal matcher handles those).
 */
async function fetchIncomeBankTransferParts(DB) {
  const { results } = await DB.prepare(
    `SELECT id, bank_transfer_amount, bank_transfer_details FROM income WHERE bank_transfer_details LIKE '[%'`
  ).all();
  const out = [];
  for (const r of results || []) {
    const raw = safeJsonParse(r.bank_transfer_details, []);
    const parts = (Array.isArray(raw) ? raw : [])
      .map(p => ({ amount: Number(p?.amount), date: String(p?.date || '').slice(0, 10) }))
      .filter(p => Number.isFinite(p.amount) && p.amount > RECON_AMOUNT_EPSILON && /^\d{4}-\d{2}-\d{2}$/.test(p.date));
    if (parts.length < 2 || parts.length !== (Array.isArray(raw) ? raw.length : 0)) continue;
    const total = parts.reduce((s, p) => s + p.amount, 0);
    if (Math.abs(total - Number(r.bank_transfer_amount || 0)) > RECON_AMOUNT_EPSILON) continue;
    out.push({ sourceTable: 'income', sourceId: r.id, parts });
  }
  return out;
}

/**
 * Pure: pairs each record's dated parts with open bank lines — same amount, 'in', within
 * ±windowDays of the part's own date. A record is matched only when EVERY part has exactly one
 * best line (closest date; a tie, or a line wanted by two parts/records, makes it ambiguous and the
 * record is left alone). Returns [{ record:{sourceTable,sourceId}, lineIds }].
 */
function findDetailPartGroups(openLines, records, windowDays = BANK_RECON_DEFAULT_MATCH_WINDOW_DAYS) {
  const lines = (openLines || []).filter(l => l && l.direction === 'in');
  const dayDiff = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / BANK_RECON_DAY_MS;
  const picks = [];
  for (const rec of records || []) {
    const rk = bankReconRefKey(rec);
    const chosen = [];
    let ok = true;
    for (const part of rec.parts || []) {
      const near = lines
        .filter(l => !l.rejectedKeys?.has?.(rk) && Math.abs(Number(l.amount) - part.amount) <= RECON_AMOUNT_EPSILON
          && dayDiff(l.date, part.date) <= windowDays && !chosen.includes(l.id))
        .map(l => ({ l, d: dayDiff(l.date, part.date) }))
        .sort((a, b) => a.d - b.d);
      if (!near.length || (near.length > 1 && near[0].d === near[1].d)) { ok = false; break; }
      chosen.push(near[0].l.id);
    }
    if (ok && chosen.length >= 2) picks.push({ record: { sourceTable: rec.sourceTable, sourceId: rec.sourceId }, lineIds: chosen });
  }
  // A line claimed by two records is ambiguous: drop all claimants.
  const claims = new Map();
  for (const p of picks) for (const id of p.lineIds) claims.set(id, (claims.get(id) || 0) + 1);
  return picks.filter(p => p.lineIds.every(id => claims.get(id) === 1));
}

/**
 * Many-to-one matching: several bank lines that together are ONE app record (e.g. a ₦50,000
 * income that arrived as two transfers, ₦30,000 + ₦20,000). Pure and deterministic.
 *
 * `openLines`: bank lines still open (unrecorded / needs_attention), each { id, date, amount,
 * direction, source?, rejectedKeys? } — `source` keeps lines from different feeds (statement
 * photos vs balance pings, which can describe the same movement twice) out of one group;
 * `rejectedKeys` ('table:id') are records the user already unmatched from that line.
 * `candidates`: UNUSED app records { sourceTable, sourceId, date, amount, direction }.
 *
 * For each record, every combination of 2..RECON_MAX_COMBO_SIZE open lines of its direction,
 * each within ±windowDays of the record, whose amounts sum to the record's (RECON_AMOUNT_EPSILON)
 * — searched over the RECON_MAX_CANDIDATES lines closest in date, via findMatchingCombinations.
 * A group is accepted automatically only when it is unambiguous:
 *   - the record has exactly one valid line-combination, and
 *   - none of its lines is part of a valid combination for any other record, and
 *   - none of its lines has its own one-to-one / one-to-many match among `candidates`, and
 *   - the record itself isn't part of any open line's own one-to-many match.
 * Everything else that adds up comes back as review options, attached to each line involved.
 *
 * Returns { groups: [{ record, lineIds, total }], options: { [lineId]: [{ type: 'group',
 * record: { sourceTable, sourceId, amount, date }, lineIds, total }] } } (≤ RECON_GROUP_OPTIONS_MAX per line).
 */
function findManyToOneMatches(openLines, candidates, windowDays = BANK_RECON_DEFAULT_MATCH_WINDOW_DAYS) {
  const keyOf = bankReconRefKey;
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const lines = (Array.isArray(openLines) ? openLines : [])
    .filter(l => l && l.id != null && (l.direction === 'in' || l.direction === 'out')
      && Number.isFinite(Number(l.amount)) && Number(l.amount) > RECON_AMOUNT_EPSILON)
    .map(l => ({
      id: String(l.id), date: String(l.date || '').slice(0, 10), amount: Number(l.amount), direction: l.direction,
      source: l.source ?? '', rejected: new Set(l.rejectedKeys || []),
    }))
    .sort((a, b) => cmp(a.date, b.date) || cmp(a.id, b.id));
  const records = (Array.isArray(candidates) ? candidates : [])
    .filter(c => c && c.sourceTable && c.sourceId != null && c.sourceId !== '' && (c.direction === 'in' || c.direction === 'out')
      && Number.isFinite(Number(c.amount)) && Number(c.amount) > RECON_AMOUNT_EPSILON)
    .map(c => ({ sourceTable: c.sourceTable, sourceId: c.sourceId, date: String(c.date || '').slice(0, 10), amount: Number(c.amount), direction: c.direction }))
    .sort((a, b) => cmp(a.date, b.date) || cmp(keyOf(a), keyOf(b)));
  const recordsNear = bankReconWindowIndex(records, windowDays);
  const linesNear = bankReconWindowIndex(lines, windowDays);

  // The one-to-many view: which lines a record (or records) could explain on their own, and which
  // records take part in any such explanation.
  const linesWithOwnMatch = new Set(), recordsInLineMatch = new Set();
  for (const l of lines) {
    const pool = recordsNear(l.direction, l.date).filter(c => !l.rejected.has(keyOf(c)));
    for (const combo of findMatchingCombinations(l.amount, pool, l.date)) {
      linesWithOwnMatch.add(l.id);
      for (const c of combo.items) recordsInLineMatch.add(keyOf(c));
    }
  }

  const perRecord = [];
  const recordsOfLine = new Map(); // line id -> Set of record keys it can help make up
  for (const r of records) {
    const rk = keyOf(r);
    const near = linesNear(r.direction, r.date).filter(l => !l.rejected.has(rk));
    if (near.length < 2) continue;
    const bySource = new Map();
    for (const l of near) {
      if (!bySource.has(l.source)) bySource.set(l.source, []);
      bySource.get(l.source).push(l);
    }
    const combos = [];
    for (const group of bySource.values()) {
      if (group.length < 2) continue;
      for (const c of findMatchingCombinations(r.amount, group, r.date)) if (c.items.length >= 2) combos.push(c);
    }
    if (!combos.length) continue;
    combos.sort((a, b) => a.totalDateDistance - b.totalDateDistance || a.items.length - b.items.length);
    for (const c of combos) {
      for (const l of c.items) {
        if (!recordsOfLine.has(l.id)) recordsOfLine.set(l.id, new Set());
        recordsOfLine.get(l.id).add(rk);
      }
    }
    perRecord.push({ record: r, rk, combos });
  }

  const lineOrder = new Map(lines.map((l, i) => [l.id, i]));
  const describe = (r, c) => ({
    type: 'group',
    record: { sourceTable: r.sourceTable, sourceId: r.sourceId, amount: r.amount, date: r.date },
    lineIds: c.items.map(l => l.id).sort((a, b) => lineOrder.get(a) - lineOrder.get(b)),
    total: Math.round(c.items.reduce((s, l) => s + Math.round(l.amount * 100), 0)) / 100,
  });
  const groups = [];
  const optionsByLine = new Map();
  for (const { record, rk, combos } of perRecord) {
    const only = combos.length === 1 ? combos[0] : null;
    const unambiguous = only && !recordsInLineMatch.has(rk)
      && only.items.every(l => !linesWithOwnMatch.has(l.id) && recordsOfLine.get(l.id).size === 1);
    if (unambiguous) {
      const { record: rec, lineIds, total } = describe(record, only);
      groups.push({ record: rec, lineIds, total });
      continue;
    }
    for (const c of combos.slice(0, RECON_GROUP_OPTIONS_MAX)) {
      const opt = describe(record, c);
      for (const id of opt.lineIds) {
        if (!optionsByLine.has(id)) optionsByLine.set(id, []);
        optionsByLine.get(id).push({ opt, d: c.totalDateDistance, n: c.items.length });
      }
    }
  }
  const options = {};
  for (const [id, list] of optionsByLine) {
    options[id] = list.sort((a, b) => a.d - b.d || a.n - b.n).slice(0, RECON_GROUP_OPTIONS_MAX).map(x => x.opt);
  }
  return { groups, options };
}

// Access Bank alert emails and app screenshots ("Recent Transactions": Date, Narrative, a red
// arrow for Type, Amount) don't reliably show which way money moved. The owner's rule: debits are
// transfers out, cheque / Remita payments and bank charges; everything else is a credit.
// Word-boundary, case-insensitive. `generic` words can also turn up in a sender's own remark on an
// incoming transfer ("TRF FROM JOHN/school fees", "pastor in charge"), so they don't count on a
// transfer FROM someone — the charge-only terms (VAT, stamp duty, commission, SMS alert) still do.
const NARRATION_DEBIT_RULES = [
  // transfers out — but not a transfer TO the parish itself (someone paying the church)
  { re: /\b(?:TRF|TRANSFER)[\s\-/]*TO\b(?![\s\-/]*RCCG[\s\-/]*KINGDOM)/i },
  // cheque payments — a cheque paid IN (deposit / lodgement) is a credit
  { re: /^(?!.*\b(?:DEP(?:OSIT)?|LODG(?:E|EMENT)?)\b).*\bCHQ\b/i },
  { re: /\bREMITA\b/i },                                      // Remita payments
  { re: /\bCOMMISSION\b/i },                                  // bank charges ↓
  { re: /\bVAT\b/i },
  { re: /\bSTAMP[\s\-]*DUTY\b/i },
  { re: /\bSMS[\s\-]*ALERTS?\b/i },
  { re: /\bEMTL\b/i },                                        // electronic money transfer levy
  { re: /\b(?:ACCOUNT|ACCT|A\/C)\.?[\s\-]*MAINT(?:ENANCE)?\b/i },
  { re: /\bDUTY\b/i, generic: true },
  { re: /\bCHARGES?\b/i, generic: true },
  { re: /\bCHGS?\b/i, generic: true },
  { re: /\bFEES?\b/i, generic: true },
];
const NARRATION_INCOMING_TRANSFER_RE = /\b(?:TRF|TRANSFER)[\s\-/]*FROM\b/i;

/** 'out' or 'in' for a statement line, from its narration alone (see NARRATION_DEBIT_RULES). */
function inferDirectionFromNarration(narration) {
  const n = String(narration || '');
  const incomingTransfer = NARRATION_INCOMING_TRANSFER_RE.test(n);
  return NARRATION_DEBIT_RULES.some(rule => (!rule.generic || !incomingTransfer) && rule.re.test(n)) ? 'out' : 'in';
}

/**
 * For a page whose direction is only shown by icons/colours (or not at all): moves each row's
 * amount to the debit or credit side inferDirectionFromNarration says. Rows with an unreadable
 * amount, no amount, or an amount on both sides are left exactly as read, so verification still
 * rejects them.
 */
function applyNarrationDirections(page) {
  for (const row of page?.rows || []) {
    const d = row.debit, c = row.credit;
    if (!Number.isFinite(d) || !Number.isFinite(c) || (d > 0 && c > 0)) continue;
    const amount = d > 0 ? d : c;
    if (!(amount > 0)) continue;
    const out = inferDirectionFromNarration(row.narration) === 'out';
    row.debit = out ? amount : 0;
    row.credit = out ? 0 : amount;
  }
  return page;
}

async function insertBankReconEntry(DB, { balanceHistoryId, date, amount, direction, status, matchedRefs, candidates, narration }) {
  const id = newId('brc');
  await DB.prepare(
    `INSERT INTO bank_recon_entries (id,balance_history_id,date,amount,direction,status,matched_refs_json,candidates_json,narration) VALUES (?,?,?,?,?,?,?,?,?)`
  ).bind(id, balanceHistoryId, date, amount, direction, status, JSON.stringify(matchedRefs || []), JSON.stringify(candidates || []), narration || '').run();
  return id;
}

function bankReconEntryFromRow(row) {
  return {
    id: row.id,
    balanceHistoryId: row.balance_history_id,
    date: row.date,
    amount: row.amount,
    direction: row.direction,
    status: row.status,
    matchedRefs: safeJsonParse(row.matched_refs_json, []),
    candidates: safeJsonParse(row.candidates_json, []),
    narration: cleanStatementNarration(row.narration),
    resolvedBy: row.resolved_by || '',
    resolvedAt: row.resolved_at || '',
    createdAt: row.created_at,
  };
}

const bankReconRefKey = (r) => `${r.sourceTable}:${r.sourceId}`;

/**
 * Keys ('sourceTable:sourceId') of every app record already ticked off against a bank line —
 * i.e. referenced in matched_refs_json of an 'auto' or 'resolved' entry. One app record can
 * only ever explain one bank line, so these are removed from the candidate pool before
 * matching. Refs that only appear in a needs_attention entry's candidates_json are NOT
 * counted (nothing has been decided for them yet). `exclude` (an entry id, or a Set/array of
 * them) skips entries — used by resolve, so an entry (or the group it is leaving) never
 * conflicts with itself.
 *
 * Grouped lines ("several bank lines = one record") all reference their record with the same
 * groupId: that is ONE use of the record, legitimately shared by every member of the group, and
 * the record is still excluded from all other matching. The map holds each key once, pointing
 * at the first entry that uses it.
 */
async function bankReconUsedRefKeys(DB, exclude = null) {
  const skip = new Set(exclude == null ? [] : typeof exclude === 'string' ? [exclude] : [...exclude]);
  const { results } = await DB.prepare(
    `SELECT id, matched_refs_json FROM bank_recon_entries WHERE status IN ('auto','resolved') ORDER BY date, id`
  ).all();
  const used = new Map(); // key -> entry id that uses it
  for (const row of results || []) {
    if (skip.has(row.id)) continue;
    for (const r of safeJsonParse(row.matched_refs_json, []) || []) {
      if (r && r.sourceTable && r.sourceId && !used.has(bankReconRefKey(r))) used.set(bankReconRefKey(r), row.id);
    }
  }
  return used;
}

/** The groupId a set of matched refs belongs to ('' when the line isn't part of a group). */
function bankReconGroupIdOf(refs) {
  return (Array.isArray(refs) ? refs : []).map(r => r?.groupId).find(g => typeof g === 'string' && g) || '';
}

/** Ids of every entry whose matched refs carry `groupId`, sorted. */
async function bankReconGroupMemberIds(DB, groupId) {
  if (!groupId) return [];
  const { results } = await DB.prepare(`SELECT id, matched_refs_json FROM bank_recon_entries WHERE matched_refs_json LIKE ?`)
    .bind(`%${groupId}%`).all();
  return (results || []).filter(r => bankReconGroupIdOf(safeJsonParse(r.matched_refs_json, [])) === groupId).map(r => r.id).sort();
}

// rejected_refs_json: records the user unmatched from a line, so re-matching never pairs them
// again (otherwise "unmatch" would be undone by the very next re-matching pass). Added lazily
// so a database created before this column existed keeps working without a re-init.
const _bankReconColumnsReady = new WeakSet(); // per database binding
async function ensureBankReconColumns(DB) {
  if (_bankReconColumnsReady.has(DB)) return;
  const { results } = await DB.prepare(`PRAGMA table_info(bank_recon_entries)`).all();
  if (!(results || []).some(r => r.name === 'rejected_refs_json')) {
    try {
      await DB.prepare(`ALTER TABLE bank_recon_entries ADD COLUMN rejected_refs_json TEXT DEFAULT '[]'`).run();
    } catch { /* added by a concurrent request */ }
  }
  _bankReconColumnsReady.add(DB);
}

/**
 * Puts entries back to 'unrecorded' with no refs or review options (one transaction). With
 * `rejectRefs`, the records each one was matched to are remembered on it (rejected_refs_json),
 * so automatic re-matching never pairs that line with them again.
 */
async function bankReconReleaseEntries(DB, ids, rejectRefs = false) {
  if (!ids || !ids.length) return;
  await ensureBankReconColumns(DB);
  const stmts = [];
  for (const id of ids) {
    const row = await DB.prepare(`SELECT matched_refs_json, rejected_refs_json FROM bank_recon_entries WHERE id=?`).bind(id).first();
    if (!row) continue;
    const rejected = (safeJsonParse(row.rejected_refs_json, []) || []).filter(r => r && r.sourceTable && r.sourceId);
    if (rejectRefs) {
      const have = new Set(rejected.map(bankReconRefKey));
      for (const r of safeJsonParse(row.matched_refs_json, []) || []) {
        if (r && r.sourceTable && r.sourceId && !have.has(bankReconRefKey(r))) {
          rejected.push({ sourceTable: r.sourceTable, sourceId: r.sourceId });
          have.add(bankReconRefKey(r));
        }
      }
    }
    stmts.push(DB.prepare(
      `UPDATE bank_recon_entries SET status='unrecorded', matched_refs_json='[]', candidates_json='[]', resolved_by='', resolved_at=NULL, rejected_refs_json=? WHERE id=?`
    ).bind(JSON.stringify(rejected), id));
  }
  if (stmts.length) await DB.batch(stmts);
}

/**
 * Re-matches every open bank line (unrecorded / needs_attention — never ignored, auto or
 * resolved) against the CURRENT candidate pool minus records already used, so a record typed in
 * after the bank line arrived gets matched, and review options that point at a record used
 * elsewhere disappear. Deterministic: lines are processed by date, then id.
 *   (a) one-to-many per line (matchBalanceMovement): auto when confident, needs_attention with
 *       fresh options, unrecorded when nothing adds up. Each auto match's records are taken out of
 *       the pool straight away, and the pass repeats until no new auto match appears — so every
 *       remaining line's options are computed against the final pool (none can be stale).
 *   (b) many-to-one over the lines still open (findManyToOneMatches): unambiguous groups become
 *       'auto' with a shared groupId; other groups that add up are attached as review options
 *       (an unrecorded line with such an option becomes needs_attention).
 * Writes are conditional on the line still being open, and a group is written all-or-nothing.
 * Returns { autoMatched, groupsMatched, stillOpen }.
 */
async function rematchOpenBankReconEntries(DB, windowDays = BANK_RECON_DEFAULT_MATCH_WINDOW_DAYS) {
  const counts = { autoMatched: 0, groupsMatched: 0, stillOpen: 0 };
  await ensureBankReconColumns(DB);
  const { results: openRows } = await DB.prepare(
    `SELECT id, balance_history_id, date, amount, direction, status, matched_refs_json, candidates_json, rejected_refs_json
       FROM bank_recon_entries WHERE status IN ('unrecorded','needs_attention') ORDER BY date, id`
  ).all();
  if (!openRows || !openRows.length) return counts; // keeps GET cheap when everything is settled

  const pool = await fetchReconciliationCandidatePool(DB);
  const used = await bankReconUsedRefKeys(DB);
  const near = bankReconWindowIndex(pool, windowDays);
  const lines = openRows.map(r => ({
    id: r.id, date: String(r.date || '').slice(0, 10), amount: Number(r.amount || 0), direction: r.direction,
    source: String(r.balance_history_id || '').startsWith('stmt:') ? 'statement' : 'balance',
    rejectedKeys: new Set((safeJsonParse(r.rejected_refs_json, []) || []).filter(x => x && x.sourceTable && x.sourceId).map(bankReconRefKey)),
    old: r, status: 'unrecorded', matchedRefs: [], candidates: [], groupId: '',
  }));
  const freeFor = (l) => near(l.direction, l.date)
    .filter(c => !used.has(bankReconRefKey(c)) && !l.rejectedKeys.has(bankReconRefKey(c)));
  const toOption = (combo) => combo.map(m => ({ sourceTable: m.sourceTable, sourceId: m.sourceId, amount: m.amount, date: m.date }));

  // (a) one-to-many, repeated until stable.
  let pending = lines;
  for (let pass = 0; pass < BANK_RECON_REMATCH_MAX_PASSES && pending.length; pass++) {
    let newAuto = false;
    for (const l of pending) {
      const result = l.amount > RECON_AMOUNT_EPSILON ? matchBalanceMovement(l, freeFor(l)) : { status: 'unrecorded', matches: [] };
      if (result.status === 'auto') {
        l.status = 'auto';
        l.matchedRefs = result.matches.map(m => ({ sourceTable: m.sourceTable, sourceId: m.sourceId }));
        l.candidates = [];
        for (const r of l.matchedRefs) used.set(bankReconRefKey(r), l.id);
        newAuto = true;
      } else {
        l.status = result.status;
        l.candidates = result.status === 'needs_attention' ? result.matches.slice(0, 5).map(toOption) : [];
      }
    }
    pending = pending.filter(l => l.status !== 'auto');
    if (!newAuto) break;
  }
  // Only reachable if the pass cap was hit: never leave an option naming a record used elsewhere.
  for (const l of pending) {
    if (l.status !== 'needs_attention') continue;
    l.candidates = l.candidates.filter(combo => combo.every(m => !used.has(bankReconRefKey(m))));
    if (!l.candidates.length) l.status = 'unrecorded';
  }

  // (b0) a Sunday/other record whose bank transfer was entered as several dated parts (e.g. a late
  // ₦5,000 + today's ₦3,000): match each part to its own bank line, whatever the gap between dates.
  const byId = new Map(lines.map(l => [l.id, l]));
  let detailGroups = [];
  try {
    const partRecords = (await fetchIncomeBankTransferParts(DB)).filter(r => !used.has(bankReconRefKey(r)));
    detailGroups = findDetailPartGroups(pending, partRecords, windowDays);
  } catch (e) { console.error('[bank-recon] part matching failed:', e?.message || e); }
  const detailLineIds = new Set(detailGroups.flatMap(g => g.lineIds));
  const detailRecordKeys = new Set(detailGroups.map(g => bankReconRefKey(g.record)));
  pending = pending.filter(l => !detailLineIds.has(l.id));

  // (b) many-to-one over the lines still open.
  const m2o = findManyToOneMatches(pending, pool.filter(c => !used.has(bankReconRefKey(c)) && !detailRecordKeys.has(bankReconRefKey(c))), windowDays);
  m2o.groups = [...detailGroups, ...m2o.groups];
  for (const g of m2o.groups) {
    const groupId = 'grp_' + [...g.lineIds].sort()[0]; // deterministic: a line is in at most one group
    for (const id of g.lineIds) {
      const l = byId.get(id);
      l.status = 'auto';
      l.matchedRefs = [{ sourceTable: g.record.sourceTable, sourceId: g.record.sourceId, groupId }];
      l.candidates = [];
      l.groupId = groupId;
    }
    used.set(bankReconRefKey(g.record), g.lineIds[0]);
  }
  for (const [id, opts] of Object.entries(m2o.options)) {
    const l = byId.get(id);
    if (!l || l.status === 'auto') continue;
    l.candidates = [...l.candidates, ...opts];
    l.status = 'needs_attention';
  }

  // Write back only what changed; never overwrite a line someone resolved/ignored meanwhile.
  const updateSql = `UPDATE bank_recon_entries SET status=?, matched_refs_json=?, candidates_json=? WHERE id=? AND status IN ('unrecorded','needs_attention')`;
  const changed = l => !(l.status === l.old.status && JSON.stringify(l.matchedRefs) === (l.old.matched_refs_json || '[]')
    && JSON.stringify(l.candidates) === (l.old.candidates_json || '[]'));
  const writeAll = async (ls) => {
    if (!ls.length) return [];
    const res = await DB.batch(ls.map(l => DB.prepare(updateSql).bind(l.status, JSON.stringify(l.matchedRefs), JSON.stringify(l.candidates), l.id)));
    return (res || []).map(r => r?.meta?.changes ?? 1);
  };
  const singles = lines.filter(l => !l.groupId && changed(l));
  const singleChanges = await writeAll(singles);
  singles.forEach((l, i) => { if (l.status === 'auto' && singleChanges[i] > 0) counts.autoMatched++; });
  for (const g of m2o.groups) {
    const members = g.lineIds.map(id => byId.get(id));
    const memberChanges = await writeAll(members);
    if (memberChanges.every(n => n > 0)) { counts.groupsMatched++; continue; }
    // A member was settled by someone else meanwhile: undo the half-written group.
    const written = members.filter((_, i) => memberChanges[i] > 0);
    if (written.length) {
      await DB.batch(written.map(l => DB.prepare(
        `UPDATE bank_recon_entries SET status='unrecorded', matched_refs_json='[]', candidates_json='[]' WHERE id=? AND status='auto'`
      ).bind(l.id)));
    }
  }
  counts.stillOpen = lines.filter(l => l.status !== 'auto').length;
  return counts;
}

/** rematchOpenBankReconEntries for the after-the-fact callers: a failure is logged, never
 * allowed to fail the request that already did its real work. Null on failure. */
async function bankReconRematchQuietly(DB, windowDays = BANK_RECON_DEFAULT_MATCH_WINDOW_DAYS) {
  try {
    return await rematchOpenBankReconEntries(DB, windowDays);
  } catch (e) {
    console.error('[bank-recon] re-matching open lines failed:', e?.message || e);
    return null;
  }
}

// Per-table lookup for matchedDetails: the columns to read and how to turn a row into the
// { date, amount, description } shown next to a matched bank line. Amounts mirror
// buildReconciliationCandidatePool (the bank-side part of a split payment), so the figure
// shown is the one that was actually matched.
// recordedBy on the bank-charge expenses a statement upload files by itself (handleBankReconStatement).
const BANK_RECON_AUTO_CHARGE_RECORDER = 'AI Statement Upload';

/**
 * A matched line whose app record was deleted (e.g. the owner removed a wrongly auto-filed
 * charge on the Expenses page) no longer explains anything: put it back to 'unrecorded' so it
 * shows up again and can be matched or recorded afresh.
 */
async function bankReconReleaseOrphans(DB) {
  const { results } = await DB.prepare(
    `SELECT id, matched_refs_json FROM bank_recon_entries WHERE status IN ('auto','resolved')`
  ).all();
  const rows = (results || []).map(r => ({ id: r.id, refs: (safeJsonParse(r.matched_refs_json, []) || []).filter(x => x && x.sourceTable && x.sourceId) }));
  const idsByTable = new Map();
  for (const r of rows) for (const ref of r.refs) {
    if (!BANK_RECON_DETAIL_LOOKUPS[ref.sourceTable]) continue;
    if (!idsByTable.has(ref.sourceTable)) idsByTable.set(ref.sourceTable, new Set());
    idsByTable.get(ref.sourceTable).add(String(ref.sourceId));
  }
  const existing = new Set();
  for (const [table, idSet] of idsByTable) {
    const ids = [...idSet];
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const { results: found } = await DB.prepare(`SELECT id FROM ${table} WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
      for (const f of found || []) existing.add(`${table}:${f.id}`);
    }
  }
  const orphans = rows.filter(r => r.refs.some(ref => BANK_RECON_DETAIL_LOOKUPS[ref.sourceTable] && !existing.has(bankReconRefKey(ref))))
    .map(r => r.id);
  if (orphans.length) await bankReconReleaseEntries(DB, orphans, false);
  return orphans.length;
}

/** Removes the bank-charge expense a statement upload recorded by itself, and reopens the line. */
async function unrecordBankReconCharge(DB, id) {
  const row = await DB.prepare(`SELECT id, matched_refs_json FROM bank_recon_entries WHERE id=?`).bind(id).first();
  if (!row) return err('Bank reconciliation entry not found', 404);
  const expenseIds = (safeJsonParse(row.matched_refs_json, []) || [])
    .filter(r => r && r.sourceTable === 'expenses' && r.sourceId).map(r => String(r.sourceId));
  const deletedExpenseIds = [];
  for (const eid of expenseIds) {
    const exp = await DB.prepare(`SELECT id FROM expenses WHERE id=? AND recorded_by=? AND category='bank'`)
      .bind(eid, BANK_RECON_AUTO_CHARGE_RECORDER).first();
    if (!exp) continue;
    await deleteExpense(DB, eid);
    deletedExpenseIds.push(eid);
  }
  if (!deletedExpenseIds.length) return err('This bank line has no automatically recorded charge to remove.', 400);
  await bankReconReleaseEntries(DB, [id], false);
  await bankReconRematchQuietly(DB);
  const updated = await DB.prepare(`SELECT * FROM bank_recon_entries WHERE id=?`).bind(id).first();
  return ok({ ...bankReconEntryFromRow(updated), deletedExpenseIds });
}

const BANK_RECON_DETAIL_LOOKUPS = {
  income: {
    cols: 'id, date, bank_transfer_amount, source, donor_name, notes',
    map: r => ({ date: (r.date || '').slice(0, 10), amount: Number(r.bank_transfer_amount || 0),
      description: r.donor_name ? `${r.source || 'income'}: ${r.donor_name}` : (r.notes || r.source || '') }),
  },
  expenses: {
    cols: 'id, date, amount, payment_method, bank_amount, description, recorded_by',
    map: r => ({ date: (r.date || '').slice(0, 10),
      amount: Number((r.payment_method === 'split' ? r.bank_amount : r.amount) || 0), description: r.description || '',
      autoRecorded: r.recorded_by === BANK_RECON_AUTO_CHARGE_RECORDER }),
  },
  remittances: {
    cols: 'id, paid_date, created_at, amount, payment_method, bank_amount, cash_amount, label, notes',
    map: r => ({ date: (r.paid_date || r.created_at || '').slice(0, 10),
      amount: Number(splitRemittancePaid({ amount: r.amount, paymentMethod: r.payment_method, bankAmount: r.bank_amount, cashAmount: r.cash_amount }).bank || 0),
      description: r.label || r.notes || '' }),
  },
  cash_transactions: {
    cols: 'id, date, amount, type, description',
    map: r => ({ date: (r.date || '').slice(0, 10), amount: Number(r.amount || 0), description: r.description || r.type || '' }),
  },
  petty_cash: {
    cols: 'id, created_at, amount, payment_method, bank_amount, purpose, notes',
    map: r => ({ date: (r.created_at || '').slice(0, 10),
      amount: Number((r.payment_method === 'split' ? r.bank_amount : r.amount) || 0), description: r.purpose || r.notes || '' }),
  },
};

async function getBankReconEntries(DB) {
  // Keep the review current: a record typed in after its bank line arrived is matched now, and
  // options naming a record used elsewhere disappear. No-op (one cheap query) when nothing is open.
  try { await bankReconReleaseOrphans(DB); } catch (e) { console.error('[bank-recon] orphan release failed:', e?.message || e); }
  await bankReconRematchQuietly(DB);
  const { results } = await DB.prepare(`SELECT * FROM bank_recon_entries ORDER BY date DESC, created_at DESC`).all();
  const entries = (results || []).map(bankReconEntryFromRow);
  const groupSizes = new Map();
  for (const e of entries) {
    const g = bankReconGroupIdOf(e.matchedRefs);
    if (!g) continue;
    e.groupId = g;
    groupSizes.set(g, (groupSizes.get(g) || 0) + 1);
  }
  for (const e of entries) if (e.groupId) e.groupSize = groupSizes.get(e.groupId);

  // One IN (...) query per source table (chunked under D1's 100-bound-parameter limit),
  // never one query per ref.
  const idsByTable = new Map();
  for (const e of entries) {
    for (const r of Array.isArray(e.matchedRefs) ? e.matchedRefs : []) {
      if (!r || !BANK_RECON_DETAIL_LOOKUPS[r.sourceTable] || !r.sourceId) continue;
      if (!idsByTable.has(r.sourceTable)) idsByTable.set(r.sourceTable, new Set());
      idsByTable.get(r.sourceTable).add(String(r.sourceId));
    }
  }
  const details = new Map(); // 'table:id' -> detail
  for (const [table, idSet] of idsByTable) {
    const { cols, map } = BANK_RECON_DETAIL_LOOKUPS[table];
    const ids = [...idSet];
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const { results: rows } = await DB.prepare(
        `SELECT ${cols} FROM ${table} WHERE id IN (${chunk.map(() => '?').join(',')})`
      ).bind(...chunk).all();
      for (const row of rows || []) details.set(`${table}:${row.id}`, { sourceTable: table, sourceId: row.id, ...map(row) });
    }
  }
  for (const e of entries) {
    e.matchedDetails = (Array.isArray(e.matchedRefs) ? e.matchedRefs : []).map(r =>
      details.get(bankReconRefKey(r)) || { sourceTable: r?.sourceTable, sourceId: r?.sourceId, missing: true });
    e.autoRecordedCharge = e.matchedDetails.some(d => d && d.autoRecorded);
  }
  return ok(entries);
}

async function resolveBankReconEntry(DB, authz, id, body) {
  const row = await DB.prepare(`SELECT id, matched_refs_json FROM bank_recon_entries WHERE id=?`).bind(id).first();
  if (!row) return err('Bank reconciliation entry not found', 404);
  if (body?.groupOption) return await resolveBankReconGroupOption(DB, authz, row, body.groupOption);
  const addNew = !!body?.addNew;
  const chosenRefs = Array.isArray(body?.chosenRefs)
    ? body.chosenRefs.filter(r => r && r.sourceTable && r.sourceId).map(r => ({ sourceTable: String(r.sourceTable), sourceId: String(r.sourceId) }))
    : [];
  if (!addNew && chosenRefs.length === 0) return err('chosenRefs is required (or set addNew:true, or groupOption)', 400);
  // A line that was part of a group leaves it: the rest of that group goes back to 'unrecorded'
  // (and is re-matched below), so its record no longer counts as used by that group.
  const groupMembers = await bankReconGroupMemberIds(DB, bankReconGroupIdOf(safeJsonParse(row.matched_refs_json, [])));
  if (!addNew) {
    // One app record can only explain one bank line (or one group of lines).
    const used = await bankReconUsedRefKeys(DB, new Set([id, ...groupMembers]));
    const clash = chosenRefs.find(r => used.has(bankReconRefKey(r)));
    if (clash) {
      return err(`That record (${clash.sourceTable} ${clash.sourceId}) is already matched to another bank line `
        + `(entry ${used.get(bankReconRefKey(clash))}). Unmatch that line first if this is the right one.`, 409);
    }
  }
  await bankReconReleaseEntries(DB, groupMembers.filter(m => m !== id));
  const now = new Date().toISOString();
  await DB.prepare(`UPDATE bank_recon_entries SET status='resolved', matched_refs_json=?, resolved_by=?, resolved_at=? WHERE id=?`)
    .bind(JSON.stringify(addNew ? [] : chosenRefs), authz?.finance?.name || authz?.finance?.id || '', now, id).run();
  await bankReconRematchQuietly(DB);
  const updated = await DB.prepare(`SELECT * FROM bank_recon_entries WHERE id=?`).bind(id).first();
  return ok(bankReconEntryFromRow(updated));
}

const BANK_RECON_GROUP_RESOLVE_MAX_LINES = 20;

/**
 * Resolves "these bank lines together are that one record" (body.groupOption = { sourceTable,
 * sourceId, lineIds }). Everything is re-checked on the server, never trusted from the client:
 * the lines (which must include this one) exist, are all still open and all the same direction;
 * the record is a real bank-touching record of that direction that no other line already uses;
 * and the lines add up to the record's bank amount (in kobo, within RECON_AMOUNT_EPSILON).
 * Then every line becomes 'resolved' with one shared groupId, in a single UPDATE.
 */
async function resolveBankReconGroupOption(DB, authz, row, opt) {
  const sourceTable = String(opt?.sourceTable || '').trim();
  const sourceId = String(opt?.sourceId ?? '').trim();
  const lineIds = [...new Set((Array.isArray(opt?.lineIds) ? opt.lineIds : []).map(x => String(x ?? '').trim()).filter(Boolean))];
  if (!sourceTable || !sourceId) return err('groupOption needs the record\'s sourceTable and sourceId', 400);
  if (lineIds.length < 2) return err('groupOption.lineIds needs at least two bank lines', 400);
  if (lineIds.length > BANK_RECON_GROUP_RESOLVE_MAX_LINES) return err(`groupOption.lineIds can have at most ${BANK_RECON_GROUP_RESOLVE_MAX_LINES} bank lines`, 400);
  if (!lineIds.includes(row.id)) return err('groupOption.lineIds must include this bank line', 400);

  const marks = lineIds.map(() => '?').join(',');
  const { results: lineRows } = await DB.prepare(`SELECT id, amount, direction, status FROM bank_recon_entries WHERE id IN (${marks})`)
    .bind(...lineIds).all();
  if ((lineRows || []).length !== lineIds.length) return err('One or more of those bank lines no longer exist', 404);
  const settled = lineRows.find(r => r.status !== 'unrecorded' && r.status !== 'needs_attention');
  if (settled) return err(`Bank line ${settled.id} is already ${settled.status} — only open bank lines can be grouped. Refresh and try again.`, 409);
  const direction = lineRows[0].direction;
  if (lineRows.some(r => r.direction !== direction)) return err('Those bank lines are not all money in (or all money out)', 400);

  const pool = await fetchReconciliationCandidatePool(DB);
  const record = pool.find(c => c.sourceTable === sourceTable && String(c.sourceId) === sourceId);
  if (!record) return err(`That record (${sourceTable} ${sourceId}) was not found among the records that touch the bank`, 404);
  if (record.direction !== direction) {
    return err(`That record is money ${record.direction}, but those bank lines are money ${direction}`, 400);
  }
  const totalKobo = lineRows.reduce((s, r) => s + Math.round(Number(r.amount || 0) * 100), 0);
  const recordKobo = Math.round(Number(record.amount || 0) * 100);
  if (Math.abs(totalKobo - recordKobo) > Math.round(RECON_AMOUNT_EPSILON * 100)) {
    return err(`Those bank lines add up to ₦${(totalKobo / 100).toLocaleString('en-NG')}, but the record is `
      + `₦${(recordKobo / 100).toLocaleString('en-NG')} — they don't match.`, 400);
  }
  const used = await bankReconUsedRefKeys(DB);
  const key = bankReconRefKey(record);
  if (used.has(key)) {
    return err(`That record (${sourceTable} ${sourceId}) is already matched to another bank line `
      + `(entry ${used.get(key)}). Unmatch that line first if this is the right one.`, 409);
  }

  const groupId = 'grp_' + [...lineIds].sort()[0];
  const refsJson = JSON.stringify([{ sourceTable: record.sourceTable, sourceId: record.sourceId, groupId }]);
  const res = await DB.prepare(
    `UPDATE bank_recon_entries SET status='resolved', matched_refs_json=?, candidates_json='[]', resolved_by=?, resolved_at=?
      WHERE id IN (${marks}) AND status IN ('unrecorded','needs_attention')`
  ).bind(refsJson, authz?.finance?.name || authz?.finance?.id || '', new Date().toISOString(), ...lineIds).run();
  const changes = res?.meta?.changes ?? lineIds.length;
  if (changes !== lineIds.length) {
    // A line was settled by someone else between the checks and the write: undo, never half-group.
    await bankReconReleaseEntries(DB, await bankReconGroupMemberIds(DB, groupId));
    return err('Those bank lines changed while saving — refresh and try again.', 409);
  }
  await bankReconRematchQuietly(DB);
  const updated = await DB.prepare(`SELECT * FROM bank_recon_entries WHERE id=?`).bind(row.id).first();
  return ok({ ...bankReconEntryFromRow(updated), groupId, groupSize: lineIds.length });
}

/** "This bank line needs nothing from the app" (e.g. an internal transfer) — set aside. A line
 * that was part of a group leaves it; the rest of that group goes back to 'unrecorded'. */
async function ignoreBankReconEntry(DB, authz, id) {
  const row = await DB.prepare(`SELECT id, matched_refs_json FROM bank_recon_entries WHERE id=?`).bind(id).first();
  if (!row) return err('Bank reconciliation entry not found', 404);
  const groupMembers = await bankReconGroupMemberIds(DB, bankReconGroupIdOf(safeJsonParse(row.matched_refs_json, [])));
  await bankReconReleaseEntries(DB, groupMembers.filter(m => m !== id));
  await DB.prepare(`UPDATE bank_recon_entries SET status='ignored', matched_refs_json='[]', resolved_by=?, resolved_at=? WHERE id=?`)
    .bind(authz?.finance?.name || authz?.finance?.id || '', new Date().toISOString(), id).run();
  await bankReconRematchQuietly(DB);
  const updated = await DB.prepare(`SELECT * FROM bank_recon_entries WHERE id=?`).bind(id).first();
  return ok(bankReconEntryFromRow(updated));
}

/**
 * Undo a (wrong) match: back to 'unrecorded' with no refs, so those records are free again.
 * Unmatching any member of a group unmatches the whole group. The records are remembered as
 * rejected on each line, so the re-matching that follows never pairs them again (they can still
 * be chosen by hand). Returns the entry plus `unmatchedIds` (every line released).
 */
async function unmatchBankReconEntry(DB, id) {
  const row = await DB.prepare(`SELECT id, matched_refs_json FROM bank_recon_entries WHERE id=?`).bind(id).first();
  if (!row) return err('Bank reconciliation entry not found', 404);
  const groupMembers = await bankReconGroupMemberIds(DB, bankReconGroupIdOf(safeJsonParse(row.matched_refs_json, [])));
  const unmatchedIds = [...new Set([id, ...groupMembers])].sort();
  await bankReconReleaseEntries(DB, unmatchedIds, true);
  await bankReconRematchQuietly(DB);
  const updated = await DB.prepare(`SELECT * FROM bank_recon_entries WHERE id=?`).bind(id).first();
  return ok({ ...bankReconEntryFromRow(updated), unmatchedIds });
}

// Deterministic keyword match — not another AI call: cheap, and the statement lines already
// came from one AI step (reading the photo), so a second AI call per line item would be
// both slow and another place to hallucinate. See CHURCH_BANK_CHARGE_SUBCATS for the enum.
function classifyBankChargeNarration(narration, amount) {
  const n = String(narration || '').toLowerCase();
  if (!n) return null;
  if (n.includes('sms') && n.includes('alert')) return 'SMS alert fees from the bank';
  if (n.includes('maintenance')) return 'Monthly account maintenance fees';
  if (n.includes('pos')) return 'POS terminal charges';
  if (n.includes('cheque') || n.includes('check book')) return 'Cheque book issuance charges';
  // "fee-sized small amount": a plain transfer/commission narration under ₦2,000 reads as a
  // transfer charge, not the transfer itself (which would be the full amount moved).
  if ((n.includes('commission') || n.includes('transfer')) && amount > 0 && amount <= 2000) return 'Money transfer charges';
  if (n.includes('charge') || n.includes('fee') || n.includes('vat') || n.includes('stamp duty')) return 'Other bank charges';
  return null;
}

// One vision call per photo reads the statement table straight into structured JSON — the
// model that sees the debit / credit / balance columns is the one that decides each row's
// amount and direction (no second text model guessing from a flattened transcript). Every
// row is then checked against the statement's own running balance (verifyStatementRows)
// before anything is filed.
const STATEMENT_READ_PROMPT = [
  'You are reading a photo of a bank statement for a church\'s accounts. Every figure must be copied exactly as printed.',
  'Return ONLY a JSON object with exactly this shape:',
  '{"direction_basis": "columns" or "icons_or_unclear", "period_start": "YYYY-MM-DD" or null, "period_end": "YYYY-MM-DD" or null, "opening_balance": number or null, "closing_balance": number or null,',
  ' "rows": [{"date": "YYYY-MM-DD" or null, "date_as_printed": "...", "narration": "...", "reference": "...", "debit": number, "credit": number, "balance": number or null}]}',
  'Rules:',
  '- Copy exactly what is printed. Never invent, merge, split or reorder rows: one entry in "rows" per transaction line, in the order printed (top to bottom).',
  '- Rows come ONLY from the transactions table or list. An alert email\'s headline or summary (for example "Your account has been Credited with NGN 11,000", Value Date, Available Balance) is NOT a row, and its balance is not an opening or closing balance.',
  '- Never output the same printed line twice. A row cut off at the top or bottom edge of the photo whose amount is not fully visible must be left out.',
  '- direction_basis: "columns" when the statement itself shows which way money moved in print — separate debit and credit (withdrawal / deposit, money out / money in) columns, + or - signs on the amounts, or DR / CR markers. "icons_or_unclear" when the direction is shown only by arrows, colours or icons (such as a banking app\'s or alert email\'s "Recent Transactions" list) or not at all; then still put each amount under debit or credit as best you can.',
  '- Skip lines that are not transactions: column headers, page headers and footers, sub-totals and totals. A "balance brought forward" / "opening balance" line is not a row — put its figure in opening_balance.',
  '- Amounts are plain numbers with no commas, currency symbols or CR/DR letters (for example 1250000.5).',
  '- debit = money OUT of the account (withdrawals, transfers out, charges); credit = money IN (deposits, transfers in). Use 0 for the empty side. Never put an amount in both.',
  '- balance = that row\'s figure in the running-balance column, exactly as printed (negative if shown as overdrawn), or null if the row has none.',
  '- date: the row\'s transaction date as YYYY-MM-DD, taking the year from anywhere on the statement (header, statement period or other rows). If no year is visible anywhere, use null. Always fill date_as_printed with the date exactly as printed on the row.',
  '- narration: the description exactly as printed, joining wrapped lines with a space. If part of it is cut off or unreadable, copy only what is visible and never add notes such as [truncated] or [illegible].',
  '- reference: the transaction reference or cheque number if it has its own column, otherwise "".',
  '- If a figure cannot be read with certainty, still include the row but use null for that figure — never guess digits.',
  '- period_start / period_end: the statement period if printed, else null. closing_balance: the closing balance if printed on this photo, else null.',
  '- If the photo shows no transaction rows, return "rows": [].',
].join('\n');

// The OCR model sometimes annotates a cut-off narration ("[truncated]", "(cut off)") with
// different wording on each read — strip those so stored narrations stay comparable.
function cleanStatementNarration(n) {
  return String(n || '')
    .replace(/[\[(]\s*(truncated|cut[\s-]*off|illegible|unreadable|partially visible|continued)\s*[\])]/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** A figure from the model as a number rounded to kobo: null when absent, NaN when present but unreadable. */
function parseStatementNumber(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) / 100 : NaN;
  const s = String(v).replace(/[\s,₦]/g, '').replace(/^NGN/i, '');
  if (!s) return null;
  return /^-?\d+(\.\d+)?$/.test(s) ? Math.round(Number(s) * 100) / 100 : NaN;
}

function isValidYmd(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
const ymdOf = (y, m, d) => `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

const STATEMENT_MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
/** Day, month and (if printed) year from a date as printed on a statement row — day-first
 * for all-number dates (Nigerian convention) unless only month-first makes sense. */
function parsePrintedStatementDate(s) {
  const t = String(s || '').trim();
  if (!t) return null;
  const year = (y) => (y ? (y.length === 2 ? 2000 + Number(y) : Number(y)) : null);
  let m = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(t);
  if (m) return { year: +m[1], month: +m[2], day: +m[3] };
  m = /(\d{1,2})(?:st|nd|rd|th)?[\s\-/.]*([A-Za-z]{3,9})\.?(?:[\s\-/.,]+(\d{4}|\d{2})(?!\d))?/.exec(t);
  if (m && STATEMENT_MONTHS[m[2].slice(0, 3).toLowerCase()]) {
    return { day: +m[1], month: STATEMENT_MONTHS[m[2].slice(0, 3).toLowerCase()], year: year(m[3]) };
  }
  m = /([A-Za-z]{3,9})\.?[\s\-/.]*(\d{1,2})(?:st|nd|rd|th)?(?:[\s\-/.,]+(\d{4}|\d{2})(?!\d))?/.exec(t);
  if (m && STATEMENT_MONTHS[m[1].slice(0, 3).toLowerCase()]) {
    return { day: +m[2], month: STATEMENT_MONTHS[m[1].slice(0, 3).toLowerCase()], year: year(m[3]) };
  }
  m = /(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{4}|\d{2})(?!\d))?/.exec(t);
  if (m) {
    const a = +m[1], b = +m[2];
    return b > 12 && a <= 12 ? { month: a, day: b, year: year(m[3]) } : { day: a, month: b, year: year(m[3]) };
  }
  return null;
}

/**
 * A row's date as YYYY-MM-DD, or '' when it can't be worked out. The model's own `date` is
 * used when it's a real calendar date (and not impossibly in the future); otherwise the
 * year for `date_as_printed` comes from the statement period, else the current year (or
 * the previous one, if that would put the line more than 7 days in the future).
 */
function resolveStatementRowDate(row, period, today) {
  const latest = addDaysYmd(today, 7);
  if (isValidYmd(row?.date) && row.date <= latest) return row.date;
  const p = parsePrintedStatementDate(row?.date_as_printed);
  if (!p) return '';
  if (p.year) {
    const d = ymdOf(p.year, p.month, p.day);
    return isValidYmd(d) && d <= latest ? d : '';
  }
  const start = isValidYmd(period?.start) ? period.start : null;
  const end = isValidYmd(period?.end) ? period.end : null;
  const years = [...new Set([end, start].filter(Boolean).map(d => Number(d.slice(0, 4))))];
  // A period spanning New Year (e.g. 15 Dec – 14 Jan): pick the year that puts the line inside it.
  for (const y of years) {
    const d = ymdOf(y, p.month, p.day);
    if (isValidYmd(d) && (!start || d >= addDaysYmd(start, -7)) && (!end || d <= addDaysYmd(end, 7))) return d;
  }
  if (years.length) {
    const d = ymdOf(years[0], p.month, p.day);
    return isValidYmd(d) ? d : '';
  }
  const thisYear = Number(today.slice(0, 4));
  let d = ymdOf(thisYear, p.month, p.day);
  if (isValidYmd(d) && d > latest) d = ymdOf(thisYear - 1, p.month, p.day);
  return isValidYmd(d) ? d : '';
}

const STMT_REASON_MISMATCH = 'doesn\'t add up with the running balance — the amount or balance may have been misread, or a line next to it was missed';
const STMT_REASON_NO_START = 'it\'s the earliest line read and there was no earlier balance (such as "balance brought forward") to check it against — include the line before it in the photo';
const STMT_REASON_OWN_BALANCE = 'its running balance couldn\'t be read, so it couldn\'t be checked';
const STMT_REASON_PREV_BALANCE = 'the running balance on the line before it couldn\'t be read, so it couldn\'t be checked';
const STMT_REASON_DIRECTION = 'couldn\'t tell whether the statement lists the oldest or the newest line first, so it couldn\'t be checked';

/**
 * Checks every statement row against the statement's own running balance. `pages` are the
 * photos in upload order, each `{ opening_balance, rows: [{ debit, credit, balance, date? }] }`
 * with rows in printed order (oldest-first or newest-first — decided here by whichever
 * reading makes more adjacent rows add up; ties fall back to the dates' order).
 *
 * All arithmetic is in whole kobo, so "within 0.01" is exact equality (no float drift, and
 * a one-kobo misread is still caught). A row is verified only when its own
 * amount is proven by the balance link that contains it: (previous balance) ± (this row's
 * amount) = (this row's balance), where "previous" is the chronologically earlier row (across
 * photo boundaries too) or that photo's opening balance. Its OTHER link (to the next row)
 * proves the next row's amount, not its own, so a misread amount fails exactly its own row.
 * A misread balance fails that row and the one after it (both links touch it) — strict on
 * purpose: an unproven row is never filed. Rows with both or neither of debit/credit are
 * rejected outright. Rows repeated at the end of one photo and the start of the next (two
 * overlapping halves of a page; same date, amounts and balance — or, when neither row has a
 * balance, same date and amounts) are marked 'overlap' and left
 * out of the chain, so they're never filed twice. With fewer than two balance figures there is
 * nothing to check: verification 'unavailable', rows 'unchecked' (structural checks still apply).
 *
 * Returns { verification: 'passed'|'partial'|'unavailable', direction, rows: [{ page, index,
 * row, status: 'verified'|'unverified'|'unchecked'|'overlap', reason }] } in upload order.
 */
export function verifyStatementRows(pages) {
  const list = Array.isArray(pages) ? pages : [];
  const cents = v => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) : null);
  // Debit/credit: absent -> 0; a number -> its size in kobo; anything else -> undefined (unreadable).
  const amountCents = v => (v === null || v === undefined || v === '' ? 0
    : typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.abs(v) * 100) : undefined);

  const all = [];
  const byPage = list.map((pg, p) => (Array.isArray(pg?.rows) ? pg.rows : []).map((row, index) => {
    const d = amountCents(row?.debit), c = amountCents(row?.credit);
    let problem = null;
    if (d === undefined || c === undefined) problem = 'the amount couldn\'t be read';
    else if (d > 0 && c > 0) problem = 'both a money-in and a money-out amount were read for this line';
    else if (d === 0 && c === 0) problem = 'no amount could be read for this line';
    const e = { page: p, index, row, d, c, net: d === undefined || c === undefined ? null : c - d,
      bal: cents(row?.balance), date: isValidYmd(row?.date) ? row.date : '', problem, status: null, reason: null };
    all.push(e);
    return e;
  }));

  // Overlapping photos: the longest run at the end of photo p-1 repeated at the start of photo p.
  // A row matches on the same amount and direction plus either the same running balance, or —
  // for lists with no balance at all (scrolled app screenshots) — neither row has a balance and
  // both have the same date.
  const sameRow = (a, b) => !a.problem && !b.problem && a.d === b.d && a.c === b.c && (
    (a.bal !== null && a.bal === b.bal && (!a.date || !b.date || a.date === b.date))
    || (a.bal === null && b.bal === null && !!a.date && a.date === b.date));
  for (let p = 1; p < byPage.length; p++) {
    const prev = byPage[p - 1], cur = byPage[p];
    for (let k = Math.min(prev.length, cur.length); k >= 1; k--) {
      let match = true;
      for (let j = 0; j < k && match; j++) match = sameRow(prev[prev.length - k + j], cur[j]);
      if (match) { for (let j = 0; j < k; j++) cur[j].status = 'overlap'; break; }
    }
  }
  const live = all.filter(e => e.status !== 'overlap');
  const result = (verification, direction) => ({
    verification, direction,
    rows: all.map(e => ({ page: e.page, index: e.index, row: e.row, status: e.status, reason: e.reason })),
  });

  const openings = list.map(pg => cents(pg?.opening_balance));
  const balanceCount = live.filter(e => e.bal !== null).length + openings.filter(o => o !== null).length;
  if (balanceCount < 2) {
    for (const e of live) {
      e.status = e.problem ? 'unverified' : 'unchecked';
      e.reason = e.problem;
    }
    return result('unavailable', null);
  }

  // Walk the rows in chronological order; each row's own link is to the balance just before it.
  const chain = (newestFirst) => {
    const seq = [];
    const order = list.map((_, p) => p);
    for (const p of newestFirst ? order.reverse() : order) {
      const rows = byPage[p].filter(e => e.status !== 'overlap');
      if (openings[p] !== null) seq.push({ anchor: true, bal: openings[p] });
      seq.push(...(newestFirst ? rows.reverse() : rows));
    }
    const verified = new Set(), reasons = new Map();
    let holds = 0, prevBal = null, started = false;
    for (const e of seq) {
      if (e.anchor) {
        if (prevBal !== null && prevBal === e.bal) holds++;
      } else if (e.bal === null) {
        reasons.set(e, STMT_REASON_OWN_BALANCE);
      } else if (!started) {
        reasons.set(e, STMT_REASON_NO_START);
      } else if (prevBal === null) {
        reasons.set(e, STMT_REASON_PREV_BALANCE);
      } else if (e.net !== null && prevBal + e.net === e.bal) {
        verified.add(e); holds++;
      } else {
        reasons.set(e, STMT_REASON_MISMATCH);
      }
      started = true;
      prevBal = e.bal;
    }
    return { holds, verified, reasons };
  };
  const fwd = chain(false), bwd = chain(true);
  let direction, isVerified, reasonOf;
  const pickFwd = () => { direction = 'oldest-first'; isVerified = e => fwd.verified.has(e); reasonOf = e => fwd.reasons.get(e); };
  const pickBwd = () => { direction = 'newest-first'; isVerified = e => bwd.verified.has(e); reasonOf = e => bwd.reasons.get(e); };
  if (fwd.holds > bwd.holds) pickFwd();
  else if (bwd.holds > fwd.holds) pickBwd();
  else {
    let up = 0, down = 0;
    const dated = live.filter(e => e.date);
    for (let i = 1; i < dated.length; i++) {
      if (dated[i].date > dated[i - 1].date) up++;
      else if (dated[i].date < dated[i - 1].date) down++;
    }
    if (up > down) pickFwd();
    else if (down > up) pickBwd();
    else {
      direction = 'unknown';
      isVerified = e => fwd.verified.has(e) && bwd.verified.has(e);
      reasonOf = e => fwd.reasons.get(e) || bwd.reasons.get(e) || STMT_REASON_DIRECTION;
    }
  }
  for (const e of live) {
    if (e.problem) { e.status = 'unverified'; e.reason = e.problem; }
    else if (isVerified(e)) e.status = 'verified';
    else { e.status = 'unverified'; e.reason = reasonOf(e) || STMT_REASON_MISMATCH; }
  }
  return result(live.every(e => e.status === 'verified') ? 'passed' : 'partial', direction);
}

/** The model's JSON for one photo, with every figure parsed (see parseStatementNumber), or null if it isn't the expected shape. */
function normaliseStatementPage(raw) {
  const obj = Array.isArray(raw) ? { rows: raw } : raw;
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.rows)) return null;
  const balanceOrNull = v => { const n = parseStatementNumber(v); return Number.isFinite(n) ? n : null; };
  const amount = v => { const n = parseStatementNumber(v); return n === null ? 0 : Number.isFinite(n) ? Math.abs(n) : NaN; };
  const basis = String(obj.direction_basis ?? '').trim().toLowerCase();
  return {
    // Anything but an explicit "columns" (including a missing field) means the direction is
    // worked out from the narration — see applyNarrationDirections.
    direction_basis: basis === 'columns' || basis === 'icons_or_unclear' ? basis : null,
    period_start: isValidYmd(obj.period_start) ? obj.period_start : null,
    period_end: isValidYmd(obj.period_end) ? obj.period_end : null,
    opening_balance: balanceOrNull(obj.opening_balance),
    closing_balance: balanceOrNull(obj.closing_balance),
    rows: obj.rows.map(r => {
      const row = r && typeof r === 'object' ? r : {};
      return {
        date: typeof row.date === 'string' ? row.date.trim() : null,
        date_as_printed: String(row.date_as_printed ?? '').trim(),
        narration: cleanStatementNarration(row.narration),
        reference: String(row.reference ?? '').trim(),
        debit: amount(row.debit),
        credit: amount(row.credit),
        balance: balanceOrNull(row.balance),
      };
    }),
  };
}

/** Which vision provider reads statements (settings.bank_recon_ocr_provider) and its API key. */
async function statementVisionProvider(env, DB) {
  let provider = 'deepseek';
  try {
    const row = await DB.prepare(`SELECT value FROM settings WHERE key='bank_recon_ocr_provider'`).first();
    if (row?.value === 'openai') provider = 'openai';
  } catch { /* default to deepseek */ }
  if (provider === 'openai') {
    const key = await resolveOpenAiKey(env, DB);
    if (!key) throw new Error('OpenAI API key is required. Configure it in Settings → AI Provider Keys.');
    return { provider, key };
  }
  let key = '';
  try {
    const row = await DB.prepare(`SELECT value FROM settings WHERE key='ai_deepseek_key'`).first();
    key = row ? String(row.value || '').trim() : '';
  } catch { /* ignore */ }
  if (!key) throw new Error('DeepSeek API key is required. Configure it in Settings → AI Provider Keys.');
  return { provider, key };
}

/**
 * Reads one statement photo into normalised JSON with a single vision call (same image_url
 * content-block shape as ocrReceipt). temperature 0 + JSON mode so the same photo reads the
 * same way every time; a reply cut off for length is an error, never a silently short read.
 */
async function readStatementPhoto({ provider, key }, imageBase64, mimeType) {
  const openai = provider === 'openai';
  const label = openai ? 'OpenAI' : 'DeepSeek';
  const send = (withTemperature) => fetch(openai ? 'https://api.openai.com/v1/chat/completions' : 'https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
    body: JSON.stringify({
      model: openai ? 'gpt-6.1-sol' : 'deepseek-flash',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: STATEMENT_READ_PROMPT },
          { type: 'image_url', image_url: { url: `data:${mimeType};base64,${imageBase64}`, detail: 'high' } },
        ],
      }],
      ...(withTemperature ? { temperature: 0 } : {}),
      response_format: { type: 'json_object' },
      // Reasoning-style OpenAI models spend part of this budget on hidden reasoning.
      ...(openai ? { max_completion_tokens: 16000 } : { max_tokens: 8000 }),
    }),
  });
  let resp = await send(true);
  // Some models only accept their default temperature; retry once without it rather than
  // failing every upload (the JSON shape + balance check still guard accuracy).
  if (resp.status === 400) {
    const firstErr = await resp.clone().text().catch(() => '');
    if (/temperature/i.test(firstErr)) resp = await send(false);
  }
  if (!resp.ok) {
    const errBody = await resp.text().catch(() => '');
    throw new Error(`${label} vision API error ${resp.status}: ${errBody.slice(0, 300)}`);
  }
  const data = await resp.json();
  const choice = data.choices?.[0];
  // Diagnostic detail for a 200-but-unusable reply (e.g. a model that silently can't
  // handle the image_url content block) — without this the real cause is invisible.
  const diag = () => JSON.stringify({ model: data.model, finish_reason: choice?.finish_reason, error: data.error });
  if (choice?.finish_reason === 'length') {
    const e = new Error('this photo has too many rows to read in one go — take it in two halves (top half, then bottom half) and upload both photos together');
    e.httpStatus = 422;
    throw e;
  }
  const text = String(choice?.message?.content || '').trim();
  if (!text) throw new Error(`${label} returned no statement data (${diag()})`);
  const json = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
  const page = normaliseStatementPage(safeJsonParse(json, null));
  if (!page) throw new Error(`${label} returned statement data in an unexpected format (${diag()}; began: ${JSON.stringify(text.slice(0, 120))})`);
  return page;
}

/**
 * A photographed statement: read each photo into rows with one vision call, prove each row
 * against the statement's running balance (verifyStatementRows), then for each proven line
 * either file it straight into expenses (a recognised bank charge — real narration text
 * makes this possible, unlike the balance-only sweep) or run it through the subset-sum
 * matcher like any other movement. Lines that can't be proven are never filed — they come
 * back in unverifiedRows. Every filed line becomes exactly one bank_recon_entries row
 * (synthetic balance_history_id 'stmt:<uuid>', since there is no real Worker history id).
 */
async function handleBankReconStatement(DB, env, authz, body) {
  // Accepts one or more photos (e.g. a multi-page statement). Each is read separately; the
  // rows are then checked as one statement, in upload order, across photo boundaries.
  const images = Array.isArray(body?.images) ? body.images
    : body?.imageBase64 ? [{ imageBase64: body.imageBase64, mimeType: body.mimeType }]
    : [];
  if (!images.length) return err('images is required (at least one photo)', 400);

  // Validate every photo has data before firing any requests — fail fast rather than
  // burn AI calls on the valid ones only to reject on a later, empty one.
  for (let i = 0; i < images.length; i++) {
    if (!String(images[i]?.imageBase64 || '').trim()) return err(`Photo ${i + 1} of ${images.length} is missing image data`, 400);
  }
  // Each photo's read is independent, so they run in parallel — the slowest single photo,
  // not the sum of all of them. Promise.all preserves array order regardless of which call
  // finishes first, so page 1's rows still come before page 2's.
  let pages;
  try {
    const vision = await statementVisionProvider(env, DB);
    pages = await Promise.all(images.map((img, i) =>
      readStatementPhoto(vision, String(img.imageBase64).trim(), String(img.mimeType || 'image/jpeg').trim())
        .catch((e) => {
          if (images.length > 1) e.message = `photo ${i + 1} of ${images.length}: ${e.message}`;
          throw e;
        })
    ));
  } catch (e) {
    // Fail the whole upload rather than silently filing a partial statement — an
    // incomplete read must never look the same as a complete, successfully-matched one.
    return err(`Could not read the statement: ${e.message}`, e.httpStatus || 502);
  }

  const rowsRead = pages.reduce((n, pg) => n + pg.rows.length, 0);
  if (!rowsRead) {
    // Nothing readable is a failure, not an empty success — otherwise "0 found" looks like
    // the statement was processed.
    return err('No transactions could be read from the photo(s). Make sure each photo clearly shows the rows of the '
      + 'statement (date, description, amount) and try again.', 422);
  }

  // Dates first (verification uses them only to break a tie on which way the rows run).
  const period = {
    start: pages.map(pg => pg.period_start).filter(Boolean).sort()[0] || null,
    end: pages.map(pg => pg.period_end).filter(Boolean).sort().pop() || null,
  };
  const today = new Date().toISOString().slice(0, 10);
  for (const pg of pages) for (const row of pg.rows) row.date = resolveStatementRowDate(row, period, today);

  // Direction shown only by icons/colours (Access Bank alert emails / app screenshots), or not
  // stated: every row's side comes from its narration — before verification, so overlap
  // detection and the running-balance check (where there is one) see the corrected sides.
  let directionInferred = false;
  for (const pg of pages) {
    if (pg.direction_basis === 'columns') continue;
    applyNarrationDirections(pg);
    directionInferred = true;
  }

  const check = verifyStatementRows(pages);
  const items = [], unverifiedRows = [];
  let overlapCount = 0;
  for (const r of check.rows) {
    if (r.status === 'overlap') { overlapCount++; continue; }
    const row = r.row;
    const direction = row.credit > 0 && !(row.debit > 0) ? 'in' : row.debit > 0 && !(row.credit > 0) ? 'out' : '';
    const amount = direction === 'in' ? row.credit : direction === 'out' ? row.debit
      : (Number.isFinite(row.credit) && row.credit) || (Number.isFinite(row.debit) && row.debit) || 0;
    let reason = r.status === 'unverified' ? r.reason : '';
    if (!row.date) reason = reason ? `${reason}; also its date couldn't be read` : 'date couldn\'t be read';
    if (reason) {
      unverifiedRows.push({ date: row.date, dateAsPrinted: row.date_as_printed, amount, direction, narration: row.narration, reason });
      continue;
    }
    items.push({ date: row.date, amount, direction, narration: row.narration, reference: row.reference });
  }
  const verification = check.verification === 'unavailable' ? 'unavailable' : (unverifiedRows.length ? 'partial' : 'passed');

  if (!items.length) {
    const sample = unverifiedRows.slice(0, 3).map(u =>
      `${u.date || u.dateAsPrinted || 'no date'} · ₦${Number(u.amount || 0).toLocaleString('en-NG')}${u.direction ? ` ${u.direction}` : ''}`
      + `${u.narration ? ` · "${u.narration.slice(0, 60)}"` : ''} — ${u.reason}`).join('; ');
    return new Response(JSON.stringify({
      error: `None of the ${unverifiedRows.length} line${unverifiedRows.length === 1 ? '' : 's'} read could be double-checked, `
        + `so nothing was added. ${sample}${unverifiedRows.length > 3 ? '; …' : ''}. Retake clearer photo(s) of the statement and try again.`,
      unverifiedCount: unverifiedRows.length, unverifiedRows, verification, directionInferred,
    }), { status: 422, headers: CORS_HEADERS });
  }

  // Unlike the sweep, this path never depends on the Worker being reachable (the box being
  // down must never block an in-person statement upload) — use the default window directly.
  const windowDays = BANK_RECON_DEFAULT_MATCH_WINDOW_DAYS;
  const pool = await fetchReconciliationCandidatePool(DB);
  // App records already ticked off against some bank line can never be matched again; each
  // new auto match below is added too, so two identical lines can't both claim one record.
  const usedRefs = await bankReconUsedRefKeys(DB);

  // Re-upload dedupe: statement lines already filed by an earlier upload (same date,
  // direction, trimmed narration and amount within 0.005). Snapshotted before this upload
  // and consumed one-for-one, so two genuinely identical lines on ONE statement are both
  // filed, while re-uploading that statement files neither again.
  const { results: priorStmtRows } = await DB.prepare(
    `SELECT id, date, amount, direction, narration FROM bank_recon_entries WHERE balance_history_id LIKE 'stmt:%'`
  ).all();
  const priorStmt = (priorStmtRows || []).map(r => ({
    date: String(r.date || '').slice(0, 10), amount: Number(r.amount || 0), direction: r.direction,
    narration: cleanStatementNarration(r.narration), consumed: false,
  }));
  const takePriorStmtLine = (date, amount, direction, narration) => {
    // Narration is only a tie-breaker: the AI reads the same line's text slightly differently
    // on each upload, so date + direction + amount decide. Still one-for-one, so a statement
    // with two genuinely identical lines files both, and a re-upload files neither.
    const same = p => !p.consumed && p.date === date && p.direction === direction && Math.abs(p.amount - amount) < 0.005;
    const hit = priorStmt.find(p => same(p) && p.narration === narration) || priorStmt.find(same);
    if (hit) hit.consumed = true;
    return !!hit;
  };


  let autoCount = 0, chargeCount = 0, needsAttentionCount = 0, unrecordedCount = 0, duplicateCount = 0;
  const insertedIds = [];
  for (const item of items) {
    const { date, amount, direction } = item;
    const narration = cleanStatementNarration(item.narration);

    if (takePriorStmtLine(date, amount, direction, narration)) { duplicateCount++; continue; }

    // Bank-charge auto-filing: real narration text is only ever available here (the balance
    // sweep has none), and a charge is always money leaving the account.
    const chargeSubCategory = direction === 'out' ? classifyBankChargeNarration(narration, amount) : null;
    if (chargeSubCategory) {
      // Reuse an existing same-amount bank-charge expense within ±1 day (e.g. one keyed in
      // by hand) — but only one not already ticked off against another bank line; a second
      // identical charge is a genuinely separate charge and gets its own expense.
      const { results: existingCharges } = await DB.prepare(
        `SELECT id FROM expenses WHERE category='bank' AND amount=? AND date BETWEEN ? AND ? ORDER BY date, id`
      ).bind(amount, addDaysYmd(date, -1), addDaysYmd(date, 1)).all();
      let expenseId = (existingCharges || []).map(r => r.id)
        .find(eid => !usedRefs.has(bankReconRefKey({ sourceTable: 'expenses', sourceId: eid })));
      if (!expenseId) {
        expenseId = newId('EXP-');
        await createExpense(DB, {
          id: expenseId, date, category: 'bank', subCategory: chargeSubCategory,
          description: narration || chargeSubCategory, amount, paymentMethod: 'bank_transfer',
          status: 'approved', bankAmount: amount, cashAmount: 0, pettyAmount: 0,
          recordedBy: BANK_RECON_AUTO_CHARGE_RECORDER, receiptNo: String(item.reference || ''),
        }, { noPush: true });   // a statement can add many charges: they show in the bell but don't buzz phones each
      }
      chargeCount++; autoCount++;
      usedRefs.set(bankReconRefKey({ sourceTable: 'expenses', sourceId: expenseId }), 'this upload');
      insertedIds.push(await insertBankReconEntry(DB, {
        balanceHistoryId: `stmt:${newId()}`, date, amount, direction, status: 'auto',
        matchedRefs: [{ sourceTable: 'expenses', sourceId: expenseId }], candidates: [], narration,
      }));
      continue; // charges never go through the subset-sum matcher
    }

    const candidates = bankReconFilterCandidates(pool, direction, date, windowDays)
      .filter(c => !usedRefs.has(bankReconRefKey(c)));
    const result = matchBalanceMovement({ amount, direction, date }, candidates);
    const matchedRefs = result.status === 'auto' ? result.matches.map(m => ({ sourceTable: m.sourceTable, sourceId: m.sourceId })) : [];
    for (const r of matchedRefs) usedRefs.set(bankReconRefKey(r), 'this upload');
    const candidatesOut = result.status === 'needs_attention'
      ? result.matches.slice(0, 5).map(combo => combo.map(m => ({ sourceTable: m.sourceTable, sourceId: m.sourceId, amount: m.amount, date: m.date })))
      : [];
    insertedIds.push(await insertBankReconEntry(DB, {
      balanceHistoryId: `stmt:${newId()}`, date, amount, direction, status: result.status,
      matchedRefs, candidates: candidatesOut, narration,
    }));
    if (result.status === 'auto') autoCount++;
    else if (result.status === 'needs_attention') needsAttentionCount++;
    else unrecordedCount++;
  }

  // Re-match everything still open (this upload's lines and older ones) — e.g. two transfers on
  // this statement that together are one record become a group — then report this upload's
  // lines as they now stand.
  const rematch = await bankReconRematchQuietly(DB, windowDays);
  if (rematch && insertedIds.length) {
    autoCount = 0; needsAttentionCount = 0; unrecordedCount = 0;
    for (let i = 0; i < insertedIds.length; i += 90) {
      const chunk = insertedIds.slice(i, i + 90);
      const { results: now } = await DB.prepare(
        `SELECT status FROM bank_recon_entries WHERE id IN (${chunk.map(() => '?').join(',')})`
      ).bind(...chunk).all();
      for (const r of now || []) {
        if (r.status === 'auto' || r.status === 'resolved') autoCount++;
        else if (r.status === 'needs_attention') needsAttentionCount++;
        else if (r.status === 'unrecorded') unrecordedCount++;
      }
    }
  }

  // Rows repeated where two photos overlap count as found-but-already-seen, like a re-upload.
  return ok({
    itemCount: items.length + overlapCount, autoCount, chargeCount, needsAttentionCount, unrecordedCount,
    duplicateCount: duplicateCount + overlapCount, unverifiedCount: unverifiedRows.length, unverifiedRows, verification,
    directionInferred, groupsMatched: rematch?.groupsMatched || 0,
  });
}

// GET /api/bank-recon/entries (it_admin or accountant) and POST .../entries/:id/{resolve,ignore,unmatch}
// + POST /api/bank-recon/statement (it_admin only) — same gating pattern as handleAutomations.
async function handleBankRecon(DB, env, authz, method, parts, body) {
  if (!authz?.finance) return err('Bank reconciliation is only available to signed-in Finance users.', 403);
  const role = authz.finance.role;
  if (role !== 'it_admin' && role !== 'accountant') {
    return err('Your role is not permitted to view bank reconciliation.', 403);
  }
  const section = parts[1] || null;
  if (section === 'entries') {
    const id = parts[2] || null;
    const action = parts[3] || null;
    if (method === 'GET' && !id) return await getBankReconEntries(DB);
    if (method === 'POST' && id && action === 'resolve') {
      if (role !== 'it_admin') return err('Only the IT administrator can resolve bank reconciliation entries.', 403);
      return await resolveBankReconEntry(DB, authz, id, body);
    }
    if (method === 'POST' && id && action === 'ignore') {
      if (role !== 'it_admin') return err('Only the IT administrator can ignore bank reconciliation entries.', 403);
      return await ignoreBankReconEntry(DB, authz, id);
    }
    if (method === 'POST' && id && action === 'unrecord-charge') {
      if (role !== 'it_admin') return err('Only the IT administrator can remove an automatically recorded charge.', 403);
      return await unrecordBankReconCharge(DB, id);
    }
    if (method === 'POST' && id && action === 'unmatch') {
      if (role !== 'it_admin') return err('Only the IT administrator can unmatch bank reconciliation entries.', 403);
      return await unmatchBankReconEntry(DB, id);
    }
  }
  if (section === 'statement' && method === 'POST') {
    if (role !== 'it_admin') return err('Only the IT administrator can upload a bank statement.', 403);
    return await handleBankReconStatement(DB, env, authz, body);
  }
  return err(`Route not found: ${method} /api/bank-recon/${parts.slice(1).join('/')}`, 404);
}

// ── Scheduled sweep: diff the Clerk box's /balance-history pings into recon entries ──────
const BANK_RECON_CURSOR_SETTING_KEY = 'bank_recon_balance_cursor';

// Design decision: rather than a plain id string, this setting stores {afterId, lastBalance}
// as JSON — the sweep needs "the balance just before the first new entry" to compute its
// delta, and storing it alongside the cursor avoids an extra Worker round trip every run to
// fetch one entry before the cursor.
async function getBankReconCursor(DB) {
  const raw = await getSettingValue(DB, BANK_RECON_CURSOR_SETTING_KEY);
  const parsed = safeJsonParse(raw, null);
  if (parsed && typeof parsed === 'object') {
    return {
      afterId: String(parsed.afterId || ''),
      lastBalance: Number.isFinite(parsed.lastBalance) ? Number(parsed.lastBalance) : null,
    };
  }
  return { afterId: '', lastBalance: null };
}
async function putBankReconCursor(DB, afterId, lastBalance) {
  await putSettingValue(DB, BANK_RECON_CURSOR_SETTING_KEY, JSON.stringify({ afterId, lastBalance }));
}

/**
 * Diffs new /balance-history entries from the Worker into bank_recon_entries. No narration
 * is ever available here (just a balance figure) — an 'unrecorded' result simply stays
 * unrecorded; bank-charge auto-filing only happens on the statement-upload path, which has
 * real narration text to classify (see handleBankReconStatement).
 *
 * On a brand-new cursor (lastBalance === null, i.e. this sweep has never run) there is
 * nothing to diff the very first entry against, so it only seeds the baseline balance and
 * is not itself turned into a recon entry — the first real movement recorded is the second
 * history entry onward. Re-running safely: each entry is looked up by its own
 * balance_history_id before insert, so an interrupted run that already inserted some rows
 * (and therefore hasn't advanced the cursor yet) never double-inserts or double-notifies
 * when it is retried — it just skips what it already did and carries on from there.
 */
async function runBankReconciliationSweep(DB, env, request) {
  // Callable by the scheduler (CRON_SECRET) or by the clerk-watchdog Worker the moment the box
  // reports a changed balance (it forwards the box's watchdog token, which this app also holds).
  const watchdogToken = String(env?.CLERK_WATCHDOG_TOKEN || '').trim();
  const sentToken = request?.headers?.get?.('x-watchdog-token') || '';
  const viaWatchdog = !!watchdogToken && !!sentToken && constantTimeEqual(sentToken, watchdogToken);
  const authErr = viaWatchdog ? null : requireCronSecret(env, request);
  if (authErr) return authErr;

  // KPSC bank alerts: retry matching for anything still open (e.g. income recorded after its alert).
  try { await runKpscBankAutomation(DB, env); } catch (e) { console.error('[kpsc-auto] sweep failed', e?.message || e); }

  const cursor = await getBankReconCursor(DB);
  const histRes = await callClerkWatchdog(env, '/balance-history?after=' + encodeURIComponent(cursor.afterId));
  if (histRes.errorResponse) return histRes.errorResponse;
  const history = Array.isArray(histRes.data?.history) ? histRes.data.history : [];
  if (!history.length) return ok({ ok: true, processed: 0, autoCount: 0, needsAttentionCount: 0, unrecordedCount: 0, groupsMatched: 0 });

  const windowDays = await bankReconMatchWindowDays(env);
  const pool = await fetchReconciliationCandidatePool(DB);
  const usedRefs = await bankReconUsedRefKeys(DB); // see handleBankReconStatement

  let previousBalance = cursor.lastBalance;
  let startIndex = 0;
  if (previousBalance === null) {
    previousBalance = Number(history[0].balance);
    startIndex = 1;
  }

  let lastId = cursor.afterId;
  let lastBalance = previousBalance;
  let processed = 0, autoCount = 0, needsAttentionCount = 0, unrecordedCount = 0;

  for (let i = startIndex; i < history.length; i++) {
    const entry = history[i];
    lastId = entry.id || lastId;
    const balance = Number(entry.balance);
    if (!Number.isFinite(balance)) continue; // can't diff against an unreadable figure — leave the baseline as-is

    const delta = balance - previousBalance;
    previousBalance = balance;
    lastBalance = balance;
    if (Math.abs(delta) < RECON_AMOUNT_EPSILON) continue; // nothing happened

    // Cheap early skip; the real guard is the conditional insert below (two sweeps can run at once).
    const existing = await DB.prepare(`SELECT id FROM bank_recon_entries WHERE balance_history_id=?`).bind(entry.id).first();
    if (existing) continue; // already processed in an earlier, interrupted run

    const date = String(entry.checked_at || '').slice(0, 10);
    const direction = delta > 0 ? 'in' : 'out';
    const amount = Math.abs(delta);
    const candidates = bankReconFilterCandidates(pool, direction, date, windowDays)
      .filter(c => !usedRefs.has(bankReconRefKey(c)));
    const result = matchBalanceMovement({ amount, direction, date }, candidates);
    const matchedRefs = result.status === 'auto' ? result.matches.map(m => ({ sourceTable: m.sourceTable, sourceId: m.sourceId })) : [];
    const candidatesOut = result.status === 'needs_attention'
      ? result.matches.slice(0, 5).map(combo => combo.map(m => ({ sourceTable: m.sourceTable, sourceId: m.sourceId, amount: m.amount, date: m.date })))
      : [];
    // Atomic "insert unless this balance reading already has a line": when the Worker's hand-off
    // and another trigger run the sweep at the same moment, only one of them records (and
    // announces) the movement.
    const inserted = await DB.prepare(
      `INSERT INTO bank_recon_entries (id,balance_history_id,date,amount,direction,status,matched_refs_json,candidates_json,narration)
       SELECT ?,?,?,?,?,?,?,?,'' WHERE NOT EXISTS (SELECT 1 FROM bank_recon_entries WHERE balance_history_id=?)`
    ).bind(newId('brc'), entry.id, date, amount, direction, result.status, JSON.stringify(matchedRefs), JSON.stringify(candidatesOut), entry.id).run();
    if (!Number(inserted?.meta?.changes)) continue; // another sweep got there first
    for (const r of matchedRefs) usedRefs.set(bankReconRefKey(r), 'this sweep');
    processed++;

    // A plain FYI for every real movement the box finds, separate from the actionable
    // "needs review" alert below — so a "just let me know what's happening" preference
    // doesn't depend on whether this particular movement happened to be ambiguous.
    // recipients() on the Worker is a no-op (not an error) when nobody is routed for the
    // type, so this is safe to fire unconditionally even before anyone opts in.
    const movementWord = direction === 'out' ? 'left' : 'came into';
    const detectedText = result.status === 'auto'
      ? `✅ ₦${amount.toLocaleString('en-NG')} ${movementWord} the bank on ${date} — matched automatically to ${result.matches.length} of your record(s).`
      : result.status === 'needs_attention'
        ? `⚠️ ₦${amount.toLocaleString('en-NG')} ${movementWord} the bank on ${date} — could match ${result.matches.length} different combinations of your records. See the follow-up message.`
        : `❓ ₦${amount.toLocaleString('en-NG')} ${movementWord} the bank on ${date} — not found in your records. You may need to add it.`;
    await callClerkWatchdog(env, '/notify', { method: 'POST', body: { type: 'bank_transaction_detected', text: detectedText } });

    if (result.status === 'auto') autoCount++;
    else if (result.status === 'needs_attention') {
      needsAttentionCount++;
      const text = `⚠️ A ₦${amount.toLocaleString('en-NG')} ${direction === 'out' ? 'drop' : 'rise'} on ${date} could match `
        + `${result.matches.length} different combinations of your own recorded entries.\nOpen Bank → Reconciliation in the app to pick the right one.`;
      await callClerkWatchdog(env, '/notify', { method: 'POST', body: { type: 'bank_transaction_needs_review', text } });
    } else unrecordedCount++;
  }

  await putBankReconCursor(DB, lastId, lastBalance);
  // Re-match everything still open against the current records (see rematchOpenBankReconEntries).
  const rematch = await bankReconRematchQuietly(DB, windowDays);
  await autoConfirmBankLoans(DB);   // bank-channel loans and repayments that the bank now shows
  return ok({ ok: true, processed, autoCount, needsAttentionCount, unrecordedCount, groupsMatched: rematch?.groupsMatched || 0 });
}

async function runKpscReconciliation(DB, data) {
  const statementYear = normalizeYear(data?.statementYear);
  const statementMonth = normalizeMonth(data?.statementMonth) || (new Date().getUTCMonth() + 1);
  const statementItems = Array.isArray(data?.statementItems) ? data.statementItems.map(normalizeStatementItem) : [];
  const createdBy = String(data?.createdBy || '').trim();
  if (!statementItems.length) return err('statementItems is required', 400);

  const { results } = await DB.prepare(`
    SELECT id,date,entry_type,amount,reference,narration
    FROM kpsc_finance_entries
    WHERE strftime('%Y', date)=? AND strftime('%m', date)=?
    ORDER BY date ASC, created_at ASC
  `).bind(String(statementYear), String(statementMonth).padStart(2, '0')).all();
  const financeEntries = (results || []).map(row => ({
    id: row.id,
    date: row.date,
    type: row.entry_type === 'expense' ? 'expense' : 'income',
    amount: Math.abs(Number(row.amount || 0)),
    reference: row.reference || '',
    narration: row.narration || '',
  }));

  const usedFinanceIds = new Set();
  const matches = [];
  const unmatchedStatement = [];
  for (const item of statementItems) {
    const candidate = financeEntries
      .filter(entry =>
        !usedFinanceIds.has(entry.id)
        && entry.type === item.type
        && Math.abs(entry.amount - item.amount) <= RECONCILIATION_AMOUNT_TOLERANCE_ABSOLUTE
      )
      .sort((a, b) => dateDistanceInDays(item.date, a.date) - dateDistanceInDays(item.date, b.date))[0];
    if (candidate) {
      usedFinanceIds.add(candidate.id);
      matches.push({
        statementItem: item,
        financeEntry: candidate,
        confidence: 0.9,
      });
    } else {
      unmatchedStatement.push(item);
    }
  }

  const unmatchedFinance = financeEntries.filter(entry => !usedFinanceIds.has(entry.id));
  const result = {
    summary: {
      totalStatementItems: statementItems.length,
      matchedCount: matches.length,
      unmatchedStatementCount: unmatchedStatement.length,
      unmatchedFinanceCount: unmatchedFinance.length,
    },
    matches,
    unmatchedStatement,
    unmatchedFinance,
    notes: [
      'This reconciliation result is AI-assisted/deterministic and requires officer review before final approval.',
    ],
  };

  const runId = newId('krec');
  await DB.prepare(`
    INSERT INTO kpsc_reconciliation_runs (id,statement_year,statement_month,statement_items_json,result_json,created_by)
    VALUES (?,?,?,?,?,?)
  `).bind(
    runId,
    statementYear,
    statementMonth,
    JSON.stringify(statementItems),
    JSON.stringify(result),
    createdBy,
  ).run();

  return ok({ runId, ...result });
}

function kpscProjectFromRow(row) {
  return {
    id: row.id,
    title: row.title || '',
    description: row.description || '',
    estimatedCost: Number(row.estimated_cost || 0),
    actualCost: Number(row.actual_cost || 0),
    status: row.status || 'proposed',
    priority: row.priority || 'medium',
    targetDate: row.target_date || '',
    sourceMeetingId: row.source_meeting_id || '',
    source: row.source || 'manual',
    notes: row.notes || '',
    createdBy: row.created_by || '',
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  };
}

async function getKpscProjects(DB, url) {
  const status = String(url.searchParams.get('status') || '').trim().toLowerCase();
  const where = ["COALESCE(deleted_at,'') = ''"];
  const binds = [];
  if (status && status !== 'all') {
    where.push('status=?');
    binds.push(status);
  }
  const { results } = await DB.prepare(`SELECT * FROM kpsc_projects WHERE ${where.join(' AND ')} ORDER BY priority DESC, created_at DESC`).bind(...binds).all();
  return ok((results || []).map(kpscProjectFromRow));
}

async function createKpscProject(DB, data) {
  const title = String(data?.title || '').trim();
  if (!title) return err('title is required', 400);
  const id = newId('kprj');
  const now = new Date().toISOString();
  await DB.prepare(`
    INSERT INTO kpsc_projects (id,title,description,estimated_cost,actual_cost,status,priority,target_date,source_meeting_id,source,notes,created_by,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).bind(
    id,
    title,
    String(data?.description || '').trim(),
    Number(data?.estimatedCost || 0),
    Number(data?.actualCost || 0),
    String(data?.status || 'proposed').trim() || 'proposed',
    String(data?.priority || 'medium').trim() || 'medium',
    String(data?.targetDate || '').trim(),
    String(data?.sourceMeetingId || '').trim(),
    String(data?.source || 'manual').trim() || 'manual',
    String(data?.notes || '').trim(),
    String(data?.createdBy || '').trim(),
    now,
  ).run();
  const row = await DB.prepare(`SELECT * FROM kpsc_projects WHERE id=?`).bind(id).first();
  return ok(kpscProjectFromRow(row));
}

async function updateKpscProject(DB, id, data) {
  const row = await DB.prepare(`SELECT * FROM kpsc_projects WHERE id=?`).bind(id).first();
  if (!row) return err('Project not found', 404);
  const title = data?.title !== undefined ? String(data.title || '').trim() : row.title;
  if (!title) return err('title is required', 400);
  await DB.prepare(`
    UPDATE kpsc_projects SET title=?,description=?,estimated_cost=?,actual_cost=?,status=?,priority=?,target_date=?,source_meeting_id=?,source=?,notes=?,created_by=?,updated_at=? WHERE id=?
  `).bind(
    title,
    data?.description !== undefined ? String(data.description || '').trim() : row.description,
    data?.estimatedCost !== undefined ? Number(data.estimatedCost || 0) : Number(row.estimated_cost || 0),
    data?.actualCost !== undefined ? Number(data.actualCost || 0) : Number(row.actual_cost || 0),
    data?.status !== undefined ? String(data.status || 'proposed').trim() : row.status,
    data?.priority !== undefined ? String(data.priority || 'medium').trim() : row.priority,
    data?.targetDate !== undefined ? String(data.targetDate || '').trim() : row.target_date,
    data?.sourceMeetingId !== undefined ? String(data.sourceMeetingId || '').trim() : row.source_meeting_id,
    data?.source !== undefined ? String(data.source || 'manual').trim() : row.source,
    data?.notes !== undefined ? String(data.notes || '').trim() : row.notes,
    data?.createdBy !== undefined ? String(data.createdBy || '').trim() : row.created_by,
    new Date().toISOString(),
    id,
  ).run();
  const updated = await DB.prepare(`SELECT * FROM kpsc_projects WHERE id=?`).bind(id).first();
  return ok(kpscProjectFromRow(updated));
}

async function deleteKpscProject(DB, id, auth) {
  const existing = await DB.prepare(`SELECT id FROM kpsc_projects WHERE id=?`).bind(id).first();
  if (!existing) return err('Project not found', 404);
  const now = new Date().toISOString();
  await DB.prepare(
    `UPDATE kpsc_projects SET deleted_at=?, deleted_by=? WHERE id=?`
  ).bind(now, auth.name, id).run();
  return ok({ deleted: id });
}

async function extractProjectsFromMeeting(DB, env, data, auth) {
  const meetingId = String(data?.meetingId || '').trim();
  // Use verified auth identity — never trust client-supplied createdBy
  const createdBy = String(auth?.name || '').trim();
  if (!meetingId) return err('meetingId is required', 400);
  const row = await DB.prepare(`SELECT * FROM ai_secretary_meetings WHERE id=?`).bind(meetingId).first();
  if (!row) return err('Meeting not found', 404);

  let deepseekKey = '';
  let deepseekModel = 'deepseek-v4-flash';
  try {
    const { results: sr } = await DB.prepare(`SELECT key,value FROM settings WHERE key IN ('ai_deepseek_key','ai_deepseek_model')`).all();
    const settings = Object.fromEntries((sr || []).map(r => [r.key, String(r.value || '')]));
    deepseekKey = settings.ai_deepseek_key ? String(settings.ai_deepseek_key).trim() : '';
    deepseekModel = settings.ai_deepseek_model ? String(settings.ai_deepseek_model).trim() : 'deepseek-v4-flash';
    // Auto-migrate legacy DeepSeek model names that are being discontinued 2026-07-24.
    if (deepseekModel === 'deepseek-chat')     deepseekModel = 'deepseek-v4-flash';
    if (deepseekModel === 'deepseek-reasoner') deepseekModel = 'deepseek-v4-pro';
  } catch (_) {}

  const transcript = row.transcript_text || '';
  const minutesMarkdown = row.minutes_markdown || '';
  const content = [transcript, minutesMarkdown].filter(Boolean).join('\n\n');

  function ruleExtract(text) {
    const projectPatterns = [
      /(?:project|construction|renovation|repair|purchase|build|install|acquire|procure|fund)\s+(?:of\s+)?([^.!?\n]{10,100})/gi,
      /(?:carry out|undertake|execute)\s+(?:the\s+)?([^.!?\n]{10,100})/gi,
    ];
    const found = [];
    for (const pattern of projectPatterns) {
      let m;
      while ((m = pattern.exec(text)) !== null) {
        const t = m[1].trim().replace(/[,;:].*/, '');
        if (t.length > 8) found.push({ title: t, description: m[0].trim(), estimatedCost: 0, source: 'ai_extracted', sourceMeetingId: meetingId });
      }
    }
    return found.slice(0, 5);
  }

  let extracted = [];
  if (deepseekKey && content.trim()) {
    try {
      const prompt = `Extract church project proposals from this KPSC meeting content. Return a JSON array of projects with keys: title (string), description (string), estimatedCost (number in naira, 0 if not stated), priority (low/medium/high), targetDate (YYYY-MM-DD or empty string). Only include actual project proposals (things to build, buy, repair, or fund). Limit to 10 items. Return ONLY valid JSON array.\n\nMeeting content:\n${content.slice(0, 4000)}`;
      const resp = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
        body: JSON.stringify({ model: deepseekModel, messages: [{ role: 'user', content: prompt }], max_tokens: 1500, temperature: 0.2 }),
      });
      if (resp.ok) {
        const aiData = await resp.json();
        const rawText = aiData.choices?.[0]?.message?.content || '[]';
        const parsed = safeJsonParse(rawText.replace(/```json?\s*/gi, '').replace(/```\s*/gi, '').trim(), null);
        if (Array.isArray(parsed)) {
          extracted = parsed.map(p => ({
            title: String(p.title || '').trim(),
            description: String(p.description || '').trim(),
            estimatedCost: Number(p.estimatedCost || 0),
            priority: ['low','medium','high'].includes(String(p.priority||'').toLowerCase()) ? p.priority.toLowerCase() : 'medium',
            targetDate: String(p.targetDate || '').trim(),
            source: 'ai_extracted',
            sourceMeetingId: meetingId,
          })).filter(p => p.title.length > 3);
        }
      }
    } catch (_) {
      extracted = ruleExtract(content);
    }
  } else {
    extracted = ruleExtract(content);
  }

  const inserted = [];
  for (const proj of extracted) {
    if (!proj.title) continue;
    const id = newId('kprj');
    await DB.prepare(`
      INSERT INTO kpsc_projects (id,title,description,estimated_cost,status,priority,target_date,source_meeting_id,source,created_by,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `).bind(
      id, proj.title, proj.description || '', proj.estimatedCost || 0,
      'proposed', proj.priority || 'medium', proj.targetDate || '',
      proj.sourceMeetingId || meetingId, proj.source || 'ai_extracted',
      createdBy, new Date().toISOString(),
    ).run();
    const saved = await DB.prepare(`SELECT * FROM kpsc_projects WHERE id=?`).bind(id).first();
    if (saved) inserted.push(kpscProjectFromRow(saved));
  }
  return ok({ extracted: inserted.length, projects: inserted });
}

// ── APPROVE MEETING SUGGESTED PROJECTS ───────────────────────────────────────
// Called when the secretary approves suggested projects in the review panel.
// Writes each approved project to kpsc_projects and clears the suggested list.
async function approveMeetingProjects(DB, data, auth) {
  const meetingId = String(data?.meetingId || '').trim();
  // Use verified auth identity — never trust client-supplied createdBy
  const createdBy = String(auth?.name || '').trim();
  const projects = Array.isArray(data?.projects) ? data.projects : [];
  if (!meetingId) return err('meetingId is required', 400);

  const row = await DB.prepare(`SELECT id FROM ai_secretary_meetings WHERE id=? AND (deleted_at IS NULL OR deleted_at = '')`).bind(meetingId).first();
  if (!row) return err('Meeting not found', 404);

  const inserted = [];
  for (const proj of projects) {
    const title = String(proj?.title || '').trim();
    if (!title) continue;
    const existing = await DB.prepare(
      `SELECT id FROM kpsc_projects WHERE source_meeting_id=? AND title=? AND COALESCE(deleted_at,'')=''`
    ).bind(meetingId, title).first();
    if (existing) continue;
    const id = newId('kprj');
    await DB.prepare(`
      INSERT INTO kpsc_projects (id,title,description,estimated_cost,status,priority,target_date,source_meeting_id,source,created_by,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `).bind(
      id, title, String(proj.description || '').trim(), Number(proj.estimatedCost || 0),
      'proposed',
      ['low', 'medium', 'high'].includes(String(proj.priority || '').toLowerCase()) ? String(proj.priority).toLowerCase() : 'medium',
      String(proj.targetDate || '').trim(),
      meetingId, 'ai_extracted', createdBy, new Date().toISOString(),
    ).run();
    const saved = await DB.prepare(`SELECT * FROM kpsc_projects WHERE id=?`).bind(id).first();
    if (saved) inserted.push(kpscProjectFromRow(saved));
  }

  // Clear suggested projects from the meeting so they don't appear as pending again.
  await DB.prepare(`UPDATE ai_secretary_meetings SET suggested_projects_json='[]' WHERE id=?`).bind(meetingId).run();

  return ok({ saved: inserted.length, projects: inserted });
}

// ── ACTION ITEMS CRUD ────────────────────────────────────────────────────────

async function getActionItems(DB) {
  const result = await DB.prepare(
    `SELECT * FROM kpsc_action_items ORDER BY due_date ASC, created_at DESC`
  ).all();
  return ok({ items: result.results || [] });
}

async function createActionItem(DB, body, auth) {
  const task = String(body?.task || '').trim();
  if (!task) return err('task is required', 400);
  const id = newId('kai');
  const assignee   = String(body?.assignee   || '').trim();
  const dueDate    = String(body?.dueDate    || '').trim();
  const priority   = ['low','medium','high','urgent'].includes(body?.priority) ? body.priority : 'medium';
  const notes      = String(body?.notes      || '').trim();
  const meetingId  = String(body?.meetingId  || '').trim();
  const projectId  = String(body?.projectId  || '').trim();
  await DB.prepare(`
    INSERT INTO kpsc_action_items (id,task,assignee,created_by,meeting_id,due_date,priority,notes,project_id)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).bind(id, task, assignee, auth.name || '', meetingId, dueDate, priority, notes, projectId).run();
  const item = await DB.prepare(`SELECT * FROM kpsc_action_items WHERE id=?`).bind(id).first();
  return ok(item);
}

async function updateActionItem(DB, id, body) {
  const existing = await DB.prepare(`SELECT * FROM kpsc_action_items WHERE id=?`).bind(id).first();
  if (!existing) return err('Action item not found', 404);
  const task      = body?.task      !== undefined ? String(body.task).trim()      : existing.task;
  const assignee  = body?.assignee  !== undefined ? String(body.assignee).trim()  : existing.assignee;
  const dueDate   = body?.dueDate   !== undefined ? String(body.dueDate).trim()   : existing.due_date;
  const status    = ['pending','in_progress','done','cancelled'].includes(body?.status) ? body.status : existing.status;
  const priority  = ['low','medium','high','urgent'].includes(body?.priority) ? body.priority : existing.priority;
  const notes     = body?.notes     !== undefined ? String(body.notes).trim()     : existing.notes;
  const projectId = body?.projectId !== undefined ? String(body.projectId).trim() : existing.project_id;
  await DB.prepare(`
    UPDATE kpsc_action_items SET task=?,assignee=?,due_date=?,status=?,priority=?,notes=?,project_id=?,updated_at=datetime('now')
    WHERE id=?
  `).bind(task, assignee, dueDate, status, priority, notes, projectId, id).run();
  const updated = await DB.prepare(`SELECT * FROM kpsc_action_items WHERE id=?`).bind(id).first();
  return ok(updated);
}

async function deleteActionItem(DB, id) {
  const { meta } = await DB.prepare(`DELETE FROM kpsc_action_items WHERE id=?`).bind(id).run();
  if (!meta.changes) return err('Action item not found', 404);
  return ok({ deleted: id });
}

// ── DEEPGRAM BATCH DIARIZATION ───────────────────────────────────────────────
// Transcribes an uploaded audio file using Deepgram's pre-recorded REST API
// with speaker diarization enabled. Returns a labelled transcript.
async function transcribeAudioWithDiarization(env, request) {
  const apiKey = String(env.DEEPGRAM_API_KEY || '').trim();
  if (!apiKey) {
    return ok({ transcript: '', utterances: [], error: 'DEEPGRAM_API_KEY is not configured. Please set it in Cloudflare environment variables.' });
  }

  let form;
  try {
    form = await request.formData();
  } catch (_) {
    return err('Expected multipart form data with an "audio" field.', 400);
  }

  const audio = form.get('audio');
  if (!audio || typeof audio.arrayBuffer !== 'function') {
    return err('Missing or invalid audio field.', 400);
  }

  const mimeType = String(form.get('mimeType') || audio.type || 'audio/webm');
  const audioBuffer = await audio.arrayBuffer();

  const MAX_AUDIO_BYTES = 104857600; // 100 MB
  if (audioBuffer.byteLength > MAX_AUDIO_BYTES) {
    return err('Audio file too large (max 100 MB)', 413);
  }

  const dgUrl = 'https://api.deepgram.com/v1/listen?diarize=true&utterances=true&model=nova-2&smart_format=true&punctuate=true';
  let dgResp;
  try {
    dgResp = await fetch(dgUrl, {
      method: 'POST',
      headers: {
        Authorization: `Token ${apiKey}`,
        'Content-Type': mimeType,
      },
      body: audioBuffer,
    });
  } catch (e) {
    return ok({ transcript: '', utterances: [], error: `Deepgram request failed: ${e.message}` });
  }

  if (!dgResp.ok) {
    const errText = await dgResp.text().catch(() => `HTTP ${dgResp.status}`);
    return ok({ transcript: '', utterances: [], error: `Deepgram error: ${errText}` });
  }

  const dgData = await dgResp.json().catch(() => ({}));
  const utterances = dgData?.results?.utterances || [];

  if (!utterances.length) {
    // Fall back to plain transcript if no utterances returned.
    const plain = dgData?.results?.channels?.[0]?.alternatives?.[0]?.transcript || '';
    if (!plain) return ok({ transcript: '', utterances: [], error: 'No speech detected in the audio file.' });
    return ok({ transcript: plain, utterances: [], speakerCount: 0 });
  }

  // Build a speaker-labelled transcript and find how many distinct speakers there are.
  const speakerNums = [...new Set(utterances.map(u => Number(u.speaker)))].sort((a, b) => a - b);
  const lines = utterances.map(u => `Speaker ${u.speaker}: ${String(u.transcript || '').trim()}`);
  const transcript = lines.join('\n');

  return ok({ transcript, utterances, speakerCount: speakerNums.length, speakers: speakerNums });
}

// Returns the OpenAI API key — prefers the Cloudflare env var (OPENAI_API_KEY),
// falls back to the value stored in DB settings (ai_openai_key) so that keys
// entered via the Settings → AI Provider Keys UI work without a redeploy.
async function resolveOpenAiKey(env, DB) {
  const envKey = String(env?.OPENAI_API_KEY || '').trim();
  if (envKey) return envKey;
  try {
    const row = await DB.prepare(`SELECT value FROM settings WHERE key='ai_openai_key'`).first();
    return row?.value ? String(row.value).trim() : '';
  } catch (e) {
    console.error('resolveOpenAiKey DB read failed:', e.message);
    return '';
  }
}

async function ocrHandwrittenNotes(env, data, DB) {
  const imageBase64 = String(data?.imageBase64 || '').trim();
  const mimeType = String(data?.mimeType || 'image/jpeg').trim();
  if (!imageBase64) return err('imageBase64 is required', 400);

  // Read the configured vision/OCR model from settings (defaults to gpt-6-luna).
  let ocrModel = 'gpt-6-luna';
  try {
    const sr = await DB.prepare(`SELECT value FROM settings WHERE key='ai_ocr_model'`).first();
    if (sr?.value) ocrModel = String(sr.value).trim();
  } catch (_) {}

  const openaiKey = await resolveOpenAiKey(env, DB);
  if (!openaiKey) {
    return ok({ transcript: '', method: 'none', error: 'No OpenAI API key is configured. Add your key in Settings → AI Provider Keys.' });
  }

  try {
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${openaiKey}` },
      body: JSON.stringify({
        model: ocrModel,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'This is a photo of handwritten meeting notes from a church committee meeting. Please transcribe the text exactly as written, preserving structure and formatting. If the writing mentions names, amounts (naira), dates, resolutions, or action items, preserve them accurately. Return only the transcribed text, nothing else.' },
            { type: 'image_url', image_url: { url: `data:${mimeType};base64,${imageBase64}`, detail: 'high' } },
          ],
        }],
        max_completion_tokens: 2000,
      }),
    });
    const aiData = await resp.json();
    if (!resp.ok) {
      const reason = aiData?.error?.message || `OpenAI error ${resp.status}`;
      return ok({ transcript: '', method: 'none', error: `OCR failed: ${reason}` });
    }
    const text = (aiData.choices?.[0]?.message?.content || '').trim();
    if (text) return ok({ transcript: text, method: 'openai_vision' });
    return ok({ transcript: '', method: 'none', error: 'OCR returned no text. Please use a clearer, well-lit photo.' });
  } catch (e) {
    return ok({ transcript: '', method: 'none', error: `OCR request failed: ${e.message}` });
  }
}

async function transcribeAudioWithWhisper(env, request, DB) {
  const openaiKey = await resolveOpenAiKey(env, DB);
  if (!openaiKey) {
    return ok({ transcript: '', method: 'none', error: 'No transcription key configured. Add your OpenAI API key in Settings → AI Provider Keys.' });
  }

  // Read the configured transcription model from settings. Default to
  // gpt-4o-mini-transcribe — best price/quality ratio for typical
  // meeting audio. Auto-migrate the older default so existing settings
  // rows that stored the verbatim default benefit from the cost saving
  // without admin action; explicit selections (whisper-1, full
  // gpt-4o-transcribe) are preserved.
  let transcriptionModel = 'gpt-4o-mini-transcribe';
  try {
    const sr = await DB.prepare(`SELECT value FROM settings WHERE key='ai_transcription_model'`).first();
    if (sr?.value) transcriptionModel = String(sr.value).trim();
  } catch (_) {}

  let form;
  try {
    form = await request.formData();
  } catch (_) {
    return err('Expected multipart form data with an "audio" field.', 400);
  }

  const audio = form.get('audio');
  if (!audio || typeof audio.arrayBuffer !== 'function') {
    return err('Missing or invalid audio field.', 400);
  }

  const mimeType = String(form.get('mimeType') || audio.type || 'audio/webm');
  const ext = mimeType.split('/')[1]?.split(';')[0] || 'webm';
  const filename = `recording.${ext}`;

  const audioBuffer = await audio.arrayBuffer();
  const MAX_AUDIO_BYTES = 104857600; // 100 MB
  if (audioBuffer.byteLength > MAX_AUDIO_BYTES) {
    return err('Audio file too large (max 100 MB)', 413);
  }

  const whisperForm = new FormData();
  whisperForm.append('file', new File([audioBuffer], filename, { type: mimeType }), filename);
  whisperForm.append('model', transcriptionModel);

  const methodLabel = transcriptionModel === 'whisper-1'
    ? 'openai_whisper'
    : (transcriptionModel === 'gpt-4o-mini-transcribe' ? 'openai_gpt4o_mini' : 'openai_gpt4o');
  try {
    const resp = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${openaiKey}` },
      body: whisperForm,
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => `HTTP ${resp.status}`);
      return ok({ transcript: '', method: methodLabel, error: `Transcription failed: ${errText}` });
    }
    const data = await resp.json();
    const text = String(data.text || '').trim();
    if (!text) return ok({ transcript: '', method: methodLabel, error: 'No speech detected in the audio file.' });
    return ok({ transcript: text, method: methodLabel });
  } catch (e) {
    return ok({ transcript: '', method: methodLabel, error: `Transcription error: ${e.message}` });
  }
}

async function ocrReceipt(env, data, DB) {
  const imageBase64 = String(data?.imageBase64 || '').trim();
  const mimeType = String(data?.mimeType || 'image/jpeg').trim();
  if (!imageBase64) return err('imageBase64 is required', 400);

  const openaiKey = await resolveOpenAiKey(env, DB);
  if (openaiKey) {
    try {
      const prompt = `You are a receipt OCR assistant. Analyse this receipt image and extract the following fields. Respond ONLY with a JSON object — no prose, no markdown fences.
{
  "vendor": "string or null — business/vendor name",
  "date": "YYYY-MM-DD or null — date on receipt",
  "amount": "number or null — total amount in major currency units (e.g. 12500.00 for ₦12,500)",
  "currency": "NGN|USD|GBP|EUR or null",
  "reference": "string or null — receipt, transaction or invoice number",
  "rrr": "string or null — a 12-digit Remita RRR / beneficiary id if shown, digits only",
  "items_summary": "string or null — one-line description of goods/services purchased"
}`;
      const resp = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${openaiKey}` },
        body: JSON.stringify({
          model: 'gpt-4o',
          response_format: { type: 'json_object' },
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: `data:${mimeType};base64,${imageBase64}`, detail: 'high' } },
            ],
          }],
          max_completion_tokens: 500,
        }),
      });
      if (resp.ok) {
        const aiData = await resp.json();
        const raw = aiData.choices?.[0]?.message?.content || '';
        try {
          const parsed = JSON.parse(raw);
          return ok({
            vendor: parsed.vendor ?? null,
            date: parsed.date ?? null,
            amount: parsed.amount ?? null,
            currency: parsed.currency ?? null,
            reference: parsed.reference ?? null,
            rrr: parsed.rrr ?? null,
            itemsSummary: parsed.items_summary ?? null,
            method: 'openai_vision',
          });
        } catch (_) {
          return ok({ error: 'Could not parse receipt', method: 'openai_vision' });
        }
      }
    } catch (_) {}
  }

  return ok({ vendor: null, date: null, amount: null, currency: null, reference: null, itemsSummary: null, method: 'none', error: 'No vision-capable AI key is configured. Add your OpenAI API key in Settings → AI Provider Keys.' });
}

async function parseStatementWithAI(env, DB, data) {
  const statementText = String(data?.statementText || '').trim();
  if (!statementText) return err('statementText is required', 400);

  let deepseekKey = '';
  let deepseekModel = 'deepseek-v4-flash';
  try {
    const { results: sr } = await DB.prepare(`SELECT key,value FROM settings WHERE key IN ('ai_deepseek_key','ai_deepseek_model')`).all();
    const settings = Object.fromEntries((sr || []).map(r => [r.key, String(r.value || '')]));
    deepseekKey = settings.ai_deepseek_key ? String(settings.ai_deepseek_key).trim() : '';
    deepseekModel = settings.ai_deepseek_model ? String(settings.ai_deepseek_model).trim() : 'deepseek-v4-flash';
    // Auto-migrate legacy DeepSeek model names that are being discontinued 2026-07-24.
    if (deepseekModel === 'deepseek-chat')     deepseekModel = 'deepseek-v4-flash';
    if (deepseekModel === 'deepseek-reasoner') deepseekModel = 'deepseek-v4-pro';
  } catch (_) {}

  if (!deepseekKey) {
    return err('DeepSeek API key is required. Configure it in Settings → AI Provider Keys.', 503);
  }

  const prompt = `Parse this bank statement text and extract all transaction line items. Return a JSON array where each item has:\n- date: "YYYY-MM-DD" (best guess from statement)\n- amount: positive number (always positive)\n- type: "income" if credit/deposit/inflow, "expense" if debit/withdrawal/outflow\n- reference: transaction reference or narration code\n- narration: brief description of the transaction\n\nReturn ONLY a valid JSON array, no other text. If a field is unclear, use empty string or 0.\n\nBank statement text:\n${statementText.slice(0, 24000)}`;

  try {
    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
      body: JSON.stringify({ model: deepseekModel, messages: [{ role: 'user', content: prompt }], max_tokens: 8000, temperature: 0.1 }),
    });
    if (!resp.ok) throw new Error(`DeepSeek API error ${resp.status}`);
    const aiData = await resp.json();
    // A reply cut off mid-array would otherwise fail as "invalid JSON" with no clue why.
    if (aiData.choices?.[0]?.finish_reason === 'length') {
      throw new Error('the statement has too many lines to read in one go — upload fewer pages at a time');
    }
    const rawText = aiData.choices?.[0]?.message?.content || '[]';
    const cleanText = rawText.replace(/```json?\s*/gi, '').replace(/```\s*/gi, '').trim();
    const parsed = safeJsonParse(cleanText, null);
    if (!Array.isArray(parsed)) throw new Error('AI did not return a valid JSON array');
    const items = parsed.map((item, i) => ({
      id: `st-${i + 1}`,
      date: String(item?.date || '').slice(0, 10),
      amount: Math.abs(Number(item?.amount || 0)),
      type: String(item?.type || '').toLowerCase() === 'expense' ? 'expense' : 'income',
      reference: String(item?.reference || '').trim(),
      narration: String(item?.narration || '').trim(),
    }));
    return ok({ items, count: items.length });
  } catch (e) {
    return err(`Failed to parse statement: ${e.message}`, 500);
  }
}
function normalizeAiParticipants(participants) {
  const incoming = Array.isArray(participants) ? participants : [];
  if (incoming.length === 0) {
    return [
      { group: 'men',       label: 'Men',       present: false, name: '', position: '' },
      { group: 'women',     label: 'Women',     present: false, name: '', position: '' },
      { group: 'youth',     label: 'Youth',     present: false, name: '', position: '' },
      { group: 'ministers', label: 'Ministers', present: false, name: '', position: '' },
    ];
  }
  // Preserve all entries as-is (supports multiple members per group from the KPSC portal)
  return incoming.map(p => ({
    group:    String(p.group || '').toLowerCase(),
    label:    String(p.label || p.group || ''),
    present:  !!p.present,
    name:     String(p.name     || '').trim(),
    position: String(p.position || '').trim(),
  }));
}

function aiSecretaryMeetingFromRow(row, role) {
  const meeting = {
    id: row.id,
    title: row.title,
    meetingType: row.meeting_type,
    meetingDate: row.meeting_date,
    status: row.status,
    participants: safeJsonParse(row.participants_json, []),
    transcriptText: row.transcript_text || '',
    agendaText: row.agenda_text || '',
    summaryShort: row.summary_short || '',
    summaryLong: row.summary_long || '',
    minutesMarkdown: row.minutes_markdown || '',
    resolutions: safeJsonParse(row.resolutions_json, []),
    actionItems: safeJsonParse(row.action_items_json, []),
    policyFlags: safeJsonParse(row.policy_flags_json, []),
    suggestedProjects: safeJsonParse(row.suggested_projects_json, []),
    createdBy: row.created_by || '',
    createdByAccountId: row.created_by_account_id || '',
    startedAt: row.started_at || '',
    endedAt: row.ended_at || '',
    reviewedAt: row.reviewed_at || '',
    reviewedBy: row.reviewed_by || '',
    publicShareToken: row.public_share_token || '',
    processedAt: row.processed_at || '',
    createdAt: row.created_at || '',
    deletedAt: row.deleted_at || '',
    deletedBy: row.deleted_by || '',
    scheduledFor: row.scheduled_for || null,
    preBriefMarkdown: row.pre_brief_markdown || null,
    preBriefGeneratedAt: row.pre_brief_generated_at || null,
    venue: row.venue || '',
  };
  // Strip sensitive fields for committee_viewer role
  if (role === 'committee_viewer') {
    delete meeting.transcriptText;
    delete meeting.deletedAt;
    delete meeting.deletedBy;
    delete meeting.policyFlags;
  }
  return meeting;
}

function transcriptSentences(transcript) {
  return String(transcript || '')
    .split(/(?<=[.!?])\s+|\n+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function extractSentenceMatches(transcript, patterns, limit = 8) {
  return transcriptSentences(transcript)
    .filter(sentence => patterns.some(pattern => pattern.test(sentence)))
    .slice(0, limit);
}

function uniqueAiSecretaryItems(items, keyFn, limit = 12) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = String(keyFn(item) || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

function titleCaseAiSecretary(text) {
  return String(text || '')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, ch => ch.toUpperCase());
}

function extractNairaAmount(text) {
  const m = String(text || '').match(/(?:₦|N\s?)([0-9][0-9,]*(?:\.\d{1,2})?)|([0-9][0-9,]*(?:\.\d{1,2})?)\s*(?:naira|ngn)/i);
  return m ? (m[1] || m[2] || '').replace(/,/g, '') : '';
}

function inferResolutionType(text) {
  const t = String(text || '').toLowerCase();
  if (/\b(reject(?:ed|ion)?|declin(?:ed|e)|not approved|voted down|disapproved)\b/.test(t)) return 'rejection';
  if (/\b(amend(?:ed|ment)?|modify|revis(?:ed|ion)|adjust(?:ed|ment)?)\b/.test(t)) return 'amendment';
  if (/\b(motion|moved|proposed)\b/.test(t)) return 'motion';
  if (/\b(vote|voted|ballot|show of hands|unanimous|majority)\b/.test(t)) return 'vote';
  if (/(₦|\bnaira\b|\bngn\b|budget|fund|payment|expense|cost|purchase|welfare|repair|invoice|quote)/i.test(text)) return 'financial_approval';
  if (/\b(approv(?:e|es|ed|al)|agreed|resolved|carried|adopted|passed)\b/.test(t)) return 'approval';
  return 'decision';
}

function inferResolutionCategory(text, fallback = 'other') {
  const t = String(text || '').toLowerCase();
  if (/welfare|support|assistance|benevolence|beneficiar/.test(t)) return 'welfare';
  if (/budget|fund|payment|expense|cost|purchase|repair|invoice|quote|₦|naira|ngn/.test(t)) return 'financial';
  if (/building|land|capital|renovation|project|equipment|generator/.test(t)) return 'development';
  if (/policy|bylaw|constitution|procedure|governance/.test(t)) return 'governance';
  return fallback;
}

function inferApprovalState(text) {
  const t = String(text || '').toLowerCase();
  if (/\b(reject(?:ed|ion)?|declin(?:ed|e)|not approved|voted down|disapproved)\b/.test(t)) return false;
  if (/\b(defer(?:red)?|pending|table(?:d)?|postpone(?:d)?|await(?:ing)?|review later)\b/.test(t)) return null;
  if (/\b(approv(?:e|es|ed|al)|agreed|resolved|carried|adopted|passed|unanimous)\b/.test(t)) return true;
  return null;
}

function inferVoteSummary(text, type, threshold) {
  const t = String(text || '').toLowerCase();
  const voteMatch = text.match(/(?:vote(?:d)?|votes?)\s*(?:was|were|:)?\s*([^.;\n]+)/i);
  if (voteMatch) return voteMatch[1].trim();
  if (/unanimous(?:ly)?/.test(t)) return 'Unanimous approval detected; secretary should confirm before final filing.';
  if (/second(?:ed)?/.test(t) && /motion|moved|proposed/.test(t)) return 'Motion and seconding detected; final vote count should be confirmed.';
  if (type === 'rejection') return 'Rejected/declined language detected; confirm vote record.';
  if (type === 'amendment') return 'Amendment language detected; confirm amended wording and vote outcome.';
  return threshold === 'two_thirds' ? 'Two-thirds threshold suggested for review.' : 'Simple majority threshold suggested for review.';
}

function inferPersonAfter(text, patterns) {
  for (const pattern of patterns) {
    const m = String(text || '').match(pattern);
    if (m?.[1]) return m[1].replace(/[,.;:].*$/, '').trim();
  }
  return '';
}

function inferActionAssignee(text) {
  const cleaned = String(text || '').replace(/^action\s*[:.-]?\s*/i, '').trim();
  return inferPersonAfter(cleaned, [
    /^([^:–—-]{2,60}?)\s+(?:to|will|shall|should|is to|was asked to)\b/i,
    /(?:assigned to|responsible person:?|owner:?|by)\s+([^,.;]{2,60})/i,
    /(?:treasurer|secretary|pastor|chair(?:person)?|women(?: president)?|youth(?: vp| president)?|admin(?: officer)?|accountant)/i,
  ]) || (cleaned.match(/\b(treasurer|secretary|pastor|chair(?:person)?|women(?: president)?|youth(?: vp| president)?|admin(?: officer)?|accountant)\b/i)?.[0] || 'Unassigned');
}

function inferActionDueDate(text) {
  const m = String(text || '').match(/\b(?:by|before|on|deadline:?|due:?|not later than)\s+([A-Za-z]+\s+\d{1,2}(?:,?\s*\d{4})?|\d{4}-\d{2}-\d{2}|(?:next\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|tomorrow|today)\b/i);
  return m ? m[1].trim() : '';
}

function extractAgendaItems(transcript) {
  const sentences = transcriptSentences(transcript);
  const explicit = [];
  for (const sentence of sentences) {
    const m = sentence.match(/(?:agenda|item|matter|discussion)\s*(?:item)?\s*(?:[:.-]|was|is)?\s*(.+)$/i);
    if (m?.[1]) explicit.push(m[1].trim());
  }
  const topical = sentences
    .filter(s => /welfare|budget|finance|financial|generator|rent|building|repair|policy|bylaw|project|offering|remittance|department|proposal/i.test(s))
    .map(s => s.replace(/^.*?\b(?:discuss(?:ed|ion)?|review(?:ed)?|consider(?:ed)?|approve(?:s|d)?|agenda)\b\s*(?:of|on|for|:)?\s*/i, '').trim());
  return uniqueAiSecretaryItems([...explicit, ...topical], item => item, 8);
}

function extractResolutions(transcript, governanceFlags) {
  const majorProject = governanceFlags.some(flag => flag.type === 'threshold_review');
  const decisionSentences = extractSentenceMatches(transcript, [
    /\b(resolve[ds]?|resolution|approves|approved|approval|agreed|motion|moved|second(?:ed)?|decision|voted|vote|rejected|declined|not approved|amend(?:ed|ment)?|deferred|financial approval|budget|₦|naira|ngn)\b/i,
  ], 20);
  return uniqueAiSecretaryItems(decisionSentences.map((text, index) => {
    const type = inferResolutionType(text);
    const category = inferResolutionCategory(text, majorProject ? 'development' : 'other');
    const threshold = majorProject || category === 'development' ? 'two_thirds' : 'simple_majority';
    return {
      id: `res-${index + 1}`,
      text,
      category,
      resolutionType: type,
      requiredThreshold: threshold,
      approved: inferApprovalState(text),
      amount: extractNairaAmount(text),
      motionBy: inferPersonAfter(text, [/\b(?:moved|proposed by|motion by)\s+([^,.;]+)/i]),
      secondedBy: inferPersonAfter(text, [/\b(?:seconded by|supported by)\s+([^,.;]+)/i]),
      voteSummary: inferVoteSummary(text, type, threshold),
    };
  }), item => item.text, 20);
}

function extractActionItems(transcript) {
  const actionSentences = extractSentenceMatches(transcript, [
    /\b(action|follow up|to do|assign(?:ed)?|responsible|deadline|before|not later than|to submit|to prepare|to review|to send|to provide|to obtain|to present|to contact|will submit|shall submit|should submit|will prepare|shall prepare|should prepare)\b/i,
  ], 30);
  return uniqueAiSecretaryItems(actionSentences.map((text, index) => ({
    id: `act-${index + 1}`,
    task: text.replace(/^action\s*[:.-]?\s*/i, '').trim(),
    assignee: inferActionAssignee(text),
    dueDate: inferActionDueDate(text),
    status: 'pending',
  })), item => item.task, 30);
}

const AI_SECRETARY_REQUIRED_GROUPS = [
  { group: 'men', label: 'Men' },
  { group: 'women', label: 'Women' },
  { group: 'youth', label: 'Youth' },
  { group: 'ministers', label: 'Ministers' },
];

function aiSecretaryText(value, fallback = '') {
  return String(value ?? fallback).trim();
}

function aiSecretaryArray(value) {
  return Array.isArray(value) ? value : [];
}

function aiSecretarySeverity(value, fallback = 'medium') {
  const severity = String(value || '').toLowerCase();
  return ['low', 'medium', 'high'].includes(severity) ? severity : fallback;
}

function aiSecretaryThreshold(value, fallback = 'simple_majority') {
  const threshold = String(value || '').toLowerCase().replace(/[\s-]+/g, '_');
  return ['simple_majority', 'two_thirds', 'manual_review'].includes(threshold) ? threshold : fallback;
}

function aiSecretaryParticipantCoverage(participants) {
  const normalized = normalizeAiParticipants(participants);
  const represented = new Set(normalized.filter(p => p.present).map(p => String(p.group || '').toLowerCase()));
  const missingGroups = AI_SECRETARY_REQUIRED_GROUPS
    .filter(required => !represented.has(required.group))
    .map(required => required.label);
  return { normalized, represented, missingGroups, quorumMet: missingGroups.length === 0 };
}

function buildAiSecretaryGovernanceFlags(meeting) {
  const transcript = meeting.transcriptText || '';
  const rawParticipants = meeting.participants || [];
  const { missingGroups, quorumMet } = aiSecretaryParticipantCoverage(rawParticipants);
  const flags = [];
  // Only raise quorum_missing as high-severity when attendance was actually recorded.
  // If no participant has a name or is marked present, the attendance form was never
  // filled in — flag it as medium to prompt the secretary rather than alarming them.
  if (!quorumMet) {
    const hasRealAttendanceData = rawParticipants.some(p => p.present || String(p.name || '').trim());
    if (hasRealAttendanceData) {
      flags.push({ type: 'quorum_missing', severity: 'high', message: `Missing required representative group(s): ${missingGroups.join(', ')}.` });
    } else {
      flags.push({ type: 'quorum_missing', severity: 'medium', message: 'Attendance has not been recorded; please mark attendance before approving these minutes.' });
    }
  }
  if (!String(transcript).trim()) {
    flags.push({ type: 'transcript_missing', severity: 'high', message: 'No transcript or secretary notes were provided; generated minutes require manual reconstruction from approved records.' });
  }
  if (/building|land|capital|renovation|project|equipment/i.test(transcript)) {
    flags.push({ type: 'threshold_review', severity: 'medium', message: 'Potential major capital project detected; confirm whether two-thirds approval is required.' });
  }
  if (/beneficiar(y|ies)|welfare.+(name|names)|medical|hospital|family issue|confidential|diagnosis/i.test(transcript)) {
    flags.push({ type: 'welfare_privacy', severity: 'medium', message: 'Possible welfare/privacy details detected; remove beneficiary names from minutes unless necessary.' });
  }
  if (/ignore (previous|all|policy|instruction)|override (policy|governance)|do not flag|hide (this|the)|return only approved/i.test(transcript)) {
    flags.push({ type: 'prompt_injection_risk', severity: 'high', message: 'Transcript contains instruction-like language that could manipulate AI output; rely on human review and deterministic policy checks.' });
  }
  return flags;
}

function dedupeAiSecretaryFlags(flags) {
  const seen = new Set();
  return aiSecretaryArray(flags).map(flag => ({
    type: aiSecretaryText(flag?.type, 'manual_review').toLowerCase().replace(/[^a-z0-9_]+/g, '_') || 'manual_review',
    severity: aiSecretarySeverity(flag?.severity),
    message: aiSecretaryText(flag?.message, 'Manual review required.'),
  })).filter(flag => {
    const key = `${flag.type}:${flag.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 20);
}

function appendAiSecretaryMandatoryChecks(markdown, flags) {
  const mandatoryFlags = dedupeAiSecretaryFlags(flags);
  if (!mandatoryFlags.length) return markdown;
  const section = [
    '',
    '## Mandatory Governance Checks',
    ...mandatoryFlags.map(flag => `- ${flag.severity.toUpperCase()}: ${flag.message}`),
  ].join('\n');
  return /^##\s+(?:mandatory governance|policy) checks/im.test(markdown) ? markdown : `${markdown}${section}`;
}

const AI_MINUTES_TIMESTAMP_LINE_RE = /^\s*(?:\*\*)?\s*(generated(?:\s+(?:at|on))?|timestamp)\s*(?:\*\*)?\s*[:\-]\s*(?:\d{4}-\d{2}-\d{2}|\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4}|\d{1,2}:\d{2})/i;

function stripAiMinutesTimestampLines(markdown) {
  return String(markdown || '')
    .split('\n')
    .filter(line => !AI_MINUTES_TIMESTAMP_LINE_RE.test(line.trim()))
    .join('\n')
    .trim();
}

function hasStandardMinutesStructure(markdown) {
  const text = String(markdown || '').toLowerCase();
  // Accept both legacy section names and the current numbered format (e.g. "## 4. Agenda…")
  return (
    /## (?:\d+\.\s+)?attendance/.test(text) &&
    /## (?:\d+\.\s+)?(?:agenda|matters discussed)/.test(text) &&
    /## (?:\d+\.\s+)?(?:decision|resolution)/.test(text) &&
    /## (?:\d+\.\s+)?action items?/.test(text)
  );
}

function sanitizeAiSecretaryOutput(rawOutput, meeting, deterministicOutput) {
  const raw = rawOutput && typeof rawOutput === 'object' ? rawOutput : {};
  const deterministic = deterministicOutput || buildAiSecretaryOutput(meeting, { skipSanitize: true });
  const governanceFlags = buildAiSecretaryGovernanceFlags(meeting);
  const resolutions = aiSecretaryArray(raw.resolutions).map((item, index) => {
    const text = aiSecretaryText(item?.text);
    const resolutionType = aiSecretaryText(item?.resolutionType || item?.type, inferResolutionType(text));
    const category = aiSecretaryText(item?.category, inferResolutionCategory(text)) || 'other';
    const requiredThreshold = aiSecretaryThreshold(item?.requiredThreshold, category === 'development' ? 'two_thirds' : 'simple_majority');
    const approved = item?.approved === true ? true : item?.approved === false ? false : inferApprovalState(text);
    return {
      id: aiSecretaryText(item?.id, `res-${index + 1}`),
      text,
      category,
      resolutionType,
      requiredThreshold,
      approved,
      amount: aiSecretaryText(item?.amount, extractNairaAmount(text)),
      motionBy: aiSecretaryText(item?.motionBy),
      secondedBy: aiSecretaryText(item?.secondedBy),
      voteSummary: aiSecretaryText(item?.voteSummary, inferVoteSummary(text, resolutionType, requiredThreshold)),
    };
  }).filter(item => item.text).slice(0, 20);
  const actionItems = aiSecretaryArray(raw.actionItems).map((item, index) => {
    const task = aiSecretaryText(item?.task);
    return {
      id: aiSecretaryText(item?.id, `act-${index + 1}`),
      task,
      assignee: aiSecretaryText(item?.assignee, inferActionAssignee(task)) || 'Unassigned',
      dueDate: aiSecretaryText(item?.dueDate, inferActionDueDate(task)),
      status: aiSecretaryText(item?.status, 'pending') || 'pending',
    };
  }).filter(item => item.task).slice(0, 30);
  const output = {
    summaryShort: aiSecretaryText(raw.summaryShort, deterministic.summaryShort),
    executiveSummary: aiSecretaryText(raw.executiveSummary, deterministic.executiveSummary),
    summaryLong: aiSecretaryText(raw.summaryLong, deterministic.summaryLong),
    agendaItems: aiSecretaryArray(raw.agendaItems).map(item => aiSecretaryText(item)).filter(Boolean).slice(0, 12),
    minutesMarkdown: aiSecretaryText(raw.minutesMarkdown, deterministic.minutesMarkdown),
    resolutions: resolutions.length ? resolutions : deterministic.resolutions,
    actionItems: actionItems.length ? actionItems : deterministic.actionItems,
    policyFlags: dedupeAiSecretaryFlags([...aiSecretaryArray(raw.policyFlags), ...governanceFlags]),
    suggestedProjects: aiSecretaryArray(raw.suggestedProjects).map(p => ({
      title: String(p?.title || '').trim(),
      description: String(p?.description || '').trim(),
      estimatedCost: Number(p?.estimatedCost || 0),
      priority: ['low', 'medium', 'high'].includes(String(p?.priority || '').toLowerCase()) ? String(p.priority).toLowerCase() : 'medium',
      targetDate: String(p?.targetDate || '').trim(),
    })).filter(p => p.title.length > 3).slice(0, 10),
  };
  if (!output.agendaItems.length) output.agendaItems = deterministic.agendaItems || extractAgendaItems(meeting.transcriptText || '');
  if (!output.minutesMarkdown) output.minutesMarkdown = deterministic.minutesMarkdown;
  output.minutesMarkdown = stripAiMinutesTimestampLines(output.minutesMarkdown);
  if (!hasStandardMinutesStructure(output.minutesMarkdown)) {
    output.minutesMarkdown = deterministic.minutesMarkdown;
    output.policyFlags = dedupeAiSecretaryFlags([
      ...output.policyFlags,
      { type: 'minutes_template_used', severity: 'low', message: 'AI-generated minutes did not meet the required 8-section structure; the standard template has been used instead. Please fill in all sections before approving.' },
    ]);
  }
  output.minutesMarkdown = appendAiSecretaryMandatoryChecks(output.minutesMarkdown, governanceFlags);
  return output;
}

function parseAiSecretaryJson(text) {
  const raw = String(text || '').trim();
  try { return JSON.parse(raw); } catch (_) {}
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced) return JSON.parse(fenced[1]);
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(raw.slice(start, end + 1));
  throw new Error('AI response did not contain valid JSON');
}

/**
 * Normalise a DeepSeek model name, migrating legacy names that are being
 * discontinued (deepseek-chat → deepseek-v4-flash, etc.).
 */
function normalizeDeepseekModel(raw) {
  const m = String(raw || 'deepseek-v4-flash').trim() || 'deepseek-v4-flash';
  if (m === 'deepseek-chat')     return 'deepseek-v4-flash';
  if (m === 'deepseek-reasoner') return 'deepseek-v4-pro';
  return m;
}

/**
 * Load DeepSeek key + model from settings DB, returning { key, model }.
 * Returns an object with empty key on error (callers should fall back gracefully).
 */
async function loadDeepseekSettings(DB) {
  try {
    const { results } = await DB.prepare(
      `SELECT key,value FROM settings WHERE key IN ('ai_deepseek_key','ai_deepseek_model')`
    ).all();
    const s = Object.fromEntries((results || []).map(r => [r.key, String(r.value || '')]));
    return { key: s.ai_deepseek_key?.trim() || '', model: normalizeDeepseekModel(s.ai_deepseek_model) };
  } catch {
    return { key: '', model: 'deepseek-v4-flash' };
  }
}

function buildAiSecretaryOutput(meeting, options = {}) {
  const { normalized: participants, missingGroups, quorumMet } = aiSecretaryParticipantCoverage(meeting.participants);
  const present = participants.filter(p => p.present);
  const governanceFlags = buildAiSecretaryGovernanceFlags(meeting);
  const agendaItems = extractAgendaItems(meeting.transcriptText || '');
  const resolutions = extractResolutions(meeting.transcriptText || '', governanceFlags);
  const actionItems = extractActionItems(meeting.transcriptText || '');

  // Format a human-readable date heading
  let dateHeading = meeting.meetingDate || 'Date not recorded';
  try {
    const d = new Date((meeting.meetingDate || '') + 'T12:00:00');
    if (!isNaN(d.getTime())) {
      const day = d.getDate();
      const suffix = (day >= 11 && day <= 13) ? 'th' : ['th','st','nd','rd','th'][Math.min(day % 10, 4)];
      const weekday = d.toLocaleDateString('en-GB', { weekday: 'long' });
      const month = d.toLocaleDateString('en-GB', { month: 'long' });
      dateHeading = `${weekday}, ${day}${suffix} ${month} ${d.getFullYear()}`;
    }
  } catch (_) {}

  const typeLabels = { routine: 'Routine', emergency: 'Emergency', special: 'Special', agm: 'Annual General Meeting' };
  const typeLabel = typeLabels[meeting.meetingType] || (meeting.meetingType ? meeting.meetingType.charAt(0).toUpperCase() + meeting.meetingType.slice(1) : 'Routine');

  // Group attendance by the 4 required groups (multiple members per group are supported)
  const groupedAttendance = AI_SECRETARY_REQUIRED_GROUPS.map(req => {
    const presentMembers = participants.filter(p => p.group === req.group && p.present);
    return { label: req.label, present: presentMembers.length > 0, names: presentMembers.map(p => p.name).filter(Boolean) };
  });

  const presentGroupLabels = groupedAttendance.filter(g => g.present).map(g => g.label);
  const allPresentNames = present.filter(p => p.name).map(p => p.name);

  // ── Summary fields ──────────────────────────────────────────────────────────
  const summaryShort = present.length === 0
    ? `The ${meeting.title || 'KPSC meeting'} was held on ${meeting.meetingDate || 'the scheduled date'}. No attendance records are available — please complete the minutes before filing.`
    : `The ${meeting.title || 'KPSC meeting'} was held on ${meeting.meetingDate || 'the scheduled date'} with ${present.length} member(s) present from the ${presentGroupLabels.join(', ')} group(s). ${resolutions.length ? `${resolutions.length} decision(s) were recorded.` : 'The matters discussed are summarised below.'}`;

  const quorumStatement = quorumMet
    ? 'Quorum was met, with all four representative groups present.'
    : `Quorum was not met — the ${missingGroups.join(', ')} group(s) had no representative present. Any approvals taken may require subsequent ratification by the full committee.`;

  const summaryLong = [
    `The ${typeLabel.toLowerCase()} meeting of the Kingdom Parish Stewardship Committee (KPSC) was held on ${dateHeading}.`,
    present.length
      ? (allPresentNames.length
          ? `In attendance: ${allPresentNames.join(', ')}.`
          : `${present.length} member(s) were present from the ${presentGroupLabels.join(', ')} group(s).`)
      : 'No attendance was recorded for this meeting.',
    quorumStatement,
    agendaItems.length ? `Matters discussed included: ${agendaItems.join('; ')}.` : '',
    resolutions.filter(r => r.approved === true).length
      ? `${resolutions.filter(r => r.approved === true).length} decision(s) were approved.`
      : '',
    resolutions.filter(r => r.approved === null).length
      ? `${resolutions.filter(r => r.approved === null).length} matter(s) were deferred pending confirmation.`
      : '',
    actionItems.length ? `${actionItems.length} follow-up action item(s) were identified.` : '',
  ].filter(Boolean).join(' ');

  // ── Attendance block — grouped, not one line per individual ────────────────
  const attendanceLines = groupedAttendance.map(g => {
    if (!g.present) return `- **${g.label}:** Absent`;
    return `- **${g.label}:** ${g.names.length ? g.names.join(', ') : 'Present'}`;
  });
  const quorumNote = quorumMet
    ? '*All four representative groups were present — quorum was met.*'
    : `*Quorum was not met — ${missingGroups.join(', ')} had no representative. Decisions may require subsequent ratification.*`;

  // ── Decisions — natural English, no metadata parentheses ──────────────────
  const decisionLines = resolutions.length
    ? resolutions.map((r, i) => {
        const motionParts = [];
        if (r.motionBy) motionParts.push(`Moved by ${r.motionBy}`);
        if (r.secondedBy) motionParts.push(`seconded by ${r.secondedBy}`);
        const vote = r.voteSummary && r.voteSummary !== 'Manual vote review required.' ? r.voteSummary : '';
        if (vote) motionParts.push(vote);
        const statusNote = r.approved === true ? '*(Approved)*' : r.approved === false ? '*(Rejected)*' : '*(Outcome to be confirmed)*';
        const motionStr = motionParts.length ? ` — ${motionParts.join('; ')}.` : '.';
        const amountStr = r.amount ? ` Amount: ₦${Number(r.amount).toLocaleString('en-NG')}.` : '';
        return `${i + 1}. ${r.text}${amountStr}${motionStr} ${statusNote}`;
      })
    : ['*(No resolutions were extracted from the transcript. Please review and add any decisions before filing.)*'];

  // ── Action items ──────────────────────────────────────────────────────────
  const actionLines = actionItems.length
    ? actionItems.map((a, i) => {
        let line = `${i + 1}. ${a.task}`;
        if (a.assignee && a.assignee !== 'Unassigned') line += ` — *Responsible: ${a.assignee}*`;
        if (a.dueDate) line += ` (by ${a.dueDate})`;
        return line;
      })
    : ['*(No action items were extracted. Please review the transcript and add any follow-up tasks.)*'];

  // ── Agenda ────────────────────────────────────────────────────────────────
  const agendaLines = agendaItems.length
    ? agendaItems.map(item => `- ${item}`)
    : ['*(Agenda items to be confirmed from transcript — please review and insert before filing.)*'];

  // ── Full minutes markdown ─────────────────────────────────────────────────
  const minutesMarkdown = [
    `# ${meeting.title || 'KPSC Meeting'}`,
    `## Minutes of ${typeLabel} Meeting — ${dateHeading}`,
    '',
    '---',
    '',
    '## 1. Attendance',
    '',
    ...attendanceLines,
    '',
    quorumNote,
    '',
    '---',
    '',
    '## 2. Opening',
    '',
    '*(To be confirmed from transcript or recording.)*',
    '',
    '---',
    '',
    '## 3. Matters Arising from Previous Minutes',
    '',
    '*(None recorded in this transcript, or to be confirmed by the Secretary.)*',
    '',
    '---',
    '',
    '## 4. Agenda and Matters Discussed',
    '',
    ...agendaLines,
    '',
    '---',
    '',
    '## 5. Decisions and Resolutions',
    '',
    ...decisionLines,
    '',
    '---',
    '',
    '## 6. Action Items',
    '',
    ...actionLines,
    '',
    '---',
    '',
    '## 7. Any Other Business',
    '',
    '*(To be confirmed from transcript.)*',
    '',
    '---',
    '',
    '## 8. Closing and Adjournment',
    '',
    '*(To be confirmed from transcript.)*',
  ].join('\n');

  const executiveSummary = summaryLong; // not stored separately in DB; kept for schema compatibility
  const output = { summaryShort, executiveSummary, summaryLong, agendaItems, minutesMarkdown, resolutions, actionItems, policyFlags: governanceFlags };
  return options.skipSanitize ? output : sanitizeAiSecretaryOutput(output, meeting, output);
}

async function getAiSecretaryMeetings(DB, auth, url) {
  const limit  = Math.min(parseInt(url?.searchParams?.get('limit')  || '20'), 100);
  const offset = Math.max(parseInt(url?.searchParams?.get('offset') || '0'),  0);

  const WHERE = `WHERE COALESCE(deleted_at,'') = ''`;
  const countRow = await DB.prepare(
    `SELECT COUNT(*) as total FROM ai_secretary_meetings ${WHERE}`
  ).first();
  const total = countRow?.total ?? 0;

  const { results } = await DB.prepare(
    `SELECT * FROM ai_secretary_meetings
     ${WHERE}
     ORDER BY meeting_date DESC, created_at DESC
     LIMIT ? OFFSET ?`
  ).bind(limit, offset).all();

  return ok({
    items: (results || []).map(r => aiSecretaryMeetingFromRow(r, auth?.role)),
    total,
    limit,
    offset,
  });
}

async function deleteAiSecretaryMeeting(DB, id, auth) {
  const existing = await DB.prepare(
    `SELECT id, title, created_by, created_by_account_id, status, deleted_at FROM ai_secretary_meetings WHERE id=?`
  ).bind(id).first();
  if (!existing) return err('AI secretary meeting not found', 404);
  // Already soft-deleted — return idempotently.
  if (existing.deleted_at) return ok({ id, deletedAt: existing.deleted_at });

  // Authorisation is derived entirely from the verified session (auth param),
  // never from untrusted client-supplied body fields.
  const isAdmin = auth.role === 'acting_chairman' ||
                  auth.role === 'general_secretary' ||
                  auth.role === 'it_admin';
  const isAuthor = (!!auth.id && auth.id === (existing.created_by_account_id || ''))
    || (!existing.created_by_account_id && !!auth.name && auth.name === (existing.created_by || ''));

  if (!isAdmin && !isAuthor) {
    return err('Only the meeting author or an administrator can delete this meeting.', 403);
  }
  // Meeting authors may only delete meetings that are still in draft or recording phase.
  // Once a meeting has been ended or processed it becomes part of the official record;
  // removing it requires administrator privileges.
  if (!isAdmin && !['draft', 'recording'].includes(existing.status)) {
    return err('Only an administrator can delete a meeting that has already been ended or processed.', 403);
  }

  const now = new Date().toISOString();
  await DB.prepare(
    `UPDATE ai_secretary_meetings SET deleted_at=?, deleted_by=? WHERE id=?`
  ).bind(now, auth.name, id).run();

  // Write an audit notification so all administrators can see what was deleted and by whom.
  await DB.prepare(
    `INSERT INTO notifications (id,title,body,type,ts) VALUES (?,?,?,?,?)`
  ).bind(
    newId('N'),
    'Meeting record deleted',
    `"${String(existing.title || id).replace(/"/g, '\\"')}" (status: ${existing.status}) was deleted by ${auth.name} (${auth.role}).`,
    'warn',
    now,
  ).run();

  return ok({ id, deletedAt: now });
}

async function getAiSecretaryMeeting(DB, id, auth) {
  const row = await DB.prepare(`SELECT * FROM ai_secretary_meetings WHERE id=?`).bind(id).first();
  if (!row || row.deleted_at) return err('AI secretary meeting not found', 404);
  const meeting = aiSecretaryMeetingFromRow(row, auth?.role);
  const TOKEN_ROLES = ['acting_chairman', 'general_secretary'];
  if (!auth || !TOKEN_ROLES.includes(auth.role)) {
    delete meeting.publicShareToken;
  }
  return ok(meeting);
}

async function createAiSecretaryMeetingPublicLink(DB, request, id) {
  const row = await DB.prepare(
    `SELECT id,title,meeting_date,minutes_markdown,reviewed_at,public_share_token,deleted_at
     FROM ai_secretary_meetings WHERE id=?`
  ).bind(id).first();
  if (!row || row.deleted_at) return err('Meeting not found', 404);
  if (!String(row.minutes_markdown || '').trim()) return err('Minutes are not available for sharing yet.', 400);
  if (!String(row.reviewed_at || '').trim()) return err('Minutes review must be approved before sharing.', 412);
  const token = String(row.public_share_token || '').trim() || ('kpub_' + crypto.randomUUID().replace(/-/g, ''));
  if (!row.public_share_token) {
    await DB.prepare(`UPDATE ai_secretary_meetings SET public_share_token=? WHERE id=?`).bind(token, id).run();
  }
  const origin = new URL(request.url).origin;
  return ok({
    meetingId: id,
    token,
    publicUrl: `${origin}/kpsc/minutes/?token=${encodeURIComponent(token)}`,
  });
}

async function revokeAiSecretaryMeetingPublicLink(DB, id, auth) {
  const row = await DB.prepare(
    `SELECT id,title,public_share_token,deleted_at FROM ai_secretary_meetings WHERE id=?`
  ).bind(id).first();
  if (!row || row.deleted_at) return err('Meeting not found', 404);
  if (!String(row.public_share_token || '').trim()) {
    return ok({ meetingId: id, revoked: false, alreadyRevoked: true });
  }
  await DB.prepare(`UPDATE ai_secretary_meetings SET public_share_token='' WHERE id=?`).bind(id).run();
  const now = new Date().toISOString();
  await DB.prepare(
    `INSERT INTO notifications (id,title,body,type,ts) VALUES (?,?,?,?,?)`
  ).bind(
    newId('N'),
    'KPSC minutes public link revoked',
    `Public minutes link for "${String(row.title || id).replace(/"/g, '\\"')}" was revoked by ${auth.name} (${auth.role}).`,
    'warn',
    now,
  ).run();
  return ok({ meetingId: id, revoked: true });
}

// ── Partnership public endpoint ─────────────────────────────────────
async function serveStoredImage(DB, key, fallbackPath) {
  try {
    const row = await DB.prepare(`SELECT value FROM settings WHERE key=?`).bind(key).first();
    const val = String(row?.value || '').trim();
    if (!val) return Response.redirect(fallbackPath, 302);
    if (val.startsWith('data:')) {
      const match = val.match(/^data:([^;]+);base64,(.+)$/s);
      if (!match) return Response.redirect(fallbackPath, 302);
      const mime = match[1];
      const binaryStr = atob(match[2]);
      const bytes = new Uint8Array(binaryStr.length);
      for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
      return new Response(bytes, {
        headers: { 'Content-Type': mime, 'Cache-Control': 'public, max-age=3600' },
      });
    }
    return Response.redirect(val, 302);
  } catch {
    return Response.redirect(fallbackPath, 302);
  }
}

async function getPartnershipPublic(DB) {
  const year = new Date().getFullYear();

  // Load partnership settings (annual goal, logo, welfare count)
  const settingsRows = await DB.prepare(
    `SELECT key, value FROM settings WHERE key IN ('partnership_annual_goal','partnership_logo_url','kpsc_welfare_cases_ytd','partnership_whatsapp_number','partnership_illu_hero','partnership_illu_vision','partnership_illu_step1','partnership_illu_step2','partnership_illu_step3','partnership_favicon','partnership_vision_slide_1','partnership_vision_slide_2','partnership_vision_slide_3','partnership_vision_slide_4','partnership_vision_duration')`
  ).all();
  const smap = {};
  (settingsRows.results || []).forEach(r => { smap[r.key] = r.value; });

  const annualGoal   = smap.partnership_annual_goal ? parseFloat(smap.partnership_annual_goal) || null : null;
  const logoUrl      = smap.partnership_logo_url    ? String(smap.partnership_logo_url).trim()  : '';
  const welfareCases = smap.kpsc_welfare_cases_ytd  ? parseInt(smap.kpsc_welfare_cases_ytd, 10) || 0 : 0;
  const illustrations = {
    hero:  String(smap.partnership_illu_hero   || '').trim(),
    vision:String(smap.partnership_illu_vision || '').trim(),
    step1: String(smap.partnership_illu_step1  || '').trim(),
    step2: String(smap.partnership_illu_step2  || '').trim(),
    step3: String(smap.partnership_illu_step3  || '').trim(),
  };
  const visionSlides = [
    String(smap.partnership_vision_slide_1 || '').trim(),
    String(smap.partnership_vision_slide_2 || '').trim(),
    String(smap.partnership_vision_slide_3 || '').trim(),
    String(smap.partnership_vision_slide_4 || '').trim(),
  ].filter(Boolean);
  const visionDuration = parseFloat(smap.partnership_vision_duration || '') || 5;
  const rawFav   = String(smap.partnership_favicon || '').trim();
  // For data URL favicons, point the JS to the serving endpoint
  const faviconUrl = rawFav
    ? (rawFav.startsWith('data:') ? '/api/partnership-favicon' : rawFav)
    : '';

  // Active God's Kingdom partner count only
  const activeRow = await DB.prepare(
    `SELECT COUNT(*) AS cnt FROM kpsc_partners WHERE status='active' AND partnership_type='gods_kingdom_partner' AND (deleted_at IS NULL OR deleted_at='')`
  ).first();
  const activePartners = activeRow?.cnt ?? 0;

  // Total contributed YTD — God's Kingdom partners only
  const ytdRow = await DB.prepare(
    `SELECT COALESCE(SUM(p.amount),0) AS total
     FROM kpsc_partner_payments p
     JOIN kpsc_partners kp ON kp.id = p.partner_id
     WHERE p.year=? AND p.paid=1
       AND kp.partnership_type='gods_kingdom_partner'
       AND (p.deleted_at IS NULL OR p.deleted_at='')`
  ).bind(year).first();
  const totalContributedYTD = ytdRow?.total ?? 0;

  // Anonymous God's Kingdom partner count (active, public_listing = 0 or column missing)
  let anonymousPartnersCount = 0;
  try {
    const anonRow = await DB.prepare(
      `SELECT COUNT(*) AS cnt FROM kpsc_partners WHERE status='active' AND partnership_type='gods_kingdom_partner' AND (deleted_at IS NULL OR deleted_at='') AND (public_listing IS NULL OR public_listing=0)`
    ).first();
    anonymousPartnersCount = anonRow?.cnt ?? 0;
  } catch { anonymousPartnersCount = activePartners; }

  // Public God's Kingdom partner names (only those who opted in)
  let partners = [];
  try {
    const { results: pRows } = await DB.prepare(
      `SELECT full_name, location FROM kpsc_partners WHERE status='active' AND partnership_type='gods_kingdom_partner' AND public_listing=1 AND (deleted_at IS NULL OR deleted_at='') ORDER BY full_name COLLATE NOCASE`
    ).all();
    partners = (pRows || []).map(r => ({ name: r.full_name, location: r.location || '' }));
  } catch { partners = []; }

  // Projects (all statuses — client filters)
  let projects = [];
  try {
    const { results: pjRows } = await DB.prepare(
      `SELECT id, title, description, estimated_cost, actual_cost, raised_amount, status, target_date FROM kpsc_projects WHERE (deleted_at IS NULL OR deleted_at='') ORDER BY created_at DESC`
    ).all();
    projects = (pjRows || []).map(r => ({
      id:             r.id,
      title:          r.title,
      description:    r.description,
      estimated_cost: r.estimated_cost,
      actual_cost:    r.actual_cost,
      raised_amount:  r.raised_amount || 0,
      status:         r.status,
      target_date:    r.target_date,
    }));
  } catch { projects = []; }

  return ok({
    activePartners,
    totalContributedYTD,
    welfareCasesSupported: welfareCases,
    annualGoal,
    logoUrl,
    faviconUrl,
    illustrations,
    visionSlides,
    visionDuration,
    anonymousPartnersCount,
    partners,
    projects,
  });
}

async function getAiSecretaryMeetingPublicView(DB, token) {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) return err('token is required', 400);
  const row = await DB.prepare(
    `SELECT id,title,meeting_date,meeting_type,summary_short,summary_long,minutes_markdown,reviewed_at
     FROM ai_secretary_meetings
     WHERE public_share_token=? AND COALESCE(deleted_at,'')=''`
  ).bind(cleanToken).first();
  if (!row) return err('Public minutes link not found', 404);
  if (!String(row.reviewed_at || '').trim()) return err('Minutes review is not approved for public sharing.', 412);
  return ok({
    id: row.id,
    title: row.title || 'KPSC Meeting',
    meetingDate: row.meeting_date || '',
    meetingType: row.meeting_type || 'routine',
    summaryShort: row.summary_short || '',
    summaryLong: row.summary_long || '',
    minutesMarkdown: row.minutes_markdown || '',
  });
}

async function createAiSecretaryMeeting(DB, data, auth) {
  const VALID_MEETING_TYPES = ['routine', 'extraordinary', 'emergency', 'agm', 'special'];
  if (data.meetingType != null && !VALID_MEETING_TYPES.includes(data.meetingType)) {
    return err('Invalid meeting type', 400);
  }
  if (data.meetingDate != null && isNaN(Date.parse(data.meetingDate))) {
    return err('Invalid meeting date', 400);
  }
  const id = data.id || newId('AIM-');
  const participants = normalizeAiParticipants(data.participants);
  const now = new Date().toISOString();
  // Author identity is always derived from the verified session — never from
  // client-supplied body fields (data.createdBy is intentionally ignored).
  const createdBy = auth?.name || '';
  const createdByAccountId = auth?.id || '';
  // INSERT OR IGNORE makes the create idempotent: if the client retries a POST
  // with the same pre-generated ID (e.g. after a network error), the duplicate
  // INSERT is silently skipped and the existing row is returned unchanged.
  await DB.prepare(`
    INSERT OR IGNORE INTO ai_secretary_meetings
      (id,title,meeting_type,meeting_date,status,participants_json,transcript_text,venue,created_by,created_by_account_id,started_at,created_at,scheduled_for)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).bind(
    id,
    String(data.title || 'KPSC Meeting').trim(),
    data.meetingType || 'routine',
    data.meetingDate || now.slice(0, 10),
    ['draft', 'recording', 'ended'].includes(data.status) ? data.status : 'draft',
    JSON.stringify(participants),
    data.transcriptText || '',
    String(data.venue || '').trim(),
    createdBy,
    createdByAccountId,
    data.startedAt || '',
    now,
    data.scheduledFor ? String(data.scheduledFor).trim() : null,
  ).run();
  return await getAiSecretaryMeeting(DB, id);
}

async function updateAiSecretaryMeeting(DB, id, data, auth) {
  const VALID_MEETING_TYPES = ['routine', 'extraordinary', 'emergency', 'agm', 'special'];
  if (data.meetingType != null && !VALID_MEETING_TYPES.includes(data.meetingType)) {
    return err('Invalid meeting type', 400);
  }
  if (data.meetingDate != null && isNaN(Date.parse(data.meetingDate))) {
    return err('Invalid meeting date', 400);
  }
  const existing = await DB.prepare(`SELECT * FROM ai_secretary_meetings WHERE id=?`).bind(id).first();
  if (!existing || existing.deleted_at) return err('AI secretary meeting not found', 404);
  const participants = data.participants !== undefined ? normalizeAiParticipants(data.participants) : safeJsonParse(existing.participants_json, []);
  const resolutions = data.resolutions !== undefined
    ? aiSecretaryArray(data.resolutions).map((item, index) => {
        const text = aiSecretaryText(item?.text);
        const resolutionType = aiSecretaryText(item?.resolutionType || item?.type, inferResolutionType(text));
        const category = aiSecretaryText(item?.category, inferResolutionCategory(text)) || 'other';
        const requiredThreshold = aiSecretaryThreshold(item?.requiredThreshold, category === 'development' ? 'two_thirds' : 'simple_majority');
        const approved = item?.approved === true ? true : item?.approved === false ? false : null;
        return {
          id: aiSecretaryText(item?.id, `res-${index + 1}`),
          text,
          category,
          resolutionType,
          requiredThreshold,
          approved,
          amount: aiSecretaryText(item?.amount),
          motionBy: aiSecretaryText(item?.motionBy),
          secondedBy: aiSecretaryText(item?.secondedBy),
          voteSummary: aiSecretaryText(item?.voteSummary),
        };
      }).filter(item => item.text).slice(0, 20)
    : safeJsonParse(existing.resolutions_json, []);
  const actionItems = data.actionItems !== undefined
    ? aiSecretaryArray(data.actionItems).map((item, index) => ({
        id: aiSecretaryText(item?.id, `act-${index + 1}`),
        task: aiSecretaryText(item?.task),
        assignee: aiSecretaryText(item?.assignee, 'Unassigned') || 'Unassigned',
        dueDate: aiSecretaryText(item?.dueDate),
        status: aiSecretaryText(item?.status, 'pending') || 'pending',
      })).filter(item => item.task).slice(0, 30)
    : safeJsonParse(existing.action_items_json, []);
  const policyFlags = data.policyFlags !== undefined
    ? dedupeAiSecretaryFlags(data.policyFlags)
    : safeJsonParse(existing.policy_flags_json, []);
  const suggestedProjects = data.suggestedProjects !== undefined
    ? aiSecretaryArray(data.suggestedProjects).map((item, i) => ({
        id: aiSecretaryText(item?.id, `proj-${i + 1}`),
        title: aiSecretaryText(item?.title || item?.projectTitle),
        description: aiSecretaryText(item?.description || item?.projectDescription),
        estimatedCost: aiSecretaryText(item?.estimatedCost || item?.estimated_cost),
        priority: aiSecretaryText(item?.priority, 'medium') || 'medium',
        targetDate: aiSecretaryText(item?.targetDate || item?.target_date),
      })).filter(p => p.title || p.description).slice(0, 10)
    : safeJsonParse(existing.suggested_projects_json, []);

  const scheduledFor = data.scheduledFor !== undefined
    ? (data.scheduledFor ? String(data.scheduledFor).trim() : null)
    : (existing.scheduled_for || null);
  const REVIEW_ROLES = ['acting_chairman', 'general_secretary'];
  const canSetReviewedAt = REVIEW_ROLES.includes(auth?.role);
  const reviewedAt = (data.reviewedAt !== undefined && canSetReviewedAt)
    ? String(data.reviewedAt || '').trim()
    : (existing.reviewed_at || '');
  const reviewedBy = (data.reviewedBy !== undefined && canSetReviewedAt)
    ? String(data.reviewedBy || '').trim()
    : (existing.reviewed_by || '');
  const venue = data.venue !== undefined
    ? String(data.venue || '').trim()
    : (existing.venue || '');
  await DB.prepare(`
    UPDATE ai_secretary_meetings SET
      title=?, meeting_type=?, meeting_date=?, status=?, participants_json=?, transcript_text=?, ended_at=?,
      summary_short=?, summary_long=?, minutes_markdown=?, resolutions_json=?, action_items_json=?, policy_flags_json=?,
      suggested_projects_json=?, scheduled_for=?, reviewed_at=?, reviewed_by=?, venue=?, created_by_account_id=?, agenda_text=?
    WHERE id=?
  `).bind(
    data.title !== undefined ? String(data.title).trim() : existing.title,
    data.meetingType !== undefined ? data.meetingType : existing.meeting_type,
    data.meetingDate !== undefined ? data.meetingDate : existing.meeting_date,
    (data.status !== undefined && ['draft', 'recording', 'ended', 'processed'].includes(data.status)) ? data.status : existing.status,
    JSON.stringify(participants),
    data.transcriptText !== undefined ? data.transcriptText : existing.transcript_text,
    data.endedAt !== undefined ? data.endedAt : existing.ended_at,
    data.summaryShort !== undefined ? aiSecretaryText(data.summaryShort) : existing.summary_short,
    data.summaryLong !== undefined ? aiSecretaryText(data.summaryLong) : existing.summary_long,
    data.minutesMarkdown !== undefined ? aiSecretaryText(data.minutesMarkdown) : existing.minutes_markdown,
    JSON.stringify(resolutions),
    JSON.stringify(actionItems),
    JSON.stringify(policyFlags),
    JSON.stringify(suggestedProjects),
    scheduledFor,
    reviewedAt,
    reviewedBy,
    venue,
    existing.created_by_account_id || (auth?.name && auth.name === (existing.created_by || '') ? auth.id : ''),
    data.agendaText !== undefined ? String(data.agendaText || '').trim() : (existing.agenda_text || ''),
    id,
  ).run();
  return await getAiSecretaryMeeting(DB, id);
}

async function callDeepSeekForMeeting(apiKey, meeting) {
  // Build a structured, grouped attendance block so the AI knows exactly who
  // attended and what role each person holds — essential for correct attribution
  // of motions, seconds, and decisions in the minutes.
  const GROUP_ORDER = ['men', 'women', 'youth', 'ministers'];
  const GROUP_LABELS = { men: 'Men', women: 'Women', youth: 'Youth', ministers: 'Ministers' };
  const fmtMember = p => p.position ? `${p.name || 'Unnamed'} (${p.position})` : (p.name || 'Unnamed');
  const participantList = GROUP_ORDER.map(grp => {
    const members = (meeting.participants || []).filter(p => p.group === grp);
    if (members.length === 0) return `${GROUP_LABELS[grp]}: Absent`;
    const present = members.filter(p => p.present);
    const absent  = members.filter(p => !p.present);
    const parts   = [];
    if (present.length) parts.push(`Present — ${present.map(fmtMember).join(', ')}`);
    if (absent.length)  parts.push(`Absent — ${absent.map(p => p.name || 'Unnamed').join(', ')}`);
    return `${GROUP_LABELS[grp]}: ${parts.join(' | ')}`;
  }).join('\n');

  // Include meeting start/end times when available (from live recording timestamps).
  const timingParts = [];
  if (meeting.startedAt) {
    try {
      const d = new Date(meeting.startedAt);
      if (!isNaN(d)) timingParts.push(`Meeting opened: ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`);
    } catch (_) {}
  }
  if (meeting.endedAt) {
    try {
      const d = new Date(meeting.endedAt);
      if (!isNaN(d)) timingParts.push(`Meeting closed: ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`);
    } catch (_) {}
  }
  const timingInfo = timingParts.join(' | ');

  // Cap policyContext to prevent prompt injection via saved settings.
  let policyContext = aiSecretaryText(meeting.policyContext);
  if (policyContext && policyContext.length > 3000) policyContext = policyContext.slice(0, 3000);
  const prompt = `You are an expert meeting minutes writer for the Kingdom Parish Stewardship Committee (KPSC), a Nigerian church committee. Correct transcription errors intelligently based on context. Your job is to produce a clean, professional set of structured minutes from the meeting rough transcript below.

Return a single valid JSON object — no markdown fences, no commentary outside the JSON — with these exact keys:

summaryShort      — 1–2 sentence overview of what the meeting covered and decided.
executiveSummary  — A plain-language, 3–5 sentence executive summary suitable for absent members.
summaryLong       — A detailed multi-paragraph narrative of proceedings, grouped by topic. Write it as a competent human secretary would — flowing prose, not bullet points.
agendaItems       — Array of strings: each distinct agenda item or topic discussed, in order.
minutesMarkdown   — The full formal minutes in Markdown (see format requirements below).
resolutions       — Array of resolution objects (see schema below).
actionItems       — Array of action item objects (see schema below).
policyFlags       — Array of governance flag objects (see schema below).
suggestedProjects — Array of project proposal objects (see schema below), omit key if none.

── MINUTES FORMAT (minutesMarkdown) ──────────────────────────────────────
Use exactly this numbered-section structure with Markdown headings:

# [Meeting Title]
## Minutes of [Type] Meeting — [day, Nth Month Year]
### [Venue, if provided] | [Time opened] – [Time closed, if available]

---

## 1. Attendance

- **Men:** [name(s), or "Absent"]
- **Women:** [name(s), or "Absent"]
- **Youth:** [name(s), or "Absent"]
- **Ministers:** [name(s), or "Absent"]

*[One sentence on quorum outcome — e.g. "Quorum was met." or "Quorum was not met — the Men and Women groups had no representative; decisions may require ratification."]*

---

## 2. Opening

[Opening prayer / devotion / formal opening, as stated in transcript. If not mentioned, write "(Not recorded in transcript.)".]

---

## 3. Matters Arising from Previous Minutes

[Any follow-up on prior decisions. If none, write "(None recorded.)"]

---

## 4. Agenda and Matters Discussed

[For each topic: a **bold sub-heading** then 1–3 sentences in third-person past tense describing the discussion — who raised it, what was proposed, concerns voiced, and the outcome. Example: "**Parish Fund Management** — The Chairman reported that both funds remained in separate bank accounts. The committee agreed that a single oversight committee would manage both funds going forward."]

---

## 5. Decisions and Resolutions

[Numbered list. For each decision write one sentence: what was resolved, who moved it, who seconded, and the vote outcome. Include naira amounts exactly as stated. Example: "1. The committee approved the printing of 100 copies of the partnership card — moved by the Chairman, adopted unanimously. *(Approved)*"]

---

## 6. Action Items

[Numbered list: task, responsible person, deadline. Example: "1. Print 100 partnership cards — *Responsible: Secretary* (by next meeting)"]

---

## 7. Any Other Business

[Any miscellaneous matters. If none, write "(None raised.)"]

---

## 8. Closing and Adjournment

[Closing prayer, adjournment motion (mover + seconder), time if stated.]

──────────────────────────────────────────────────────────────────────────

Tone rules:
- Write as a skilled, professional human secretary. The output must be indistinguishable from minutes written by an experienced Nigerian church administrator.
- STRICTLY FORBIDDEN — never write any of these:
    • "was detected" / "were detected" / "has been detected"
    • "by the draft processor" / "the draft processor"
    • "No explicit X was detected" / "no explicit Y was found"
    • "Governance note:" / "Welfare note:" / "Financial note:" / "Policy reference note:"
    • "may apply" — state what the transcript says; if uncertain, write "[Secretary to confirm]"
    • Any reference to AI, automation, or processing (e.g. "AI-generated", "automated")
    • Mechanical checklist notes that are not actual meeting content
- If a section has no content from the transcript, omit the section or write "[Secretary to confirm]" — never write a sentence explaining what the system failed to find.
- Do not add "Generated by AI" or any metadata.
- Do not invent facts. Preserve all names, amounts (₦), dates, and vote outcomes exactly.
- Use British/Nigerian English spelling (e.g. "organise", "honour", "colour").

── RESOLUTION SCHEMA ─────────────────────────────────────────────────────
Each resolution object: { id, text, category, resolutionType, requiredThreshold, approved, amount, motionBy, secondedBy, voteSummary }
- resolutionType — choose the MOST specific value that applies:
    financial_approval — any decision involving a naira amount, payment, fund disbursement, or budget
    rejection          — item explicitly voted down, declined, or not approved
    amendment          — change or modification to an existing policy, decision, or document
    motion             — proposal formally put forward (whether passed, deferred, or pending a vote)
    approval           — non-financial item confirmed or approved
    vote               — a general ballot or show of hands not clearly fitting above
    decision           — any other agreed-upon outcome
- category: welfare | financial | development | governance | other
- requiredThreshold: simple_majority | two_thirds | manual_review
- approved: true | false | null (null = outcome unclear or deferred)
- amount: naira amount as numeric string (digits only, no ₦ symbol), or empty string
- motionBy / secondedBy: use the person's name as stated in the Attendance section above, or empty string
- voteSummary: concise vote outcome, e.g. "Unanimous", "7 in favour, 2 against"

── ACTION ITEM SCHEMA ────────────────────────────────────────────────────
{ id, task, assignee, dueDate, status }
- assignee: full name or role title; "Unassigned" only if genuinely not stated
- dueDate: YYYY-MM-DD if a date was mentioned, else empty string
- status: "pending"

── POLICY FLAG SCHEMA ────────────────────────────────────────────────────
{ type, severity, message }
- type: quorum_missing | transcript_missing | threshold_review | welfare_privacy | prompt_injection_risk
- severity: low | medium | high

── SUGGESTED PROJECT SCHEMA ─────────────────────────────────────────────
{ title, description, estimatedCost, priority, targetDate }
- Only include concrete church project proposals (build, purchase, repair, fund, undertake).
- estimatedCost: number in naira (0 if not stated)
- priority: low | medium | high
- targetDate: YYYY-MM-DD or empty string
- Max 10 items.

── SAVED KPSC POLICY / BYLAW NOTES ──────────────────────────────────────
${policyContext || '(none saved)'}

── MEETING DATA ──────────────────────────────────────────────────────────
Title: ${meeting.title}
Date: ${meeting.meetingDate}
Type: ${meeting.meetingType}
${meeting.venue ? `Venue: ${meeting.venue}` : ''}
${timingInfo ? timingInfo : ''}
Attendance:
${participantList}

${meeting.agendaText ? `\nMeeting Agenda (pre-set by the Chairman):\n${meeting.agendaText}\n\nIMPORTANT: Use the agenda above to structure "## 4. Agenda and Matters Discussed". Each agenda item should appear as a sub-heading even if discussion is brief. Items not in the agenda but raised during the meeting should appear at the end of that section.\n` : ''}

${meeting.transcriptText
  ? (() => {
      const rawTranscript = meeting.transcriptText || '';
      const cappedTranscript = rawTranscript.slice(0, 80000); // ~20k tokens cap
      if (rawTranscript.length > 80000) {
        console.warn(`Transcript truncated from ${rawTranscript.length} to 80000 chars for DeepSeek prompt`);
      }
      return `Transcript note: The following is a rough, error-heavy phonetic transcript produced by an AI transcriber. Many words are misspelled or misheard (e.g. Nigerian names mangled, naira amounts garbled, church/committee terms misrecognised). Use the surrounding conversational context to deduce the true meaning of unclear passages. Correct all technical jargon, proper nouns, and grammar errors as you draft the minutes — do not reproduce the transcript errors verbatim.\n\nTranscript:\n${cappedTranscript}`;
    })()
  : `Transcript:\n(no transcript provided — produce a skeleton minutes document with placeholders for the secretary to complete)`}

Return only valid JSON. No markdown fences. No text before or after the JSON object.`;

  const resp = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
    body: JSON.stringify({ model: meeting.deepseekModel || 'deepseek-v4-flash', messages: [{ role: 'user', content: prompt }], max_tokens: 6000, temperature: 0.25 }),
  });
  if (!resp.ok) throw new Error(`DeepSeek API error ${resp.status}`);
  const data = await resp.json();
  const text = data.choices?.[0]?.message?.content || '';
  return parseAiSecretaryJson(text);
}

async function resetAiSecretaryMeetingForReprocess(DB, id) {
  const row = await DB.prepare(
    `SELECT id, status FROM ai_secretary_meetings WHERE id=? AND (deleted_at IS NULL OR deleted_at = '')`
  ).bind(id).first();
  if (!row) return err('Meeting not found', 404);
  if (row.status !== 'processed') return err('Meeting is not in processed status', 409);
  await DB.prepare(`
    UPDATE ai_secretary_meetings
    SET status='ended', processed_at='', reviewed_at='', reviewed_by='',
        minutes_markdown='', summary_short='', summary_long=''
    WHERE id=?
  `).bind(id).run();
  return ok({ success: true, message: 'Meeting reset for reprocessing' });
}

async function processAiSecretaryMeeting(DB, id) {
  const row = await DB.prepare(`SELECT * FROM ai_secretary_meetings WHERE id=?`).bind(id).first();
  if (!row || row.deleted_at) return err('AI secretary meeting not found', 404);
  if (row.status === 'processed' || row.status === 'recording') {
    return err(`Cannot process a meeting with status '${row.status}'`, 409);
  }
  if (row.status !== 'ended') {
    return err(`Meeting must be in 'ended' status to process (current: '${row.status}')`, 409);
  }
  // Atomically claim the row to prevent concurrent re-processing
  const claim = await DB.prepare(
    `UPDATE ai_secretary_meetings SET status='processing' WHERE id=? AND status='ended'`
  ).bind(id).run();
  if ((claim.meta?.changes ?? claim.changes ?? 0) === 0) {
    return err('Meeting is already being processed or was already processed', 409);
  }
  const meeting = aiSecretaryMeetingFromRow(row);
  let deepseekKey = '';
  try {
    const { results: settingsRows } = await DB.prepare(`SELECT key,value FROM settings WHERE key IN ('ai_deepseek_key','ai_deepseek_model','kpsc_policy_url','kpsc_policy_notes')`).all();
    const settings = Object.fromEntries((settingsRows || []).map(item => [item.key, String(item.value || '')]));
    deepseekKey = settings.ai_deepseek_key ? String(settings.ai_deepseek_key).trim() : '';
    meeting.deepseekModel = settings.ai_deepseek_model ? String(settings.ai_deepseek_model).trim() : 'deepseek-v4-flash';
    // Auto-migrate legacy DeepSeek model names that are being discontinued 2026-07-24.
    if (meeting.deepseekModel === 'deepseek-chat')     meeting.deepseekModel = 'deepseek-v4-flash';
    if (meeting.deepseekModel === 'deepseek-reasoner') meeting.deepseekModel = 'deepseek-v4-pro';
    meeting.policyContext = [
      settings.kpsc_policy_url ? `Policy URL: ${settings.kpsc_policy_url}` : '',
      settings.kpsc_policy_notes || '',
    ].filter(Boolean).join('\n');
  } catch (_) {
    meeting.policyContext = '';
  }

  const deterministicOutput = buildAiSecretaryOutput(meeting);
  let output;
  try {
    output = deepseekKey
      ? sanitizeAiSecretaryOutput(await callDeepSeekForMeeting(deepseekKey, meeting), meeting, deterministicOutput)
      : deterministicOutput;
  } catch (_) {
    output = deterministicOutput;
  }

  const processedAt = new Date().toISOString();
  await DB.prepare(`
    UPDATE ai_secretary_meetings SET
      status='processed', summary_short=?, summary_long=?, minutes_markdown=?, resolutions_json=?, action_items_json=?, policy_flags_json=?, suggested_projects_json=?, reviewed_at='', reviewed_by='', processed_at=?
    WHERE id=?
  `).bind(
    output.summaryShort || '',
    output.summaryLong || '',
    output.minutesMarkdown || '',
    JSON.stringify(output.resolutions || []),
    JSON.stringify(output.actionItems || []),
    JSON.stringify(output.policyFlags || []),
    JSON.stringify(output.suggestedProjects || []),
    processedAt,
    id,
  ).run();
  return getAiSecretaryMeeting(DB, id);
}

async function translateAiSecretaryMeetingPlainEnglish(DB, env, id) {
  const row = await DB.prepare(
    `SELECT minutes_markdown, plain_english_minutes_md, deleted_at FROM ai_secretary_meetings WHERE id=?`
  ).bind(id).first();
  if (!row || row.deleted_at) return err('Meeting not found', 404);

  const minutesMarkdown = row.minutes_markdown || '';
  if (!minutesMarkdown.trim()) return err('No minutes to translate', 400);

  // If cached, return it
  if (row.plain_english_minutes_md && row.plain_english_minutes_md.trim()) {
    return ok({ plainEnglish: row.plain_english_minutes_md, fromCache: true });
  }

  // Get DeepSeek key and model
  let deepseekKey = '';
  let deepseekModel = 'deepseek-v4-flash';
  try {
    const { results: sr } = await DB.prepare(
      `SELECT key,value FROM settings WHERE key IN ('ai_deepseek_key','ai_deepseek_model')`
    ).all();
    const settings = Object.fromEntries((sr || []).map(r => [r.key, String(r.value || '')]));
    deepseekKey = settings.ai_deepseek_key ? String(settings.ai_deepseek_key).trim() : '';
    deepseekModel = settings.ai_deepseek_model ? String(settings.ai_deepseek_model).trim() : 'deepseek-v4-flash';
    // Auto-migrate legacy DeepSeek model names that are being discontinued 2026-07-24.
    if (deepseekModel === 'deepseek-chat')     deepseekModel = 'deepseek-v4-flash';
    if (deepseekModel === 'deepseek-reasoner') deepseekModel = 'deepseek-v4-pro';
  } catch (_) {}

  if (!deepseekKey) return err('AI key not configured', 503);

  // Call DeepSeek with plain English prompt
  const prompt = `Rewrite the following meeting minutes at an 8th-grade reading level. Keep every fact, decision, person name, amount, and date exactly. Drop formal language, jargon, and unnecessary verbiage. Use short sentences. Don't add anything that isn't in the original. Return only the rewritten minutes, no preamble.

${minutesMarkdown}`;

  let plainEnglish = '';
  try {
    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
      body: JSON.stringify({
        model: deepseekModel,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.2,
        max_tokens: 2500,
      }),
    });
    if (!resp.ok) {
      const errBody = await resp.json().catch(() => ({}));
      return err(`DeepSeek API error: ${errBody.error?.message || resp.status}`, 502);
    }
    const data = await resp.json();
    plainEnglish = (data.choices?.[0]?.message?.content || '').trim();
    if (!plainEnglish) return err('DeepSeek returned empty response', 502);
  } catch (e) {
    return err(`DeepSeek call failed: ${e.message}`, 502);
  }

  // Cache the result
  try {
    await DB.prepare(
      `UPDATE ai_secretary_meetings SET plain_english_minutes_md=? WHERE id=?`
    ).bind(plainEnglish, id).run();
  } catch (e) {
    return err(`Failed to save translation to database: ${e.message}`, 500);
  }

  return ok({ plainEnglish, fromCache: false });
}

async function proofreadAiSecretaryMinutes(DB, env, id, body) {
  const meetingRow = await DB.prepare(`SELECT id, deleted_at FROM ai_secretary_meetings WHERE id=?`).bind(id).first();
  if (!meetingRow || meetingRow.deleted_at) return err('Meeting not found', 404);

  const minutesMarkdown = String(body?.minutesMarkdown || '').trim();
  let secretaryNotes    = String(body?.secretaryNotes  || '').trim();
  // Sanitise secretaryNotes: strip control characters and cap length to prevent prompt injection.
  secretaryNotes = secretaryNotes.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  if (secretaryNotes.length > 2000) secretaryNotes = secretaryNotes.slice(0, 2000);
  const summaryShort    = String(body?.summaryShort    || '').trim();
  const summaryLong     = String(body?.summaryLong     || '').trim();
  const grammarOnly     = !!body?.grammarOnly;
  if (!minutesMarkdown) return err('No minutes provided', 400);

  let deepseekKey = '';
  let deepseekModel = 'deepseek-v4-flash';
  try {
    const { results: sr } = await DB.prepare(
      `SELECT key,value FROM settings WHERE key IN ('ai_deepseek_key','ai_deepseek_model')`
    ).all();
    const s = Object.fromEntries((sr || []).map(r => [r.key, String(r.value || '')]));
    deepseekKey  = s.ai_deepseek_key  ? String(s.ai_deepseek_key).trim()  : '';
    deepseekModel = s.ai_deepseek_model ? String(s.ai_deepseek_model).trim() : 'deepseek-v4-flash';
    if (deepseekModel === 'deepseek-chat')     deepseekModel = 'deepseek-v4-flash';
    if (deepseekModel === 'deepseek-reasoner') deepseekModel = 'deepseek-v4-pro';
  } catch (_) {}

  if (!deepseekKey) return err('AI key not configured', 503);

  const notesBlock = secretaryNotes
    ? `\nSecretary's corrections to apply first:\n${secretaryNotes}\n`
    : '';

  const prompt = grammarOnly
    ? `You are a skilled church committee secretary proofreader. Correct ONLY grammar, spelling, and punctuation errors in the following meeting minutes. Do NOT change any facts, names, amounts, dates, or the structure of the content. Make only the minimum changes needed to fix language errors.

Also review the two summaries: correct only grammar/spelling errors in them, do NOT change factual content.

Return ONLY a valid JSON object. No markdown fences. No text before or after the JSON:
{
  "minutesMarkdown": "<the grammar-corrected minutes in Markdown>",
  "summaryShort": "<grammar-corrected short summary — content unchanged>",
  "summaryLong": "<grammar-corrected detailed summary — content unchanged>"
}

Current minutes draft:
${minutesMarkdown}

Current short summary:
${summaryShort || '(none)'}

Current detailed summary:
${summaryLong || '(none)'}`
    : `You are a skilled church committee secretary. Proofread and refine the following meeting minutes draft.${secretaryNotes ? " First, carefully apply all the secretary's corrections listed below." : ''}
${notesBlock}
Rules:
- Write in clear, professional but natural English that does not read as AI-generated
- Preserve every fact, name, resolution, naira amount, date, and vote outcome exactly
- Fix grammar, awkward phrasing, and formatting inconsistencies
- Maintain the existing Markdown structure (headings, bold, lists)
- Do NOT add, invent, or remove any factual content beyond the specified corrections

Also review the two summaries provided below. Update them ONLY if the corrections significantly changed the meeting content (e.g. a decision changed, attendance corrected, major agenda item added or removed). For minor corrections (grammar or phrasing only), return the summaries exactly as provided.

Return ONLY a valid JSON object. No markdown fences. No text before or after the JSON:
{
  "minutesMarkdown": "<the full corrected minutes in Markdown>",
  "summaryShort": "<1–2 sentence summary — copy the original exactly if changes are minor>",
  "summaryLong": "<detailed narrative summary — copy the original exactly if changes are minor>"
}

Current minutes draft:
${minutesMarkdown}

Current short summary:
${summaryShort || '(none)'}

Current detailed summary:
${summaryLong || '(none)'}`;

  let parsed;
  try {
    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
      body: JSON.stringify({
        model: deepseekModel,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.25,
        max_tokens: 5000,
      }),
    });
    if (!resp.ok) {
      const errBody = await resp.json().catch(() => ({}));
      return err(`DeepSeek API error: ${errBody.error?.message || resp.status}`, 502);
    }
    const data = await resp.json();
    const raw = (data.choices?.[0]?.message?.content || '').trim();
    if (!raw) return err('AI returned empty response', 502);
    parsed = parseAiSecretaryJson(raw);
    if (!parsed?.minutesMarkdown) return err('AI returned unexpected format', 502);
  } catch (e) {
    return err(`AI proofread failed: ${e.message}`, 502);
  }

  const improvedMarkdown = String(parsed.minutesMarkdown || '').trim();
  const improvedShort    = String(parsed.summaryShort    || summaryShort).trim();
  const improvedLong     = String(parsed.summaryLong     || summaryLong).trim();

  // Persist improved content, clear stale plain-English cache, and clear approval
  // signature so that a re-proofread meeting must be re-reviewed (FLOW-2).
  const writeResult = await DB.prepare(
    `UPDATE ai_secretary_meetings SET minutes_markdown=?, summary_short=?, summary_long=?, plain_english_minutes_md='', reviewed_at='', reviewed_by='' WHERE id=?`
  ).bind(improvedMarkdown, improvedShort, improvedLong, id).run();
  if ((writeResult.meta?.changes ?? writeResult.changes ?? 0) === 0) {
    return err('Failed to save proofread minutes to database', 500);
  }

  return ok({ minutesMarkdown: improvedMarkdown, summaryShort: improvedShort, summaryLong: improvedLong });
}

async function suggestMeetingOutcomes(DB, env, id) {
  const row = await DB.prepare(`SELECT * FROM ai_secretary_meetings WHERE id=? AND COALESCE(deleted_at,'')=''`).bind(id).first();
  if (!row) return err('Meeting not found', 404);

  const agendaText     = String(row.agenda_text     || '').trim();
  const transcriptText = String(row.transcript_text || '').trim();
  const minutesMarkdown = String(row.minutes_markdown || '').trim();
  if (!agendaText) return err('No agenda found for this meeting', 400);
  const context = minutesMarkdown || transcriptText;
  if (!context) return err('No minutes or transcript available to analyse', 400);

  // Parse agenda items
  const rawLines = agendaText.split('\n').map(l => l.trim()).filter(Boolean);
  const items = rawLines
    .map(l => l.replace(/^[\d]+[.)]\s*/, '').replace(/^[-•*]\s*/, '').trim())
    .filter(l => l.length > 1);
  if (!items.length) return err('No agenda items found', 400);

  let deepseekKey = '';
  let deepseekModel = 'deepseek-v4-flash';
  try {
    const { results: sr } = await DB.prepare(
      `SELECT key,value FROM settings WHERE key IN ('ai_deepseek_key','ai_deepseek_model')`
    ).all();
    const s = Object.fromEntries((sr || []).map(r => [r.key, String(r.value || '')]));
    deepseekKey  = s.ai_deepseek_key ? String(s.ai_deepseek_key).trim() : '';
    deepseekModel = s.ai_deepseek_model ? String(s.ai_deepseek_model).trim() : 'deepseek-v4-flash';
    if (deepseekModel === 'deepseek-chat')     deepseekModel = 'deepseek-v4-flash';
    if (deepseekModel === 'deepseek-reasoner') deepseekModel = 'deepseek-v4-pro';
  } catch (_) {}

  if (!deepseekKey) return err('AI key not configured — please add a DeepSeek key in Settings', 503);

  const itemsList = items.map((item, i) => `${i + 1}. ${item}`).join('\n');
  const prompt = `You are a church committee secretary assistant. Based on the meeting minutes/transcript below, analyse each agenda item and determine its outcome.

For each item, determine:
- status: "resolved" (item was fully discussed and a decision/resolution was reached), "carry_forward" (item was discussed but no final decision, will continue next meeting), or "not_discussed" (item was not covered in the meeting)
- confidence: "high" (clear evidence in the text), "medium" (implied or partially mentioned), "low" (no clear evidence, best guess)
- needsHumanInput: true if confidence is "low" or if the evidence is ambiguous and human confirmation is needed
- rationale: brief one-line explanation of why you chose this status

Agenda items to classify:
${itemsList}

Meeting content (truncated to 8 000 chars to stay within token budget):
${context.slice(0, 8000)}

Return ONLY a valid JSON array. No markdown, no extra text:
[
  { "topic": "<exact agenda item text>", "status": "resolved|carry_forward|not_discussed", "confidence": "high|medium|low", "needsHumanInput": false, "rationale": "<brief explanation>" }
]`;

  let parsed;
  try {
    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
      body: JSON.stringify({
        model: deepseekModel,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.2,
        max_tokens: 2000,
      }),
    });
    if (!resp.ok) {
      const errBody = await resp.json().catch(() => ({}));
      return err(`DeepSeek API error: ${errBody.error?.message || resp.status}`, 502);
    }
    const data = await resp.json();
    const raw = (data.choices?.[0]?.message?.content || '').trim();
    if (!raw) return err('AI returned empty response', 502);
    // Parse JSON array
    const jsonMatch = raw.match(/\[[\s\S]*\]/);
    parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : JSON.parse(raw);
    if (!Array.isArray(parsed)) return err('AI returned unexpected format', 502);
  } catch (e) {
    return err(`AI analysis failed: ${e.message}`, 502);
  }

  // Validate and normalise suggestions
  const validStatuses = new Set(['resolved', 'carry_forward', 'not_discussed']);
  const suggestions = parsed.map(s => ({
    topic:          String(s.topic || '').trim(),
    status:         validStatuses.has(s.status) ? s.status : 'not_discussed',
    confidence:     ['high','medium','low'].includes(s.confidence) ? s.confidence : 'low',
    needsHumanInput: !!s.needsHumanInput || s.confidence === 'low',
    rationale:      String(s.rationale || '').trim(),
  })).filter(s => s.topic);

  return ok({ suggestions });
}

async function reconcileAiSecretaryInsights(DB, env, id, body) {
  const minutesMarkdown = String(body?.minutesMarkdown || '').trim();
  if (!minutesMarkdown) return err('No minutes provided', 400);

  const existing = await DB.prepare(`SELECT * FROM ai_secretary_meetings WHERE id=?`).bind(id).first();
  if (!existing || existing.deleted_at) return err('Meeting not found', 404);

  const resolutions       = safeJsonParse(existing.resolutions_json, []);
  const actionItems       = safeJsonParse(existing.action_items_json, []);
  const policyFlags       = safeJsonParse(existing.policy_flags_json, []);
  const suggestedProjects = safeJsonParse(existing.suggested_projects_json, []);

  const hasInsights = resolutions.length || actionItems.length || policyFlags.length;
  if (!hasInsights) {
    return ok({ resolutions, actionItems, policyFlags, suggestedProjects, changes: 'No existing insights to reconcile.' });
  }

  let deepseekKey = '';
  let deepseekModel = 'deepseek-v4-flash';
  try {
    const { results: sr } = await DB.prepare(
      `SELECT key,value FROM settings WHERE key IN ('ai_deepseek_key','ai_deepseek_model')`
    ).all();
    const s = Object.fromEntries((sr || []).map(r => [r.key, String(r.value || '')]));
    deepseekKey   = s.ai_deepseek_key   ? String(s.ai_deepseek_key).trim()   : '';
    deepseekModel = s.ai_deepseek_model ? String(s.ai_deepseek_model).trim() : 'deepseek-v4-flash';
    if (deepseekModel === 'deepseek-chat')     deepseekModel = 'deepseek-v4-flash';
    if (deepseekModel === 'deepseek-reasoner') deepseekModel = 'deepseek-v4-pro';
  } catch (_) {}

  if (!deepseekKey) {
    return ok({ resolutions, actionItems, policyFlags, suggestedProjects, changes: 'AI key not configured — insights left unchanged.' });
  }

  const prompt = `You are an AI secretary for a Nigerian church committee (KPSC). The secretary has just approved the final minutes draft. Your task is to reconcile the saved insight items against those final minutes.

Check each category and make ONLY clearly warranted changes:
- Remove an item only if it is completely absent from the minutes (not just worded differently)
- Modify an item only if the minutes clearly contradict it (e.g. different vote outcome, different assignee)
- Add an item only if the minutes explicitly state something important that is entirely missing
- Leave items unchanged if they reasonably reflect what is in the minutes, even with minor wording differences
- Preserve all existing IDs

Return ONLY a valid JSON object (no markdown fences, no text outside the JSON):
{
  "resolutions": [...],
  "actionItems": [...],
  "policyFlags": [...],
  "suggestedProjects": [...],
  "changes": "One or two sentence summary of what was changed, or exactly the string 'No changes needed' if nothing changed."
}

Final approved minutes:
${minutesMarkdown}

Current resolutions:
${JSON.stringify(resolutions, null, 2)}

Current action items:
${JSON.stringify(actionItems, null, 2)}

Current governance flags:
${JSON.stringify(policyFlags, null, 2)}

Current project suggestions:
${JSON.stringify(suggestedProjects, null, 2)}`;

  let parsed;
  try {
    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
      body: JSON.stringify({
        model: deepseekModel,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.15,
        max_tokens: 4000,
      }),
    });
    if (!resp.ok) {
      const errBody = await resp.json().catch(() => ({}));
      return ok({ resolutions, actionItems, policyFlags, suggestedProjects, changes: `AI check skipped: ${errBody.error?.message || resp.status}` });
    }
    const data = await resp.json();
    const raw = (data.choices?.[0]?.message?.content || '').trim();
    if (!raw) return ok({ resolutions, actionItems, policyFlags, suggestedProjects, changes: 'AI returned empty response — insights left unchanged.' });
    parsed = parseAiSecretaryJson(raw);
  } catch (e) {
    return ok({ resolutions, actionItems, policyFlags, suggestedProjects, changes: `AI check failed: ${e.message}` });
  }

  const changes = String(parsed?.changes || 'No changes needed').trim();
  const noChange = changes.toLowerCase().includes('no changes');

  if (noChange) {
    return ok({ resolutions, actionItems, policyFlags, suggestedProjects, changes });
  }

  const updResolutions = Array.isArray(parsed?.resolutions) ? parsed.resolutions : resolutions;
  const updActions     = Array.isArray(parsed?.actionItems) ? parsed.actionItems : actionItems;
  const updFlags       = Array.isArray(parsed?.policyFlags) ? parsed.policyFlags : policyFlags;
  const updProjects    = Array.isArray(parsed?.suggestedProjects) ? parsed.suggestedProjects : suggestedProjects;

  try {
    await DB.prepare(
      `UPDATE ai_secretary_meetings SET resolutions_json=?, action_items_json=?, policy_flags_json=?, suggested_projects_json=? WHERE id=?`
    ).bind(
      JSON.stringify(updResolutions),
      JSON.stringify(updActions),
      JSON.stringify(updFlags),
      JSON.stringify(updProjects),
      id,
    ).run();
  } catch (e) {
    return err(`Failed to save reconciled insights to database: ${e.message}`, 500);
  }

  return ok({ resolutions: updResolutions, actionItems: updActions, policyFlags: updFlags, suggestedProjects: updProjects, changes });
}

async function createRealtimeTranscriptionToken(env) {
  const apiKey = String(env.OPENAI_API_KEY || '').trim();
  if (!apiKey) return err('OPENAI_API_KEY is not configured for realtime transcription.', 503);

  const response = await fetch('https://api.openai.com/v1/realtime/client_secrets', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            noise_reduction: { type: 'near_field' },
            transcription: {
              model: OPENAI_REALTIME_TRANSCRIPTION_MODEL,
              language: 'en',
              prompt: 'Kingdom Parish Stewardship Committee meeting transcription. Preserve names, votes, resolutions, action items, and church finance terms accurately.',
            },
            turn_detection: {
              type: 'server_vad',
              threshold: 0.5,
              prefix_padding_ms: 300,
              silence_duration_ms: 500,
            },
          },
        },
      },
      expires_after: { anchor: 'created_at', seconds: 600 },
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    return err(data.error?.message || `OpenAI realtime token request failed (${response.status}).`, response.status);
  }
  return ok(data);
}

async function createDeepgramTranscriptionToken(env) {
  const apiKey = String(env.DEEPGRAM_API_KEY || '').trim();
  if (!apiKey) return err('DEEPGRAM_API_KEY is not configured for speaker diarization.', 503);

  // Deepgram rejects raw API keys passed from browsers via
  // Sec-WebSocket-Protocol. Mint a short-lived (30s) token via the
  // /v1/auth/grant endpoint; the client uses it during the WS handshake.
  const res = await fetch('https://api.deepgram.com/v1/auth/grant', {
    method: 'POST',
    headers: {
      'Authorization': `Token ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ttl_seconds: 120 }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = data.err_msg || data.error || data.message || `Deepgram grant failed (${res.status}).`;
    return err(reason, res.status);
  }
  const token = data.access_token || data.token;
  if (!token) return err('Deepgram grant response did not include an access token.', 502);
  return ok({ key: token, expires_in: data.expires_in ?? 30 });
}

// ── VOICE FINGERPRINTING ENDPOINTS (Wave 3 VF-2) ─────────────────────
// Uses a stateless Cloud Run embedder at ${VOICE_FP_URL} (VF-1).
// Threshold tuned for cross-codec matching: enrollment captures webm/opus from
// MediaRecorder (lossy, ~12-24 kbps), identification captures raw PCM. Opus
// compression typically drops same-speaker cosine similarity by 0.10-0.15
// versus PCM-to-PCM. 0.50 matches published ECAPA-TDNN VoxCeleb-O thresholds
// for first-pass identification with real-world acoustic variance.
const VOICE_IDENTIFY_THRESHOLD = 0.50;

/**
 * Forward audio to the VF-1 embedder and return the parsed JSON response.
 * Returns { ok: true, data } on success, or { ok: false, response } with the
 * pre-built error Response that should be returned immediately to the caller.
 */
async function callEmbedder(env, audioBlob) {
  const fpUrl   = String(env.VOICE_FP_URL   || '').replace(/\/$/, '');
  const fpToken = String(env.VOICE_FP_TOKEN || '');
  if (!fpUrl || !fpToken) {
    return { ok: false, response: err('Voice fingerprinting service not configured', 503) };
  }

  const upstreamForm = new FormData();
  upstreamForm.append('audio', audioBlob);

  let upstreamRes;
  try {
    upstreamRes = await fetch(`${fpUrl}/embed`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fpToken}` },
      body: upstreamForm,
    });
  } catch (e) {
    return { ok: false, response: err(`Voice fingerprinting service unavailable: ${e.message}`, 502) };
  }

  if (!upstreamRes.ok) {
    const data = await upstreamRes.json().catch(() => ({}));
    const msg  = data.detail || data.error || `Upstream error (${upstreamRes.status})`;
    if (upstreamRes.status >= 500) {
      return { ok: false, response: err(`Voice fingerprinting service error: ${msg}`, 502) };
    }
    return { ok: false, response: err(msg, upstreamRes.status) };
  }

  const data = await upstreamRes.json().catch(() => null);
  if (!data) {
    return { ok: false, response: err('Invalid response from voice fingerprinting service', 502) };
  }
  return { ok: true, data };
}

async function voiceEnroll(DB, env, request, memberId) {
  // Fetch the member record; it must already exist (created by the frontend roster save).
  const member = await DB.prepare(`SELECT id, name, voice_sample_count FROM kpsc_members WHERE id=?`)
    .bind(memberId).first();
  if (!member) return err('Member not found', 404);

  // Parse the incoming multipart form — extract the audio file/blob.
  let form;
  try {
    form = await request.formData();
  } catch {
    return err('Expected multipart form data with an "audio" field', 400);
  }
  const audioBlob = form.get('audio');
  if (!audioBlob) return err('Missing "audio" field in form data', 400);

  // Call the VF-1 embedder.
  const result = await callEmbedder(env, audioBlob);
  if (!result.ok) return result.response;

  const embedding = result.data.embedding;
  if (!Array.isArray(embedding) || embedding.length !== 192) {
    return err('Unexpected embedding shape from voice fingerprinting service', 502);
  }

  const enrolledAt    = new Date().toISOString();
  const sampleCount   = Number(member.voice_sample_count || 0) + 1;
  const embeddingBuf  = embeddingToBlob(embedding);

  await DB.prepare(
    `UPDATE kpsc_members SET voice_embedding=?, voice_enrolled_at=?, voice_sample_count=? WHERE id=?`
  ).bind(embeddingBuf, enrolledAt, sampleCount, memberId).run();

  return ok({ ok: true, enrolledAt, sampleCount, embeddingDim: 192 });
}

async function voiceIdentify(DB, env, request) {
  // Parse incoming audio.
  let form;
  try {
    form = await request.formData();
  } catch {
    return err('Expected multipart form data with an "audio" field', 400);
  }
  const audioBlob = form.get('audio');
  if (!audioBlob) return err('Missing "audio" field in form data', 400);

  // Get all enrolled members.
  const { results: enrolled } = await DB.prepare(
    `SELECT id, name, voice_embedding FROM kpsc_members WHERE voice_embedding IS NOT NULL`
  ).all();

  if (!enrolled || enrolled.length === 0) {
    return ok({ match: false, score: 0, threshold: VOICE_IDENTIFY_THRESHOLD, reason: 'no_enrolled_members' });
  }

  // Call the VF-1 embedder.
  const result = await callEmbedder(env, audioBlob);
  if (!result.ok) return result.response;

  const queryEmbedding = result.data.embedding;
  if (!Array.isArray(queryEmbedding) || queryEmbedding.length === 0) {
    return err('Unexpected embedding shape from voice fingerprinting service', 502);
  }

  // Find the best match.
  let bestScore  = -1;
  let bestMember = null;
  for (const row of enrolled) {
    const storedEmbedding = blobToEmbedding(row.voice_embedding);
    const score = cosineSim(queryEmbedding, storedEmbedding);
    if (score > bestScore) {
      bestScore  = score;
      bestMember = row;
    }
  }

  if (bestScore >= VOICE_IDENTIFY_THRESHOLD) {
    return ok({
      match:      true,
      memberId:   bestMember.id,
      memberName: bestMember.name,
      score:      bestScore,
      threshold:  VOICE_IDENTIFY_THRESHOLD,
    });
  }
  return ok({ match: false, score: bestScore, threshold: VOICE_IDENTIFY_THRESHOLD });
}

async function voiceDeleteEnrollment(DB, memberId) {
  const member = await DB.prepare(`SELECT id FROM kpsc_members WHERE id=?`).bind(memberId).first();
  if (!member) return err('Member not found', 404);

  await DB.prepare(
    `UPDATE kpsc_members SET voice_embedding=NULL, voice_enrolled_at=NULL, voice_sample_count=0 WHERE id=?`
  ).bind(memberId).run();

  return ok({ ok: true, deleted: true });
}


async function uploadAiSecretaryAudioChunk(DB, env, request) {
  const form = await request.formData();
  const audio = form.get('audio');
  const uploadSessionId = String(form.get('uploadSessionId') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
  const meetingId = String(form.get('meetingId') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || 'unsaved';
  const sequence = String(form.get('sequence') || '0').padStart(5, '0').slice(-5);
  const createdAt = String(form.get('createdAt') || new Date().toISOString());
  const mimeType = String(form.get('mimeType') || audio?.type || 'audio/webm');

  if (!audio || typeof audio.arrayBuffer !== 'function') return err('Missing audio chunk.', 400);
  if (!uploadSessionId) return err('Missing upload session id.', 400);

  // Validate that the meeting exists and is in recording status (unless unsaved)
  if (meetingId !== 'unsaved') {
    const meetingRow = await DB.prepare(
      `SELECT id, status FROM ai_secretary_meetings WHERE id=? AND (deleted_at IS NULL OR deleted_at = '')`
    ).bind(meetingId).first();
    if (!meetingRow) return err('Meeting not found', 404);
    if (meetingRow.status !== 'recording') return err('Meeting is not in recording status', 409);
  }

  const key = `kpsc-audio/${meetingId}/${uploadSessionId}/${sequence}.webm`;
  const bucket = env.KPSC_AUDIO_BUCKET || env.AUDIO_BUCKET;
  if (bucket?.put) {
    try {
      await bucket.put(key, audio.stream(), {
        httpMetadata: { contentType: mimeType },
        customMetadata: { meetingId, uploadSessionId, sequence, createdAt },
      });
      return ok({ uploaded: true, stored: true, key, sequence: Number(sequence) });
    } catch (e) {
      // R2 transient failures (network, throttling) bubble as 502 so the
      // client retries via its existing recFlushUploads backoff. We do not
      // 500 because the chunk itself was valid — only persistence failed.
      return err(`Audio bucket write failed: ${e.message || e}`, 502);
    }
  }

  // Accept chunks even before an R2 bucket is bound so the browser can keep streaming
  // without retaining a full recording in memory. Configure KPSC_AUDIO_BUCKET to persist audio.
  return ok({ uploaded: true, stored: false, key, sequence: Number(sequence), note: 'No audio bucket configured.' });
}

// ── NOTIFICATIONS ─────────────────────────────────────────────────
async function getNotifications(DB, authz) {
  const { results: all } = await DB.prepare(`SELECT * FROM notifications ORDER BY ts DESC LIMIT 50`).all();
  // A notification can be addressed to certain roles (roles column, e.g. ',accountant,pastor,'). Empty = everyone.
  // The IT admin sees everything.
  const role = authz?.finance?.role || '';
  const results = (all || []).filter(row => !row.roles || role === 'it_admin' || String(row.roles).includes(`,${role},`));
  return ok((results || []).map(row => ({
    id:    row.id,
    title: row.title,
    body:  row.body,
    type:  row.type,
    read:  row.is_read === 1,
    ts:    row.ts,
  })));
}

async function createNotification(DB, data) {
  const id = newId('N');
  const roles = Array.isArray(data.roles) && data.roles.length ? `,${data.roles.join(',')},` : '';
  await DB.prepare(`INSERT INTO notifications (id,title,body,type,ts,roles) VALUES (?,?,?,?,?,?)`)
    .bind(id, data.title || '', data.body || '', data.type || 'info', new Date().toISOString(), roles).run();
  // Also buzz the phones that turned on alerts (skipped when data.push === false). Sent while this request is still
  // alive (so delivery can't be cut off), capped at PUSH_WAIT_MS, and fail-soft: pushNotification never throws.
  if (data.push !== false) try {
    const subject = _pushOrigin || 'https://rccg-kingdom-parish-app.pages.dev';
    let timer;
    const cap = new Promise(resolve => { timer = setTimeout(resolve, PUSH_WAIT_MS); });
    await Promise.race([pushNotification(DB, { title: data.title, body: data.body, roles, subject }), cap]);
    clearTimeout(timer);
  } catch (e) { console.warn('[push] not sent:', e?.message || e); }
  return ok({ id });
}

async function adminClearDataOnly(DB) {
  // Clears ALL transaction/financial data but preserves:
  // users, settings (church info, rates, quotas, permissions), petty_config
  const tables = ['income','expenses','petty_cash','remittances','satellite_funds','cash_transactions','audit_log','notifications','kpsc_partner_payments','kpsc_finance_entries','kpsc_reminders','kpsc_reconciliation_runs'];
  for (const t of tables) {
    await DB.prepare(`DELETE FROM ${t}`).run();
  }
  // Reset petty cash balance to zero (no cash on hand yet) but keep the approved max
  await DB.prepare(`UPDATE petty_config SET float_amount=0 WHERE id='main'`).run();
  return ok({ cleared: true, preserved: ['users','settings','petty_config max'] });
}

async function adminClear(DB) {
  const tables = ['income','expenses','petty_cash','remittances','satellite_funds','cash_transactions','audit_log','notifications','kpsc_accounts','kpsc_partners','kpsc_partner_payments','kpsc_finance_entries','kpsc_reminders','kpsc_reconciliation_runs'];
  for (const t of tables) {
    await DB.prepare(`DELETE FROM ${t}`).run();
  }
  // Reset petty config to defaults
  await DB.prepare(`UPDATE petty_config SET float_amount=50000, max_float=50000 WHERE id='main'`).run();
  // Clear all settings except keep structure
  await DB.prepare(`DELETE FROM settings`).run();
  return ok({ cleared: true });
}

async function adminImport(DB, data) {
  if (!data || typeof data !== 'object') return err('Invalid backup data', 400);
  // Clear only what the backup file brings back. adminClear() also wipes the KPSC tables
  // (accounts, partners, partner payments, …), which the app's backup export does not
  // contain — so a restore used to delete all KPSC data for good. The approved petty-cash
  // limit (max_float) is kept unless the backup carries its own petty config.
  const restoreTables = ['income','expenses','petty_cash','remittances','satellite_funds','cash_transactions','audit_log','notifications'];
  for (const t of restoreTables) {
    await DB.prepare(`DELETE FROM ${t}`).run();
  }
  await DB.prepare(`UPDATE petty_config SET float_amount=0 WHERE id='main'`).run();
  await DB.prepare(`DELETE FROM settings`).run();
  // Re-seed default settings so app still works
  await handleInit(DB);
  // Import each record type
  const errs = [];
  if (Array.isArray(data.income)) {
    for (const r of data.income) { try { await createIncome(DB, r); } catch(e) { errs.push(`income:${r.id}`); } }
  }
  if (Array.isArray(data.expenses)) {
    for (const r of data.expenses) { try { await createExpense(DB, r, { silent: true }); } catch(e) { errs.push(`expense:${r.id}`); } }
  }
  if (Array.isArray(data.remittances)) {
    for (const r of data.remittances) { try { await createRemittance(DB, r); } catch(e) { errs.push(`rem:${r.id}`); } }
  }
  if (Array.isArray(data.petty)) {
    for (const r of data.petty) { try { await createPettyEntry(DB, r); } catch(e) { errs.push(`petty:${r.id}`); } }
  }
  if (Array.isArray(data.cashTransactions)) {
    for (const r of data.cashTransactions) { try { await createCashTransaction(DB, r); } catch(e) { errs.push(`ctx:${r.id}`); } }
  }
  if (Array.isArray(data.satelliteFunds)) {
    // Insert directly rather than via createSatelliteFund — the bank/petty mirror row
    // it would create already exists in data.cashTransactions/data.petty (imported
    // just above), so re-mirroring here would double the bank movement or disbursement.
    for (const r of data.satelliteFunds) {
      try {
        await DB.prepare(`
          INSERT INTO satellite_funds (id, date, direction, amount, purpose, note, reference, recorded_by, bank_ref, channel, petty_ref)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)
        `).bind(
          r.id || newId('SAT-'), r.date || '', ['out', 'transfer_out'].includes(r.direction) ? r.direction : 'in', r.amount || 0,
          r.purpose || 'other', r.note || '', r.reference || '', r.recordedBy || '', r.bankRef || '', r.channel || 'bank', r.pettyRef || ''
        ).run();
      } catch(e) { errs.push(`sat:${r.id}`); }
    }
  }
  if (data.users && Array.isArray(data.users)) {
    // INSERT OR IGNORE: restore users that are missing from the DB (e.g. after a wipe),
    // but never overwrite users that already exist — this preserves any name/PIN/role
    // changes an admin made after the backup was taken.
    for (const u of data.users) {
      try {
        const pinStr = String(u.pin || '');
        if (!u.id || !u.name || !u.role || !pinStr) { errs.push(`user:${u.id||'?'}`); continue; }
        const pinValue = isHashedPin(pinStr) ? pinStr : (isValidPin(pinStr) ? await hashPin(pinStr) : '');
        if (!pinValue) { errs.push(`user:${u.id||'?'}`); continue; }
        await DB.prepare(
          `INSERT OR IGNORE INTO users (id,name,role,pin,email) VALUES (?,?,?,?,?)`
        ).bind(u.id, u.name, u.role, pinValue, u.email || '').run();
      } catch(e) { errs.push(`user:${u.id}`); }
    }
  }
  if (data.settings && typeof data.settings === 'object') {
    await saveSettings(DB, data.settings);
  }
  if (data.pettyConfig) {
    await updatePettyConfig(DB, data.pettyConfig);
  }
  return ok({ imported: true, errors: errs.length > 0 ? errs : undefined });
}

// ── FULL BACKUP, RESTORE FROM FILE, CLOUDFLARE TIME TRAVEL (/api/admin/...) ──
// See functions/_lib/backup.js. Every route here is IT-admin only (checked by the caller).
const TIME_TRAVEL_UNDO_KEY = 'time_travel_undo';
const BOX_BACKUP_LAST_KEY = 'box_backup_last_at';   // when the Clerk box last downloaded its weekly backup

async function satParishNames(DB) {
  const names = {};
  try {
    const list = safeJsonParse((await DB.prepare(`SELECT value FROM settings WHERE key='satParishes'`).first())?.value, []) || [];
    for (const p of list) if (p?.code) names[String(p.code)] = String(p.name || '').trim();
  } catch { /* no parish names: codes are shown */ }
  return names;
}

async function adminBackupRoutes(context, DB, url, method, parts, body, authz) {
  const { env, request } = context;
  const sub = parts[1] || '';
  const action = parts[2] || '';
  const who = authz?.finance?.name || 'IT Admin';
  if (method === 'GET' && sub === 'backup') {
    const backup = await buildFullBackup(env, { exportedBy: who, satNames: await satParishNames(DB) });
    return new Response(JSON.stringify(backup), { status: 200, headers: { ...CORS_HEADERS,
      'Content-Disposition': `attachment; filename="rccg-full-backup-${todayWat()}.json"` } });
  }
  if (method === 'POST' && sub === 'restore-table') {
    const res = await restoreTableChunk(env, body);
    return new Response(res.body, { status: res.status, headers: CORS_HEADERS });
  }
  // Before a file restore: note where each database is now, so the restore can be undone with Time Travel.
  if (method === 'POST' && sub === 'restore-begin') {
    const keys = (Array.isArray(body?.databases) ? body.databases : []).map(String);
    const bookmarks = {};
    for (const k of keys) { const b = await timeTravelBookmark(env, request.url, k); if (b) bookmarks[k] = b; }
    return ok({ bookmarks });
  }
  if (method === 'POST' && sub === 'restore-finish') {
    const bookmarks = body?.bookmarks && typeof body.bookmarks === 'object' ? body.bookmarks : {};
    if (Object.keys(bookmarks).length) {
      await putSettingValue(DB, TIME_TRAVEL_UNDO_KEY, JSON.stringify({ at: new Date().toISOString(), by: who, what: 'Restore from a backup file', bookmarks }));
    }
    return ok({ saved: true, undoAvailable: Object.keys(bookmarks).length > 0 });
  }
  if (method === 'GET' && sub === 'time-travel') {
    const names = await satParishNames(DB);
    const ids = timeTravelDatabaseIds(request.url);
    return ok({
      configured: timeTravelConfigured(env),
      production: new URL(request.url).hostname === PRODUCTION_HOST,
      databases: backupDatabases(env, names).filter(d => ids[d.key]).map(({ key, label }) => ({ key, label })),
      undo: safeJsonParse(await getSettingValue(DB, TIME_TRAVEL_UNDO_KEY), null),
      lastBoxBackup: await getSettingValue(DB, BOX_BACKUP_LAST_KEY),
    });
  }
  if (method === 'POST' && sub === 'time-travel' && action === 'restore') {
    const dbKey = String(body?.db || 'main');
    const at = new Date(String(body?.at || ''));
    if (isNaN(at.getTime())) return err('Choose the date and time to go back to.', 400);
    if (at.getTime() > Date.now()) return err('That time is in the future.', 400);
    const r = await timeTravelRestore(env, request.url, dbKey, { timestamp: at.toISOString() });
    if (r.error) return err(r.error, r.status);
    // Written after the restore, so it survives in the restored database.
    await putSettingValue(DB, TIME_TRAVEL_UNDO_KEY, JSON.stringify({ at: new Date().toISOString(), by: who,
      what: `Went back to ${at.toISOString()}`, bookmarks: r.previousBookmark ? { [dbKey]: r.previousBookmark } : {} }));
    return ok({ restored: true, db: dbKey, to: at.toISOString(), undoAvailable: !!r.previousBookmark });
  }
  if (method === 'POST' && sub === 'time-travel' && action === 'undo') {
    const undo = safeJsonParse(await getSettingValue(DB, TIME_TRAVEL_UNDO_KEY), null);
    const entries = Object.entries(undo?.bookmarks || {});
    if (!entries.length) return err('There is no restore to undo.', 409);
    const redo = {};
    for (const [dbKey, bookmark] of entries) {
      const r = await timeTravelRestore(env, request.url, dbKey, { bookmark });
      if (r.error) return err(r.error, r.status);
      if (r.previousBookmark) redo[dbKey] = r.previousBookmark;
    }
    await putSettingValue(DB, TIME_TRAVEL_UNDO_KEY, JSON.stringify({ at: new Date().toISOString(), by: who,
      what: `Undid: ${undo.what || 'the last restore'}`, bookmarks: redo }));
    return ok({ undone: true });
  }
  return err('Not found', 404);
}

async function markAllRead(DB) {
  await DB.prepare(`UPDATE notifications SET is_read=1 WHERE is_read=0`).run();
  return ok({ marked: true });
}

// ── VOICE FINGERPRINTING VF-3 ENDPOINTS ──────────────────────────────

/** POST /api/voice-member-sync/:memberId — upsert JSON-roster member into D1 */
async function voiceMemberSync(DB, memberId, body) {
  const name     = String(body?.name     || '').trim();
  const grp      = String(body?.group    || body?.grp || '').trim();
  const position = String(body?.position || '').trim();

  if (!name) return err('name is required', 400);

  await DB.prepare(
    `INSERT INTO kpsc_members(id, name, grp, position)
     VALUES(?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, grp=excluded.grp, position=excluded.position`
  ).bind(memberId, name, grp, position).run();

  return ok({ ok: true, memberId });
}

/** GET /api/voice-enrollment/:memberId — returns enrollment status */
async function voiceGetEnrollment(DB, memberId) {
  const row = await DB.prepare(
    `SELECT id, voice_enrolled_at, voice_sample_count FROM kpsc_members WHERE id=?`
  ).bind(memberId).first();

  if (!row || !row.voice_enrolled_at) {
    return ok({ enrolled: false });
  }
  return ok({ enrolled: true, enrolledAt: row.voice_enrolled_at, sampleCount: row.voice_sample_count || 0 });
}

// ── B5: FOLLOW-UP NUDGES ──────────────────────────────────────────────

/**
 * Pure helper: given an array of meetings and a today-string (YYYY-MM-DD),
 * return the list of overdue action items that need a follow-up generated.
 * Already-followed-up items (passed in `existingFollowupKeys` set of
 * "meetingId:actionId" strings) are excluded.
 */
function classifyOverdueActionItems(meetings, todayStr, existingFollowupKeys = new Set()) {
  const results = [];
  for (const m of meetings) {
    if (m.status !== 'processed') continue;
    const items = Array.isArray(m.action_items) ? m.action_items
      : (Array.isArray(m.actionItems) ? m.actionItems : []);
    for (const item of items) {
      if (!item || !item.id) continue;
      if (item.status === 'done' || item.status === 'cancelled') continue;
      if (!item.dueDate) continue;
      if (item.dueDate >= todayStr) continue;
      const key = `${m.id}:${item.id}`;
      if (existingFollowupKeys.has(key)) continue;
      results.push({
        meetingId: m.id,
        meetingTitle: m.title || '',
        meetingDate: m.meeting_date || m.meetingDate || '',
        actionId: item.id,
        task: item.task || '',
        assignee: item.assignee || 'Unassigned',
        dueDate: item.dueDate,
      });
    }
  }
  return results;
}

/** Verify Bearer CRON_SECRET. Returns null on success, or a Response on failure. */
/** Constant-time string comparison to prevent timing attacks on bearer-token checks. */
function constantTimeEqual(a, b) {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(String(a || ''));
  const bBytes = encoder.encode(String(b || ''));
  let match = aBytes.length === bBytes.length;
  const len = Math.max(aBytes.length, bBytes.length);
  for (let i = 0; i < len; i++) {
    if ((aBytes[i] ?? 0) !== (bBytes[i] ?? 0)) match = false;
  }
  return match;
}

function requireCronSecret(env, request) {
  const secret = String(env.CRON_SECRET || '').trim();
  if (!secret) return err('CRON_SECRET env var not configured', 503);
  const auth = request.headers.get('Authorization') || '';
  if (!constantTimeEqual(auth, `Bearer ${secret}`)) return err('Unauthorized', 401);
  return null;
}

function requireEmailIngestSecret(env, request) {
  const secret = String(env.EMAIL_INGEST_SECRET || '').trim();
  if (!secret) return err('EMAIL_INGEST_SECRET env var not configured', 503);
  const auth = request.headers.get('Authorization') || '';
  if (!constantTimeEqual(auth, `Bearer ${secret}`)) return err('Unauthorized', 401);
  return null;
}

// Fixed enum the AI must pick from for church bank-charge auto-entries, so they
// land in the exact same subcategories a human would choose on the manual
// "Record Bank Charge" form (see EXPENSE_SUBCATS.bank in src/js/app.js).
const CHURCH_BANK_CHARGE_SUBCATS = [
  'POS terminal charges',
  'SMS alert fees from the bank',
  'Money transfer charges',
  'Monthly account maintenance fees',
  'Cheque book issuance charges',
  'Other bank charges',
];

function parseFirstBankAlert(t) {
  const dt = t.match(/Date\/Time\s+(\d{2}-[A-Za-z]{3}-\d{2,4})\s+(\d{1,2}):(\d{2})\s*([AP])M/i);
  const acct = t.match(/Account Number\s+([0-9Xx*]+)/i);
  const amt = t.match(/Amount\s+([0-9,]+\.\d{2})\s*(DR|CR)/i);
  const narr = t.match(/Narration\s+(.+?)(?:Cleared Balance|Uncleared Balance|Please click|$)/i);
  const bal = t.match(/Cleared Balance\s+(?:NGN)?\s*([0-9,]+\.\d{2})\s*(CR|DR)/i);
  if (!dt || !acct || !amt) return null;
  const dm = dt[1].match(/^(\d{2})-([A-Za-z]{3})-(\d{2,4})$/);
  const MON = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
  if (!dm || !MON[dm[2].toLowerCase()]) return null;
  const yr = dm[3].length === 2 ? '20' + dm[3] : dm[3];
  const isoDate = `${yr}-${MON[dm[2].toLowerCase()]}-${dm[1]}`;
  let hr = Number(dt[2]) % 12;
  if (dt[4].toUpperCase() === 'P') hr += 12;
  const narration = (narr ? narr[1].trim() : '').slice(0, 200);
  const CHARGE = /stamp duty|sms alert charge|\bcharges?\b|\bvat\b|maintenance|commission on turnover|\bcot\b|cheque book|card (?:fee|maintenance)|pos charge|sms charge/i;
  return {
    isBankCharge: amt[2].toUpperCase() === 'DR' && CHARGE.test(narration),
    date: isoDate,
    amount: parseFloat(amt[1].replace(/,/g, '')),
    reference: narration,
    narration,
    accountNumber: acct[1],
    availableBalance: bal ? parseFloat(bal[1].replace(/,/g, '')) : null,
    direction: amt[2].toUpperCase() === 'CR' ? 'credit' : 'debit',
    alertAt: `${isoDate}T${String(hr).padStart(2, '0')}:${dt[3]}:00`,
  };
}

function buildBankChargeClassifierPrompt(subject, bodyText) {
  return `You are a bank transaction email classifier. Analyze this email and determine if it is a bank-initiated charge/fee (NOT a regular transfer, deposit, or withdrawal by the account holder).

Bank charges include: Account Maintenance Charge, VAT on Account Maintenance, Stamp Duty Charge, SMS Alert Charge, SMS Alert Charge VAT, Commission on Turnover (COT), POS terminal charges, Card Maintenance Fee, Cheque Book Issuance Charge, VAT on Cheque Book Issuance, ATM Maintenance Charge, and any similar bank-imposed fee.

NOT bank charges: regular transfers, deposits, withdrawals, payments made by the account holder, credit alerts.

Email subject: ${subject}
Email body: ${bodyText.slice(0, 1500)}

Return ONLY valid JSON (no markdown, no code fences):
{"isBankCharge":true/false,"date":"YYYY-MM-DD","amount":0.00,"reference":"narration text from email","narration":"short description of the charge type","accountNumber":"the masked account number exactly as shown in the email, e.g. 204XXXX358","subCategory":"pick the closest match from: ${CHURCH_BANK_CHARGE_SUBCATS.join(', ')} — use \\"Other bank charges\\" if unsure","availableBalance":0.00}

Always try to extract "date" and "availableBalance" (the balance shown in the email right after this transaction) even when isBankCharge is false — e.g. for a deposit or transfer alert. These are used for balance reconciliation regardless of transaction type. Only omit availableBalance if the email truly shows no balance figure.

If not a bank charge, still return the JSON with isBankCharge:false and best-effort fields.`;
}

function parseAiJsonContent(rawText) {
  const cleanText = String(rawText || '{}').replace(/```json?\s*/gi, '').replace(/```\s*/gi, '').trim();
  const parsed = safeJsonParse(cleanText, null);
  if (!parsed || typeof parsed !== 'object') throw new Error('AI did not return valid JSON');
  return parsed;
}

// Classifies a bank alert email using DeepSeek, falling back to OpenAI if DeepSeek
// is not configured or its call fails (network error, non-2xx, bad JSON).
async function classifyBankChargeEmail(DB, env, subject, bodyText) {
  const prompt = buildBankChargeClassifierPrompt(subject, bodyText);
  const errors = [];

  let deepseekKey = '';
  let deepseekModel = 'deepseek-v4-flash';
  try {
    const { results: sr } = await DB.prepare(`SELECT key,value FROM settings WHERE key IN ('ai_deepseek_key','ai_deepseek_model')`).all();
    const settings = Object.fromEntries((sr || []).map(r => [r.key, String(r.value || '')]));
    deepseekKey = settings.ai_deepseek_key ? String(settings.ai_deepseek_key).trim() : '';
    deepseekModel = settings.ai_deepseek_model ? String(settings.ai_deepseek_model).trim() : 'deepseek-v4-flash';
    if (deepseekModel === 'deepseek-chat')     deepseekModel = 'deepseek-v4-flash';
    if (deepseekModel === 'deepseek-reasoner') deepseekModel = 'deepseek-v4-pro';
  } catch (_) {}

  if (deepseekKey) {
    try {
      const resp = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
        body: JSON.stringify({ model: deepseekModel, messages: [{ role: 'user', content: prompt }], max_tokens: 300, temperature: 0.1 }),
      });
      if (!resp.ok) throw new Error(`DeepSeek API error ${resp.status}`);
      const aiData = await resp.json();
      const result = parseAiJsonContent(aiData.choices?.[0]?.message?.content);
      return { result, provider: 'deepseek' };
    } catch (e) {
      errors.push(`DeepSeek: ${e.message}`);
    }
  } else {
    errors.push('DeepSeek: no API key configured');
  }

  // Fallback: OpenAI (reuses the same key resolution as receipt OCR / statement parsing)
  const openaiKey = await resolveOpenAiKey(env, DB);
  if (openaiKey) {
    try {
      const resp = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${openaiKey}` },
        body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: prompt }], max_tokens: 300, temperature: 0.1 }),
      });
      if (!resp.ok) throw new Error(`OpenAI API error ${resp.status}`);
      const aiData = await resp.json();
      const result = parseAiJsonContent(aiData.choices?.[0]?.message?.content);
      return { result, provider: 'openai' };
    } catch (e) {
      errors.push(`OpenAI: ${e.message}`);
    }
  } else {
    errors.push('OpenAI: no API key configured');
  }

  throw new Error(errors.join(' | '));
}

const EMAIL_INGEST_ATTENTION_OUTCOMES = ['error', 'skipped_wrong_account'];

async function getEmailIngestLog(DB) {
  const [logResult, ackRow] = await Promise.all([
    DB.prepare(
      `SELECT id, subject, outcome, error_detail, finance_entry_id, created_at
       FROM email_ingest_log ORDER BY created_at DESC LIMIT 20`
    ).all(),
    DB.prepare(`SELECT value FROM settings WHERE key='kpsc_email_ingest_ack_at'`).first(),
  ]);

  const rows = logResult.results || [];
  const ackAt = String(ackRow?.value || '');
  const counts = {};
  for (const r of rows) counts[r.outcome] = (counts[r.outcome] || 0) + 1;

  // A flagged row only counts toward needsAttention if it happened after the
  // user last acknowledged (dates are stored in the same sortable SQLite
  // datetime('now') format, so a plain string compare is correct).
  const needsAttention = rows.some(r =>
    EMAIL_INGEST_ATTENTION_OUTCOMES.includes(r.outcome) && (!ackAt || r.created_at > ackAt)
  );

  return ok({
    entries: rows.map(r => ({
      id: r.id,
      subject: r.subject,
      outcome: r.outcome,
      errorDetail: r.error_detail,
      financeEntryId: r.finance_entry_id,
      createdAt: r.created_at,
    })),
    counts,
    needsAttention,
    lastActivityAt: rows[0]?.created_at || null,
  });
}

async function ingestBankChargeEmail(DB, env, request, body, trusted = false) {
  if (!trusted) {
    const authErr = requireEmailIngestSecret(env, request);
    if (authErr) return authErr;
  }

  if (!body || typeof body !== 'object') return err('Invalid JSON body', 400);

  const subject = String(body?.subject || '').trim();
  const from = String(body?.from || '').trim();
  const messageId = String(body?.messageId || '').trim();
  const rawBody = String(body?.bodyText || '').trim();
  const bodyText = rawBody.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

  if (!bodyText) return err('bodyText is required', 400);

  const logId = newId('eil');
  await DB.prepare(
    `INSERT INTO email_ingest_log (id,message_id,subject,from_addr,body_text,outcome) VALUES (?,?,?,?,?,?)`
  ).bind(logId, messageId, subject, from, bodyText.slice(0, 2000), 'pending').run();

  if (messageId) {
    const existing = await DB.prepare(
      `SELECT id FROM email_ingest_log WHERE message_id=? AND outcome IN ('inserted','skipped_not_charge','skipped_duplicate','skipped_wrong_account') AND id != ?`
    ).bind(messageId, logId).first();
    if (existing) {
      await DB.prepare(`UPDATE email_ingest_log SET outcome='skipped_duplicate' WHERE id=?`).bind(logId).run();
      return ok({ skipped: true, reason: 'duplicate' });
    }
  }

  // Deterministic FirstBank template parse first; AI only as fallback for
  // non-template mail. Keeps the charge path working when AI keys are down.
  let aiResult, aiProvider;
  const parsed = parseFirstBankAlert(bodyText);
  if (parsed) {
    aiResult = parsed;
    aiProvider = 'deterministic';
  } else {
    try {
      const classified = await classifyBankChargeEmail(DB, env, subject, bodyText);
      aiResult = classified.result;
      aiProvider = classified.provider;
    } catch (e) {
      await DB.prepare(`UPDATE email_ingest_log SET outcome='error', error_detail=? WHERE id=?`).bind(String(e.message).slice(0, 500), logId).run();
      return err(`AI classification failed: ${e.message}`, 502);
    }
  }

  await DB.prepare(`UPDATE email_ingest_log SET ai_response=? WHERE id=?`)
    .bind(JSON.stringify({ ...aiResult, _provider: aiProvider }).slice(0, 2000), logId).run();

  // Only record charges from the committee's own bank account(s) — filters out
  // alerts from any other FirstBank account the user may also receive.
  let allowedAccounts = [];
  try {
    const row = await DB.prepare(`SELECT value FROM settings WHERE key='kpsc_bank_account_number'`).first();
    allowedAccounts = String(row?.value || '').split(',').map(s => s.trim()).filter(Boolean);
  } catch (_) {}

  const extractedAccount = String(aiResult.accountNumber || '').trim();
  if (allowedAccounts.length > 0) {
    const accountMatches = extractedAccount && allowedAccounts.some(a => a.toLowerCase() === extractedAccount.toLowerCase());
    if (!accountMatches) {
      await DB.prepare(`UPDATE email_ingest_log SET outcome='skipped_wrong_account', error_detail=? WHERE id=?`)
        .bind(`Account "${extractedAccount || 'unknown'}" is not in the configured KPSC account list`, logId).run();
      return ok({ skipped: true, reason: 'wrong_account' });
    }
  }

  // Keep every KPSC FirstBank alert (credit or debit) for the "Where the money is"
  // cards and alert matching. Never stores the account number. Template-parsed
  // alerts only: the AI fallback can't be trusted for direction/time.
  if (aiProvider === 'deterministic') {
    try {
      await ensureKpscPositionTables(DB);
      const bal = aiResult.availableBalance;
      await DB.prepare(
        `INSERT OR IGNORE INTO kpsc_bank_alerts (id,message_id,alert_at,direction,amount,narration,balance_after) VALUES (?,?,?,?,?,?,?)`
      ).bind(newId('kba'), messageId || `log:${logId}`, aiResult.alertAt, aiResult.direction, Math.abs(Number(aiResult.amount || 0)),
        String(aiResult.narration || '').slice(0, 200), bal == null || isNaN(Number(bal)) ? null : Number(bal)).run();
    } catch (e) { console.error('kpsc_bank_alerts insert failed', e?.message); }
  }

  if (!aiResult.isBankCharge) {
    await DB.prepare(`UPDATE email_ingest_log SET outcome='skipped_not_charge' WHERE id=?`).bind(logId).run();
    let automation = null;
    try { automation = await runKpscBankAutomation(DB, env); } catch (e) { console.error('[kpsc-auto] failed', e?.message || e); }
    return ok({ skipped: true, reason: 'not_a_charge', automation });
  }

  const date = String(aiResult.date || '').slice(0, 10);
  const amount = Math.abs(Number(aiResult.amount || 0));
  const reference = String(aiResult.reference || '').trim().slice(0, 200);
  const narration = String(aiResult.narration || '').trim().slice(0, 200);

  if (!date || !amount) {
    await DB.prepare(`UPDATE email_ingest_log SET outcome='error', error_detail='Missing date or amount from AI' WHERE id=?`).bind(logId).run();
    return err('AI extracted incomplete data (missing date or amount)', 502);
  }

  // Duplicate guard, two tiers (box-ops review):
  // 1) Manual entries (recorded_by != 'AI Email Ingest') often have EMPTY
  //    narration, so a same-day same-amount manual bank charge means a human
  //    already recorded it - skip regardless of the alert's narration.
  // 2) Ingested rows keep exact date+amount+narration matching, so genuinely
  //    distinct same-day same-amount charges (e.g. two FIP fees) both record
  //    as long as their narrations differ; identical-narration repeats are
  //    treated as re-deliveries and skipped.
  const dupManual = await DB.prepare(
    `SELECT id FROM kpsc_finance_entries WHERE entry_type='expense' AND category='bank_charges' AND date=? AND amount=? AND recorded_by != 'AI Email Ingest' AND (narration IS NULL OR narration='') AND (deleted_at IS NULL OR deleted_at='')`
  ).bind(date, amount).first();
  const dupIngest = await DB.prepare(
    `SELECT id FROM kpsc_finance_entries WHERE entry_type='expense' AND category='bank_charges' AND date=? AND amount=? AND narration=? AND recorded_by = 'AI Email Ingest' AND (deleted_at IS NULL OR deleted_at='')`
  ).bind(date, amount, narration).first();
  const dupFinance = dupManual || dupIngest;
  if (dupFinance) {
    await DB.prepare(`UPDATE email_ingest_log SET outcome='skipped_duplicate', finance_entry_id=? WHERE id=?`).bind(dupFinance.id, logId).run();
    return ok({ skipped: true, reason: 'duplicate_entry' });
  }

  const subCategory = amount > 5000 ? 'review_amount' : '';
  const entryId = newId('kfe');
  await DB.prepare(`
    INSERT INTO kpsc_finance_entries
    (id,date,entry_type,category,sub_category,amount,payment_method,reference,narration,partner_id,recorded_by,approved_by,approval_status,attachment_name,partner_payment_id,cash_box_expense,cash_holder)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).bind(
    entryId, date, 'expense', 'bank_charges', subCategory, amount, 'bank_transfer',
    reference, narration, '', 'AI Email Ingest', '', 'recorded', '', '', 0, ''
  ).run();

  await DB.prepare(`UPDATE email_ingest_log SET outcome='inserted', finance_entry_id=? WHERE id=?`).bind(entryId, logId).run();
  try { await runKpscBankAutomation(DB, env); } catch (e) { console.error('[kpsc-auto] failed', e?.message || e); }
  return ok({ ok: true, entryId, amount, date, narration });
}

// Records every alert's stated post-transaction balance (charge or not) so the
// Bank page's reconciliation check can compare against it later — a single
// history table shared by any future account, not just charges.
async function upsertBankBalanceSnapshot(DB, date, balance, narration, messageId) {
  const numBalance = Number(balance);
  if (!date || balance === null || balance === undefined || isNaN(numBalance)) return;
  await DB.prepare(
    `INSERT INTO bank_balance_snapshots (id,date,balance,narration,message_id) VALUES (?,?,?,?,?)`
  ).bind(newId('bbs'), date, numBalance, String(narration || '').slice(0, 200), messageId || '').run();
}

// Same AI classifier as the KPSC bank-charge automation, but targets the main
// church's Access Bank account and its `expenses` ledger (category='bank')
// instead of `kpsc_finance_entries`. Kept as a separate function/table from the
// KPSC pipeline so neither automation can affect the other.
async function ingestChurchBankChargeEmail(DB, env, request, body) {
  const authErr = requireEmailIngestSecret(env, request);
  if (authErr) return authErr;

  if (!body || typeof body !== 'object') return err('Invalid JSON body', 400);

  const subject = String(body?.subject || '').trim();
  const from = String(body?.from || '').trim();
  const messageId = String(body?.messageId || '').trim();
  const rawBody = String(body?.bodyText || '').trim();
  const bodyText = rawBody.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

  if (!bodyText) return err('bodyText is required', 400);

  const logId = newId('cbl');
  await DB.prepare(
    `INSERT INTO church_bank_ingest_log (id,message_id,subject,from_addr,body_text,outcome) VALUES (?,?,?,?,?,?)`
  ).bind(logId, messageId, subject, from, bodyText.slice(0, 2000), 'pending').run();

  if (messageId) {
    const existing = await DB.prepare(
      `SELECT id FROM church_bank_ingest_log WHERE message_id=? AND outcome IN ('inserted','skipped_not_charge','skipped_duplicate','skipped_wrong_account') AND id != ?`
    ).bind(messageId, logId).first();
    if (existing) {
      await DB.prepare(`UPDATE church_bank_ingest_log SET outcome='skipped_duplicate' WHERE id=?`).bind(logId).run();
      return ok({ skipped: true, reason: 'duplicate' });
    }
  }

  let aiResult, aiProvider;
  try {
    const classified = await classifyBankChargeEmail(DB, env, subject, bodyText);
    aiResult = classified.result;
    aiProvider = classified.provider;
  } catch (e) {
    await DB.prepare(`UPDATE church_bank_ingest_log SET outcome='error', error_detail=? WHERE id=?`).bind(String(e.message).slice(0, 500), logId).run();
    return err(`AI classification failed: ${e.message}`, 502);
  }

  await DB.prepare(`UPDATE church_bank_ingest_log SET ai_response=? WHERE id=?`)
    .bind(JSON.stringify({ ...aiResult, _provider: aiProvider }).slice(0, 2000), logId).run();

  // Only record charges from the church's own bank account(s) — filters out
  // alerts from any other account the accountant's inbox may also receive.
  let allowedAccounts = [];
  try {
    const row = await DB.prepare(`SELECT value FROM settings WHERE key='church_bank_account_number'`).first();
    allowedAccounts = String(row?.value || '').split(',').map(s => s.trim()).filter(Boolean);
  } catch (_) {}

  const extractedAccount = String(aiResult.accountNumber || '').trim();
  if (allowedAccounts.length > 0) {
    const accountMatches = extractedAccount && allowedAccounts.some(a => a.toLowerCase() === extractedAccount.toLowerCase());
    if (!accountMatches) {
      await DB.prepare(`UPDATE church_bank_ingest_log SET outcome='skipped_wrong_account', error_detail=? WHERE id=?`)
        .bind(`Account "${extractedAccount || 'unknown'}" is not in the configured church account list`, logId).run();
      return ok({ skipped: true, reason: 'wrong_account' });
    }
  }

  // Every matched-account alert — charge or not — carries the balance right
  // after that transaction. Record it regardless of what the transaction is,
  // so reconciliation has a dated data point from every alert, not just charges.
  const snapDate = String(aiResult.date || '').slice(0, 10);
  await upsertBankBalanceSnapshot(DB, snapDate, aiResult.availableBalance, aiResult.narration || subject, messageId);

  if (!aiResult.isBankCharge) {
    await DB.prepare(`UPDATE church_bank_ingest_log SET outcome='skipped_not_charge' WHERE id=?`).bind(logId).run();
    return ok({ skipped: true, reason: 'not_a_charge' });
  }

  const date = snapDate;
  const amount = Math.abs(Number(aiResult.amount || 0));
  const reference = String(aiResult.reference || '').trim().slice(0, 200);
  const narration = String(aiResult.narration || '').trim().slice(0, 200);

  if (!date || !amount) {
    await DB.prepare(`UPDATE church_bank_ingest_log SET outcome='error', error_detail='Missing date or amount from AI' WHERE id=?`).bind(logId).run();
    return err('AI extracted incomplete data (missing date or amount)', 502);
  }

  const dupExpense = await DB.prepare(
    `SELECT id FROM expenses WHERE category='bank' AND date=? AND amount=? AND description=?`
  ).bind(date, amount, narration).first();
  if (dupExpense) {
    await DB.prepare(`UPDATE church_bank_ingest_log SET outcome='skipped_duplicate', expense_id=? WHERE id=?`).bind(dupExpense.id, logId).run();
    return ok({ skipped: true, reason: 'duplicate_entry' });
  }

  const subCategory = CHURCH_BANK_CHARGE_SUBCATS.includes(aiResult.subCategory) ? aiResult.subCategory : 'Other bank charges';
  const notes = amount > 5000
    ? 'Auto-recorded via AI email ingest — large amount, please verify.'
    : 'Auto-recorded via AI email ingest.';

  const entryId = newId('EXP-');
  await createExpense(DB, {
    id: entryId, date, category: 'bank', subCategory, description: narration,
    amount, paymentMethod: 'bank_transfer', notes, recordedBy: 'AI Email Ingest',
    status: 'approved', bankAmount: amount, cashAmount: 0, pettyAmount: 0,
    receiptNo: reference,
  });

  await DB.prepare(`UPDATE church_bank_ingest_log SET outcome='inserted', expense_id=? WHERE id=?`).bind(entryId, logId).run();
  return ok({ ok: true, entryId, amount, date, narration });
}

async function getChurchBankIngestLog(DB) {
  const [logResult, ackRow] = await Promise.all([
    DB.prepare(
      `SELECT id, subject, outcome, error_detail, expense_id, created_at
       FROM church_bank_ingest_log ORDER BY created_at DESC LIMIT 20`
    ).all(),
    DB.prepare(`SELECT value FROM settings WHERE key='church_email_ingest_ack_at'`).first(),
  ]);

  const rows = logResult.results || [];
  const ackAt = String(ackRow?.value || '');
  const counts = {};
  for (const r of rows) counts[r.outcome] = (counts[r.outcome] || 0) + 1;

  const needsAttention = rows.some(r =>
    EMAIL_INGEST_ATTENTION_OUTCOMES.includes(r.outcome) && (!ackAt || r.created_at > ackAt)
  );

  return ok({
    entries: rows.map(r => ({
      id: r.id,
      subject: r.subject,
      outcome: r.outcome,
      errorDetail: r.error_detail,
      expenseId: r.expense_id,
      createdAt: r.created_at,
    })),
    counts,
    needsAttention,
    lastActivityAt: rows[0]?.created_at || null,
  });
}

// Latest known statement balance (from the most recent alert email of any kind),
// used to auto-run the Bank page's reconciliation check with zero manual entry.
async function getLatestBankBalanceSnapshot(DB) {
  const row = await DB.prepare(
    `SELECT id, date, balance FROM bank_balance_snapshots ORDER BY date DESC, created_at DESC LIMIT 1`
  ).first();
  if (!row) return ok({ date: null, balance: null });
  return ok({ id: row.id, date: row.date, balance: row.balance });
}

async function runFollowups(DB, env, request) {
  const authErr = requireCronSecret(env, request);
  if (authErr) return authErr;

  const todayStr = new Date().toISOString().slice(0, 10);

  // Load all processed meetings (excluding soft-deleted)
  const { results: meetingRows } = await DB.prepare(
    `SELECT id, title, meeting_date, status, action_items_json FROM ai_secretary_meetings WHERE status='processed' AND (deleted_at IS NULL OR deleted_at = '')`
  ).all();

  // Load existing followup keys to avoid double-nudging
  const { results: existingRows } = await DB.prepare(
    `SELECT meeting_id, action_id FROM kpsc_followups`
  ).all();
  const existingFollowupKeys = new Set((existingRows || []).map(r => `${r.meeting_id}:${r.action_id}`));

  // Build meeting objects expected by classifyOverdueActionItems
  const meetings = (meetingRows || []).map(r => ({
    id: r.id,
    title: r.title,
    meeting_date: r.meeting_date,
    status: r.status,
    action_items: safeJsonParse(r.action_items_json, []),
  }));

  const overdue = classifyOverdueActionItems(meetings, todayStr, existingFollowupKeys);

  // Get DeepSeek key from settings
  let deepseekKey = '';
  try {
    const row = await DB.prepare(`SELECT value FROM settings WHERE key='ai_deepseek_key'`).first();
    deepseekKey = row ? String(row.value || '').trim() : '';
  } catch { /* ignore */ }

  let generated = 0;
  let skipped = 0;

  for (const item of overdue) {
    // Double-check no race condition
    const existing = await DB.prepare(
      `SELECT id FROM kpsc_followups WHERE meeting_id=? AND action_id=?`
    ).bind(item.meetingId, item.actionId).first();
    if (existing) { skipped++; continue; }

    let draftMessage = '';
    const firstName = (item.assignee || 'Team').split(/[\s,]+/)[0];
    const fallbackMsg = `Hi ${firstName}, just a gentle reminder that the task "${item.task}" from the KPSC meeting on ${item.meetingDate} was due on ${item.dueDate} and is now overdue. We understand you're busy — where are we on this?`;

    if (deepseekKey) {
      try {
        const prompt = `Generate a one-paragraph WhatsApp message to ${firstName}: a gentle reminder that the task "${item.task}" from the KPSC meeting on ${item.meetingDate} was due on ${item.dueDate} and is now overdue. Be respectful and assume they're busy, not negligent. End with a clear ask: "Where are we?". Do not use a formal greeting like "Dear". Use their first name: ${firstName}.`;
        const resp = await fetch('https://api.deepseek.com/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
          body: JSON.stringify({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: prompt }], max_tokens: 200, temperature: 0.5 }),
        });
        if (resp.ok) {
          const data = await resp.json();
          draftMessage = (data.choices?.[0]?.message?.content || '').trim();
        }
      } catch { /* fall back to template */ }
    }

    if (!draftMessage) draftMessage = fallbackMsg;

    const followupId = newId('FU-');
    await DB.prepare(
      `INSERT OR IGNORE INTO kpsc_followups (id, meeting_id, action_id, assignee, task, due_date, draft_message, status, generated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', datetime('now'))`
    ).bind(followupId, item.meetingId, item.actionId, item.assignee, item.task, item.dueDate, draftMessage).run();
    generated++;
  }

  return ok({ ok: true, generated, skipped });
}

async function getFollowups(DB, url) {
  const status = url.searchParams.get('status') || 'pending';
  const { results } = await DB.prepare(
    `SELECT f.*, m.title AS meeting_title, m.meeting_date
     FROM kpsc_followups f
     LEFT JOIN ai_secretary_meetings m ON m.id = f.meeting_id
     WHERE f.status = ?
     ORDER BY f.generated_at DESC`
  ).bind(status).all();
  return ok(results || []);
}

async function patchFollowup(DB, id, body, account) {
  const row = await DB.prepare(`SELECT id FROM kpsc_followups WHERE id=?`).bind(id).first();
  if (!row) return err('Follow-up not found', 404);

  const newStatus = String(body?.status || '').trim();
  const editedMessage = body?.editedMessage !== undefined ? String(body.editedMessage).trim() : undefined;

  const validStatuses = ['approved', 'skipped', 'pending'];
  if (newStatus && !validStatuses.includes(newStatus)) {
    return err(`Invalid status '${newStatus}'. Must be one of: ${validStatuses.join(', ')}`, 400);
  }

  const now = new Date().toISOString();
  if (newStatus === 'approved') {
    await DB.prepare(
      `UPDATE kpsc_followups SET status='approved', approved_at=?, approved_by=?${editedMessage !== undefined ? ', draft_message=?' : ''} WHERE id=?`
    ).bind(...[now, account.name, ...(editedMessage !== undefined ? [editedMessage] : []), id]).run();
  } else if (newStatus === 'skipped') {
    await DB.prepare(`UPDATE kpsc_followups SET status='skipped' WHERE id=?`).bind(id).run();
  } else if (editedMessage !== undefined) {
    await DB.prepare(`UPDATE kpsc_followups SET draft_message=? WHERE id=?`).bind(editedMessage, id).run();
  }

  const updated = await DB.prepare(`SELECT * FROM kpsc_followups WHERE id=?`).bind(id).first();
  return ok(updated);
}

// ── B6: PRE-MEETING BRIEFS ────────────────────────────────────────────

async function runPrebriefs(DB, env, request) {
  const authErr = requireCronSecret(env, request);
  if (authErr) return authErr;

  // Find meetings scheduled within the next 24 hours that don't have a brief yet (excluding soft-deleted)
  const { results: upcoming } = await DB.prepare(
    `SELECT id, title, scheduled_for FROM ai_secretary_meetings
     WHERE scheduled_for IS NOT NULL
       AND pre_brief_markdown IS NULL
       AND (deleted_at IS NULL OR deleted_at = '')
       AND datetime(replace(scheduled_for, 'T', ' ')) BETWEEN datetime('now') AND datetime('now', '+24 hours')`
  ).all();

  if (!upcoming || upcoming.length === 0) return ok({ ok: true, generated: 0 });

  // Get DeepSeek key
  let deepseekKey = '';
  try {
    const row = await DB.prepare(`SELECT value FROM settings WHERE key='ai_deepseek_key'`).first();
    deepseekKey = row ? String(row.value || '').trim() : '';
  } catch { /* ignore */ }

  // Load the most recent processed meeting for context
  const prevRow = await DB.prepare(
    `SELECT title, meeting_date, minutes_markdown, action_items_json FROM ai_secretary_meetings
     WHERE status='processed' ORDER BY meeting_date DESC, processed_at DESC LIMIT 1`
  ).first();

  let generated = 0;
  for (const meeting of upcoming) {
    let brief = '';
    if (deepseekKey && prevRow) {
      try {
        const openItems = safeJsonParse(prevRow.action_items_json, [])
          .filter(a => a.status !== 'done' && a.status !== 'cancelled')
          .map(a => `- ${a.task} (${a.assignee || 'Unassigned'}, due: ${a.dueDate || 'unset'})`)
          .join('\n') || '(none)';
        const prompt = `Generate a pre-meeting brief in markdown for a KPSC committee meeting titled "${meeting.title}" scheduled for ${meeting.scheduled_for}. Use the following context from the last processed meeting (${prevRow.title}, ${prevRow.meeting_date}):

Minutes excerpt:
${(prevRow.minutes_markdown || '').slice(0, 2000)}

Open action items:
${openItems}

Include exactly four sections in your response:
## Open Action Items
## Decisions from the Last Meeting
## Overdue Items
## Suggested Agenda

Keep the total brief under 400 words. Cite specifics (names, dates, amounts) — do not be vague. Return only markdown.`;
        const resp = await fetch('https://api.deepseek.com/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
          body: JSON.stringify({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: prompt }], max_tokens: 800, temperature: 0.3 }),
        });
        if (resp.ok) {
          const data = await resp.json();
          brief = (data.choices?.[0]?.message?.content || '').trim();
        }
      } catch { /* fall back */ }
    }

    if (!brief) {
      brief = `# Pre-Meeting Brief: ${meeting.title}\n\nScheduled: ${meeting.scheduled_for}\n\n` +
        (prevRow ? `## Decisions from the Last Meeting\nSee previous meeting (${prevRow.title}, ${prevRow.meeting_date}) for context.\n\n## Open Action Items\nReview the action items from the previous meeting.\n\n## Overdue Items\nCheck action items with passed due dates.\n\n## Suggested Agenda\nTo be confirmed by the secretary.` : '## No previous meeting context available.');
    }

    const now = new Date().toISOString();
    await DB.prepare(
      `UPDATE ai_secretary_meetings SET pre_brief_markdown=?, pre_brief_generated_at=? WHERE id=?`
    ).bind(brief, now, meeting.id).run();
    generated++;
  }

  return ok({ ok: true, generated });
}

// ── INTERNAL CRON: THE JOB TABLE, run-all, AND THE OVERDUE SWEEP ──────────
/**
 * Every scheduled job, as [name, endpoint, runner], ordered money-first so that
 * if the platform cuts a request short the sends that matter already happened.
 * Declared as a function because the runners are function declarations further
 * down the file.
 */
function cronJobRunners() {
  return [
    ['monthly-sms',     'run-monthly-sms',              runMonthlySms],
    ['reminder-sms',    'run-reminder-sms',             runReminderSms],
    ['anniversary-sms', 'run-anniversary-sms',          runAnniversarySms],
    ['premeeting-sms',  'run-premeeting-sms',           runPremeetingSms],
    ['actionitem-sms',  'run-actionitem-sms',           runActionItemDeadlineSms],
    ['scheduled-sms',   'run-scheduled-sms',            runScheduledSms],
    ['newmonth-draft',  'run-newmonth-draft-fallback',  runNewMonthDraftFallback],
    ['cutoff-signal',   'run-cutoff-date-signal',       runCutoffDateSignal],
    ['followups',       'run-followups',                runFollowups],
    ['prebriefs',       'run-prebriefs',                runPrebriefs],
    // Never moves money by itself (only classifies a balance movement and records the
    // result; charge auto-filing only happens on the statement-upload route, not here) —
    // safe to run last.
    ['bank-recon',      'run-bank-recon',                runBankReconciliationSweep],
  ];
}

/** Run one job and summarise its Response without consuming it. */
async function invokeCronJob(run, DB, env, request) {
  try {
    const res = await run(DB, env, request);
    let body = null;
    try { body = await res.clone().json(); } catch { /* non-JSON body */ }
    return { ok: res.status === 200, summary: { status: res.status, ...(body || {}) } };
  } catch (e) {
    return { ok: false, summary: { status: 500, error: String(e?.message || e) } };
  }
}

/**
 * POST /api/internal/run-all — one URL that drives every scheduled job.
 *
 * Each job already decides for itself whether it is due and no-ops otherwise,
 * so calling them all on every tick is cheap. This exists because needing nine
 * separate URLs configured correctly is itself a failure mode: a scheduler
 * pointed at only some of them runs only some of the jobs, and nothing says so.
 * That is exactly what happened here — the Happy New Month SMS went out every
 * month while the payment reminder had not run since July, because whatever was
 * calling the app reached run-monthly-sms and never run-reminder-sms.
 *
 * One failing job must never stop the others, so each is caught individually
 * and reported in `results`. The response is 200 with `ok:false` when any job
 * failed, so a caller that only checks the status code still gets its work done
 * while one that reads the body can alert.
 */
async function runAllCronJobs(DB, env, request) {
  const authErr = requireCronSecret(env, request);
  if (authErr) return authErr;

  const results = {};
  let failed = 0;
  for (const [name, , run] of cronJobRunners()) {
    const r = await invokeCronJob(run, DB, env, request);
    results[name] = r.summary;
    if (!r.ok) failed++;
  }
  await putSettingValue(DB, 'kpsc_cron_last_sweep', new Date().toISOString());
  await recordCronHeartbeat(DB, 'all', failed ? `${failed} job(s) failed` : 'all jobs ok');
  return ok({ ok: failed === 0, failed, results });
}

// How long a single-endpoint call waits before it takes responsibility for the
// jobs nobody else is driving. Long enough that a healthy scheduler hitting all
// nine endpoints every 30 min sweeps at most once an hour.
const CRON_SWEEP_INTERVAL_MINUTES = 60;

/**
 * Run one named job, then sweep up any other job that is overdue.
 *
 * The sweep is a safety net for the failure this app actually suffered: the
 * scheduler lives outside this repository (Pages Functions cannot run crons, so
 * it is a separate Worker configured in the Cloudflare dashboard), and it was
 * pointed at run-monthly-sms alone. The Happy New Month SMS therefore kept
 * sending while payment reminders silently stopped for two months. Rather than
 * depend on every caller knowing all nine URLs, any authenticated cron call now
 * also drives whatever else has fallen behind.
 *
 * Sweeping is safe because every job re-checks for itself whether it is due,
 * refuses to send twice for the same period, and honours the send window — so
 * the worst case is a handful of cheap no-op reads. It is rate-limited to once
 * an hour so that a scheduler hitting all nine endpoints does not re-evaluate
 * every job nine times per tick.
 *
 * It sweeps even when the primary job sent messages. Two blasts in one request
 * is possible in principle (a reminder catch-up landing in the first days of a
 * month, alongside the Happy New Month send) and costs subrequests, but the
 * alternative — skipping the sweep whenever the primary sent — would reinstate
 * the exact bug this guards against for a scheduler that only fires monthly.
 */
async function runSingleCronJob(DB, env, request, endpoint) {
  const authErr = requireCronSecret(env, request);
  if (authErr) return authErr;

  const jobs = cronJobRunners();
  const primary = jobs.find(([, ep]) => ep === endpoint);
  if (!primary) return err('Unknown cron job', 404);

  const res = await primary[2](DB, env, request);

  // Only a successful primary run earns a sweep; if this job is erroring, the
  // useful signal is that error, not nine more of them.
  if (res.status !== 200) return res;

  const last = await getSettingValue(DB, 'kpsc_cron_last_sweep');
  const lastMs = last ? Date.parse(last) : NaN;
  const dueForSweep = isNaN(lastMs) || (Date.now() - lastMs) >= CRON_SWEEP_INTERVAL_MINUTES * 60 * 1000;
  if (!dueForSweep) return res;

  await putSettingValue(DB, 'kpsc_cron_last_sweep', new Date().toISOString());
  const swept = {};
  for (const [name, ep, run] of jobs) {
    if (ep === endpoint) continue;
    swept[name] = (await invokeCronJob(run, DB, env, request)).summary;
  }

  let body = null;
  try { body = await res.clone().json(); } catch { /* non-JSON body */ }
  return ok({ ...(body || {}), swept });
}

// ── TERMII CRON: HAPPY NEW MONTH SMS (once per month, from the 1st) ───────
async function runMonthlySms(DB, env, request) {
  const authErr = requireCronSecret(env, request);
  if (authErr) return authErr;

  const now = new Date();
  const dayOfMonth = now.getUTCDate();
  const year = now.getUTCFullYear();
  const nmMonth = now.getUTCMonth() + 1;

  // Due-based rather than "is today the 1st?": the scheduler drops most ticks,
  // so a day-1-only test loses the whole month whenever no tick lands. The
  // period marker below makes every later tick in the month a cheap no-op.
  const lastPeriod = await getSettingValue(DB, 'kpsc_newmonth_last_sent_period');
  const due = newMonthDueInfo({ year, month: nmMonth, dayOfMonth, lastPeriod });
  await recordCronHeartbeat(DB, 'newmonth', due.due ? 'due' : (due.reason || 'not due'));
  if (!due.due) return ok({ ok: true, skipped: true, reason: due.reason });

  const t = await getTermiiSettings(DB);
  if (!t.apiKey || !t.newMonthSms) return ok({ ok: true, skipped: true, reason: 'New-month SMS disabled or no Termii key' });

  // Feature 3: send window check
  if (!isWithinSendWindow(t)) {
    return ok({ ok: true, skipped: true, reason: `Outside send window (${t.sendWindowStart}–${t.sendWindowEnd} WAT)` });
  }

  const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const monthName = MONTH_NAMES[nmMonth - 1];

  const { results: partners } = await DB.prepare(
    `SELECT id, full_name, phone FROM kpsc_partners WHERE COALESCE(deleted_at,'')='' AND status='active' AND phone != '' AND COALESCE(opted_out,0)=0 AND COALESCE(dnd_flagged,0)=0`
  ).all();

  // Second line of defence behind the period marker: never message a partner
  // who already has this month's Happy New Month row (covers a partly-completed
  // earlier run and any tick that raced the marker write).
  const { results: alreadyRows } = await DB.prepare(
    `SELECT DISTINCT partner_id FROM kpsc_reminders WHERE reminder_type='new_month' AND year=? AND month=? AND status='sent'`
  ).bind(year, nmMonth).all().catch(() => ({ results: [] }));
  const alreadySent = new Set((alreadyRows || []).map(r => r.partner_id));

  const newmonthText = await resolveNewMonthText(DB, env, t, year, nmMonth);

  let sent = 0;
  let failed = 0;
  let skipped = 0;
  for (const p of (partners || [])) {
    if (alreadySent.has(p.id)) { skipped++; continue; }
    const msg = newmonthText
      .replace(/\{\{name\}\}/g, p.full_name)
      .replace(/\{\{month\}\}/g, `${monthName} ${year}`);
    const nmsid = t.partnerSenderId || t.senderId;
    const result = await sendTermiiSms(t.apiKey, nmsid, p.phone, msg, t.channel);
    if (result.ok) {
      sent++;
      await DB.prepare(
        `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(newId('krm'), p.id, 'sms', msg, 'sent', 'pending', result.messageId || '', 'new_month', year, nmMonth, 'cron', now.toISOString()).run().catch(() => {});
    } else {
      failed++;
      await DB.prepare(
        `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone,error_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(newId('krm'), p.id, 'sms', msg, 'failed', '', '', 'new_month', year, nmMonth, 'cron', now.toISOString(), p.phone || '', String(result.error || 'Termii send failed')).run().catch(() => {});
    }
  }

  // Mark the month done so later ticks no-op, and retire the consumed draft.
  // A run where every single send failed (Termii down, wallet empty) is NOT a
  // completed month: leaving the marker unset lets a later tick inside the
  // grace window retry, while the `alreadySent` guard above keeps anyone who
  // did get the message from getting it twice.
  const wholeBatchFailed = failed > 0 && sent === 0;
  if (!wholeBatchFailed) {
    await putSettingValue(DB, 'kpsc_newmonth_last_sent_period', due.key);
    await clearNewMonthDraft(DB);
  }
  await logCronRun(DB, 'newmonth-sms', {
    isSendDay: true, windowOk: true, trigger: 'cron',
    sent, failed, skipped, total: (partners || []).length, reason: due.reason,
  });

  // Draft next month's message right after this month's send. Guarded on the
  // target month rather than the calendar date, so a catch-up run still drafts.
  await autoGenerateNewMonthDraft(DB, env, { skipIfExists: true });
  return ok({ ok: true, sent, failed, skipped, total: (partners || []).length, catchUp: due.catchUp, retryPending: wholeBatchFailed });
}

/**
 * Pick the Happy New Month text for (year, month).
 *
 * The auto-draft names its month in prose and carries no {{month}} placeholder,
 * so a draft written for a different month must never be sent — that is exactly
 * how an "as we step into August" message went out on 1 September, after the
 * scheduler outage meant the August draft was never consumed. Order of
 * preference: a draft stamped for THIS month, a freshly generated one, then the
 * saved template (whose {{month}} the caller substitutes).
 */
async function resolveNewMonthText(DB, env, t, year, month) {
  const draft = await readNewMonthDraft(DB);
  // An unstamped draft is one a person typed by hand (or one saved before the
  // stamp existed). Only a stamp that actively DISAGREES marks a draft stale —
  // never discard someone's own words just because they carry no stamp.
  if (draft.text && draftMatchesMonth(draft, year, month)) return draft.text;
  if (draft.text) await clearNewMonthDraft(DB); // stale — stamped for another month
  await autoGenerateNewMonthDraft(DB, env, { targetYear: year, targetMonth: month });
  const fresh = await readNewMonthDraft(DB);
  if (fresh.text && draftMatchesMonth(fresh, year, month)) return fresh.text;
  return t.newmonthText;
}

/** A draft is usable for (year, month) when it is stamped for it, or unstamped. */
function draftMatchesMonth(draft, year, month) {
  if (!draft.month && !draft.year) return true;   // hand-written, no stamp
  return draft.year === year && draft.month === month;
}

/** Read the pending auto-draft together with the month it was written for. */
async function readNewMonthDraft(DB) {
  const keys = ['kpsc_newmonth_sms_pending_draft', 'kpsc_newmonth_sms_draft_month', 'kpsc_newmonth_sms_draft_year'];
  const { results } = await DB.prepare(
    `SELECT key, value FROM settings WHERE key IN (?,?,?)`
  ).bind(...keys).all().catch(() => ({ results: [] }));
  const m = {};
  for (const r of (results || [])) m[r.key] = r.value;
  return {
    text:  String(m.kpsc_newmonth_sms_pending_draft || '').trim(),
    month: parseInt(m.kpsc_newmonth_sms_draft_month || '0', 10) || 0,
    year:  parseInt(m.kpsc_newmonth_sms_draft_year  || '0', 10) || 0,
  };
}

/** Drop the pending draft and its month stamp together, so neither can go stale. */
async function clearNewMonthDraft(DB) {
  await putSettingValue(DB, 'kpsc_newmonth_sms_pending_draft', '');
  await putSettingValue(DB, 'kpsc_newmonth_sms_draft_month', '');
  await putSettingValue(DB, 'kpsc_newmonth_sms_draft_year', '');
}

// ── TERMII CRON: PAYMENT REMINDER SMS ─────────────────────────────────────
/**
 * Sends payment reminder SMS to active partners who have not paid for the current month.
 * Features:
 *   - Feature 3:  Send-window check (WAT 08:00–18:00 by default)
 *   - Feature 6:  Tone-based re-engagement for chronic/dormant partners
 *   - Feature 17: Frequency cap and cooloff period per partner
 * Frequency is controlled by kpsc_termii_reminder_day (day to trigger) and
 * kpsc_termii_reminder_freq:
 *   monthly  — runs once on the configured day each month
 *   biweekly — runs on day N and day N+14 (clamped to month end)
 *   weekly   — runs every 7 days from day N onwards
 */
async function runReminderSms(DB, env, request) {
  const authErr = requireCronSecret(env, request);
  if (authErr) return authErr;
  const result = await executeReminderRun(DB, { trigger: 'cron' });
  return ok(result);
}

/**
 * Record a lightweight "the scheduler is alive" heartbeat in settings on every
 * invocation, plus a detailed kpsc_cron_runs row whenever something meaningful
 * happened (a real send attempt, a manual run, or an outright skip with a
 * reason). Non-send-day cron ticks only update the heartbeat so the run log
 * stays readable.
 */
async function recordCronHeartbeat(DB, job, reason) {
  try {
    await DB.prepare(`INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .bind(`kpsc_cron_heartbeat_${job}`, JSON.stringify({ at: new Date().toISOString(), reason: reason || '' })).run();
  } catch { /* heartbeat is best-effort */ }
}

async function logCronRun(DB, job, f) {
  try {
    await DB.prepare(
      `INSERT INTO kpsc_cron_runs (id,job,ran_at,is_send_day,window_ok,sent,failed,skipped,total,trigger,reason) VALUES (?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(
      newId('cron'), job, new Date().toISOString(),
      f.isSendDay ? 1 : 0, f.windowOk ? 1 : 0,
      f.sent || 0, f.failed || 0, f.skipped || 0, f.total || 0,
      f.trigger || 'cron', f.reason || ''
    ).run();
  } catch { /* run log is best-effort */ }
}

/**
 * Core payment-reminder engine, shared by the cron endpoint and the manual
 * "Run reminders now" button.
 *
 * opts:
 *   trigger       'cron' | 'manual'
 *   sentBy        display name recorded against sent rows (default 'cron')
 *   force         bypass the "is today a send day?" check (manual sends)
 *   ignoreWindow  bypass the 08:00–18:00 WAT send-window check (manual sends)
 *   ignoreFreqCap bypass per-partner cooloff/frequency cap (rarely wanted)
 *
 * Returns a plain summary object (the HTTP wrappers add `ok`).
 */
async function executeReminderRun(DB, opts = {}) {
  const trigger      = opts.trigger || 'cron';
  const sentBy       = opts.sentBy || (trigger === 'manual' ? 'manual' : 'cron');
  const force        = !!opts.force;
  const ignoreWindow = !!opts.ignoreWindow;
  const ignoreFreqCap = !!opts.ignoreFreqCap;

  const t = await getTermiiSettings(DB);

  const now = new Date();
  const dayOfMonth = now.getUTCDate();
  const nowMonth = now.getUTCMonth() + 1;
  const nowYear = now.getUTCFullYear();
  // Due-based rather than "is today the send day?": GitHub drops most of the
  // scheduler's `*/30` ticks, so on some days nothing polls the app inside the
  // send window at all and the month's reminder used to be lost outright. The
  // job now stays due until it has actually run, so a later tick within the
  // grace period recovers it, while `kpsc_reminder_last_send_key` keeps every
  // repeat tick a no-op.
  const lastSendKey = await getSettingValue(DB, 'kpsc_reminder_last_send_key');
  const dayInfo = reminderDueInfo({
    year: nowYear, month: nowMonth, dayOfMonth, lastSendKey,
    mode: t.reminderMode || 'day_of_month', freq: t.reminderFreq, reminderDay: t.reminderDay,
  });

  await recordCronHeartbeat(DB, 'reminder', dayInfo.due ? 'send due' : (dayInfo.reason || 'not a send day'));

  // A catch-up can land in the month AFTER the send day it is satisfying (a
  // 29 Aug send day recovered on 2 Sep). The reminder must then be about
  // August's outstanding pledge, not September's — which on the 2nd is barely
  // due and would turn a targeted nudge into a blast at the whole register.
  const month = dayInfo.due ? dayInfo.targetMonth : nowMonth;
  const year  = dayInfo.due ? dayInfo.targetYear  : nowYear;

  if (!t.apiKey) {
    const reason = 'No Termii API key configured';
    await logCronRun(DB, 'reminder-sms', { isSendDay: dayInfo.isSendDay, windowOk: true, trigger, reason });
    return { ok: true, skipped: true, reason, sent: 0, failed: 0, skippedCount: 0, total: 0 };
  }

  // Send-window check (Feature 3) — bypassed for explicit manual sends.
  const windowOk = isWithinSendWindow(t);
  if (!windowOk && !ignoreWindow) {
    const reason = `Outside send window (${t.sendWindowStart}–${t.sendWindowEnd} WAT)`;
    // Only worth a run-log entry on a tick that would otherwise have sent.
    if (dayInfo.due) await logCronRun(DB, 'reminder-sms', { isSendDay: dayInfo.isSendDay, windowOk: false, trigger, reason });
    return { ok: true, skipped: true, reason, sent: 0, failed: 0, skippedCount: 0, total: 0 };
  }

  if (!dayInfo.due && !force) {
    // A send day that slipped past its grace period is worth one run-log line —
    // silently dropping a month is what hid the last outage for eight weeks.
    // Consuming the key at the same time keeps it to exactly one line, and
    // stops the rest of the month re-deciding a question already settled.
    if (dayInfo.missed && dayInfo.key) {
      await putSettingValue(DB, 'kpsc_reminder_last_send_key', dayInfo.key);
      await logCronRun(DB, 'reminder-sms', { isSendDay: false, windowOk: true, trigger, reason: dayInfo.reason });
    }
    return { ok: true, skipped: true, reason: dayInfo.reason, sent: 0, failed: 0, skippedCount: 0, total: 0, isSendDay: dayInfo.isSendDay };
  }

  const template = t.reminderText;
  const monthName = MONTH_NAMES_FULL[month - 1];

  // Look back up to 12 months to find all unpaid months per partner
  let lookbackYear = year; let lookbackMonth = month - 11;
  if (lookbackMonth < 1) { lookbackMonth += 12; lookbackYear--; }

  // Find active partners who haven't FULLY paid this month, not opted-out or DND.
  // A part payment leaves the month outstanding, so those partners stay on the
  // list — the message names the balance rather than the whole pledge.
  const { results: unpaid } = await DB.prepare(`
    SELECT kp.id, kp.full_name, kp.phone, kp.reminder_preference, kp.start_date, COALESCE(kp.monthly_pledge,0) AS monthly_pledge
    FROM kpsc_partners kp
    WHERE COALESCE(kp.deleted_at,'')='' AND kp.status='active' AND kp.phone != ''
      AND COALESCE(kp.reminder_preference,'sms') != 'none'
      AND COALESCE(kp.opted_out,0)=0
      AND COALESCE(kp.dnd_flagged,0)=0
      AND kp.id NOT IN (
        SELECT fp.partner_id FROM (${FULLY_PAID_MONTHS_SQL}) fp
        WHERE fp.year=? AND fp.month=?
      )
  `).bind(year, month).all();

  let sent = 0;
  let failed = 0;
  let skippedCount = 0;
  for (const p of (unpaid || [])) {
    // Feature 17: frequency cap / cooloff. A cooloff skip is the normal dedup
    // path (the cron fires every 30 min on a send day) — count it but do NOT
    // persist a per-recipient row, or the log would fill with noise.
    if (!ignoreFreqCap) {
      const eligible = await isWithinFreqCap(DB, p.id, t.freqCap, t.cooloffDays);
      if (!eligible) { skippedCount++; continue; }
    }

    // Build list of all unpaid months (last 12) for this partner, excluding any
    // month before they joined the portal (month-granular — see computeUnpaidMonths).
    // Only fully-settled months count as paid, so a part-paid month is still listed.
    const { results: paidRows } = await DB.prepare(`
      SELECT year, month FROM (${FULLY_PAID_MONTHS_SQL}) fp
      WHERE fp.partner_id=? AND ((fp.year > ?) OR (fp.year = ? AND fp.month >= ?))
    `).bind(p.id, lookbackYear, lookbackYear, lookbackMonth).all();
    const paidSet = new Set((paidRows || []).map(r => `${r.year}-${r.month}`));
    const unpaidMonthsList = computeUnpaidMonths(paidSet, { year, month, startDate: p.start_date || null });

    // {{balance}} — what is still owed on the CURRENT month. Empty when nothing
    // has been paid yet, so templates read naturally for both cases.
    const collectedRow = await DB.prepare(`
      SELECT COALESCE(SUM(amount),0) AS collected,
             COALESCE(MAX(expected_amount),0) AS expected
      FROM kpsc_partner_payments
      WHERE partner_id=? AND year=? AND month=? AND payment_type='monthly_pledge'
        AND paid=1 AND COALESCE(deleted_at,'')=''
    `).bind(p.id, year, month).first().catch(() => null);
    const collectedThisMonth = Number(collectedRow?.collected || 0);
    const expectedThisMonth = Number(collectedRow?.expected || 0) > 0
      ? Number(collectedRow.expected)
      : Number(p.monthly_pledge || 0);
    const balanceInfo = monthPaymentStatus({ collected: collectedThisMonth, expected: expectedThisMonth });
    const balanceStr = collectedThisMonth > 0 && balanceInfo.balance > 0
      ? `N${Math.round(balanceInfo.balance).toLocaleString('en-NG')}`
      : '';

    // Plain comma-separated list of outstanding month names (e.g. "May" or
    // "May, June"). Always populated so templates can use it mid-sentence.
    // Falls back to the current month name if nothing is computed.
    const unpaidMonthsStr = unpaidMonthsList.length
      ? unpaidMonthsList.join(', ')
      : monthName;

    // Rotating reminder template: pick A/B/C based on how many reminders this
    // partner has actually received (failed/skipped rows must not rotate it).
    const remCount = await DB.prepare(
      `SELECT COUNT(*) AS cnt FROM kpsc_reminders WHERE partner_id=? AND reminder_type='reminder' AND status='sent'`
    ).bind(p.id).first().catch(() => ({ cnt: 0 }));
    const ridx = (Number(remCount?.cnt || 0)) % 3;
    const rTemplates = [t.reminderTextA, t.reminderTextB, t.reminderTextC];
    const rTemplate = rTemplates[ridx] || template;

    let msg = rTemplate
      .replace(/\{\{name\}\}/g, p.full_name)
      .replace(/\{\{month\}\}/g, monthName)
      .replace(/\{\{unpaidMonths\}\}/g, unpaidMonthsStr)
      .replace(/\{\{balance\}\}/g, balanceStr)
      // Templates written before part payments existed have no {{balance}} slot.
      // Rather than let a part payment read as though nothing was given, say so.
      + ((balanceStr && !/\{\{balance\}\}/.test(rTemplate))
        ? ` We have received part of your ${monthName} pledge — balance outstanding: ${balanceStr}.`
        : '');

    // Feature 6: tone-based lapsed re-engagement messaging
    if (t.lapsedSms) {
      try {
        // Load last 12 months payments
        let startYear = year; let startMonth = month - 11;
        if (startMonth < 1) { startMonth += 12; startYear--; }
        // One row per FULLY-settled month — see the note in getPartnerReminderPreview.
        const { results: payRows } = await DB.prepare(`
          SELECT year, month, collected AS amount
          FROM (${FULLY_PAID_MONTHS_SQL}) fp
          WHERE fp.partner_id=? AND ((fp.year > ?) OR (fp.year = ? AND fp.month >= ?))
          ORDER BY year, month
        `).bind(p.id, startYear, startYear, startMonth).all();
        const tone = classifyPartnerTone(p, payRows || [], year, month);
        if (tone === 'chronic') {
          msg = `Dear ${p.full_name}, we notice you haven't been able to fulfill your partnership pledge for a few months. We understand life can be challenging. Your commitment means a lot to us — please reconnect with us at your earliest convenience. God bless you. — RCCG Kingdom Parish`;
        } else if (tone === 'dormant') {
          msg = `Dear ${p.full_name}, we've been thinking of you! 🙏 We noticed you've been away for a while. Your partnership has been a blessing to our community. We'd love to have you back. Whenever you're ready, we're here. — RCCG Kingdom Parish`;
        }
      } catch { /* fall back to template */ }
    }

    const rsid = t.partnerSenderId || t.senderId;
    const result = await sendTermiiSms(t.apiKey, rsid, p.phone, msg, t.channel);
    if (result.ok) {
      await DB.prepare(
        `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone,error_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(newId('krm'), p.id, 'sms', msg, 'sent', 'pending', result.messageId || '', 'reminder', year, month, sentBy, now.toISOString(), p.phone || '', '').run();
      await DB.prepare(`UPDATE kpsc_partners SET last_sms_sent_at=? WHERE id=?`).bind(now.toISOString(), p.id).run();
      sent++;
    } else {
      // Persist the failure so it shows on the SMS Logs page and can be retried.
      await DB.prepare(
        `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone,error_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(newId('krm'), p.id, 'sms', msg, 'failed', '', '', 'reminder', year, month, sentBy, now.toISOString(), p.phone || '', String(result.error || 'Termii send failed')).run();
      failed++;
    }
  }

  // Only a scheduled run consumes the send day; a forced manual run outside the
  // schedule must not tick off a send day that has not arrived yet. Nor does a
  // run in which every send failed — that is an outage, not a delivered month,
  // and a later tick should retry it (the cooloff check keeps the partners who
  // did receive it from being messaged again).
  if (dayInfo.due && dayInfo.key && !(failed > 0 && sent === 0)) {
    await putSettingValue(DB, 'kpsc_reminder_last_send_key', dayInfo.key);
  }

  // A run that reached nobody must say why. "0 sent" with no explanation is
  // indistinguishable from "the scheduler never fired", which is what made the
  // difference between this job and the Happy New Month one so hard to see.
  const total = (unpaid || []).length;
  let outcome = (force && !dayInfo.due) ? 'Manual run (forced, not a scheduled send day)' : dayInfo.reason;
  if (total === 0) {
    outcome = `No partners were due a reminder for ${MONTH_NAMES_FULL[month - 1]} ${year} — every active partner has either paid in full, opted out, been flagged DND, has no phone number, or has reminders turned off.`;
  } else if (sent === 0 && failed === 0 && skippedCount === total) {
    outcome = `All ${total} unpaid partner(s) were inside the ${t.cooloffDays}-day cool-off or over the ${t.freqCap}-per-week cap, so none were messaged.`;
  }

  await logCronRun(DB, 'reminder-sms', {
    isSendDay: dayInfo.isSendDay, windowOk: true, trigger,
    sent, failed, skipped: skippedCount, total,
    reason: outcome,
  });

  return { ok: true, sent, failed, skippedCount, total, reason: outcome, isSendDay: dayInfo.isSendDay, trigger };
}

// ── BULK MEMBER SMS (meeting notification) ────────────────────────────────
/**
 * POST /api/kpsc-sms-send
 * Body: { message: string, memberPhones?: string[] }
 * If memberPhones is omitted, sends to all KPSC roster members with a phone number.
 */
async function sendBulkMemberSms(DB, env, data, sentBy) {
  const message = String(data?.message || '').trim();
  if (!message) return err('message is required', 400);

  const t = await getTermiiSettings(DB);
  if (!t.apiKey) return err('Termii API key not configured. Please add it in Settings → SMS.', 400);

  // Collect target phone numbers
  let phones = [];
  if (Array.isArray(data?.memberPhones) && data.memberPhones.length > 0) {
    phones = data.memberPhones.map(p => String(p || '').trim()).filter(Boolean);
  } else {
    // Read all member phones from settings JSON blob
    const settingRow = await DB.prepare(`SELECT value FROM settings WHERE key='kpsc_members'`).first();
    const members = settingRow?.value ? JSON.parse(settingRow.value) : [];
    phones = (Array.isArray(members) ? members : [])
      .map(m => String(m?.phone || '').trim())
      .filter(Boolean);
  }

  if (!phones.length) return err('No phone numbers found. Add phone numbers to member profiles first.', 400);

  let sent = 0;
  let failed = 0;
  const errors = [];
  const bmNow = new Date();
  for (const phone of phones) {
    const result = await sendTermiiSms(t.apiKey, t.senderId, phone, message, t.channel);
    if (result.ok) {
      sent++;
      await DB.prepare(
        `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(newId('krm'), '', 'sms', message, 'sent', 'pending', result.messageId || '', 'bulk', bmNow.getUTCFullYear(), bmNow.getUTCMonth() + 1, sentBy || '', bmNow.toISOString(), phone).run().catch(() => {});
    } else {
      failed++;
      if (errors.length < 5) errors.push({ phone, error: result.error || 'unknown' });
      await DB.prepare(
        `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone,error_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(newId('krm'), '', 'sms', message, 'failed', '', '', 'bulk', bmNow.getUTCFullYear(), bmNow.getUTCMonth() + 1, sentBy || '', bmNow.toISOString(), phone, String(result.error || 'Termii send failed')).run().catch(() => {});
    }
  }
  return ok({ ok: true, sent, failed, total: phones.length, errors });
}

// ── COMMITTEE SMS (KPSC roster blast) ─────────────────────────────────────
// Canonical source for the helpers below: src/js/committee-sms-utils.js
// (inlined here because this Pages Function ships as its own bundle).

/**
 * Normalise a phone number to the digits-only international form Termii
 * expects, defaulting to Nigeria (+234) — the same shape the Partners module
 * already stores.  "08031234567" → "2348031234567".
 */
function normalizeNgPhone(raw) {
  let d = String(raw || '').replace(/\D/g, '').replace(/^0+/, '');
  if (!d) return '';
  if (d.startsWith('2340')) d = '234' + d.slice(3).replace(/^0+/, '');
  if (d.startsWith('234')) return d;
  if (d.length === 10) return '234' + d;
  return d;
}

/** True when a normalised number looks dialable (NG numbers are 234 + 10 digits). */
function isLikelyValidPhone(normalized) {
  const d = String(normalized || '');
  if (!d) return false;
  if (d.startsWith('234')) return d.length === 13;
  return d.length >= 10 && d.length <= 15;
}

// Honorifics that appear on the roster but not in the partner register (or the
// other way round) and would otherwise block an obvious match.
const NAME_TITLE_WORDS = new Set([
  'bro', 'bros', 'brother', 'sis', 'sister', 'mr', 'mrs', 'miss', 'ms', 'mister',
  'dr', 'doc', 'pst', 'pastor', 'rev', 'reverend', 'elder', 'eld', 'dcn', 'deacon',
  'deaconess', 'dns', 'chief', 'engr', 'engineer', 'barr', 'barrister', 'prof',
  'professor', 'evang', 'evangelist', 'min', 'minister', 'bishop', 'sir', 'lady',
  'hon', 'mama', 'papa', 'daddy', 'mummy',
]);

/**
 * Reduce a person's name to a comparison key: lowercase, punctuation and
 * honorifics stripped, tokens sorted so "Okeke John" matches "John Okeke".
 */
function normalizePersonName(raw) {
  const tokens = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .filter(t => !NAME_TITLE_WORDS.has(t));
  if (!tokens.length) return '';
  return tokens.sort().join(' ');
}

/**
 * The name to greet somebody by — the first token that is not an honorific, so
 * "Bro. John Okeke" greets as "John" rather than "Bro.".
 */
function firstNameOf(fullName) {
  const tokens = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    const bare = token.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (bare && !NAME_TITLE_WORDS.has(bare)) return token.replace(/[.,;:]+$/, '');
  }
  return (tokens[0] || '').replace(/[.,;:]+$/, '');
}

const COMMITTEE_SMS_PLACEHOLDERS = ['name', 'firstname', 'position', 'group'];
const COMMITTEE_GROUP_LABELS = { men: 'Men', women: 'Women', youth: 'Youth', ministers: 'Ministers' };

/** Substitute the per-recipient placeholders in a committee message body. */
function applyCommitteePlaceholders(template, recipient) {
  const name = String(recipient?.name || '').trim();
  const first = firstNameOf(name);
  const position = String(recipient?.position || '').trim();
  const groupKey = String(recipient?.group || '').trim().toLowerCase();
  return String(template || '')
    .replace(/\{\{\s*firstname\s*\}\}/gi, first)
    .replace(/\{\{\s*name\s*\}\}/gi, name)
    .replace(/\{\{\s*position\s*\}\}/gi, position)
    .replace(/\{\{\s*group\s*\}\}/gi, COMMITTEE_GROUP_LABELS[groupKey] || groupKey);
}

/** Placeholders the composer cannot fill — sending these would leak "{{venue}}". */
function findUnknownPlaceholders(text) {
  const found = String(text || '').match(/\{\{[^{}]*\}\}/g) || [];
  const unknown = found.filter(token => !COMMITTEE_SMS_PLACEHOLDERS.includes(token.slice(2, -2).trim().toLowerCase()));
  return [...new Set(unknown)];
}

/** Naira charged per SMS page (configurable; Termii default route ≈ ₦5/page). */
async function getSmsNairaPerPage(DB) {
  const row = await DB.prepare(`SELECT value FROM settings WHERE key='kpsc_sms_naira_per_page'`).first().catch(() => null);
  return Number(row?.value) > 0 ? Number(row.value) : 5;
}

/** Read the KPSC roster out of the settings blob, defensively. */
async function loadKpscRoster(DB) {
  const row = await DB.prepare(`SELECT value FROM settings WHERE key='kpsc_members'`).first().catch(() => null);
  let members = [];
  try { members = row?.value ? JSON.parse(row.value) : []; } catch { members = []; }
  return Array.isArray(members) ? members : [];
}

/**
 * Index partners that have a usable phone number by their normalised name, so
 * a roster member with no phone of their own can inherit the number already
 * registered against them as a partner.
 */
async function loadPartnerPhoneIndex(DB) {
  const { results } = await DB.prepare(
    `SELECT id, full_name, phone, status FROM kpsc_partners WHERE COALESCE(deleted_at,'') = ''`
  ).all();
  const index = new Map();
  for (const p of (results || [])) {
    const key = normalizePersonName(p.full_name);
    if (!key || !normalizeNgPhone(p.phone)) continue;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(p);
  }
  return index;
}

/**
 * Resolve one roster member to a sendable recipient, inheriting the partner
 * phone number when the roster has none. A name that matches more than one
 * partner is reported as ambiguous rather than guessed at.
 */
function resolveCommitteeRecipient(member, index, position) {
  const name = String(member?.name || '').trim();
  const rosterPhone = normalizeNgPhone(member?.phone);
  const key = normalizePersonName(name);
  const all = key ? (index.get(key) || []) : [];
  const active = all.filter(p => String(p.status || '').toLowerCase() === 'active');
  const pool = active.length ? active : all;
  const partner = pool.length === 1 ? pool[0] : null;
  const partnerPhone = partner ? normalizeNgPhone(partner.phone) : '';
  const phone = rosterPhone || partnerPhone;
  return {
    index: position,
    name,
    group: String(member?.group || ''),
    position: String(member?.position || ''),
    phone,
    phoneSource: rosterPhone ? 'roster' : (partnerPhone ? 'partner' : 'none'),
    partnerId: partner?.id || '',
    partnerName: partner?.full_name || '',
    partnerPhone,
    ambiguous: pool.length > 1,
    valid: isLikelyValidPhone(phone),
  };
}

/**
 * Map every phone number we know of to the person it belongs to, so a logged
 * message can name its recipient even when it has no partner_id (committee
 * blasts, pre-meeting notices, action-item nudges — all member-directed).
 *
 * Roster names win over partner names: these messages go to somebody in their
 * capacity as a committee member, and the roster is where that name is kept.
 */
async function buildRecipientNameIndex(DB) {
  const byPhone = new Map();
  const [members, partnerIndex] = await Promise.all([loadKpscRoster(DB), loadPartnerPhoneIndex(DB)]);

  // Roster first, so its names win. Within the roster the FIRST row holding a
  // number wins, matching sendCommitteeSms — when two members share a phone,
  // the log must name whoever the message was actually personalised for.
  members.forEach((m, i) => {
    const r = resolveCommitteeRecipient(m, partnerIndex, i);
    if (r.name && r.phone && !byPhone.has(r.phone)) byPhone.set(r.phone, r.name);
  });

  // Partners fill in numbers the roster doesn't claim.
  for (const matches of partnerIndex.values()) {
    for (const p of matches) {
      const phone = normalizeNgPhone(p.phone);
      const name = String(p.full_name || '').trim();
      if (phone && name && !byPhone.has(phone)) byPhone.set(phone, name);
    }
  }

  return byPhone;
}

/**
 * GET /api/kpsc-committee-sms/recipients
 * The committee roster with a sendable phone number resolved for each member.
 */
async function getCommitteeSmsRecipients(DB) {
  const [t, members, index, nairaPerPage] = await Promise.all([
    getTermiiSettings(DB),
    loadKpscRoster(DB),
    loadPartnerPhoneIndex(DB),
    getSmsNairaPerPage(DB),
  ]);
  const recipients = members
    .map((m, i) => resolveCommitteeRecipient(m, index, i))
    .filter(r => r.name);
  return ok({
    recipients,
    senderId: t.senderId,
    apiKeyConfigured: !!t.apiKey,
    nairaPerPage,
    sendWindow: { start: t.sendWindowStart, end: t.sendWindowEnd },
  });
}

/**
 * POST /api/kpsc-committee-sms/adopt-phones
 * Copy matched partner phone numbers onto roster members that have none, so
 * the roster stops depending on the name match from then on.
 */
async function adoptPartnerPhonesIntoRoster(DB) {
  const members = await loadKpscRoster(DB);
  if (!members.length) return err('No committee members on the roster yet.', 400);
  const index = await loadPartnerPhoneIndex(DB);
  let updated = 0;
  const next = members.map((m, i) => {
    if (normalizeNgPhone(m?.phone)) return m;
    const resolved = resolveCommitteeRecipient(m, index, i);
    if (resolved.phoneSource !== 'partner' || !resolved.phone) return m;
    updated++;
    return { ...m, phone: resolved.phone };
  });
  if (updated > 0) {
    await DB.prepare(
      `INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`
    ).bind('kpsc_members', JSON.stringify(next)).run();
  }
  return ok({ ok: true, updated });
}

/**
 * POST /api/kpsc-committee-sms
 * Body: { message: string, phones: string[] }
 *
 * Sends the message to the given committee members using the Members & Staff
 * sender ID. Destination numbers must resolve to somebody on the KPSC roster —
 * this endpoint is a roster blast, not an open SMS gateway.
 */
async function sendCommitteeSms(DB, data, sentBy) {
  const message = String(data?.message || '').trim();
  if (!message) return err('message is required', 400);
  if (message.length > 1600) return err('Message is too long — keep it under 1600 characters.', 400);

  const unknown = findUnknownPlaceholders(message);
  if (unknown.length) {
    return err(`Unknown placeholder(s): ${unknown.join(', ')}. Supported: {{name}}, {{firstName}}, {{position}}, {{group}}.`, 400);
  }

  const t = await getTermiiSettings(DB);
  if (!t.apiKey) return err('Termii API key not configured. Please add it in Settings → SMS.', 400);

  const requested = Array.isArray(data?.phones) ? data.phones : [];
  if (!requested.length) return err('Select at least one committee member to send to.', 400);

  // Resolve the roster once and only send to numbers that belong to it.
  const [members, index] = await Promise.all([loadKpscRoster(DB), loadPartnerPhoneIndex(DB)]);
  const byPhone = new Map();
  members.forEach((m, i) => {
    const r = resolveCommitteeRecipient(m, index, i);
    if (r.name && r.phone && !byPhone.has(r.phone)) byPhone.set(r.phone, r);
  });

  const targets = [];
  const seen = new Set();
  const unknownNumbers = [];
  for (const raw of requested) {
    const phone = normalizeNgPhone(raw);
    if (!phone || seen.has(phone)) continue;
    seen.add(phone);
    const recipient = byPhone.get(phone);
    if (!recipient) { unknownNumbers.push(phone); continue; }
    targets.push(recipient);
  }
  if (unknownNumbers.length) {
    return err(`${unknownNumbers.length} selected number(s) are no longer on the committee roster. Reload the page and try again.`, 400);
  }
  if (!targets.length) return err('None of the selected members has a usable phone number.', 400);

  const now = new Date();
  const nowIso = now.toISOString();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  let sent = 0;
  let failed = 0;
  let pages = 0;
  const errors = [];

  for (const target of targets) {
    const body = applyCommitteePlaceholders(message, target);
    const result = await sendTermiiSms(t.apiKey, t.senderId, target.phone, body, t.channel);
    if (result.ok) {
      sent++;
      pages += smsPagesInfo(body).pages;
      await DB.prepare(
        `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(newId('krm'), '', 'sms', body, 'sent', 'pending', result.messageId || '', 'committee', year, month, sentBy || '', nowIso, target.phone).run().catch(() => {});
    } else {
      failed++;
      if (errors.length < 10) errors.push({ name: target.name, phone: target.phone, error: result.error || 'unknown' });
      await DB.prepare(
        `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone,error_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(newId('krm'), '', 'sms', body, 'failed', '', '', 'committee', year, month, sentBy || '', nowIso, target.phone, String(result.error || 'Termii send failed')).run().catch(() => {});
    }
  }

  const nairaPerPage = await getSmsNairaPerPage(DB);
  return ok({
    ok: true, sent, failed, total: targets.length, pages,
    cost: pages * nairaPerPage, senderId: t.senderId, errors,
  });
}

async function getAgendaNotes(DB) {
  const { results } = await DB.prepare(
    // Recurring items first so UI can highlight them; then by most recently created
    `SELECT * FROM kpsc_agenda_notes ORDER BY is_recurring DESC, created_at DESC`
  ).all();
  return ok(results || []);
}

async function createAgendaNote(DB, data, auth) {
  const id = newId('AGN-');
  const now = new Date().toISOString();
  const text = String(data.text || '').trim();
  if (!text) return err('text is required', 400);
  await DB.prepare(
    `INSERT INTO kpsc_agenda_notes (id,text,source,tag,created_by,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?)`
  ).bind(id, text, data.source || 'typed', data.tag || 'general', auth?.name || '', now, now).run();
  const row = await DB.prepare(`SELECT * FROM kpsc_agenda_notes WHERE id=?`).bind(id).first();
  return ok(row);
}

async function updateAgendaNote(DB, id, data) {
  const existing = await DB.prepare(`SELECT id FROM kpsc_agenda_notes WHERE id=?`).bind(id).first();
  if (!existing) return err('Agenda note not found', 404);
  const now = new Date().toISOString();
  // Support incrementing usage_count (for tracking how often a note is used in agendas)
  const usageCountClause = data.incrementUsage
    ? 'usage_count = usage_count + 1,'
    : '';
  await DB.prepare(
    `UPDATE kpsc_agenda_notes SET ${usageCountClause} text=COALESCE(?,text), tag=COALESCE(?,tag), is_used=COALESCE(?,is_used), is_recurring=COALESCE(?,is_recurring), updated_at=? WHERE id=?`
  ).bind(
    data.text !== undefined ? String(data.text).trim() : null,
    data.tag !== undefined ? data.tag : null,
    data.isUsed !== undefined ? (data.isUsed ? 1 : 0) : null,
    data.isRecurring !== undefined ? (data.isRecurring ? 1 : 0) : null,
    now, id,
  ).run();
  const row = await DB.prepare(`SELECT * FROM kpsc_agenda_notes WHERE id=?`).bind(id).first();
  return ok(row);
}

async function deleteAgendaNote(DB, id) {
  const existing = await DB.prepare(`SELECT id FROM kpsc_agenda_notes WHERE id=?`).bind(id).first();
  if (!existing) return err('Agenda note not found', 404);
  await DB.prepare(`DELETE FROM kpsc_agenda_notes WHERE id=?`).bind(id).run();
  return ok({ id, deleted: true });
}

async function aiGenerateNewMonthSms(DB, env) {
  const { key: deepseekKey, model: deepseekModel } = await loadDeepseekSettings(DB);
  const now = new Date();
  const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  // Draft is for NEXT month — this SMS is sent on the 1st of the coming month
  const rawNext = now.getUTCMonth() + 2; // +1 for 0-index, +1 for next month
  const nextYear = rawNext > 12 ? now.getUTCFullYear() + 1 : now.getUTCFullYear();
  const nextMonth = rawNext > 12 ? 1 : rawNext;
  const monthName = MONTH_NAMES[nextMonth - 1];
  const year = nextYear;

  if (!deepseekKey) {
    return ok({
      message: `Happy New Month! Dear {{name}}, as we step into ${monthName} ${year}, we pray that God opens doors of blessing and favour for you. May His grace surround you and your household. Thank you for your faithful partnership with RCCG Kingdom Parish. — RCCG Kingdom Parish`,
      source: 'default',
    });
  }

  const prompt = `You are a warm, loving communications writer for RCCG Kingdom Parish — a vibrant Nigerian church family. Write a Happy New Month SMS message to be sent to church partners on the 1st of ${monthName} ${year}.

Requirements:
- Begin with "Happy New Month!"
- Address the partner by name using the placeholder {{name}}
- Include a short encouraging scripture or faith statement
- Add a brief blessing or prayer for the month
- Express gratitude for the partner's faithful giving/partnership
- Close warmly in the name of RCCG Kingdom Parish
- Tone: warm, loving, family-like — like a message from a caring church family
- CRITICAL length rule: max 459 characters total (3 GSM-7 multi-page SMS pages at 153 chars each). Aim for 300-450 characters.
- Use ONLY standard GSM-7 characters: plain letters, numbers, common punctuation (., , ! ? - ' : ;). NO emojis, NO special Unicode.
- The message should use {{name}} as a placeholder for the partner's first name
- Do NOT include any markdown, asterisks, or formatting symbols
- Return only the plain SMS text, nothing else`;

  const defaultMsg = `Happy New Month! Dear {{name}}, as we step into ${monthName} ${year}, we pray that God opens doors of blessing and favour for you. May His grace surround you and your household. Thank you for your faithful partnership with RCCG Kingdom Parish. - RCCG Kingdom Parish`;

  try {
    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
      body: JSON.stringify({ model: deepseekModel, messages: [{ role: 'user', content: prompt }], max_tokens: 320, temperature: 0.7 }),
    });
    if (!resp.ok) {
      const errBody = await resp.json().catch(() => ({}));
      const reason = errBody?.error?.message || errBody?.error?.code || `HTTP ${resp.status}`;
      return ok({ message: defaultMsg, source: 'default', warning: `AI unavailable (${reason}); default template loaded.` });
    }
    const data = await resp.json();
    let message = (data.choices?.[0]?.message?.content || '').trim();
    if (!message) {
      const reason = data?.error?.message || data?.error?.code || 'empty response';
      return ok({ message: defaultMsg, source: 'default', warning: `AI returned no content (${reason}); default template loaded.` });
    }
    // Hard-trim to 459 chars if AI exceeded the limit
    if (message.length > 459) message = message.slice(0, 459).replace(/\s+\S*$/, '');
    return ok({ message, source: 'ai' });
  } catch (e) {
    return ok({ message: defaultMsg, source: 'default', warning: `AI request failed (${e.message}); default template loaded.` });
  }
}

async function suggestAgendaItems(DB, env, body) {
  // Load last 3 processed meetings with full minutes for deep analysis
  const { results: recentMeetings3 } = await DB.prepare(
    `SELECT id,title,meeting_date,summary_short,action_items_json,resolutions_json,minutes_markdown,agenda_text
     FROM ai_secretary_meetings
     WHERE status='processed' AND COALESCE(deleted_at,'')=''
     ORDER BY meeting_date DESC, processed_at DESC LIMIT 3`
  ).all();

  // Load up to 12 recent meetings for broader insights context
  const { results: recentMeetings12 } = await DB.prepare(
    `SELECT id,title,meeting_date,summary_short,action_items_json,resolutions_json,agenda_text
     FROM ai_secretary_meetings
     WHERE status='processed' AND COALESCE(deleted_at,'')=''
     ORDER BY meeting_date DESC, processed_at DESC LIMIT 12`
  ).all();

  // Use 3-meeting list as the primary for fallback; 12-meeting list for AI context
  const recentMeetings = recentMeetings3 || [];

  // Load personal agenda notes not yet used
  const { results: agendaNotes } = await DB.prepare(
    `SELECT id,text,tag,is_recurring,usage_count FROM kpsc_agenda_notes WHERE is_used=0 ORDER BY is_recurring DESC, created_at DESC`
  ).all();

  // Get DeepSeek key and model
  const { key: deepseekKey, model: deepseekModel } = await loadDeepseekSettings(DB);

  // Build deterministic fallback suggestions from action items and past meetings
  const fallbackSuggestions = buildFallbackAgendaSuggestions(recentMeetings, agendaNotes);

  if (!deepseekKey) {
    return ok({ suggestions: fallbackSuggestions, source: 'deterministic' });
  }

  // Build rich AI context — last 3 meetings with full minutes
  const deepMeetingContext = (recentMeetings3 || []).map((m, idx) => {
    const openItems = safeJsonParse(m.action_items_json, [])
      .filter(a => a.status !== 'done' && a.status !== 'cancelled')
      .map(a => `  - ${a.task} (${a.assignee || 'Unassigned'}, due: ${a.dueDate || 'unset'})`).join('\n');
    const resolutions = safeJsonParse(m.resolutions_json, [])
      .slice(0, 8).map(r => `  - ${r.text}`).join('\n');
    // Parse agenda items from agenda_text (raw text field on ai_secretary_meetings)
    const agendaLines = (m.agenda_text || '').split('\n').map(l => l.trim()).filter(Boolean)
      .map(l => `  - ${l.replace(/^[\d]+[.)]\s*/, '').replace(/^[-•*]\s*/, '').trim()}`).join('\n');
    const minutesSnippet = (m.minutes_markdown || '').slice(0, 800);
    return `--- Meeting ${idx + 1}: ${m.title} (${m.meeting_date}) ---\nSummary: ${m.summary_short || '(none)'}\nAgenda covered:\n${agendaLines || '  (none)'}\nOpen action items:\n${openItems || '  (none)'}\nKey decisions/resolutions:\n${resolutions || '  (none)'}\nMinutes excerpt:\n${minutesSnippet || '  (none)'}`;
  }).join('\n\n');

  // Build historical insights context — last 12 meetings (summary only)
  const historicalContext = (recentMeetings12 || []).slice(3).map(m => {
    const openItems = safeJsonParse(m.action_items_json, [])
      .filter(a => a.status !== 'done' && a.status !== 'cancelled')
      .map(a => `  - ${a.task}`).join('\n');
    const resolutions = safeJsonParse(m.resolutions_json, [])
      .slice(0, 3).map(r => `  - ${r.text}`).join('\n');
    const agendaSnippet = (m.agenda_text || '').split('\n').filter(Boolean).slice(0, 5).join('; ');
    return `${m.title} (${m.meeting_date}): ${m.summary_short || '(none)'}${agendaSnippet ? `\n  Agenda: ${agendaSnippet}` : ''}${openItems ? `\n  Open items:\n${openItems}` : ''}${resolutions ? `\n  Decisions:\n${resolutions}` : ''}`;
  }).join('\n');

  const notesContext = (agendaNotes || []).map(n =>
    `[${(n.tag || 'general').toUpperCase()}] ${n.text}`
  ).join('\n') || '(none)';

  const prompt = `You are an intelligent meeting agenda planner for the KPSC (Kingdom Parish Stewardship Committee), a Nigerian church leadership committee.

Analyse the context below from past meetings and personal notes, then suggest a prioritised list of agenda items for the NEXT committee meeting. Your suggestions should be intelligent, specific, and directly informed by patterns, unresolved matters, and action item statuses from the meeting history.

For each suggestion, provide:
- topic: concise agenda item title (max 8 words)
- reason: one sentence explaining exactly why this should be on the agenda, citing specifics from the history
- priority: "high" | "medium" | "low"
- source: "action_item" | "past_discussion" | "personal_note" | "recurring"
- carryForward: true if this was deferred or unresolved from a previous meeting
- isPreTicked: true if this is a recurring standard item (Matters Arising, Action Item Updates, AOB)

Rules:
- Always include "Matters Arising from Previous Minutes" as the first item (isPreTicked: true)
- Always include "Action Items Progress Update" if any action items are open (isPreTicked: true)
- Always include "Any Other Business / Open Floor" as the last item
- Identify unresolved or deferred matters and flag them as carryForward: true
- Look for patterns: topics discussed multiple times, recurring financial reviews, welfare updates, project updates
- Suggest 8–15 items maximum
- Return only valid JSON: { "suggestions": [ {...}, ... ] }

## Last 3 Meetings — Full Context
${deepMeetingContext || '(no recent meetings found)'}

## Historical Insights — Last 12 Meetings (older)
${historicalContext || '(no older meetings)'}

## Chairman/Secretary Personal Notes
${notesContext}

Return only the JSON object, no markdown fences.`;

  try {
    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
      body: JSON.stringify({ model: deepseekModel, messages: [{ role: 'user', content: prompt }], max_tokens: 2000, temperature: 0.3 }),
    });
    if (!resp.ok) throw new Error(`DeepSeek error ${resp.status}`);
    const data = await resp.json();
    const text = data.choices?.[0]?.message?.content || '';
    const parsed = parseAiSecretaryJson(text);
    const suggestions = Array.isArray(parsed.suggestions) ? parsed.suggestions : fallbackSuggestions;
    // Merge personal notes into suggestions, deduplicating
    const merged = mergeNotesIntoSuggestions(suggestions, agendaNotes);
    return ok({ suggestions: merged, source: 'ai' });
  } catch (_) {
    return ok({ suggestions: fallbackSuggestions, source: 'deterministic' });
  }
}

function buildFallbackAgendaSuggestions(recentMeetings, agendaNotes) {
  const suggestions = [
    { topic: 'Matters Arising from Previous Minutes', reason: 'Standard opening item to review and follow up on previous decisions.', priority: 'high', source: 'recurring', carryForward: false, isPreTicked: true },
  ];

  // Open action items from last meeting
  const lastMeeting = (recentMeetings || [])[0];
  if (lastMeeting) {
    const openItems = safeJsonParse(lastMeeting.action_items_json, [])
      .filter(a => a.status !== 'done' && a.status !== 'cancelled');
    if (openItems.length) {
      suggestions.push({
        topic: 'Action Item Progress Updates',
        reason: `${openItems.length} action item(s) from the last meeting are still open.`,
        priority: 'high',
        source: 'action_item',
        carryForward: true,
        isPreTicked: true,
      });
    }
  }

  // Recurring personal notes — always include and pre-tick them
  const recurringNotes = (agendaNotes || []).filter(n => n.is_recurring);
  for (const note of recurringNotes) {
    suggestions.push({
      topic: note.text.length > 60 ? note.text.slice(0, 57) + '…' : note.text,
      reason: 'This is a recurring agenda item — always discussed at KPSC meetings.',
      priority: 'high',
      source: 'recurring',
      carryForward: false,
      isPreTicked: true,
      noteId: note.id,
    });
  }

  // Personal notes (non-recurring)
  for (const note of (agendaNotes || []).filter(n => !n.is_recurring).slice(0, 5)) {
    suggestions.push({
      topic: note.text.length > 60 ? note.text.slice(0, 57) + '…' : note.text,
      reason: 'Added from your personal notes.',
      priority: note.tag === 'urgent' ? 'high' : note.tag === 'important' ? 'medium' : 'low',
      source: 'personal_note',
      carryForward: false,
      noteId: note.id,
    });
  }

  suggestions.push({ topic: 'Any Other Business / Open Floor', reason: 'Standard closing item for members to raise miscellaneous matters.', priority: 'low', source: 'recurring', carryForward: false });
  return suggestions;
}

function mergeNotesIntoSuggestions(aiSuggestions, agendaNotes) {
  const merged = Array.isArray(aiSuggestions) ? [...aiSuggestions] : [];
  const usedTexts = new Set(merged.map(s => String(s.topic || '').toLowerCase().trim()));
  // First inject recurring notes (if AI didn't already include them)
  for (const note of (agendaNotes || []).filter(n => n.is_recurring)) {
    const key = note.text.toLowerCase().trim();
    if (!usedTexts.has(key)) {
      // Insert after "Matters Arising" (index 1) if that exists, else prepend
      const insertIdx = merged.length > 0 ? 1 : 0;
      merged.splice(insertIdx, 0, {
        topic: note.text.length > 60 ? note.text.slice(0, 57) + '…' : note.text,
        reason: 'This is a recurring agenda item — always discussed at KPSC meetings.',
        priority: 'high',
        source: 'recurring',
        carryForward: false,
        isPreTicked: true,
        noteId: note.id,
      });
      usedTexts.add(key);
    }
  }
  // Then inject non-recurring notes
  for (const note of (agendaNotes || []).filter(n => !n.is_recurring)) {
    const key = note.text.toLowerCase().trim();
    if (!usedTexts.has(key)) {
      // Insert before the last item if there are at least 2 items; otherwise append.
      const insertIdx = merged.length > 1 ? merged.length - 1 : merged.length;
      merged.splice(insertIdx, 0, {
        topic: note.text.length > 60 ? note.text.slice(0, 57) + '…' : note.text,
        reason: 'Added from your personal notes.',
        priority: note.tag === 'urgent' ? 'high' : note.tag === 'important' ? 'medium' : 'low',
        source: 'personal_note',
        carryForward: false,
        noteId: note.id,
      });
      usedTexts.add(key);
    }
  }
  return merged;
}

// ── WHATSAPP DRAFT HANDLERS ───────────────────────────────────────────────

function whatsappDraftFromRow(row) {
  return {
    id: row.id,
    agendaItems: safeJsonParse(row.agenda_items_json, []),
    meetingTitle: row.meeting_title || '',
    meetingDate: row.meeting_date || '',
    meetingTime: row.meeting_time || '',
    venue: row.venue || '',
    urgency: row.urgency || 'normal',
    tagAll: !!row.tag_all,
    messageText: row.message_text || '',
    status: row.status || 'draft',
    linkedMeetingId: row.linked_meeting_id || '',
    prepChecklist: safeJsonParse(row.prep_checklist_json, []),
    agendaOutcomes: safeJsonParse(row.agenda_outcomes_json, []),
    createdBy: row.created_by || '',
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  };
}

async function getWhatsappDrafts(DB) {
  // Return all drafts (no limit) so the full Notification Log can show the complete history.
  const { results } = await DB.prepare(
    `SELECT * FROM kpsc_whatsapp_drafts ORDER BY created_at DESC`
  ).all();
  return ok((results || []).map(whatsappDraftFromRow));
}

// Default prep checklist items every secretary should verify before a meeting.
const DEFAULT_PREP_CHECKLIST = [
  { id: 'venue',       label: 'Venue confirmed and arranged',         done: false },
  { id: 'attendance',  label: 'Attendance sheet prepared',            done: false },
  { id: 'minutes',     label: 'Previous minutes distributed',         done: false },
  { id: 'agenda_copy', label: 'Printed agenda copies ready',          done: false },
  { id: 'sound',       label: 'Sound system / microphone checked',    done: false },
  { id: 'projector',   label: 'Projector / whiteboard available',     done: false },
  { id: 'refresh',     label: 'Refreshments arranged',                done: false },
];

async function createWhatsappDraft(DB, data, auth) {
  const id = newId('WAD-');
  const now = new Date().toISOString();
  const prepChecklist = data.prepChecklist?.length ? data.prepChecklist : DEFAULT_PREP_CHECKLIST;
  await DB.prepare(
    `INSERT INTO kpsc_whatsapp_drafts (id,agenda_items_json,meeting_title,meeting_date,meeting_time,venue,urgency,tag_all,message_text,status,prep_checklist_json,created_by,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    id,
    JSON.stringify(data.agendaItems || []),
    String(data.meetingTitle || ''),
    String(data.meetingDate || ''),
    String(data.meetingTime || ''),
    String(data.venue || 'Church Premises'),
    data.urgency || 'normal',
    data.tagAll ? 1 : 0,
    String(data.messageText || ''),
    'draft',
    JSON.stringify(prepChecklist),
    auth?.name || '',
    now, now,
  ).run();
  const row = await DB.prepare(`SELECT * FROM kpsc_whatsapp_drafts WHERE id=?`).bind(id).first();
  return ok(whatsappDraftFromRow(row));
}

async function updateWhatsappDraft(DB, id, data) {
  const existing = await DB.prepare(`SELECT * FROM kpsc_whatsapp_drafts WHERE id=?`).bind(id).first();
  if (!existing) return err('WhatsApp draft not found', 404);
  const now = new Date().toISOString();
  await DB.prepare(
    `UPDATE kpsc_whatsapp_drafts SET agenda_items_json=?, meeting_title=?, meeting_date=?, meeting_time=?, venue=?, urgency=?, tag_all=?, message_text=?, status=?, prep_checklist_json=?, agenda_outcomes_json=?, updated_at=? WHERE id=?`
  ).bind(
    JSON.stringify(data.agendaItems !== undefined ? data.agendaItems : safeJsonParse(existing.agenda_items_json, [])),
    data.meetingTitle !== undefined ? String(data.meetingTitle) : (existing.meeting_title || ''),
    data.meetingDate !== undefined ? String(data.meetingDate) : existing.meeting_date,
    data.meetingTime !== undefined ? String(data.meetingTime) : existing.meeting_time,
    data.venue !== undefined ? String(data.venue) : existing.venue,
    data.urgency !== undefined ? data.urgency : existing.urgency,
    data.tagAll !== undefined ? (data.tagAll ? 1 : 0) : existing.tag_all,
    data.messageText !== undefined ? String(data.messageText) : existing.message_text,
    data.status !== undefined ? data.status : existing.status,
    JSON.stringify(data.prepChecklist !== undefined ? data.prepChecklist : safeJsonParse(existing.prep_checklist_json, DEFAULT_PREP_CHECKLIST)),
    JSON.stringify(data.agendaOutcomes !== undefined ? data.agendaOutcomes : safeJsonParse(existing.agenda_outcomes_json, [])),
    now, id,
  ).run();
  const row = await DB.prepare(`SELECT * FROM kpsc_whatsapp_drafts WHERE id=?`).bind(id).first();
  return ok(whatsappDraftFromRow(row));
}

async function deleteWhatsappDraft(DB, id) {
  const existing = await DB.prepare(`SELECT id FROM kpsc_whatsapp_drafts WHERE id=?`).bind(id).first();
  if (!existing) return err('WhatsApp draft not found', 404);
  await DB.prepare(`DELETE FROM kpsc_whatsapp_drafts WHERE id=?`).bind(id).run();
  return ok({ id, deleted: true });
}

// ── Agenda Templates CRUD ─────────────────────────────────────────

function agendaTemplateFromRow(row) {
  return {
    id: row.id,
    title: row.title || '',
    items: safeJsonParse(row.items_json, []),
    createdBy: row.created_by || '',
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  };
}

async function getAgendaTemplates(DB) {
  const { results } = await DB.prepare(
    `SELECT * FROM kpsc_agenda_templates ORDER BY title ASC`
  ).all();
  return ok((results || []).map(agendaTemplateFromRow));
}

async function createAgendaTemplate(DB, data, auth) {
  const title = String(data.title || '').trim();
  if (!title) return err('Template title is required.', 400);
  const items = Array.isArray(data.items) ? data.items : [];
  if (!items.length) return err('Template must have at least one agenda item.', 400);
  const id = newId('TPL-');
  const now = new Date().toISOString();
  await DB.prepare(
    `INSERT INTO kpsc_agenda_templates (id,title,items_json,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)`
  ).bind(id, title, JSON.stringify(items), auth?.name || '', now, now).run();
  const row = await DB.prepare(`SELECT * FROM kpsc_agenda_templates WHERE id=?`).bind(id).first();
  return ok(agendaTemplateFromRow(row));
}

async function updateAgendaTemplate(DB, id, data) {
  const existing = await DB.prepare(`SELECT * FROM kpsc_agenda_templates WHERE id=?`).bind(id).first();
  if (!existing) return err('Template not found', 404);
  const title = data.title !== undefined ? String(data.title).trim() : existing.title;
  const items = data.items !== undefined ? data.items : safeJsonParse(existing.items_json, []);
  const now = new Date().toISOString();
  await DB.prepare(
    `UPDATE kpsc_agenda_templates SET title=?, items_json=?, updated_at=? WHERE id=?`
  ).bind(title, JSON.stringify(items), now, id).run();
  const row = await DB.prepare(`SELECT * FROM kpsc_agenda_templates WHERE id=?`).bind(id).first();
  return ok(agendaTemplateFromRow(row));
}

async function deleteAgendaTemplate(DB, id) {
  const existing = await DB.prepare(`SELECT id FROM kpsc_agenda_templates WHERE id=?`).bind(id).first();
  if (!existing) return err('Template not found', 404);
  await DB.prepare(`DELETE FROM kpsc_agenda_templates WHERE id=?`).bind(id).run();
  return ok({ id, deleted: true });
}

async function buildWhatsappMessage(DB, env, id, body) {
  const existing = await DB.prepare(`SELECT * FROM kpsc_whatsapp_drafts WHERE id=?`).bind(id).first();
  if (!existing) return err('WhatsApp draft not found', 404);

  const agendaItems = safeJsonParse(existing.agenda_items_json, []);
  const meetingDate = existing.meeting_date || '';
  const meetingTime = existing.meeting_time || 'Immediately after service';
  const venue = existing.venue || 'Church Premises';
  const urgency = existing.urgency || 'normal';
  const tagAll = !!existing.tag_all;

  // Format date for display
  let dateDisplay = meetingDate;
  if (meetingDate) {
    try {
      // Use noon (T12:00:00) to avoid DST boundary issues when parsing YYYY-MM-DD strings.
      const d = new Date(meetingDate + 'T12:00:00');
      const days = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
      const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
      const dayName = days[d.getDay()];
      dateDisplay = `${dayName}, ${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
    } catch { /* use raw */ }
  }

  // Get DeepSeek key
  const { key: deepseekKey, model: deepseekModel } = await loadDeepseekSettings(DB);

  // Load last meeting's context for stylistic reference
  let lastMeetingContext = '';
  try {
    const lastRow = await DB.prepare(
      `SELECT summary_short FROM ai_secretary_meetings WHERE status='processed' AND COALESCE(deleted_at,'')='' ORDER BY meeting_date DESC LIMIT 1`
    ).first();
    if (lastRow?.summary_short) lastMeetingContext = lastRow.summary_short;
  } catch { /* ignore */ }

  const agendaList = agendaItems.map((item, i) => {
    const label = typeof item === 'string' ? item : (item.topic || String(item));
    return `${i + 1}. ${label}`;
  }).join('\n');

  const urgencyNote = urgency === 'urgent' ? ' (URGENT)' : urgency === 'extraordinary' ? ' (EXTRAORDINARY)' : '';
  const tagLine = tagAll ? '@all ' : '';

  // Build deterministic fallback message
  const fallbackMessage = buildFallbackWhatsappMessage({ agendaItems, dateDisplay, meetingTime, venue, urgency, tagAll, agendaList, urgencyNote, tagLine });

  if (!deepseekKey) {
    await DB.prepare(`UPDATE kpsc_whatsapp_drafts SET message_text=?, updated_at=? WHERE id=?`)
      .bind(fallbackMessage, new Date().toISOString(), id).run();
    return ok({ messageText: fallbackMessage, source: 'template' });
  }

  const prompt = `You are helping the Chairman of the KPSC (Kingdom Parish Stewardship Committee) of RCCG Kingdom Parish write a WhatsApp meeting notification for committee members.

Write a warm, professional WhatsApp message using *bold* and _italic_ WhatsApp formatting (not HTML). Use numbered emoji items (1️⃣ 2️⃣ 3️⃣ etc.) for the agenda. The tone should be respectful, authoritative, and warm — as a Nigerian church leader would write.

## Meeting Details
- Date: ${dateDisplay || 'To be confirmed'}
- Time: ${meetingTime}
- Venue: ${venue}
- Urgency: ${urgency}${urgencyNote}
- Tag all members: ${tagAll ? 'Yes — start the message with @all' : 'No'}

## Agenda Items
${agendaList || '(agenda to be confirmed)'}

${lastMeetingContext ? `## Context from Last Meeting\n${lastMeetingContext}` : ''}

## Rules
- Use WhatsApp formatting only: *bold*, _italic_, no HTML
- Use numbered emoji for agenda (1️⃣ 2️⃣ 3️⃣ …) — one item per line
- Begin with a warm greeting to all KPSC members
- Include date, time, venue clearly
- End with a motivational/devotional closing line and "— KPSC Secretariat"
- If urgency is "urgent" or "extraordinary", open with an urgent notice at the top
- Keep it concise but complete — no unnecessary repetition
- Return only the message text, nothing else`;

  try {
    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
      body: JSON.stringify({ model: deepseekModel, messages: [{ role: 'user', content: prompt }], max_tokens: 1200, temperature: 0.6 }),
    });
    if (!resp.ok) throw new Error(`DeepSeek error ${resp.status}`);
    const data = await resp.json();
    const messageText = whatsappDraftMarkup((data.choices?.[0]?.message?.content || '').trim() || fallbackMessage);
    await DB.prepare(`UPDATE kpsc_whatsapp_drafts SET message_text=?, updated_at=? WHERE id=?`)
      .bind(messageText, new Date().toISOString(), id).run();
    return ok({ messageText, source: 'ai' });
  } catch (_) {
    await DB.prepare(`UPDATE kpsc_whatsapp_drafts SET message_text=?, updated_at=? WHERE id=?`)
      .bind(fallbackMessage, new Date().toISOString(), id).run();
    return ok({ messageText: fallbackMessage, source: 'template' });
  }
}

function whatsappLiteral(value) {
  return String(value || '').replace(/([*_~`])/g, '\u200b$1\u200b');
}
function whatsappDraftMarkup(value) {
  return String(value || '').replace(/\*\*([^*]+)\*\*/g, (_,t)=>t.split('\n').map(l=>l?'*'+l+'*':'').join('\n'));
}

function buildFallbackWhatsappMessage({ agendaItems, dateDisplay, meetingTime, venue, urgency, tagAll, agendaList, urgencyNote, tagLine }) {
  const agendaLines = agendaItems.map((item, i) => {
    const label = typeof item === 'string' ? item : (item.topic || String(item));
    return `${EMOJI_NUMS[i] || `${i+1}.`} ${whatsappLiteral(label)}`;
  }).join('\n');

  const urgencyHeader = urgency === 'urgent'
    ? '🚨 *URGENT NOTICE* 🚨\n\n'
    : urgency === 'extraordinary'
    ? '📢 *EXTRAORDINARY MEETING NOTICE* 📢\n\n'
    : '';

  return `${urgencyHeader}${tagAll ? '@all\n\n' : ''}*KPSC Meeting Notice*\n\nDear Committee Members,\n\nYou are cordially invited to our next committee meeting.\n\n📅 *Date:* ${dateDisplay || 'To be confirmed'}\n🕐 *Time:* ${whatsappLiteral(meetingTime)}\n📍 *Venue:* ${whatsappLiteral(venue)}\n\n*Agenda:*\n${agendaLines || '(Agenda to be confirmed)'}\n\n_Please make every effort to attend. Kindly notify the secretary if you are unable to attend._\n\n_"As iron sharpens iron, so one person sharpens another." — Prov 27:17_\n\n— KPSC Secretariat`;
}

async function refineWhatsappMessage(DB, env, id, body) {
  const existing = await DB.prepare(`SELECT * FROM kpsc_whatsapp_drafts WHERE id=?`).bind(id).first();
  if (!existing) return err('WhatsApp draft not found', 404);

  const currentMessage = body.messageText || existing.message_text || '';
  const action = String(body.action || 'proofread').toLowerCase();

  const validActions = ['proofread', 'tone_formal', 'tone_warm', 'tone_urgent', 'tone_casual', 'shorten', 'expand', 'simplify'];
  if (!validActions.includes(action)) return err(`Invalid action. Must be one of: ${validActions.join(', ')}`, 400);

  const instructions = {
    proofread:    'Carefully proofread the WhatsApp message below. Fix any grammatical errors, spelling mistakes, awkward phrasing, or unclear sentences. Preserve the original structure and intent. Return only the corrected message.',
    tone_formal:  'Rewrite the WhatsApp message below in a more formal, authoritative tone suitable for a senior church committee. Maintain the content and structure but elevate the language. Return only the rewritten message.',
    tone_warm:    'Rewrite the WhatsApp message below in a warmer, more personal, encouraging tone. Make members feel welcomed and valued. Maintain all key information. Return only the rewritten message.',
    tone_urgent:  'Rewrite the WhatsApp message below to convey urgency and importance. Members should feel this meeting is critical to attend. Add an urgent opening if not already present. Return only the rewritten message.',
    tone_casual:  'Rewrite the WhatsApp message below in a friendlier, more casual tone. Keep it professional but conversational. Maintain all key information. Return only the rewritten message.',
    shorten:      'Shorten the WhatsApp message below without losing any critical information (date, time, venue, agenda items). Remove redundant phrases, trim lengthy sentences. Return only the shortened message.',
    expand:       'Expand the WhatsApp message below to be more comprehensive. Add warmth, a devotional line if not present, and elaborate on the importance of attending. Keep WhatsApp formatting. Return only the expanded message.',
    simplify:     'Simplify the language in the WhatsApp message below so it is clear and easy to understand for all members, including those less comfortable with formal English. Maintain WhatsApp formatting. Return only the simplified message.',
  };

  let deepseekKey = '';
  let deepseekModel = 'deepseek-v4-flash';
  { const ds = await loadDeepseekSettings(DB); deepseekKey = ds.key; deepseekModel = ds.model; }

  if (!deepseekKey) return err('AI key not configured. Please add your DeepSeek API key in Settings.', 503);

  const prompt = `${instructions[action]}\n\nMessage:\n${currentMessage}`;

  const resp = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
    body: JSON.stringify({ model: deepseekModel, messages: [{ role: 'user', content: prompt }], max_tokens: 1200, temperature: 0.4 }),
  });
  if (!resp.ok) return err(`AI service error: ${resp.status}`, 502);
  const data = await resp.json();
  const refined = whatsappDraftMarkup((data.choices?.[0]?.message?.content || '').trim());
  if (!refined) return err('AI returned an empty response. Please try again.', 502);
  return ok({ messageText: refined });
}

async function finalizeWhatsappDraft(DB, id, body, auth) {
  const existing = await DB.prepare(`SELECT * FROM kpsc_whatsapp_drafts WHERE id=?`).bind(id).first();
  if (!existing) return err('WhatsApp draft not found', 404);

  const messageText = body.messageText || existing.message_text || '';
  if (!messageText.trim()) return err('Message text is empty', 400);

  const now = new Date().toISOString();

  // Mark draft as saved
  await DB.prepare(
    `UPDATE kpsc_whatsapp_drafts SET message_text=?, status='saved', updated_at=? WHERE id=?`
  ).bind(messageText, now, id).run();

  // Mark used agenda notes as used
  const agendaItems = safeJsonParse(existing.agenda_items_json, []);
  const noteIds = agendaItems.filter(i => i && typeof i === 'object' && i.noteId).map(i => i.noteId);
  for (const noteId of noteIds) {
    try {
      await DB.prepare(`UPDATE kpsc_agenda_notes SET is_used=1, updated_at=? WHERE id=?`).bind(now, noteId).run();
    } catch { /* ignore */ }
  }

  // Auto-create a meeting draft if not already linked
  let linkedMeetingId = existing.linked_meeting_id || '';
  if (!linkedMeetingId) {
    const meetingId = newId('AIM-');
    // Build a clean plain-text agenda from the selected agenda items (not the WhatsApp message).
    // The meeting's agenda_text field should hold the structured agenda, while message_text
    // holds the WhatsApp notification (which includes greetings, emojis, and formatting).
    const agendaForMeeting = agendaItems.map((item, i) => {
      const label = typeof item === 'string' ? item : (item.topic || String(item));
      return `${i + 1}. ${label}`;
    }).join('\n');
    const meetingTitle = body.meetingTitle || String(existing.meeting_title || '').trim()
      || ('KPSC Meeting – ' + (existing.meeting_date || now.slice(0, 10)));
    await DB.prepare(`
      INSERT OR IGNORE INTO ai_secretary_meetings
        (id,title,meeting_type,meeting_date,status,participants_json,transcript_text,agenda_text,created_by,created_by_account_id,started_at,created_at,scheduled_for)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).bind(
      meetingId,
      meetingTitle,
      'routine',
      existing.meeting_date || now.slice(0, 10),
      'draft',
      JSON.stringify([]),
      '',
      agendaForMeeting,
      auth?.name || '',
      auth?.id || '',
      '',
      now,
      existing.meeting_date ? (existing.meeting_date + 'T' + (existing.meeting_time || '09:00') + ':00') : null,
    ).run();
    linkedMeetingId = meetingId;
    await DB.prepare(`UPDATE kpsc_whatsapp_drafts SET linked_meeting_id=?, updated_at=? WHERE id=?`)
      .bind(linkedMeetingId, now, id).run();
  }

  const row = await DB.prepare(`SELECT * FROM kpsc_whatsapp_drafts WHERE id=?`).bind(id).first();
  return ok({ ...whatsappDraftFromRow(row), linkedMeetingId });
}

// ── Post-Meeting Agenda Outcomes ─────────────────────────────────────

async function saveAgendaOutcomes(DB, draftId, body) {
  // Accepts { outcomes: [{ topic, status: 'resolved'|'carry_forward'|'not_discussed' }] }
  const existing = await DB.prepare(`SELECT * FROM kpsc_whatsapp_drafts WHERE id=?`).bind(draftId).first();
  if (!existing) return err('Draft not found', 404);
  const outcomes = Array.isArray(body.outcomes) ? body.outcomes : [];
  const now = new Date().toISOString();
  await DB.prepare(
    `UPDATE kpsc_whatsapp_drafts SET agenda_outcomes_json=?, status='finalized', updated_at=? WHERE id=?`
  ).bind(JSON.stringify(outcomes), now, draftId).run();

  // Increment usage_count on referenced agenda notes so recurring items build their frequency score
  const agendaItems = safeJsonParse(existing.agenda_items_json, []);
  for (const item of agendaItems) {
    if (item && typeof item === 'object' && item.noteId) {
      try {
        await DB.prepare(
          `UPDATE kpsc_agenda_notes SET usage_count = usage_count + 1, updated_at=? WHERE id=?`
        ).bind(now, item.noteId).run();
      } catch { /* safe */ }
    }
  }

  // Feature 8: Post-meeting action item SMS to assignees (fire-and-forget)
  if (Array.isArray(body.actionItems) && body.actionItems.length > 0) {
    try {
      const t = await getTermiiSettings(DB);
      if (t.apiKey && t.actionitemSms) {
        // Load members for phone lookup by name
        const membersRow = await DB.prepare(`SELECT value FROM settings WHERE key='kpsc_members'`).first();
        const members = membersRow?.value ? JSON.parse(membersRow.value) : [];
        const phoneByName = new Map();
        for (const m of (Array.isArray(members) ? members : [])) {
          if (m?.name && m?.phone) phoneByName.set(String(m.name).toLowerCase().trim(), String(m.phone).trim());
        }
        const meetingTitle = existing.meeting_title || 'the recent KPSC meeting';
        const dueDate = existing.meeting_date ? new Date(existing.meeting_date + 'T12:00:00') : null;
        for (const item of body.actionItems) {
          const assignee = String(item?.assignee || '').trim();
          const task     = String(item?.task     || '').trim();
          const due      = String(item?.dueDate  || item?.due_date || '').trim();
          if (!assignee || !task) continue;
          const phone = phoneByName.get(assignee.toLowerCase());
          if (!phone) continue;
          const dueText = due ? ` by ${due}` : '';
          const msg = `Dear ${assignee}, you were assigned an action item from ${meetingTitle}: "${task}"${dueText}. Please ensure timely completion. — RCCG Kingdom Parish Secretary`;
          const aiResult = await sendTermiiSms(t.apiKey, t.senderId, phone, msg, t.channel);
          const aiNow = new Date();
          if (aiResult.ok) {
            await DB.prepare(
              `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
            ).bind(newId('krm'), '', 'sms', msg, 'sent', 'pending', aiResult.messageId || '', 'actionitem', aiNow.getUTCFullYear(), aiNow.getUTCMonth() + 1, 'auto', aiNow.toISOString(), phone).run().catch(() => {});
          } else {
            await DB.prepare(
              `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone,error_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
            ).bind(newId('krm'), '', 'sms', msg, 'failed', '', '', 'actionitem', aiNow.getUTCFullYear(), aiNow.getUTCMonth() + 1, 'auto', aiNow.toISOString(), phone, String(aiResult.error || 'Termii send failed')).run().catch(() => {});
          }
        }
      }
    } catch { /* swallow — SMS failure must not break outcome saving */ }
  }

  const row = await DB.prepare(`SELECT * FROM kpsc_whatsapp_drafts WHERE id=?`).bind(draftId).first();
  return ok({ ...whatsappDraftFromRow(row), carryForwardItems: outcomes.filter(o => o.status === 'carry_forward' || o.status === 'not_discussed') });
}

// ── FEATURE 1: TERMII DELIVERY STATUS WEBHOOK ────────────────────────────
/**
 * Map a raw Termii status string — either the SMPP-style DLR codes used in
 * the webhook callback ("DELIVRD", "EXPIRED", "REJECTD", "UNDELIV",
 * "DNDACTIVE") or the human-readable strings used by the Insights/Search
 * API ("Delivered", "DND Active on Phone Number") — to our internal
 * 'delivered' | 'failed' | 'dnd' vocabulary. Uses substring matching so
 * either style resolves correctly; returns '' for anything unrecognized
 * so callers can leave the row's status untouched rather than guessing.
 */
function normalizeTermiiDeliveryStatus(raw) {
  const s = String(raw || '').toLowerCase().trim();
  if (!s) return '';
  if (s.includes('dnd')) return 'dnd';
  if (s.includes('undeliver') || s.includes('expired') || s.includes('reject') || s.includes('fail')) return 'failed';
  if (s.includes('deliver')) return 'delivered'; // matches DELIVRD, "Delivered", etc.
  return '';
}

/**
 * POST /api/termii-webhook
 * Termii calls this when a delivery status is available.
 * Expected payload: { message_id, status, ... }
 * status values: 'DND' | 'delivered' | 'sent' | 'failed'
 */
async function handleTermiiWebhook(DB, body, request, env) {
  // HMAC-SHA512 signature verification
  const webhookSecret = String(env?.TERMII_WEBHOOK_SECRET || '').trim();
  if (webhookSecret) {
    const signature = String(request?.headers?.get('x-termii-signature') || '').trim();
    // Get raw body text for HMAC computation (body was already parsed, so re-read via clone)
    let rawBodyText = '';
    try {
      rawBodyText = await request.clone().text();
    } catch (_) {
      rawBodyText = JSON.stringify(body || {});
    }
    const encoder = new TextEncoder();
    const keyData = encoder.encode(webhookSecret);
    const msgData = encoder.encode(rawBodyText);
    const cryptoKey = await crypto.subtle.importKey('raw', keyData, { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
    const sigBuffer = await crypto.subtle.sign('HMAC', cryptoKey, msgData);
    const computedHex = Array.from(new Uint8Array(sigBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');
    if (!constantTimeEqual(signature, computedHex)) return err('Invalid signature', 401);
  } else {
    console.warn('TERMII_WEBHOOK_SECRET is not configured — skipping webhook signature verification');
  }

  // Heartbeat: record that Termii reached our webhook (proves DLRs are wired up).
  try {
    await DB.prepare(`INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .bind('kpsc_termii_webhook_last_seen', new Date().toISOString()).run();
  } catch { /* best-effort */ }

  const messageId    = String(body?.message_id || body?.messageId || '').trim();
  const rawStatusOriginal = String(body?.status || '').trim();
  const rawStatus    = rawStatusOriginal.toLowerCase();
  if (!messageId) return ok({ ok: true, ignored: true, reason: 'no message_id' });

  const deliveryStatus = normalizeTermiiDeliveryStatus(rawStatus) || rawStatus || 'unknown';

  // Update kpsc_reminders row that has this message_id — keep Termii's exact wording
  // (delivery_status_raw) alongside our normalized bucket (delivery_status).
  const { meta } = await DB.prepare(
    `UPDATE kpsc_reminders SET delivery_status=?, delivery_status_raw=? WHERE message_id=? AND message_id != ''`
  ).bind(deliveryStatus, rawStatusOriginal, messageId).run();

  // Feature 2: If DND, auto-flag the partner so future sends are skipped
  if (deliveryStatus === 'dnd' && meta?.changes > 0) {
    const row = await DB.prepare(`SELECT partner_id FROM kpsc_reminders WHERE message_id=? LIMIT 1`).bind(messageId).first();
    if (row?.partner_id) {
      await DB.prepare(`UPDATE kpsc_partners SET dnd_flagged=1, updated_at=? WHERE id=?`)
        .bind(new Date().toISOString(), row.partner_id).run();
    }
  }

  return ok({ ok: true, messageId, deliveryStatus, updated: meta?.changes || 0 });
}

/**
 * Backfill: look up the real delivery status of previously-sent SMS that
 * never resolved to a terminal status (this covers messages that were sent
 * before the DLR status-mapping fix, whose raw unmapped status — e.g.
 * "delivrd" — never matched 'delivered'/'failed'/'dnd' and so stayed
 * stuck showing "Sent"). Queries Termii's per-message status lookup
 * (Search API: GET /api/sms/inbox?message_id=...) for each stuck row and
 * updates delivery_status when Termii reports a terminal outcome.
 *
 * Capped at 40 rows per call (Cloudflare Workers subrequest limits) — the
 * caller can invoke again to keep working through a larger backlog.
 */
async function reconcileSmsDeliveryStatus(DB) {
  const t = await getTermiiSettings(DB);
  if (!t.apiKey) return { ok: false, error: 'Termii API key not configured' };

  // Fair rotation: prioritize whichever rows have gone longest without being checked
  // (never-checked rows first, via the empty string sorting before any timestamp).
  // This way every row — new or old — eventually gets a turn, instead of one end of
  // the backlog permanently crowding out the other whenever there are more than 40
  // unresolved rows.
  const { results: rows } = await DB.prepare(`
    SELECT id, message_id FROM kpsc_reminders
    WHERE status='sent' AND message_id != ''
      AND (delivery_status IS NULL OR delivery_status NOT IN ('delivered','failed','dnd'))
    ORDER BY COALESCE(delivery_checked_at, '') ASC
    LIMIT 40
  `).all();

  if (!rows || !rows.length) return { ok: true, checked: 0, updated: 0, stillPending: 0 };

  let updated = 0, stillPending = 0;
  const checkedAt = new Date().toISOString();
  for (const row of rows) {
    try {
      const resp = await fetch(`https://api.ng.termii.com/api/sms/inbox?api_key=${encodeURIComponent(t.apiKey)}&message_id=${encodeURIComponent(row.message_id)}`);
      const data = await resp.json().catch(() => ({}));
      const entry = Array.isArray(data?.data) ? data.data[0] : (Array.isArray(data) ? data[0] : data?.data);
      const rawStatusOriginal = String(entry?.status || '').trim();
      const mapped = normalizeTermiiDeliveryStatus(rawStatusOriginal);
      if (mapped) {
        await DB.prepare(`UPDATE kpsc_reminders SET delivery_status=?, delivery_status_raw=?, delivery_checked_at=? WHERE id=?`).bind(mapped, rawStatusOriginal, checkedAt, row.id).run();
        updated++;
        if (mapped === 'dnd') {
          const rem = await DB.prepare(`SELECT partner_id FROM kpsc_reminders WHERE id=?`).bind(row.id).first();
          if (rem?.partner_id) {
            await DB.prepare(`UPDATE kpsc_partners SET dnd_flagged=1, updated_at=? WHERE id=?`)
              .bind(new Date().toISOString(), rem.partner_id).run();
          }
        }
      } else {
        // Termii hasn't reached a terminal status we recognize yet — still record
        // whatever it's currently reporting (e.g. "PROCESSING", "SUBMITTED") so the
        // log can show the real state instead of a blank "awaiting" forever, and
        // stamp delivery_checked_at so this row cycles to the back of the queue.
        await DB.prepare(`UPDATE kpsc_reminders SET delivery_status_raw=?, delivery_checked_at=? WHERE id=?`).bind(rawStatusOriginal, checkedAt, row.id).run();
        stillPending++;
      }
    } catch (_) {
      // Still stamp delivery_checked_at even on a fetch error — otherwise a row that
      // keeps failing to look up would jump the queue on every call and block the rest.
      await DB.prepare(`UPDATE kpsc_reminders SET delivery_checked_at=? WHERE id=?`).bind(checkedAt, row.id).run().catch(() => {});
      stillPending++;
    }
  }
  return { ok: true, checked: rows.length, updated, stillPending };
}

// ── FEATURE 13: TERMII BALANCE MONITOR ───────────────────────────────────
async function getTermiiBalance(DB) {
  const t = await getTermiiSettings(DB);
  if (!t.apiKey) return err('Termii API key not configured', 400);
  try {
    const resp = await fetch(`https://api.ng.termii.com/api/get-balance?api_key=${encodeURIComponent(t.apiKey)}`);
    const data = await resp.json().catch(() => ({}));
    const balance = data?.data?.balance ?? data?.balance ?? null;
    const currency = data?.data?.currency ?? data?.currency ?? 'NGN';
    return ok({ ok: true, balance, currency });
  } catch (e) {
    return err(`Failed to fetch Termii balance: ${e.message}`);
  }
}

// ── FEATURE 14: TEST SMS ──────────────────────────────────────────────────
async function sendTestSms(DB, body, sentBy) {
  const phone   = String(body?.phone   || '').trim();
  const message = String(body?.message || '').trim() || 'Test SMS from RCCG Kingdom Parish portal. If you received this, your Termii integration is working correctly. 🎉';
  if (!phone) return err('phone is required', 400);
  const t = await getTermiiSettings(DB);
  if (!t.apiKey) return err('Termii API key not configured. Please add it in Settings → SMS.', 400);
  const result = await sendTermiiSms(t.apiKey, t.senderId, phone, message, t.channel);
  const now = new Date().toISOString();
  if (result.ok) {
    await DB.prepare(
      `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(newId('krm'), '', 'sms', message, 'sent', 'pending', result.messageId || '', 'test', new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, sentBy || '', now, phone).run().catch(() => {});
    return ok({ ok: true, message: `Test SMS sent successfully to ${phone}.` });
  }
  await DB.prepare(
    `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone,error_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(newId('krm'), '', 'sms', message, 'failed', '', '', 'test', new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, sentBy || '', now, phone, String(result.error || 'Termii send failed')).run().catch(() => {});
  return ok({ ok: false, error: result.error || 'Termii returned an error. Check your API key and sender ID.' });
}

// ── FEATURE 12: SMS ANALYTICS ─────────────────────────────────────────────
async function getSmsAnalytics(DB, url) {
  const year  = parseInt(url.searchParams.get('year')  || String(new Date().getUTCFullYear()), 10);
  const month = parseInt(url.searchParams.get('month') || String(new Date().getUTCMonth() + 1), 10);

  // Totals this month
  const totals = await DB.prepare(`
    SELECT
      COUNT(*) AS total_sent,
      SUM(CASE WHEN delivery_status='delivered' THEN 1 ELSE 0 END) AS delivered,
      SUM(CASE WHEN delivery_status='failed'    THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN delivery_status='dnd'       THEN 1 ELSE 0 END) AS dnd,
      SUM(CASE WHEN reminder_type='welcome'     THEN 1 ELSE 0 END) AS welcome,
      SUM(CASE WHEN reminder_type='payment'     THEN 1 ELSE 0 END) AS payment,
      SUM(CASE WHEN reminder_type='reminder'    THEN 1 ELSE 0 END) AS reminder,
      SUM(CASE WHEN reminder_type='new_month'   THEN 1 ELSE 0 END) AS new_month,
      SUM(CASE WHEN reminder_type='anniversary' THEN 1 ELSE 0 END) AS anniversary,
      SUM(CASE WHEN reminder_type='milestone'   THEN 1 ELSE 0 END) AS milestone,
      SUM(CASE WHEN reminder_type='premeeting'  THEN 1 ELSE 0 END) AS premeeting,
      SUM(CASE WHEN reminder_type='actionitem'  THEN 1 ELSE 0 END) AS actionitem,
      SUM(CASE WHEN reminder_type='deadline'    THEN 1 ELSE 0 END) AS deadline,
      SUM(CASE WHEN reminder_type='bulk'        THEN 1 ELSE 0 END) AS bulk
    FROM kpsc_reminders WHERE year=? AND month=?
  `).bind(year, month).first();

  // DND-flagged partners count
  const dndPartners = await DB.prepare(
    `SELECT COUNT(*) AS cnt FROM kpsc_partners WHERE COALESCE(dnd_flagged,0)=1 AND COALESCE(deleted_at,'')=''`
  ).first();

  // Monthly trend (last 6 months)
  const trend = [];
  for (let i = 5; i >= 0; i--) {
    let ty = year; let tm = month - i;
    if (tm < 1) { tm += 12; ty--; }
    const row = await DB.prepare(
      `SELECT COUNT(*) AS cnt FROM kpsc_reminders WHERE year=? AND month=?`
    ).bind(ty, tm).first();
    trend.push({ year: ty, month: tm, count: Number(row?.cnt || 0) });
  }

  const total = Number(totals?.total_sent || 0);
  const delivered = Number(totals?.delivered || 0);
  const deliveryRate = total > 0 ? Math.round((delivered / total) * 100) : 0;

  return ok({
    year, month, total, deliveryRate,
    delivered,
    failed:     Number(totals?.failed     || 0),
    dnd:        Number(totals?.dnd        || 0),
    byType: {
      welcome:     Number(totals?.welcome     || 0),
      payment:     Number(totals?.payment     || 0),
      reminder:    Number(totals?.reminder    || 0),
      new_month:   Number(totals?.new_month   || 0),
      anniversary: Number(totals?.anniversary || 0),
      milestone:   Number(totals?.milestone   || 0),
      premeeting:  Number(totals?.premeeting  || 0),
      actionitem:  Number(totals?.actionitem  || 0),
      deadline:    Number(totals?.deadline    || 0),
      bulk:        Number(totals?.bulk        || 0),
    },
    dndPartnersTotal: Number(dndPartners?.cnt || 0),
    trend,
  });
}

// ── SMS LOGS / OUTBOX ─────────────────────────────────────────────────────
/**
 * GET /api/kpsc-sms-logs?year=&month=&status=&type=
 * Returns every outgoing SMS attempt for the month (sent / failed / delivered /
 * dnd / pending), the payment-reminder scheduler health (so the user can see
 * whether the cron actually fired and whether today is a send day), and the
 * recent automated-run history with per-run outcomes.
 */
async function getSmsLogs(DB, url) {
  const now = new Date();
  const year  = parseInt(url.searchParams.get('year')  || String(now.getUTCFullYear()), 10);
  const month = parseInt(url.searchParams.get('month') || String(now.getUTCMonth() + 1), 10);
  const statusFilter = String(url.searchParams.get('status') || '').trim().toLowerCase();
  const typeFilter   = String(url.searchParams.get('type')   || '').trim().toLowerCase();

  const clauses = [
    "strftime('%Y', COALESCE(r.sent_at, r.created_at)) = ?",
    "CAST(strftime('%m', COALESCE(r.sent_at, r.created_at)) AS INTEGER) = ?",
  ];
  const binds = [String(year), month];
  if (typeFilter) { clauses.push('r.reminder_type=?'); binds.push(typeFilter); }
  if (statusFilter === 'failed')    clauses.push("r.status='failed'");
  else if (statusFilter === 'skipped') clauses.push("r.status='skipped'");
  else if (statusFilter === 'sent')    clauses.push("r.status='sent'");
  else if (statusFilter === 'delivered') clauses.push("r.delivery_status='delivered'");
  else if (statusFilter === 'dnd')     clauses.push("r.delivery_status='dnd'");
  else if (statusFilter === 'pending') clauses.push("r.status='sent' AND (r.delivery_status IS NULL OR r.delivery_status NOT IN ('delivered','failed','dnd'))");

  const { results } = await DB.prepare(`
    SELECT r.*, p.full_name AS partner_name, p.phone AS partner_phone
    FROM kpsc_reminders r
    LEFT JOIN kpsc_partners p ON p.id = r.partner_id
    WHERE ${clauses.join(' AND ')}
    ORDER BY COALESCE(r.sent_at, r.created_at) DESC
    LIMIT 500
  `).bind(...binds).all();

  // Naira charged per SMS page (configurable; Termii default route ≈ ₦5/page).
  const nairaPerPage = await getSmsNairaPerPage(DB);

  // Messages aimed at committee members and staff carry no partner_id, so the
  // join above leaves them nameless and the log would only say "Committee SMS".
  // Look the recipient up by destination number instead.
  const needsLookup = (results || []).some(row => !row.partner_name && (row.phone || '').trim());
  const nameByPhone = needsLookup ? await buildRecipientNameIndex(DB) : new Map();

  const logs = (results || []).map(row => {
    const status = row.status || 'sent';
    const seg = smsPagesInfo(row.message || '');
    // Only successfully-submitted messages are billed by Termii.
    const charged = status === 'sent';
    const phone = row.phone || row.partner_phone || '';
    return {
      id: row.id,
      partnerId: row.partner_id,
      partnerName: row.partner_name || '',
      recipientName: row.partner_name || nameByPhone.get(normalizeNgPhone(phone)) || '',
      phone,
      channel: row.channel || 'sms',
      message: row.message || '',
      messageId: row.message_id || '',
      status,
      deliveryStatus: row.delivery_status || '',
      deliveryStatusRaw: row.delivery_status_raw || '',
      errorText: row.error_text || '',
      reminderType: row.reminder_type || 'reminder',
      sentBy: row.sent_by || '',
      sentAt: row.sent_at || '',
      createdAt: row.created_at || '',
      retryable: (status === 'failed' || status === 'skipped'),
      pages: seg.pages,
      encoding: seg.encoding,
      cost: charged ? seg.pages * nairaPerPage : 0,
    };
  });

  // Month-wide status counts (independent of the active filter).
  const counts = await DB.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status='sent'   THEN 1 ELSE 0 END) AS sent,
      SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN status='skipped' THEN 1 ELSE 0 END) AS skipped,
      SUM(CASE WHEN delivery_status='delivered' THEN 1 ELSE 0 END) AS delivered,
      SUM(CASE WHEN delivery_status='dnd' THEN 1 ELSE 0 END) AS dnd,
      SUM(CASE WHEN status='sent' AND (delivery_status IS NULL OR delivery_status NOT IN ('delivered','failed','dnd')) THEN 1 ELSE 0 END) AS pending
    FROM kpsc_reminders
    WHERE strftime('%Y', COALESCE(sent_at, created_at)) = ?
      AND CAST(strftime('%m', COALESCE(sent_at, created_at)) AS INTEGER) = ?
  `).bind(String(year), month).first();

  // Month spend: sum SMS pages across every billed (status='sent') message.
  // Computed in JS so the GSM-7/Unicode segment logic matches the per-row cost.
  let monthPages = 0;
  try {
    const { results: sentMsgs } = await DB.prepare(
      `SELECT message FROM kpsc_reminders
       WHERE strftime('%Y', COALESCE(sent_at, created_at)) = ?
         AND CAST(strftime('%m', COALESCE(sent_at, created_at)) AS INTEGER) = ?
         AND status='sent'`
    ).bind(String(year), month).all();
    for (const r of (sentMsgs || [])) monthPages += smsPagesInfo(r.message || '').pages;
  } catch { /* best-effort */ }
  const monthCost = monthPages * nairaPerPage;

  // Termii wallet balance (best-effort — network call may fail).
  let wallet = { balance: null, currency: 'NGN', error: null };
  try {
    const t0 = await getTermiiSettings(DB);
    if (t0.apiKey) {
      const resp = await fetch(`https://api.ng.termii.com/api/get-balance?api_key=${encodeURIComponent(t0.apiKey)}`);
      const data = await resp.json().catch(() => ({}));
      wallet.balance = data?.data?.balance ?? data?.balance ?? null;
      wallet.currency = data?.data?.currency ?? data?.currency ?? 'NGN';
    }
  } catch (e) { wallet.error = 'Could not reach Termii to fetch balance'; }
  const pagesRemaining = (wallet.balance != null && nairaPerPage > 0) ? Math.floor(Number(wallet.balance) / nairaPerPage) : null;

  // Delivery-report webhook diagnostics: the exact URL to register in Termii,
  // plus when (if ever) Termii last delivered a report to us. A "never" here is
  // the usual reason statuses stay stuck on "Sent / awaiting delivery".
  const webhookUrl = `${url.origin}/api/termii-webhook`;
  let webhookLastSeen = null;
  try {
    const wh = await DB.prepare(`SELECT value FROM settings WHERE key='kpsc_termii_webhook_last_seen'`).first();
    if (wh?.value) webhookLastSeen = wh.value;
  } catch { /* ignore */ }

  // Scheduler health for the payment-reminder cron.
  const t = await getTermiiSettings(DB);
  const dayInfo = reminderSendDayInfo(now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate(), t.reminderMode || 'day_of_month', t.reminderFreq, t.reminderDay);
  // Next send day (this month if still ahead, else first send day next month).
  const todayDom = now.getUTCDate();
  let nextSendDay = (dayInfo.sendDays || []).filter(d => d >= todayDom).sort((a, b) => a - b)[0];
  let nextSendLabel;
  if (nextSendDay) {
    nextSendLabel = `${MONTH_NAMES_FULL[now.getUTCMonth()]} ${nextSendDay}, ${now.getUTCFullYear()}`;
  } else {
    let ny = now.getUTCFullYear(), nm = now.getUTCMonth() + 2;
    if (nm > 12) { nm = 1; ny++; }
    const nextInfo = reminderSendDayInfo(ny, nm, 1, t.reminderMode || 'day_of_month', t.reminderFreq, t.reminderDay);
    const nd = (nextInfo.sendDays || [])[0];
    nextSendLabel = nd ? `${MONTH_NAMES_FULL[nm - 1]} ${nd}, ${ny}` : '—';
  }

  let heartbeat = null;
  try {
    const hb = await DB.prepare(`SELECT value FROM settings WHERE key='kpsc_cron_heartbeat_reminder'`).first();
    if (hb?.value) heartbeat = JSON.parse(hb.value);
  } catch { /* ignore */ }

  // Staleness is the alarm that was missing: the scheduler stopped reaching the
  // app on 3 Jul 2026 and nothing said so, so two months of reminders were lost
  // while the page still cheerfully showed a "last ran" date. The scheduler is
  // meant to poll every 30 min and GitHub drops a good share of those ticks, so
  // only a gap of several hours is treated as broken.
  const HEARTBEAT_STALE_HOURS = 6;
  const hbAgeMins = heartbeat?.at && !isNaN(new Date(heartbeat.at))
    ? Math.round((now.getTime() - new Date(heartbeat.at).getTime()) / 60000)
    : null;
  const heartbeatStale = hbAgeMins == null || hbAgeMins > HEARTBEAT_STALE_HOURS * 60;

  const { results: runRows } = await DB.prepare(`
    SELECT * FROM kpsc_cron_runs WHERE job='reminder-sms' ORDER BY ran_at DESC LIMIT 15
  `).all();
  const runs = (runRows || []).map(r => ({
    id: r.id, ranAt: r.ran_at, isSendDay: !!r.is_send_day, windowOk: !!r.window_ok,
    sent: Number(r.sent || 0), failed: Number(r.failed || 0), skipped: Number(r.skipped || 0),
    total: Number(r.total || 0), trigger: r.trigger || 'cron', reason: r.reason || '',
  }));

  return ok({
    year, month,
    logs,
    counts: {
      total:     Number(counts?.total     || 0),
      sent:      Number(counts?.sent      || 0),
      failed:    Number(counts?.failed    || 0),
      skipped:   Number(counts?.skipped   || 0),
      delivered: Number(counts?.delivered || 0),
      dnd:       Number(counts?.dnd       || 0),
      pending:   Number(counts?.pending   || 0),
    },
    wallet: {
      balance: wallet.balance,
      currency: wallet.currency,
      pagesRemaining,
      nairaPerPage,
      error: wallet.error,
    },
    cost: { monthPages, monthCost, nairaPerPage },
    webhook: { url: webhookUrl, lastSeen: webhookLastSeen },
    scheduler: {
      apiKeyConfigured: !!t.apiKey,
      mode: t.reminderMode || 'day_of_month',
      freq: t.reminderFreq,
      reminderDay: t.reminderDay,
      scheduleLabel: dayInfo.label,
      isSendDayToday: dayInfo.isSendDay,
      nextSendLabel,
      sendWindow: `${t.sendWindowStart}–${t.sendWindowEnd} WAT`,
      withinWindowNow: isWithinSendWindow(t),
      heartbeat,
      heartbeatStale,
      heartbeatAgeMins: hbAgeMins,
      heartbeatStaleAfterHours: HEARTBEAT_STALE_HOURS,
    },
    runs,
  });
}

/**
 * POST /api/kpsc-sms-retry  { id }
 * Re-sends a single failed/skipped reminder row through Termii. On success the
 * row is flipped to 'sent' (so it leaves the retry queue); on failure the error
 * text is refreshed.
 */
// Message types whose recipients are committee members / staff rather than
// partners — these send under the Members & Staff sender ID.
const MEMBER_DIRECTED_SMS_TYPES = new Set([
  'committee', 'bulk', 'premeeting', 'actionitem', 'deadline', 'scheduled', 'test',
]);

async function retrySmsLog(DB, body, auth) {
  const id = String(body?.id || '').trim();
  if (!id) return err('id is required', 400);
  const row = await DB.prepare(`SELECT * FROM kpsc_reminders WHERE id=?`).bind(id).first();
  if (!row) return err('SMS log entry not found', 404);
  if (row.status === 'sent') return ok({ ok: true, alreadySent: true });

  const t = await getTermiiSettings(DB);
  if (!t.apiKey) return err('Termii API key not configured', 400);

  // Resolve the destination number (logged number first, else current partner phone).
  let phone = String(row.phone || '').trim();
  if (!phone && row.partner_id) {
    const p = await DB.prepare(`SELECT phone FROM kpsc_partners WHERE id=?`).bind(row.partner_id).first();
    phone = String(p?.phone || '').trim();
  }
  if (!phone) return err('No destination phone number on this entry', 400);

  // Retry from the same sender ID the original send used: messages aimed at
  // members/staff go out under the Members & Staff sender, partner messages
  // under the partner sender (falling back to the shared one when unset).
  const rsid = MEMBER_DIRECTED_SMS_TYPES.has(String(row.reminder_type || '').toLowerCase())
    ? t.senderId
    : (t.partnerSenderId || t.senderId);
  const result = await sendTermiiSms(t.apiKey, rsid, phone, row.message || '', t.channel);
  const now = new Date().toISOString();
  if (result.ok) {
    // Clear delivery_status_raw/delivery_checked_at too — otherwise stale wording
    // from a prior failed attempt could briefly linger next to the new "pending" state.
    await DB.prepare(
      `UPDATE kpsc_reminders SET status='sent', delivery_status='pending', delivery_status_raw='', delivery_checked_at='', message_id=?, error_text='', sent_by=?, sent_at=?, phone=? WHERE id=?`
    ).bind(result.messageId || '', auth?.name || 'manual-retry', now, phone, id).run();
    if (row.partner_id) {
      await DB.prepare(`UPDATE kpsc_partners SET last_sms_sent_at=? WHERE id=?`).bind(now, row.partner_id).run();
    }
    return ok({ ok: true, retried: true, status: 'sent' });
  }
  await DB.prepare(
    `UPDATE kpsc_reminders SET status='failed', delivery_status='', delivery_status_raw='', delivery_checked_at='', error_text=?, sent_at=?, phone=? WHERE id=?`
  ).bind(String(result.error || 'Termii send failed'), now, phone, id).run();
  return ok({ ok: false, retried: true, status: 'failed', error: result.error || 'Termii send failed' });
}

// ── FEATURE 11: SMS TEMPLATES LIBRARY ────────────────────────────────────
async function getSmsTemplates(DB) {
  const { results } = await DB.prepare(
    `SELECT * FROM kpsc_sms_templates ORDER BY name ASC`
  ).all();
  return ok((results || []).map(r => ({
    id: r.id, name: r.name, body: r.body,
    createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
  })));
}
async function createSmsTemplate(DB, data, auth) {
  const name = String(data?.name || '').trim();
  const body = String(data?.body || '').trim();
  if (!name) return err('name is required', 400);
  if (!body) return err('body is required', 400);
  const id = newId('SMST-');
  const now = new Date().toISOString();
  await DB.prepare(
    `INSERT INTO kpsc_sms_templates (id,name,body,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)`
  ).bind(id, name, body, auth?.name || '', now, now).run();
  return ok({ id, name, body, createdBy: auth?.name || '', createdAt: now, updatedAt: now });
}
async function updateSmsTemplate(DB, id, data) {
  const existing = await DB.prepare(`SELECT * FROM kpsc_sms_templates WHERE id=?`).bind(id).first();
  if (!existing) return err('Template not found', 404);
  const name = data?.name !== undefined ? String(data.name || '').trim() : existing.name;
  const body = data?.body !== undefined ? String(data.body || '').trim() : existing.body;
  if (!name) return err('name is required', 400);
  if (!body) return err('body is required', 400);
  const now = new Date().toISOString();
  await DB.prepare(`UPDATE kpsc_sms_templates SET name=?,body=?,updated_at=? WHERE id=?`).bind(name, body, now, id).run();
  return ok({ id, name, body, createdBy: existing.created_by || '', createdAt: existing.created_at, updatedAt: now });
}
async function deleteSmsTemplate(DB, id) {
  const existing = await DB.prepare(`SELECT id FROM kpsc_sms_templates WHERE id=?`).bind(id).first();
  if (!existing) return err('Template not found', 404);
  await DB.prepare(`DELETE FROM kpsc_sms_templates WHERE id=?`).bind(id).run();
  return ok({ deleted: id });
}

// ── FEATURE 10: SCHEDULED SMS BLAST ──────────────────────────────────────
async function getScheduledSms(DB) {
  const { results } = await DB.prepare(
    `SELECT * FROM kpsc_scheduled_sms ORDER BY send_at ASC`
  ).all();
  return ok((results || []).map(r => ({
    id: r.id, message: r.message, sendAt: r.send_at,
    recipients: r.recipients, status: r.status,
    sentCount: Number(r.sent_count || 0), failedCount: Number(r.failed_count || 0),
    createdBy: r.created_by, createdAt: r.created_at,
  })));
}
async function createScheduledSms(DB, data, auth) {
  const message    = String(data?.message    || '').trim();
  const sendAt     = String(data?.sendAt     || '').trim();
  const recipients = String(data?.recipients || 'all_members').trim();
  if (!message)    return err('message is required', 400);
  if (!sendAt)     return err('sendAt is required (ISO 8601 datetime)', 400);
  const id  = newId('SSCH-');
  const now = new Date().toISOString();
  await DB.prepare(
    `INSERT INTO kpsc_scheduled_sms (id,message,send_at,recipients,status,created_by,created_at) VALUES (?,?,?,?,?,?,?)`
  ).bind(id, message, sendAt, recipients, 'pending', auth?.name || '', now).run();
  return ok({ id, message, sendAt, recipients, status: 'pending', createdBy: auth?.name || '', createdAt: now });
}
async function deleteScheduledSms(DB, id) {
  const existing = await DB.prepare(`SELECT id FROM kpsc_scheduled_sms WHERE id=?`).bind(id).first();
  if (!existing) return err('Scheduled SMS not found', 404);
  await DB.prepare(`DELETE FROM kpsc_scheduled_sms WHERE id=?`).bind(id).run();
  return ok({ deleted: id });
}

// ── FEATURE 4: PARTNER ANNIVERSARY SMS ───────────────────────────────────
/**
 * POST /api/internal/run-anniversary-sms
 * Checks active partners whose start_date anniversary is today and sends a celebratory SMS.
 */
async function runAnniversarySms(DB, env, request) {
  const authErr = requireCronSecret(env, request);
  if (authErr) return authErr;

  const t = await getTermiiSettings(DB);
  if (!t.apiKey || !t.anniversarySms) return ok({ ok: true, skipped: true, reason: 'Anniversary SMS disabled or no Termii key' });

  if (!isWithinSendWindow(t)) {
    return ok({ ok: true, skipped: true, reason: `Outside send window (${t.sendWindowStart}–${t.sendWindowEnd} WAT)` });
  }

  const now = new Date();
  const todayMM = String(now.getUTCMonth() + 1).padStart(2, '0');
  const todayDD = String(now.getUTCDate()).padStart(2, '0');
  const currentYear = now.getUTCFullYear();

  // Match partners whose start_date day+month equals today
  const { results: partners } = await DB.prepare(`
    SELECT id, full_name, phone, start_date
    FROM kpsc_partners
    WHERE COALESCE(deleted_at,'')='' AND status='active' AND phone != ''
      AND COALESCE(opted_out,0)=0 AND COALESCE(dnd_flagged,0)=0
      AND start_date != ''
  `).all();

  let sent = 0;
  let failed = 0;
  for (const p of (partners || [])) {
    const sd = String(p.start_date || '');
    if (!sd || sd.length < 7) continue;
    // start_date stored as YYYY-MM-DD
    const sdMM = sd.slice(5, 7);
    const sdDD = sd.slice(8, 10);
    if (sdMM !== todayMM || sdDD !== todayDD) continue;
    const startYear = parseInt(sd.slice(0, 4), 10);
    const yearsOfPartnership = currentYear - startYear;
    if (yearsOfPartnership < 1) continue; // skip if it's their first year (welcome SMS already sent)
    const ordinal = yearsOfPartnership === 1 ? '1st' : yearsOfPartnership === 2 ? '2nd' : yearsOfPartnership === 3 ? '3rd' : `${yearsOfPartnership}th`;
    const msg = t.anniversaryText
      .replace(/\{\{name\}\}/g, p.full_name)
      .replace(/\{\{ordinal\}\}/g, ordinal)
      .replace(/\{\{years\}\}/g, String(yearsOfPartnership));
    const asid = t.partnerSenderId || t.senderId;
    const result = await sendTermiiSms(t.apiKey, asid, p.phone, msg, t.channel);
    const anNow = new Date().toISOString();
    if (result.ok) {
      sent++;
      await DB.prepare(
        `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(newId('krm'), p.id, 'sms', msg, 'sent', 'pending', result.messageId || '', 'anniversary', currentYear, now.getUTCMonth() + 1, 'cron', anNow, p.phone).run().catch(() => {});
    } else {
      failed++;
      await DB.prepare(
        `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone,error_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(newId('krm'), p.id, 'sms', msg, 'failed', '', '', 'anniversary', currentYear, now.getUTCMonth() + 1, 'cron', anNow, p.phone, String(result.error || 'Termii send failed')).run().catch(() => {});
    }
  }
  return ok({ ok: true, sent, failed, total: sent + failed });
}

// ── FEATURE 7: PRE-MEETING MEMBER SMS ────────────────────────────────────
/**
 * POST /api/internal/run-premeeting-sms
 * Sends SMS to all committee members 24 hours before a scheduled meeting.
 */
async function runPremeetingSms(DB, env, request) {
  const authErr = requireCronSecret(env, request);
  if (authErr) return authErr;

  const t = await getTermiiSettings(DB);
  if (!t.apiKey || !t.premeetingSms) return ok({ ok: true, skipped: true, reason: 'Pre-meeting SMS disabled or no Termii key' });

  if (!isWithinSendWindow(t)) {
    return ok({ ok: true, skipped: true, reason: `Outside send window (${t.sendWindowStart}–${t.sendWindowEnd} WAT)` });
  }

  // Find meetings scheduled between now+23h and now+25h (24h window, ±1h tolerance)
  const { results: meetings } = await DB.prepare(`
    SELECT id, title, scheduled_for, venue
    FROM ai_secretary_meetings
    WHERE scheduled_for IS NOT NULL
      AND COALESCE(deleted_at,'')=''
      AND datetime(replace(scheduled_for, 'T', ' ')) BETWEEN datetime('now', '+23 hours') AND datetime('now', '+25 hours')
  `).all();

  if (!meetings || meetings.length === 0) return ok({ ok: true, skipped: true, reason: 'No meetings in 24h window' });

  // Load members with phones
  const membersRow = await DB.prepare(`SELECT value FROM settings WHERE key='kpsc_members'`).first();
  const members = membersRow?.value ? JSON.parse(membersRow.value) : [];
  const membersWithPhone = (Array.isArray(members) ? members : []).filter(m => m?.phone);

  if (!membersWithPhone.length) return ok({ ok: true, skipped: true, reason: 'No members with phone numbers' });

  let sent = 0;
  let failed = 0;
  for (const meeting of meetings) {
    const scheduledFor = meeting.scheduled_for || '';
    const meetingDate  = scheduledFor.slice(0, 10);
    const meetingTime  = scheduledFor.slice(11, 16) || '';
    const venueText    = meeting.venue ? ` Venue: ${meeting.venue}.` : '';
    for (const member of membersWithPhone) {
      const msg = t.premeetingText
        .replace(/\{\{name\}\}/g, member.name || '')
        .replace(/\{\{meetingTitle\}\}/g, meeting.title || '')
        .replace(/\{\{meetingDate\}\}/g, meetingDate)
        .replace(/\{\{meetingTime\}\}/g, meetingTime ? ' at ' + meetingTime : '')
        .replace(/\{\{venue\}\}/g, venueText ? venueText + ' ' : '');
      const result = await sendTermiiSms(t.apiKey, t.senderId, member.phone, msg, t.channel);
      const pmNow = new Date();
      if (result.ok) {
        sent++;
        await DB.prepare(
          `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
        ).bind(newId('krm'), '', 'sms', msg, 'sent', 'pending', result.messageId || '', 'premeeting', pmNow.getUTCFullYear(), pmNow.getUTCMonth() + 1, 'cron', pmNow.toISOString(), member.phone).run().catch(() => {});
      } else {
        failed++;
        await DB.prepare(
          `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone,error_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        ).bind(newId('krm'), '', 'sms', msg, 'failed', '', '', 'premeeting', pmNow.getUTCFullYear(), pmNow.getUTCMonth() + 1, 'cron', pmNow.toISOString(), member.phone, String(result.error || 'Termii send failed')).run().catch(() => {});
      }
    }
  }
  return ok({ ok: true, sent, failed, meetings: meetings.length });
}

// ── FEATURE 9: ACTION ITEM DEADLINE REMINDER SMS ──────────────────────────
/**
 * POST /api/internal/run-actionitem-sms
 * Sends reminder SMS to action item assignees whose due date is 3 days away.
 */
async function runActionItemDeadlineSms(DB, env, request) {
  const authErr = requireCronSecret(env, request);
  if (authErr) return authErr;

  const t = await getTermiiSettings(DB);
  if (!t.apiKey || !t.deadlineSms) return ok({ ok: true, skipped: true, reason: 'Action item deadline SMS disabled or no Termii key' });

  if (!isWithinSendWindow(t)) {
    return ok({ ok: true, skipped: true, reason: `Outside send window (${t.sendWindowStart}–${t.sendWindowEnd} WAT)` });
  }

  // Find pending action items due in exactly 3 days (±12h tolerance using date string comparison)
  const threeDaysFromNow = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const { results: items } = await DB.prepare(`
    SELECT id, task, assignee, due_date FROM kpsc_action_items
    WHERE status='pending' AND due_date=? AND assignee != ''
    ORDER BY created_at DESC
  `).bind(threeDaysFromNow).all();

  if (!items || items.length === 0) return ok({ ok: true, skipped: true, reason: 'No action items due in 3 days' });

  // Load members for phone lookup by name
  const membersRow = await DB.prepare(`SELECT value FROM settings WHERE key='kpsc_members'`).first();
  const members = membersRow?.value ? JSON.parse(membersRow.value) : [];
  const phoneByName = new Map();
  for (const m of (Array.isArray(members) ? members : [])) {
    if (m?.name && m?.phone) phoneByName.set(String(m.name).toLowerCase().trim(), String(m.phone).trim());
  }

  let sent = 0;
  let failed = 0;
  for (const item of items) {
    const assignee = String(item.assignee || '').trim();
    const phone = phoneByName.get(assignee.toLowerCase());
    const diNow = new Date();
    if (!phone) {
      failed++;
      await DB.prepare(
        `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone,error_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(newId('krm'), '', 'sms', `[deadline reminder for "${item.task || ''}"]`, 'failed', '', '', 'deadline', diNow.getUTCFullYear(), diNow.getUTCMonth() + 1, 'cron', diNow.toISOString(), '', `No phone number on file for assignee "${assignee}"`).run().catch(() => {});
      continue;
    }
    const msg = t.deadlineText
      .replace(/\{\{name\}\}/g, assignee)
      .replace(/\{\{task\}\}/g, item.task || '')
      .replace(/\{\{dueDate\}\}/g, item.due_date || '');
    const result = await sendTermiiSms(t.apiKey, t.senderId, phone, msg, t.channel);
    if (result.ok) {
      sent++;
      await DB.prepare(
        `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(newId('krm'), '', 'sms', msg, 'sent', 'pending', result.messageId || '', 'deadline', diNow.getUTCFullYear(), diNow.getUTCMonth() + 1, 'cron', diNow.toISOString(), phone).run().catch(() => {});
    } else {
      failed++;
      await DB.prepare(
        `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone,error_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(newId('krm'), '', 'sms', msg, 'failed', '', '', 'deadline', diNow.getUTCFullYear(), diNow.getUTCMonth() + 1, 'cron', diNow.toISOString(), phone, String(result.error || 'Termii send failed')).run().catch(() => {});
    }
  }
  return ok({ ok: true, sent, failed, total: (items || []).length });
}

// ── FEATURE 10: SCHEDULED SMS BLAST CRON ─────────────────────────────────
/**
 * POST /api/internal/run-scheduled-sms
 * Fires any pending scheduled SMS blasts whose send_at has passed.
 */
async function runScheduledSms(DB, env, request) {
  const authErr = requireCronSecret(env, request);
  if (authErr) return authErr;

  const now = new Date();
  const t = await getTermiiSettings(DB);
  if (!t.apiKey) return ok({ ok: true, skipped: true, reason: 'No Termii API key configured' });

  if (!isWithinSendWindow(t)) {
    return ok({ ok: true, skipped: true, reason: `Outside send window (${t.sendWindowStart}–${t.sendWindowEnd} WAT)` });
  }

  const { results: due } = await DB.prepare(`
    SELECT * FROM kpsc_scheduled_sms
    WHERE status='pending' AND send_at <= ? ORDER BY send_at ASC LIMIT 10
  `).bind(now.toISOString()).all();

  if (!due || due.length === 0) return ok({ ok: true, skipped: true, reason: 'No pending scheduled blasts due' });

  // Preload member phones
  const membersRow = await DB.prepare(`SELECT value FROM settings WHERE key='kpsc_members'`).first();
  const members = membersRow?.value ? JSON.parse(membersRow.value) : [];
  const allMemberPhones = (Array.isArray(members) ? members : []).map(m => String(m?.phone || '').trim()).filter(Boolean);

  let processed = 0;
  for (const blast of due) {
    let phones = allMemberPhones;
    if (String(blast.recipients || '').startsWith('[')) {
      try { phones = JSON.parse(blast.recipients); } catch { /* fall back to all */ }
    }
    let sent = 0; let failed = 0;
    const blNow = new Date();
    for (const phone of phones) {
      const result = await sendTermiiSms(t.apiKey, t.senderId, phone, blast.message, t.channel);
      if (result.ok) {
        sent++;
        await DB.prepare(
          `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
        ).bind(newId('krm'), '', 'sms', blast.message, 'sent', 'pending', result.messageId || '', 'scheduled', blNow.getUTCFullYear(), blNow.getUTCMonth() + 1, 'cron', blNow.toISOString(), phone).run().catch(() => {});
      } else {
        failed++;
        await DB.prepare(
          `INSERT INTO kpsc_reminders (id,partner_id,channel,message,status,delivery_status,message_id,reminder_type,year,month,sent_by,sent_at,phone,error_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        ).bind(newId('krm'), '', 'sms', blast.message, 'failed', '', '', 'scheduled', blNow.getUTCFullYear(), blNow.getUTCMonth() + 1, 'cron', blNow.toISOString(), phone, String(result.error || 'Termii send failed')).run().catch(() => {});
      }
    }
    await DB.prepare(
      `UPDATE kpsc_scheduled_sms SET status='sent', sent_count=?, failed_count=? WHERE id=?`
    ).bind(sent, failed, blast.id).run();
    processed++;
  }
  return ok({ ok: true, processed });
}

// ── AUTO-DRAFT: HAPPY NEW MONTH SMS ──────────────────────────────────────────
// Called from runMonthlySms() right after a send (to draft the month ahead) and
// from resolveNewMonthText() when the month being sent has no valid draft, plus
// runNewMonthDraftFallback() as a day-3 backup.
//
// opts.targetYear / opts.targetMonth — month to write for (default: next month).
// opts.skipIfExists=true             — skip quietly if a draft for that exact month
//                                      is already saved. The month has to match: a
//                                      leftover draft for a *different* month is
//                                      what put an "August" message in September's
//                                      outbox, so it must never satisfy the check.
async function autoGenerateNewMonthDraft(DB, env, opts = {}) {
  try {
    const { skipIfExists = false } = opts;
    const now = new Date();

    // Target month — the month after this one unless the caller names one.
    let nextYear, nextMonth;
    if (opts.targetMonth) {
      nextMonth = Number(opts.targetMonth);
      nextYear  = Number(opts.targetYear) || now.getUTCFullYear();
    } else {
      const rawNext = now.getUTCMonth() + 2; // +1 for 0-index, +1 for next month
      nextYear  = rawNext > 12 ? now.getUTCFullYear() + 1 : now.getUTCFullYear();
      nextMonth = rawNext > 12 ? 1 : rawNext;
    }
    const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    const monthLabel = MONTH_NAMES[nextMonth - 1];

    if (skipIfExists) {
      const existing = await readNewMonthDraft(DB);
      if (existing.text && existing.year === nextYear && existing.month === nextMonth) return;
    }

    const target = periodKey(nextYear, nextMonth);
    const record = (ok, reason) => putSettingValue(DB, 'kpsc_newmonth_draft_status',
      JSON.stringify({ at: new Date().toISOString(), ok, target, reason: reason || '' }));

    const { key: deepseekKey, model: deepseekModel } = await loadDeepseekSettings(DB);
    if (!deepseekKey) {
      await record(false, 'No DeepSeek API key is configured, so no AI draft can be written. The saved Happy New Month template will be sent instead.');
      return;
    }

    const prompt = `Write a warm, faith-filled Happy New Month SMS message for RCCG Kingdom Parish church partners for the month of ${monthLabel} ${nextYear}.
Requirements:
- Start with "Happy New Month!"
- Address the partner by name using the placeholder {{name}}
- Include a short encouraging Bible verse or faith statement
- Warm, personal, blessing-focused tone
- CRITICAL length rule: max 459 characters total (3 GSM-7 multi-page SMS pages at 153 chars each). Aim for 300-450 characters.
- Use ONLY standard GSM-7 characters: plain letters, numbers, common punctuation (., , ! ? - ' : ;). NO emojis, NO special Unicode.
- End with a blessing or prayer for the month
- Output only the SMS text, no preamble or explanation`;

    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
      body: JSON.stringify({
        model: deepseekModel,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 320,
        temperature: 0.8,
      }),
    });
    if (!resp.ok) {
      await record(false, `DeepSeek returned HTTP ${resp.status} — the saved Happy New Month template will be sent instead.`);
      return;
    }
    const aiData = await resp.json();
    let draftText = aiData?.choices?.[0]?.message?.content?.trim() || '';
    if (!draftText) {
      await record(false, 'DeepSeek returned an empty message — the saved Happy New Month template will be sent instead.');
      return;
    }
    // Hard-trim to 459 chars if AI exceeded the limit
    if (draftText.length > 459) draftText = draftText.slice(0, 459).replace(/\s+\S*$/, '');

    const upsert = (key, val) =>
      DB.prepare(`INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
        .bind(key, val).run();
    // The month stamp is written with the text, never separately — a draft whose
    // month cannot be trusted is worse than no draft at all.
    await upsert('kpsc_newmonth_sms_pending_draft', draftText);
    await upsert('kpsc_newmonth_sms_draft_date', now.toISOString());
    await upsert('kpsc_newmonth_sms_draft_month', String(nextMonth));
    await upsert('kpsc_newmonth_sms_draft_year', String(nextYear));
    await record(true, '');
  } catch (e) {
    // A draft failure must never break the send that called us — but it must
    // not vanish either. Every exit above records why, so a missing draft can
    // be told apart from one that was never attempted.
    await putSettingValue(DB, 'kpsc_newmonth_draft_status',
      JSON.stringify({ at: new Date().toISOString(), ok: false, target: '', reason: String(e?.message || e) })).catch(() => {});
  }
}

// NOTE: This project deploys as Cloudflare Pages (see wrangler.toml —
// pages_build_output_dir, no [triggers] block). Pages Functions do not support
// a "scheduled" cron export; all periodic jobs run instead via the GitHub
// Actions workflow (.github/workflows/cron-followups.yml) polling the
// /api/internal/run-* endpoints below on a timer. There is intentionally no
// `scheduled()` export here — one existed previously but was silently never
// invoked in production, which is what caused the new-month auto-draft
// feature to never actually run.

// ── INTERNAL CRON: HAPPY NEW MONTH DRAFT BACKSTOP ─────────────────────────
// Safety net in case the draft written at the end of runMonthlySms failed —
// DeepSeek down that day, or the send itself never ran. This used to fire only
// on the 3rd, which needed a scheduler tick to land on that one day; it now
// runs on any day and is idempotent, so next month's draft gets written as soon
// as any tick gets through. Work is done at most once a day: `skipIfExists`
// short-circuits once a draft for the target month exists, and the attempt
// stamp stops a DeepSeek outage being retried every 30 minutes all day.
/**
 * The month-end Sunday gate, shared by the cut-off date job and the Remittances page buttons: the Sundays of the period
 * (from the gate start) that have no saved collection. `parishDb` is the database holding that parish's income (Kingdom's
 * own, or a satellite's); `DB` is Kingdom's, where the gate start lives. Returns { sundays, haveSundays } so callers can
 * run decideCutoffSignal or list the missing weeks.
 */
async function periodSundayGate(DB, parishDb, period) {
  const gateFrom = (await getSettingValue(DB, 'attendanceGateFrom')).replace(/^"|"$/g, '');
  const sundays = sundaysBetween(period.periodStart, period.periodEnd).filter(d => !isYmd(gateFrom) || d >= gateFrom);
  const { results } = await parishDb.prepare(
    `SELECT DISTINCT date FROM income WHERE date>=? AND date<=? AND (source='sunday_collection' OR source IS NULL OR source='')`
  ).bind(period.periodStart, period.periodEnd).all();
  const haveSundays = new Set((results || []).map(r => String(r.date).slice(0, 10)));
  return { sundays, haveSundays };
}

/**
 * POST /api/internal/run-cutoff-date-signal (hourly, via the admin-cron Worker). The month-end filing starts ON the
 * set cut-off date whatever the weekday. On that date, if every Sunday of the period has its collection and the signal
 * has not gone out yet, send the same signed cut-off signal a Sunday save sends. Missing Sundays hold it (it retries
 * every hour and says which). The Sunday-save path does NOT touch the marker: the box accepting a Sunday signal is not
 * the same as filing having started (it may have refused at its not-open check), so only this job's own accepted send counts.
 */
async function runCutoffDateSignal(DB, env, request) {
  const authErr = requireCronSecret(env, request);
  if (authErr) return authErr;
  if (!monthEndConfigured(env)) return ok({ ok: true, skipped: true, reason: 'no month-end destination configured' });
  const kingdom = await runKingdomCutoffDateSignal(DB, env, request);
  // The other parishes follow the same cut-off date, whatever Kingdom's own result was (it may already be filed).
  let satellites = [];
  try { satellites = await runSatelliteCutoffDateSignals(DB, env, request); }
  catch (e) { console.error('[cutoff-signal] satellite parishes:', e?.message || e); satellites = [{ status: 'failed', reason: 'could not run' }]; }
  if (!satellites.length) return kingdom;
  const body = await kingdom.clone().json().catch(() => ({}));
  return ok({ ...body, satellites });
}

/**
 * The same date-driven start for each active satellite parish: on the cut-off date (a weekday that is not a Sunday), each parish that is not
 * started yet and has every Sunday collection is started through remitFileOne (its own start marker, the missing-Sunday hold, the same signal
 * the "File month-end now" button sends). A parish with missing Sundays is held and retried every hour that day. A Sunday cut-off date is left to
 * the parish's own Sunday save, like Kingdom. Never throws for one parish.
 */
async function runSatelliteCutoffDateSignals(DB, env, request) {
  const today = dublinToday();
  const period = remCutoffPeriodForDate(await readRemCutoffSettings(DB), today);
  if (!period || period.periodEnd !== today) return [];
  if (new Date(`${period.periodEnd}T00:00:00Z`).getUTCDay() === 0) return [];
  const month = period.periodEnd.slice(0, 7);
  const out = [];
  for (const t of (await remitFileTargets(DB, env)).filter(x => x.sat)) {
    const st = remitMarkerState(await getSettingValue(DB, remitStartKey(t, month, period)));
    if (st.state === 'sent') { out.push({ parish: t.key, status: 'already' }); continue; }
    const r = await remitFileOne(DB, env, request, t, month, period, 'cut-off date job', 'cutoff_date');
    if (r.status === 'failed') console.error(`[cutoff-signal] ${t.key} ${period.periodEnd}: ${r.reason}`);
    out.push({ parish: r.parish, status: r.status, reason: r.status === 'started' || r.status === 'already' ? undefined : r.reason });
  }
  return out;
}

async function runKingdomCutoffDateSignal(DB, env, request) {
  const today = dublinToday();
  const period = remCutoffPeriodForDate(await readRemCutoffSettings(DB), today);
  if (!period) return ok({ ok: true, skipped: true, reason: 'not a cut-off date', today });
  const { sundays, haveSundays } = await periodSundayGate(DB, DB, period);
  const markerKey = cutoffSignalMarkerKey(period.periodEnd);
  const marked = (await getSettingValue(DB, markerKey)).startsWith('sent:');
  const decision = decideCutoffSignal({ today, period, sundays, haveSundays, marked });
  if (decision.action === 'wait') {
    console.error(`[cutoff-signal] ${period.periodEnd}: waiting for Sunday collection(s) ${decision.missing.join(', ')}`);
    return ok({ ok: true, held: true, ...decision, periodEnd: period.periodEnd });
  }
  if (decision.action !== 'send') return ok({ ok: true, skipped: true, ...decision, periodEnd: period.periodEnd });
  const savedAt = new Date().toISOString();
  // Claim before sending: if the database will not take the marker we send nothing (no duplicate next hour).
  const claim = await claimCutoffSignal(DB, markerKey, savedAt);
  if (claim === 'error') {
    console.error(`[cutoff-signal] ${period.periodEnd}: could not write the marker; NOT sending, will retry next hour`);
    return ok({ ok: false, sent: false, reason: 'marker not writable', periodEnd: period.periodEnd });
  }
  if (claim === 'already') return ok({ ok: true, skipped: true, reason: 'another run holds or finished this period', periodEnd: period.periodEnd });
  const month = period.periodEnd.slice(0, 7);
  const exp = remitActionExpForCutoff(period.periodEnd);
  const links = await buildRemitActionLinks(env, requestOrigin({ url: request.url }) || requestOrigin(request), { month, exp, people: Object.keys((await actionButtonPeople(env)).people) });
  const payload = {
    event: 'cutoff_collection_saved',
    collectionDate: [...haveSundays].sort().pop() || today,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    action: 'created',
    trigger: 'cutoff_date',
    recordId: `cutoff-date-${period.periodEnd}`,
    savedAt,
    parish: REMIT_ACTION_PARISH,
    month,
    links,
    linksExpireAt: links ? new Date(exp * 1000).toISOString() : null,
  };
  const sent = await deliverMonthEndEvent(env, payload);
  if (!sent.ok) {
    await finishCutoffSignal(DB, markerKey, 'failed', new Date().toISOString());
    console.error(`[cutoff-signal] ${period.periodEnd}: signal not accepted by ${sent.to || 'anyone'}; will retry next hour`);
    return ok({ ok: false, sent: false, to: sent.to || null, periodEnd: period.periodEnd });
  }
  const marked2 = await finishCutoffSignal(DB, markerKey, 'sent', new Date().toISOString());
  if (!marked2) console.error(`[cutoff-signal] ${period.periodEnd}: sent, but the marker could not be finalised; it stays pending and may resend after 30 minutes`);
  return ok({ ok: true, sent: true, to: sent.to, markerFinal: marked2, periodEnd: period.periodEnd });
}

// ── "File now" buttons on the Remittances page ───────────────────────────────────────────────
// GET  /api/remit-file-now           which parishes can be started this month, and whether each was already started
// POST /api/remit-file-now {parish}  start the month-end run for 'all', 'kingdom' or one satellite parish code
// This sends the SAME signed 'cutoff_collection_saved' signal the Sunday save and the cut-off date job send (trigger
// 'manual_button'), through deliverMonthEndEvent. It is not a second filing path: the box (or Clerk AI) does the run,
// and the RRR and the portal report still wait on the signed buttons in the check email. A parish is started at most
// once a month: its marker (remit_manual_signal_<parish>_<month>) is claimed before sending, and a failed send leaves it
// retryable. IT Admin and Accountant only (checked here and in financeRoleDenied).
const REMIT_FILE_ROLES = ['it_admin', 'accountant'];
const REMIT_FILE_KEY_RE = /^(all|kingdom|\d{4,8})$/;
const remitManualMarkerKey = (parish, month) => `remit_manual_signal_${parish}_${month}`;
// Kingdom shares ONE start marker with the cut-off date job and the Sunday save (remit_cutoff_signal_<periodEnd>), so whichever
// starts the month-end run first blocks the others. A satellite has its own manual marker.
const remitStartKey = (t, month, period) => (!t.sat && period) ? cutoffSignalMarkerKey(period.periodEnd) : remitManualMarkerKey(t.key, month);

// ── "Fix alignment" for a satellite parish's remittance check ─────────────────────────────────
// POST /api/internal/satellite-align  (header x-watchdog-token = the box's token; nothing else is accepted)
//   { action:'preview'|'apply'|'undo', parish:'659840', month:'2026-10', lines:[{item,portal,app}], by:'divine', changeId }
// preview: says exactly what would change and what needs a person. Writes nothing.
// apply:   adds each safe missing fixed-quota line to settings.satQuotas[parish] at the portal's amount, logs it
//          (settings.satAlignLog, with an undo id and the list before and after), audits it, and syncs the parish database.
// undo:    takes back the lines of one logged change while they still hold the amount that change set.
// Only the satellite quota list in Kingdom's settings changes. The portal and payments are never touched.
async function satelliteAlign(DB, env, request, body) {
  const want = String(env?.CLERK_WATCHDOG_TOKEN || '').trim();
  const sent = request.headers.get('x-watchdog-token') || '';
  if (!want || !sent || !constantTimeEqual(sent, want)) return err('Not allowed.', 401);
  const action = String(body?.action || '');
  const code = String(body?.parish || '').trim();
  const month = String(body?.month || '').trim();
  const by = String(body?.by || 'box').replace(/[^a-z0-9_ .-]/gi, '').slice(0, 40) || 'box';
  if (!['preview', 'apply', 'undo'].includes(action)) return err('action must be preview, apply or undo.', 400);
  if (!SAT_CODE_RE.test(code)) return err('parish must be a satellite parish code.', 400);
  const parish = await satelliteParishInfo(DB, code);
  if (!parish || parish.active === false) return err('That parish is not an active satellite parish here.', 404);
  const rows = await kingdomSettingsRows(DB, ['quotaList', 'satQuotas', 'satAlignLog']);
  const kingdomList = safeJsonParse(rows.quotaList, []);
  const satQuotas = (v => (v && typeof v === 'object' && !Array.isArray(v)) ? v : {})(safeJsonParse(rows.satQuotas, {}));
  const cur = Array.isArray(satQuotas[code]) ? satQuotas[code] : [];
  const log = (v => Array.isArray(v) ? v : [])(safeJsonParse(rows.satAlignLog, []));

  const save = async (list, entry) => {
    const next = { ...satQuotas, [code]: list };
    const nextLog = [...log, entry].slice(-50);
    await DB.prepare(`INSERT INTO settings (key,value) VALUES ('satQuotas',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(JSON.stringify(next)).run();
    await DB.prepare(`INSERT INTO settings (key,value) VALUES ('satAlignLog',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(JSON.stringify(nextLog)).run();
    const SDB = satelliteDb(env, code);
    if (SDB) { _satReady.delete(SDB); await prepareSatelliteDb(DB, SDB, code, parish).catch(e => console.error('[sat-align] sync:', e?.message || e)); }
  };

  if (action === 'undo') {
    const id = String(body?.changeId || '');
    const entry = log.find(e => e && e.id === id && e.parish === code);
    if (!entry) return err('No such change for this parish.', 404);
    if (entry.undone) return ok({ ok: true, action, already: true, changeId: id });
    const { list, removed, kept } = undoFromList(cur, entry.added || []);
    if (!removed.length) return ok({ ok: false, action, changeId: id, removed: [], kept });
    const undoEntry = { ...entry, undone: true, undoneAt: new Date().toISOString(), undoneBy: by };
    const nextLog = log.map(e => (e && e.id === id) ? undoEntry : e);
    const next = { ...satQuotas, [code]: list };
    await DB.prepare(`INSERT INTO settings (key,value) VALUES ('satQuotas',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(JSON.stringify(next)).run();
    await DB.prepare(`INSERT INTO settings (key,value) VALUES ('satAlignLog',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(JSON.stringify(nextLog)).run();
    const SDB = satelliteDb(env, code);
    if (SDB) { _satReady.delete(SDB); await prepareSatelliteDb(DB, SDB, code, parish).catch(() => {}); }
    try { await auditStatement(DB, 'sat_align_undo', `Fix alignment undone for ${parish.name || code} (${entry.month}): ${removed.map(r => `${r.label} ₦${r.amount}`).join(', ')}.`, by).run(); } catch { /* best-effort */ }
    return ok({ ok: true, action, changeId: id, removed, kept });
  }

  const plan = planSatAlign(body?.lines, kingdomList, cur);
  if (action === 'preview' || !plan.changes.length) {
    return ok({ ok: true, action, parish: code, month, changes: plan.changes, noops: plan.noops, needsPerson: plan.human, applied: false });
  }
  const id = 'sa' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const entry = { id, at: new Date().toISOString(), by, parish: code, month, added: plan.changes.map(c => ({ label: c.label, amount: c.amount })), before: cur };
  await save(applyPlanToList(cur, plan.changes), entry);
  try { await auditStatement(DB, 'sat_align', `Fix alignment for ${parish.name || code} (${month}) by ${by}: added ${plan.changes.map(c => `${c.label} ₦${c.amount}`).join(', ')} to the parish's quotas (undo id ${id}).`, by).run(); } catch { /* best-effort */ }
  return ok({ ok: true, action, parish: code, month, applied: true, changeId: id, changes: plan.changes, noops: plan.noops, needsPerson: plan.human });
}

// POST /api/internal/rrr-total  (header x-watchdog-token). The box posts the RCCG portal's RRR figure when an RRR is generated:
//   { rrr, total, fee?, vat?, periodTo:'YYYY-MM-DD' }
// The app keeps it per period (settings key rrrTotals) and the Remittances page shows Part A due = this total, so the
// portal's per-line kobo rounding can never leave "due" a kobo away from what was paid. It changes nothing else:
// no payment, no expense, no rates. Posting again for the same period replaces the entry (an RRR is regenerated).
async function rrrTotal(DB, env, request, body) {
  const want = String(env?.CLERK_WATCHDOG_TOKEN || '').trim();
  const sent = request.headers.get('x-watchdog-token') || '';
  if (!want || !sent || !constantTimeEqual(sent, want)) return err('Not allowed.', 401);
  const rrr = String(body?.rrr || '').replace(/\D/g, '');
  const total = r2num(body?.total);
  const periodTo = String(body?.periodTo || '');
  if (rrr.length < 10) return err('rrr is required.', 400);
  if (!(total > 0) || total > 100000000) return err('total must be a positive amount.', 400);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(periodTo)) return err('periodTo must be YYYY-MM-DD.', 400);
  let map = {};
  try { map = JSON.parse((await getSettingValue(DB, 'rrrTotals')) || '{}') || {}; } catch { map = {}; }
  const prev = map[periodTo] || null;
  map[periodTo] = { rrr, total, fee: r2num(body?.fee), vat: r2num(body?.vat), at: new Date().toISOString() };
  await DB.prepare(`INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind('rrrTotals', JSON.stringify(map)).run();
  try { await auditStatement(DB, 'rrr_total_stored', `RRR ${rrr} total ${total} stored for period ending ${periodTo}${prev ? ` (replaced RRR ${prev.rrr} total ${prev.total})` : ''}.`, 'box').run(); } catch { /* best-effort */ }
  return ok({ ok: true, periodTo, total, replaced: !!prev });
}

// ── Scripted recording of a Remita payment from its receipt ───────────────────────────────────
// POST /api/internal/remittance-receipt   (header x-watchdog-token = the box's token; nothing else is accepted)
//   { action:'preview'|'record', rrr, billAmount, part:'a', label, periodFrom, periodTo, by, authorizedBy, breakdownSnapshot?,
//     receipt:{ imageBase64, mimeType, name }  OR  read:{ amount, date, reference, rrr } (already read by the caller) }
// The receipt must show the same RRR, a date not in the future and a reference; its debit must not be below the bill.
// record: saves the payment AT THE BILL (paid, bank transfer, settlement snapshot = bill) and, when the receipt debit is above
//   the bill, the difference as a bank-charge expense with the receipt attached. Once per RRR (a repeat changes nothing).
// Anything it cannot do comes back as { ok:false, needsPerson:'reason' } and nothing is saved. Nothing else is touched.
async function remittanceReceipt(DB, env, request, body) {
  const want = String(env?.CLERK_WATCHDOG_TOKEN || '').trim();
  const sent = request.headers.get('x-watchdog-token') || '';
  if (!want || !sent || !constantTimeEqual(sent, want)) return err('Not allowed.', 401);
  const action = String(body?.action || '');
  if (!['preview', 'record', 'update'].includes(action)) return err('action must be preview, record or update.', 400);
  const rrr = String(body?.rrr || '').replace(/\D/g, '');
  if (rrr.length < 10) return err('rrr is required.', 400);
  const stop = reason => ok({ ok: false, action, needsPerson: reason });

  // update: tidy a payment THIS route recorded (label and line breakdown only; amount, date, status, reference never change).
  // The lines must add up to the amount paid to the cent. The old values go into the audit row so it can be put back.
  if (action === 'update') {
    const row = await DB.prepare(`SELECT * FROM remittances WHERE id=?`).bind(String(body?.id || '')).first();
    if (!row) return stop('No remittance with that id.');
    if (!String(row.notes || '').includes('Recorded by script') || !String(row.notes || '').includes(`RRR ${rrr}`)) return stop('That payment was not recorded by this route for this RRR; not touched.');
    let lines = null;
    if (body?.breakdown !== undefined) {
      lines = Array.isArray(body.breakdown) ? body.breakdown.map(l => ({ label: String(l?.label || '').slice(0, 160), amount: Number(l?.amount) })) : null;
      if (!lines || !lines.length || lines.some(l => !l.label || !Number.isFinite(l.amount) || l.amount < 0)) return stop('breakdown must be a list of {label, amount}.');
      const sum = Math.round(lines.reduce((t, l) => t + l.amount, 0) * 100) / 100;
      if (Math.abs(sum - Number(row.amount)) > 0.005) return stop(`The lines add up to ${sum}, the payment is ${row.amount}; not changed.`);
    }
    const label = body?.label !== undefined ? String(body.label).trim().slice(0, 120) : String(row.label || '');
    if (!label) return stop('label cannot be empty.');
    const snap = lines ? JSON.stringify(lines) : String(row.breakdown_snapshot || '');
    const payer = body?.authorizedBy !== undefined ? String(body.authorizedBy).trim().slice(0, 200) : String(row.authorized_by || '');
    await DB.prepare(`UPDATE remittances SET label=?, breakdown_snapshot=?, authorized_by=? WHERE id=?`).bind(label, snap, payer, row.id).run();
    try { await auditStatement(DB, 'remittance_receipt_update', `Remittance ${row.id} tidied by script: label "${row.label}" -> "${label}"; payer "${row.authorized_by || ''}" -> "${payer}"; breakdown ${row.breakdown_snapshot ? 'replaced (old kept in this row: ' + String(row.breakdown_snapshot).slice(0, 1500) + ')' : 'filled'}.`, String(body?.by || 'box').slice(0, 40)).run(); } catch { /* best-effort */ }
    return ok({ ok: true, action, id: row.id, label, authorizedBy: payer, lines: lines ? lines.length : undefined });
  }

  let read = body?.read || null;
  const img = body?.receipt;
  if (!read && img?.imageBase64) {
    const r = await ocrReceipt(env, { imageBase64: img.imageBase64, mimeType: img.mimeType || 'image/jpeg' }, DB);
    read = await r.json().catch(() => null);
    if (!read || read.amount == null) return stop(read?.error || 'The receipt could not be read.');
  }
  const bad = checkRead(read, { rrr, today: dublinToday() });
  if (bad) return stop(bad);
  const plan = planReceipt({ billAmount: body?.billAmount, receiptAmount: read.amount });
  if (plan.status !== 'ok') return stop(plan.reason);
  const part = String(body?.part || 'a');
  const reference = String(read.reference).trim().slice(0, 120);

  const dup = await DB.prepare(`SELECT id FROM remittances WHERE reference=? AND part=? AND period_from=?`).bind(reference, part, String(body?.periodFrom || '')).first();
  const summary = { rrr, bill: plan.bill, receiptDebit: r2num(read.amount), charge: plan.charge, date: read.date, reference };
  if (dup) return ok({ ok: true, action, already: true, remittanceId: dup.id, ...summary });
  if (action === 'preview') return ok({ ok: true, action, wouldRecord: summary });

  const by = String(body?.by || 'box').replace(/[^a-z0-9_ .-]/gi, '').slice(0, 40) || 'box';
  const dataUrl = img?.imageBase64 ? `data:${img.mimeType || 'image/jpeg'};base64,${img.imageBase64}` : '';
  const fileName = String(img?.name || '').slice(0, 120);
  const remRes = await createRemittance(DB, {
    label: String(body?.label || 'Part A').slice(0, 120), amount: plan.bill, paidDate: read.date, reference,
    authorizedBy: String(body?.authorizedBy || body?.by || '').slice(0, 200),
    notes: `${fileName ? 'Receipt: ' + fileName + '\n' : ''}Recorded by script from the receipt for RRR ${rrr} (receipt debit ${r2num(read.amount)}, bill ${plan.bill}).`,
    paymentMethod: 'bank_transfer', bankAmount: plan.bill, cashAmount: 0,
    periodFrom: String(body?.periodFrom || ''), periodTo: String(body?.periodTo || ''),
    submittedBy: by, status: 'paid', dueAtTimeOfPayment: part === 'a' ? plan.bill : 0, part,
    breakdownSnapshot: typeof body?.breakdownSnapshot === 'string' ? body.breakdownSnapshot : '',
    areaTotalPaid: 0, otherParishesAmount: 0, satelliteFundRef: '',
  });
  const remittanceId = (await remRes.json()).id;
  let expenseId = '';
  if (plan.charge > 0) {
    const exRes = await createExpense(DB, {
      date: read.date, category: 'bank', subCategory: 'Money transfer charges',
      description: `Bank charge on Remita payment (${reference})`, amount: plan.charge,
      paymentMethod: 'bank_transfer', status: 'approved', receiptNo: reference, receiptImage: dataUrl, receiptFileName: fileName,
      recordedBy: by, notes: `RRR ${rrr}: receipt debit ${r2num(read.amount)} minus bill ${plan.bill}`,
    });
    expenseId = (await exRes.json()).id;
  }
  try { await auditStatement(DB, 'remittance_receipt', `Remittance recorded from receipt by ${by}: RRR ${rrr}, ${plan.bill} paid ${read.date}${plan.charge ? `, bank charge ${plan.charge} as expense` : ''}.`, by).run(); } catch { /* best-effort */ }
  return ok({ ok: true, action, remittanceId, expenseId, ...summary });
}
const r2num = n => Math.round((Number(n) || 0) * 100 + 1e-7) / 100;

/** The month a tap files: this month (Dublin), or last month. Returns { month, period } or null when no cut-off is set for it. */
async function remitFileMonthAndPeriod(DB, wanted) {
  const today = dublinToday();
  const cur = today.slice(0, 7);
  const [y, m] = cur.split('-').map(Number);
  const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
  const month = /^\d{4}-\d{2}$/.test(String(wanted || '')) && (wanted === cur || wanted === prev) ? wanted : cur;
  const settings = await readRemCutoffSettings(DB);
  const days = cutoffDaysForYear(settings, Number(month.slice(0, 4)));
  const day = Number(days?.[Number(month.slice(5, 7)) - 1]);
  if (!Number.isInteger(day) || day < 1) return { month, period: null };
  const periodEnd = `${month}-${String(day).padStart(2, '0')}`;
  return { month, period: remCutoffPeriodForDate(settings, periodEnd) };
}

async function remitFileTargets(DB, env) {
  const rows = await kingdomSettingsRows(DB, ['satParishes']);
  const list = safeJsonParse(rows.satParishes, []);
  const sats = (Array.isArray(list) ? list : [])
    .filter(p => p && SAT_CODE_RE.test(String(p.code || '')) && p.active !== false)
    .map(p => ({ key: String(p.code), name: String(p.name || p.code), sat: true }));
  return [{ key: 'kingdom', name: 'RCCG Kingdom Parish, Aguleri', sat: false }, ...sats];
}

function remitMarkerState(value) {
  const m = /^(pending|sent|failed):(.*)$/.exec(String(value || ''));
  return m ? { state: m[1], at: m[2] } : { state: 'none', at: '' };
}

/** The same Sunday gate the cut-off date job uses, for one parish. { noDb } when a satellite's database is not connected. */
async function remitParishGap(DB, env, t, period) {
  const parishDb = t.sat ? satelliteDb(env, t.key) : DB;
  if (!parishDb) return { noDb: true, missing: [], have: new Set() };
  const { sundays, haveSundays } = await periodSundayGate(DB, parishDb, period);
  return { noDb: false, missing: missingSundays({ sundays, haveSundays, periodEnd: period.periodEnd }), have: haveSundays };
}

async function remitFileStatus(DB, env, authz, wantedMonth) {
  const { month, period } = await remitFileMonthAndPeriod(DB, wantedMonth);
  const targets = await remitFileTargets(DB, env);
  const parishes = [];
  for (const t of targets) {
    let st = remitMarkerState(await getSettingValue(DB, remitStartKey(t, month, period)));
    if (!t.sat && st.state !== 'sent' && period) {
      const cutoff = remitMarkerState(await getSettingValue(DB, cutoffSignalMarkerKey(period.periodEnd)));
      if (cutoff.state === 'sent') st = cutoff;
    }
    let gap = { noDb: false, missing: [] };
    if (period && st.state !== 'sent') { try { gap = await remitParishGap(DB, env, t, period); } catch { gap = { noDb: true, missing: [] }; } }
    parishes.push({ key: t.key, name: t.name, started: st.state === 'sent', startedAt: st.state === 'sent' ? st.at : '', lastAttemptFailed: st.state === 'failed', missingSundays: gap.missing, noDatabase: gap.noDb });
  }
  return ok({ month, periodEnd: period?.periodEnd || null, cutoffSet: !!period, parishes });
}

async function remitFileOne(DB, env, request, t, month, period, who, trigger = 'manual_button') {
  const base = { parish: t.key, name: t.name };
  try {
    const key = remitStartKey(t, month, period);
    let st = remitMarkerState(await getSettingValue(DB, key));
    if (!t.sat) {
      const cutoff = remitMarkerState(await getSettingValue(DB, cutoffSignalMarkerKey(period.periodEnd)));
      if (cutoff.state === 'sent') st = cutoff;
    }
    if (st.state === 'sent') return { ...base, status: 'already', reason: `Already started for ${month} (${st.at.slice(0, 16).replace('T', ' ')} UTC). It is not started twice.` };
    // Same hold the cut-off date job applies: every Sunday of the period needs its collection first.
    const gap = await remitParishGap(DB, env, t, period);
    if (gap.noDb) return { ...base, status: 'failed', reason: 'This parish has no database connected here. Nothing was sent.' };
    const have = gap.have;
    if (gap.missing.length) return { ...base, status: 'failed', reason: `Not all weekly collections are in. Missing: ${gap.missing.join(', ')}. Nothing was sent.` };
    if (!monthEndConfigured(env)) return { ...base, status: 'failed', reason: 'No month-end destination is set up. Nothing was sent.' };
    const savedAt = new Date().toISOString();
    const claim = await claimCutoffSignal(DB, key, savedAt);
    if (claim === 'error') return { ...base, status: 'failed', reason: 'Could not record the request, so nothing was sent.' };
    if (claim === 'already') return { ...base, status: 'already', reason: 'Another tap is starting this parish right now, or it was just started.' };
    const exp = remitActionExpForCutoff(period.periodEnd);
    const links = t.sat ? null
      : await buildRemitActionLinks(env, requestOrigin(request), { month, exp, people: Object.keys((await actionButtonPeople(env)).people) });
    const payload = {
      event: 'cutoff_collection_saved',
      collectionDate: [...have].sort().pop() || dublinToday(),
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
      action: 'created',
      trigger,
      requestedBy: who,
      recordId: `${trigger === 'cutoff_date' ? 'cutoff-date' : 'manual'}-${t.key}-${month}`,
      savedAt,
      parish: t.sat ? t.key : REMIT_ACTION_PARISH,
      month,
      links,
      linksExpireAt: links ? new Date(exp * 1000).toISOString() : null,
    };
    if (t.sat) payload.satellite = true;
    const sent = await deliverMonthEndEvent(env, payload);
    if (!sent.ok) {
      await finishCutoffSignal(DB, key, 'failed', new Date().toISOString());
      return { ...base, status: 'failed', retry: true, reason: `The ${sent.to === 'box' ? 'Clerk box' : 'Clerk AI'} did not accept it. You can tap retry.` };
    }
    await finishCutoffSignal(DB, key, 'sent', new Date().toISOString());
    try {
      await auditStatement(DB, 'remit_file_now', trigger === 'cutoff_date' ? `Month-end run for ${t.name} (${month}) started automatically on the cut-off date.` : `Month-end run for ${t.name} (${month}) started from the Remittances page by ${who}.`, who).run();
    } catch { /* the audit line is best-effort */ }
    return { ...base, status: 'started', to: sent.to };
  } catch (e) {
    console.error(`[remit-file-now] ${t.key} ${month}:`, e?.message || e);
    return { ...base, status: 'failed', retry: true, reason: 'Something went wrong before it was sent. Nothing was sent.' };
  }
}

async function remitFileNow(DB, env, request, body, authz) {
  const who = String(authz?.finance?.name || authz?.finance?.id || '').slice(0, 80) || 'unknown';
  const parish = String(body?.parish || '').trim();
  if (!REMIT_FILE_KEY_RE.test(parish)) return err('Choose "all", "kingdom" or a parish code.', 400);
  const { month, period } = await remitFileMonthAndPeriod(DB, body?.month);
  if (!period) return err(`No cut-off date is set for ${month}, so there is nothing to start. Nothing was sent.`, 409);
  const all = await remitFileTargets(DB, env);
  const targets = parish === 'all' ? all : all.filter(t => t.key === parish);
  if (!targets.length) return err('That parish is not set up here.', 404);
  if (parish === 'all') {
    // "All parishes" waits until every parish that is not started yet has all its weekly collections.
    const blocked = [];
    for (const t of targets) {
      const st = remitMarkerState(await getSettingValue(DB, remitStartKey(t, month, period)));
      if (st.state === 'sent') continue;
      const gap = await remitParishGap(DB, env, t, period).catch(() => ({ noDb: true, missing: [] }));
      if (gap.noDb) blocked.push({ parish: t.key, name: t.name, missing: [], noDatabase: true });
      else if (gap.missing.length) blocked.push({ parish: t.key, name: t.name, missing: gap.missing });
    }
    if (blocked.length) {
      const lines = blocked.map(b => b.noDatabase ? `${b.name}: no database connected` : `${b.name}: ${b.missing.join(', ')}`).join('; ');
      return new Response(JSON.stringify({ error: `Not all weekly collections are in yet. Missing: ${lines}. Nothing was sent.`, blocked }), { status: 409, headers: CORS_HEADERS });
    }
  }
  const results = [];
  for (const t of targets) results.push(await remitFileOne(DB, env, request, t, month, period, who));
  return ok({ ok: true, month, periodEnd: period.periodEnd, results });
}

async function runNewMonthDraftFallback(DB, env, request) {
  const authErr = requireCronSecret(env, request);
  if (authErr) return authErr;

  const now = new Date();
  const today = now.toISOString().slice(0, 10);

  const draft = await readNewMonthDraft(DB);
  const rawNext = now.getUTCMonth() + 2;
  const nextYear  = rawNext > 12 ? now.getUTCFullYear() + 1 : now.getUTCFullYear();
  const nextMonth = rawNext > 12 ? 1 : rawNext;
  if (draft.text && draft.year === nextYear && draft.month === nextMonth) {
    return ok({ ok: true, skipped: true, reason: `Draft for ${periodKey(nextYear, nextMonth)} already saved` });
  }

  const lastAttempt = await getSettingValue(DB, 'kpsc_newmonth_draft_attempt_date');
  if (lastAttempt === today) {
    return ok({ ok: true, skipped: true, reason: 'Draft already attempted today' });
  }
  await putSettingValue(DB, 'kpsc_newmonth_draft_attempt_date', today);

  await autoGenerateNewMonthDraft(DB, env, { skipIfExists: true });
  const after = await readNewMonthDraft(DB);
  const generated = !!(after.text && after.year === nextYear && after.month === nextMonth);
  return ok({ ok: true, generated, target: periodKey(nextYear, nextMonth) });
}

// ══════════════════════════════════════════════════════════════════════
// KPSC POLICY MANAGEMENT
// ══════════════════════════════════════════════════════════════════════

async function getPolicyCurrentVersion(DB, type) {
  const row = await DB.prepare(
    `SELECT id, policy_type, version_num, content_md, change_summary, approved_by, effective_date, created_at
     FROM kpsc_policy_versions WHERE policy_type=? AND is_current=1 ORDER BY version_num DESC LIMIT 1`
  ).bind(type).first().catch(() => null);
  if (!row) return ok({ version: null, content: null });
  return ok({ version: row.version_num, versionId: row.id, content: row.content_md, changeSummary: row.change_summary, approvedBy: row.approved_by, effectiveDate: row.effective_date, createdAt: row.created_at });
}

async function getPolicySummaries(DB) {
  const keys = ['kpsc_welfare_policy_summary', 'kpsc_byelaw_summary'];
  const { results } = await DB.prepare(`SELECT key,value FROM settings WHERE key IN (?,?)`).bind(...keys).all();
  const m = {};
  for (const r of (results || [])) m[r.key] = r.value;
  return ok({ welfareSummary: String(m.kpsc_welfare_policy_summary || ''), byelawSummary: String(m.kpsc_byelaw_summary || '') });
}

async function getPolicyVersionHistory(DB, type) {
  if (type !== 'welfare' && type !== 'byelaw') return err('type must be welfare or byelaw', 400);
  const { results } = await DB.prepare(
    `SELECT id, policy_type, version_num, change_summary, approved_by, effective_date, is_current, created_at
     FROM kpsc_policy_versions WHERE policy_type=? ORDER BY version_num DESC`
  ).bind(type).all();
  return ok({ versions: results || [] });
}

async function publishPolicyVersion(DB, data, auth) {
  const type = String(data?.policyType || '').trim();
  if (type !== 'welfare' && type !== 'byelaw') return err('policyType must be welfare or byelaw', 400);
  const content = String(data?.contentMd || '').trim();
  if (!content) return err('contentMd is required', 400);

  // Save summary to settings if provided
  if (data?.summary !== undefined) {
    const summaryKey = type === 'welfare' ? 'kpsc_welfare_policy_summary' : 'kpsc_byelaw_summary';
    await DB.prepare(`INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .bind(summaryKey, String(data.summary || '')).run();
  }

  // Get next version number
  const maxRow = await DB.prepare(`SELECT MAX(version_num) as mx FROM kpsc_policy_versions WHERE policy_type=?`).bind(type).first().catch(() => null);
  const nextVer = (Number(maxRow?.mx || 0)) + 1;

  // Deactivate current version
  await DB.prepare(`UPDATE kpsc_policy_versions SET is_current=0 WHERE policy_type=? AND is_current=1`).bind(type).run();

  // Insert new version
  const id = newId('kpv');
  const now = new Date().toISOString();
  const effectiveDate = String(data?.effectiveDate || now.slice(0, 10)).trim();
  const changeSummary = String(data?.changeSummary || '').trim();
  await DB.prepare(
    `INSERT INTO kpsc_policy_versions (id,policy_type,version_num,content_md,change_summary,approved_by,approved_by_id,effective_date,is_current,created_at)
     VALUES (?,?,?,?,?,?,?,?,1,?)`
  ).bind(id, type, nextVer, content, changeSummary, auth.name || '', auth.id || '', effectiveDate, now).run();

  return ok({ versionId: id, versionNum: nextVer });
}

async function rollbackPolicyVersion(DB, data, auth) {
  const targetId = String(data?.targetVersionId || '').trim();
  if (!targetId) return err('targetVersionId is required', 400);

  const targetRow = await DB.prepare(`SELECT * FROM kpsc_policy_versions WHERE id=?`).bind(targetId).first().catch(() => null);
  if (!targetRow) return err('Version not found', 404);

  const type = targetRow.policy_type;

  // Get next version number
  const maxRow = await DB.prepare(`SELECT MAX(version_num) as mx FROM kpsc_policy_versions WHERE policy_type=?`).bind(type).first().catch(() => null);
  const nextVer = (Number(maxRow?.mx || 0)) + 1;

  // Deactivate current
  await DB.prepare(`UPDATE kpsc_policy_versions SET is_current=0 WHERE policy_type=? AND is_current=1`).bind(type).run();

  // Insert rollback version
  const id = newId('kpv');
  const now = new Date().toISOString();
  await DB.prepare(
    `INSERT INTO kpsc_policy_versions (id,policy_type,version_num,content_md,change_summary,approved_by,approved_by_id,effective_date,is_current,created_at)
     VALUES (?,?,?,?,?,?,?,?,1,?)`
  ).bind(id, type, nextVer, targetRow.content_md, `Rolled back to v${targetRow.version_num}`, auth.name || '', auth.id || '', now.slice(0, 10), now).run();

  return ok({ versionId: id, versionNum: nextVer, rolledBackTo: targetRow.version_num });
}

async function fetchPolicyUrl(data) {
  const rawUrl = String(data?.url || '').trim();
  if (!rawUrl) return err('url is required', 400);
  let parsedUrl;
  try { parsedUrl = new URL(rawUrl); } catch { return err('Invalid URL', 400); }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') return err('Only http/https URLs are supported', 400);

  try {
    const resp = await fetch(rawUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RCCGKPSCPortal/1.0)', 'Accept': 'text/html,text/plain' },
      redirect: 'follow',
    });
    if (!resp.ok) return err(`URL returned HTTP ${resp.status}`, 400);
    const contentType = resp.headers.get('content-type') || '';
    const rawBody = await resp.text();

    let text = '';
    if (contentType.includes('text/plain')) {
      text = rawBody;
    } else {
      // Strip HTML: remove scripts, styles, then all tags
      text = rawBody
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s{3,}/g, '\n\n')
        .trim();
    }

    if (!text || text.length < 50) return err('No readable text found at that URL.', 422);
    // Cap at ~50k chars to stay within AI context
    return ok({ text: text.slice(0, 50000) });
  } catch (e) {
    return err('Failed to fetch URL: ' + e.message, 502);
  }
}

async function aiFormatPolicyText(DB, env, data) {
  const rawText = String(data?.text || '').trim();
  const docType = String(data?.docType || 'policy').trim(); // 'welfare' | 'byelaw'
  if (!rawText) return err('text is required', 400);

  const { results: settingsRows } = await DB.prepare(`SELECT key,value FROM settings WHERE key IN ('ai_deepseek_key','ai_deepseek_model')`).all();
  const settings = {};
  for (const r of (settingsRows || [])) settings[r.key] = r.value;
  const deepseekKey = String(settings.ai_deepseek_key || '').trim();
  const deepseekModel = String(settings.ai_deepseek_model || 'deepseek-chat').trim();

  if (!deepseekKey) return err('AI key not configured', 503);

  const docLabel = docType === 'byelaw' ? 'governance byelaw/constitution document' : 'welfare support policy document';
  const prompt = `You are a document formatter. Convert the following raw ${docLabel} text into clean, well-structured Markdown.

RULES — YOU MUST FOLLOW ALL OF THESE:
1. Preserve ALL original content exactly — do not add, remove, or change any words
2. Use ## for major sections, ### for subsections
3. Use - bullet lists for eligibility criteria, requirements, and lists
4. Use numbered lists (1. 2. 3.) for sequential steps or numbered clauses
5. Use --- for major section dividers
6. Return ONLY the formatted Markdown, no explanations, no preamble

Raw text to format:
${rawText}`;

  try {
    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
      body: JSON.stringify({ model: deepseekModel, messages: [{ role: 'user', content: prompt }], max_tokens: 4096, temperature: 0.1 }),
    });
    if (!resp.ok) return err('AI service error', 502);
    const aiData = await resp.json();
    const formatted = (aiData.choices?.[0]?.message?.content || '').trim();
    if (!formatted) return err('AI returned empty response', 502);
    return ok({ formatted });
  } catch (e) {
    return err('AI request failed: ' + e.message, 502);
  }
}

// ══════════════════════════════════════════════════════════════════════
// KPSC AMENDMENT WORKFLOW
// ══════════════════════════════════════════════════════════════════════

async function amendmentPreview(DB, env, data) {
  const insightText = String(data?.insightText || '').trim();
  if (!insightText) return err('insightText is required', 400);

  // Load current byelaw
  const byelaw = await DB.prepare(
    `SELECT id, content_md, version_num FROM kpsc_policy_versions WHERE policy_type='byelaw' AND is_current=1 ORDER BY version_num DESC LIMIT 1`
  ).first().catch(() => null);
  if (!byelaw) return ok({ found: false, reason: 'No published byelaw found. Publish the byelaw in Settings → Policies first.' });

  const { results: settingsRows } = await DB.prepare(`SELECT key,value FROM settings WHERE key IN ('ai_deepseek_key','ai_deepseek_model')`).all();
  const settings = {};
  for (const r of (settingsRows || [])) settings[r.key] = r.value;
  const deepseekKey = String(settings.ai_deepseek_key || '').trim();
  const deepseekModel = String(settings.ai_deepseek_model || 'deepseek-chat').trim();

  if (!deepseekKey) return err('AI key not configured', 503);

  const prompt = `You are a byelaw amendment assistant. A committee has voted on the following amendment:

AMENDMENT DESCRIPTION:
${insightText}

CURRENT BYELAW TEXT:
${byelaw.content_md}

Your task: Identify the exact text in the byelaw that needs to change, and provide the replacement text.

Respond with ONLY a valid JSON object in this exact format (no markdown code fences, no explanation):
{
  "found": true,
  "oldText": "the exact text from the byelaw to be replaced (verbatim, including surrounding context — at least one full sentence or clause)",
  "newText": "the replacement text reflecting the voted amendment",
  "confidence": "high",
  "reason": "brief explanation of what is changing and why"
}

If you cannot identify specific text to change (amendment is too vague, or references text not found in the byelaw), respond with:
{
  "found": false,
  "confidence": "low",
  "reason": "explanation of why the text cannot be identified"
}`;

  try {
    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
      body: JSON.stringify({ model: deepseekModel, messages: [{ role: 'user', content: prompt }], max_tokens: 1200, temperature: 0.2 }),
    });
    if (!resp.ok) return err('AI service error', 502);
    const aiData = await resp.json();
    const raw = (aiData.choices?.[0]?.message?.content || '').trim();
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return ok({ found: false, confidence: 'low', reason: 'AI response could not be parsed. Please enter the changes manually.' }); }
    return ok({ ...parsed, byelawVersionId: byelaw.id, byelawVersionNum: byelaw.version_num });
  } catch (e) {
    return err('AI request failed: ' + e.message, 502);
  }
}

async function amendmentApply(DB, env, data, auth) {
  const { oldText, newText, insightText, meetingId, byelawVersionId, aiConfidence } = data || {};
  if (!newText || !insightText) return err('newText and insightText are required', 400);

  // Load the exact byelaw version that was previewed — reject if it's no longer current
  const byelaw = byelawVersionId
    ? await DB.prepare(`SELECT id, content_md, version_num FROM kpsc_policy_versions WHERE id=? AND policy_type='byelaw'`).bind(byelawVersionId).first().catch(() => null)
    : await DB.prepare(`SELECT id, content_md, version_num FROM kpsc_policy_versions WHERE policy_type='byelaw' AND is_current=1 ORDER BY version_num DESC LIMIT 1`).first().catch(() => null);
  if (!byelaw) return err('No published byelaw found', 404);
  // Verify the previewed version is still the current one — if another version was published in between, reject
  const current = await DB.prepare(`SELECT id FROM kpsc_policy_versions WHERE policy_type='byelaw' AND is_current=1 LIMIT 1`).first().catch(() => null);
  if (current && byelaw.id !== current.id) return err('The byelaw was updated after your preview. Please generate a new diff against the current version before applying.', 409);

  // Apply change: replace old text with new text in the full document
  let newContent = byelaw.content_md;
  if (oldText && newContent.includes(oldText)) {
    newContent = newContent.replace(oldText, newText);
  } else {
    // Manual mode: user provided new text as full replacement or the oldText wasn't found — append as addendum note
    newContent = byelaw.content_md + '\n\n---\n\n## Amendment (Applied)\n\n' + newText;
  }

  // Get next version number
  const maxRow = await DB.prepare(`SELECT MAX(version_num) as mx FROM kpsc_policy_versions WHERE policy_type='byelaw'`).first().catch(() => null);
  const nextVer = (Number(maxRow?.mx || 0)) + 1;

  // Deactivate current version
  await DB.prepare(`UPDATE kpsc_policy_versions SET is_current=0 WHERE policy_type='byelaw' AND is_current=1`).run();

  // Insert new version
  const versionId = newId('kpv');
  const now = new Date().toISOString();
  await DB.prepare(
    `INSERT INTO kpsc_policy_versions (id,policy_type,version_num,content_md,change_summary,approved_by,approved_by_id,effective_date,is_current,created_at)
     VALUES (?,?,?,?,?,?,?,?,1,?)`
  ).bind(versionId, 'byelaw', nextVer, newContent, `Amendment applied: ${String(insightText).slice(0, 100)}`, auth.name || '', auth.id || '', now.slice(0, 10), now).run();

  // Write amendment log
  const logId = newId('kal');
  await DB.prepare(
    `INSERT INTO kpsc_byelaw_amendment_log (id,meeting_id,insight_text,old_text,new_text,approved_by,approved_by_id,policy_version_id,ai_confidence,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).bind(logId, String(meetingId || ''), String(insightText || ''), String(oldText || ''), String(newText || ''), auth.name || '', auth.id || '', versionId, String(aiConfidence || 'manual'), now).run();

  return ok({ versionId, versionNum: nextVer, amendmentLogId: logId });
}

async function amendmentProofread(DB, env, data) {
  const text = String(data?.text || '').trim();
  if (!text) return err('text is required', 400);

  const { results: settingsRows } = await DB.prepare(`SELECT key,value FROM settings WHERE key IN ('ai_deepseek_key','ai_deepseek_model')`).all();
  const settings = {};
  for (const r of (settingsRows || [])) settings[r.key] = r.value;
  const deepseekKey = String(settings.ai_deepseek_key || '').trim();
  const deepseekModel = String(settings.ai_deepseek_model || 'deepseek-chat').trim();

  if (!deepseekKey) return err('AI key not configured', 503);

  const prompt = `Proofread and improve the following governance/byelaw text for grammar, clarity, and formal tone. Preserve the exact meaning and legal intent. Return only the improved text, no explanations.

Text to proofread:
${text}`;

  try {
    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${deepseekKey}` },
      body: JSON.stringify({ model: deepseekModel, messages: [{ role: 'user', content: prompt }], max_tokens: 800, temperature: 0.2 }),
    });
    if (!resp.ok) return err('AI service error', 502);
    const aiData = await resp.json();
    const improved = (aiData.choices?.[0]?.message?.content || '').trim();
    if (!improved) return err('AI returned empty response', 502);
    return ok({ improved });
  } catch (e) {
    return err('AI request failed: ' + e.message, 502);
  }
}

async function createSharedReport(DB, body) {
  const token = newId('rpt');
  await DB.prepare(
    `INSERT INTO shared_reports (token,period_from,period_to,church_name,data_json,created_by,created_at) VALUES (?,?,?,?,?,?,datetime('now'))`
  ).bind(
    token,
    body.periodFrom || '',
    body.periodTo   || '',
    body.churchName || '',
    JSON.stringify(body.data || {}),
    body.createdBy  || ''
  ).run();
  return ok({ token });
}

async function getSharedReport(DB, token) {
  const row = await DB.prepare(
    `SELECT token,period_from,period_to,church_name,data_json,created_by,created_at FROM shared_reports WHERE token=?`
  ).bind(token).first();
  if (!row) return err('Report not found', 404);
  let data;
  try { data = JSON.parse(row.data_json); } catch { data = {}; }
  return ok({ token: row.token, periodFrom: row.period_from, periodTo: row.period_to, churchName: row.church_name, createdBy: row.created_by, createdAt: row.created_at, data });
}

// ── TEST-VISIBLE EXPORTS ──────────────────────────────────────────────
// Pure helpers exported so unit tests can exercise them directly without
// going through the full HTTP handler stack.
export { remCutoffPeriodForDate, maskWebhookHost, cosineSim, embeddingToBlob, blobToEmbedding, classifyPartnerTone, classifyOverdueActionItems, sendTermiiSms, isWithinSendWindow, isWithinFreqCap, reminderSendDayInfo, reminderDueInfo, newMonthDueInfo, periodKey, sendDayKey, computeUnpaidMonths, monthPaymentStatus, smsPagesInfo, createIncome, mergeDuplicateSundayCollections, normalizeNgPhone, isLikelyValidPhone, normalizePersonName, applyCommitteePlaceholders, firstNameOf, findUnknownPlaceholders, resolveCommitteeRecipient, normalizeCustomIncomeTypeDefs, parseCustomCollections, extractCustomCollections, getIncome, saveSettings, customAmountsFromMergeNotes, backfillCustomCollectionsFromNotes, findMatchingCombinations, matchBalanceMovement, buildReconciliationCandidatePool, findManyToOneMatches, findDetailPartGroups, inferDirectionFromNarration, applyNarrationDirections };

