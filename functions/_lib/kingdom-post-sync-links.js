// Dedicated post-sync link validator for the Church Clerk box.
//
// Boundary: this app route validates David's two existing signed links and
// their current button authorization. It does NOT verify that a portal update
// happened. The trusted update authority is the Clerk code path before this
// call: its durable preview/sending/verified journal pair, exact actor/report
// binding, live matched report readback, unpaid/no-invoice check, and routing
// checks. The receipt fields here are caller-supplied correlation scope only;
// never describe them as app-verified receipt evidence.
//
// The raw service key lives only on the Clerk box. The app checks only the
// SHA-256 digest below (or the equivalent non-secret digest in
// KINGDOM_POST_SYNC_REVIEW_KEY_SHA256 for tests/rotation). A digest of a
// 256-bit random key is safe to keep in source; the digest itself is never
// accepted as the credential.
//
// This route does not file, refresh, generate an RRR, pay, extend expiry, or
// send anything.

import {
  REMIT_ACTION_PARISH,
  REMIT_ACTION_PATH,
  remitActionExpForCutoff,
  remitActionSecret,
  verifyRemitActionToken,
} from './remit-action-token.js';
import { actionButtonPeople } from './month-end-events.js';

export const KINGDOM_POST_SYNC_REVIEW_IDENTITY = 'kingdom-post-sync-review';
export const KINGDOM_POST_SYNC_REVIEW_KEY_SHA256 = '10a110b56d5fc40d1a3139f9b6355dcd0d68ea404d67d20b18289fd9b044469b';
export const KINGDOM_POST_SYNC_REVIEW_ORIGIN = 'https://rccg-kingdom-parish-app.pages.dev';

const MAX_BODY_BYTES = 12 * 1024;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const HEX64_RE = /^[a-f0-9]{64}$/;
const ACTIONS = Object.freeze(['generate_rrr', 'refresh']);
const BODY_KEYS = new Set([
  'request', 'receiptId', 'digest', 'parish', 'month', 'periodEnd',
  'links', 'linksExpireAt',
]);

const enc = new TextEncoder();

function response(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function timingSafeEqualStr(a, b) {
  const x = enc.encode(String(a || ''));
  const y = enc.encode(String(b || ''));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0 && x.length > 0;
}

async function sha256Hex(s) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function dateOnly(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function badRequest(message = 'The post-sync link validation request was not accepted.') {
  return response(400, { error: message });
}

async function credentialOk(request, env) {
  const identity = String(request.headers.get('X-Clerk-Service') || '').trim();
  if (identity !== KINGDOM_POST_SYNC_REVIEW_IDENTITY) {
    return { response: response(403, { error: 'Service identity not permitted.' }) };
  }
  const auth = request.headers.get('Authorization') || '';
  const key = (/^Bearer\s+(\S+)$/i.exec(auth) || [])[1] || '';
  if (!key) return { response: response(401, { error: 'Service credential required.' }) };
  const hasOverride = !!env && Object.prototype.hasOwnProperty.call(env, 'KINGDOM_POST_SYNC_REVIEW_KEY_SHA256');
  const expected = (hasOverride
    ? String(env.KINGDOM_POST_SYNC_REVIEW_KEY_SHA256 || '')
    : KINGDOM_POST_SYNC_REVIEW_KEY_SHA256).trim().toLowerCase();
  if (!HEX64_RE.test(expected)) return { response: response(503, { error: 'Service credential is not enrolled.' }) };
  const actual = await sha256Hex(`kingdom-post-sync-review-v1\0${key}`);
  if (!timingSafeEqualStr(actual, expected)) return { response: response(401, { error: 'Service credential not recognised.' }) };
  return { ok: true };
}

function validRequestShape(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (Object.keys(body).some(k => !BODY_KEYS.has(k))) return false;
  if (body.request !== 'kingdom_post_sync_link_validation') return false;
  if (body.parish !== REMIT_ACTION_PARISH) return false;
  if (typeof body.month !== 'string' || !MONTH_RE.test(body.month)) return false;
  if (!dateOnly(body.periodEnd) || body.periodEnd.slice(0, 7) !== body.month) return false;
  if (typeof body.digest !== 'string' || !DIGEST_RE.test(body.digest)) return false;
  // Correlation only: this string is not proof of a portal write. The Clerk's
  // durable verified receipt is the authority that chooses this digest.
  if (body.receiptId !== `finance-sync:${body.month}:${body.digest}`) return false;
  if (!body.links || typeof body.links !== 'object' || Array.isArray(body.links)) return false;
  if (Object.keys(body.links).sort().join(',') !== ACTIONS.join(',')) return false;
  if (typeof body.linksExpireAt !== 'string' || !body.linksExpireAt.endsWith('Z')) return false;
  return true;
}

async function verifyOwnerLink(env, raw, action, month, ceilingExp) {
  const secret = remitActionSecret(env);
  if (!secret) return { response: response(503, { error: 'The remittance action signer is not configured.' }) };
  let url;
  try { url = new URL(String(raw || '')); } catch { return { response: badRequest() }; }
  if (url.origin !== KINGDOM_POST_SYNC_REVIEW_ORIGIN || url.pathname !== REMIT_ACTION_PATH || url.hash) {
    return { response: badRequest() };
  }
  const params = [...url.searchParams.entries()];
  if (params.length !== 1 || params[0][0] !== 't' || !params[0][1]) return { response: badRequest() };
  const token = params[0][1];
  const verified = await verifyRemitActionToken(secret, token);
  if (!verified.ok) return { response: badRequest() };
  const p = verified.payload;
  const now = Math.floor(Date.now() / 1000);
  const exact = p.v === 1 && p.parish === REMIT_ACTION_PARISH && p.person === 'david'
    && p.action === action && p.month === month && p.test !== true
    && Number.isFinite(p.exp) && p.exp > now + 900 && p.exp <= ceilingExp;
  if (!exact) return { response: badRequest() };
  return { payload: p, url: String(raw) };
}

/** Handle POST /api/kingdom-post-sync-links after the catch-all parses JSON. */
export async function handleKingdomPostSyncLinks(request, env, body) {
  if (request.method !== 'POST') {
    return response(405, { error: 'Method not allowed.' });
  }
  const length = Number(request.headers.get('Content-Length') || 0);
  if (length > MAX_BODY_BYTES) return response(413, { error: 'Request too large.' });

  const auth = await credentialOk(request, env);
  if (!auth.ok) return auth.response;
  if (!validRequestShape(body)) return badRequest();

  // Buttons must still be on for David in the app's current Automations people
  // settings. The static fallback is not enough for this route: fail closed.
  const people = await actionButtonPeople(env);
  if (people.fromSettings !== true || !Object.prototype.hasOwnProperty.call(people.people, 'david')) {
    return response(403, { error: 'David\'s remittance buttons are not currently enabled.' });
  }

  const ceilingExp = remitActionExpForCutoff(body.periodEnd);
  const out = {};
  let exp = null;
  for (const action of ACTIONS) {
    const checked = await verifyOwnerLink(env, body.links[action], action, body.month, ceilingExp);
    if (checked.response) return checked.response;
    if (exp === null) exp = checked.payload.exp;
    if (checked.payload.exp !== exp) return badRequest();
    if (new Date(checked.payload.exp * 1000).toISOString() !== body.linksExpireAt) return badRequest();
    out[action] = checked.url;
  }

  return response(200, {
    ok: true,
    request: 'kingdom_post_sync_link_validation',
    receiptId: body.receiptId,
    parish: REMIT_ACTION_PARISH,
    month: body.month,
    recipient: 'david',
    links: { david: out },
    validatedAt: new Date().toISOString(),
  });
}
