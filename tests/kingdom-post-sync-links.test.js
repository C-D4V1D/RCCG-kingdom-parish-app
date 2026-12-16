import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { onRequest } from '../functions/api/[[route]].js';
import {
  handleKingdomPostSyncLinks,
  KINGDOM_POST_SYNC_REVIEW_IDENTITY,
  KINGDOM_POST_SYNC_REVIEW_ORIGIN,
} from '../functions/_lib/kingdom-post-sync-links.js';
import { buildRemitActionLinks, remitActionExpForCutoff } from '../functions/_lib/remit-action-token.js';

const SERVICE_KEY = 'test-kingdom-post-sync-review-key-32-bytes-minimum';
const KEY_HASH = createHash('sha256').update(`kingdom-post-sync-review-v1\0${SERVICE_KEY}`).digest('hex');
const LINK_SECRET = 'test-remit-link-signing-secret';
const MONTH = '2027-01';
const PERIOD_END = '2027-01-10';
const EXP = remitActionExpForCutoff(PERIOD_END);
const EXPIRES_AT = new Date(EXP * 1000).toISOString();
const DIGEST = 'a'.repeat(64);

function env(extra = {}) {
  return {
    DB: {},
    REMIT_WEBHOOK_KEY: LINK_SECRET,
    CLERK_WATCHDOG_TOKEN: 'watchdog-token',
    CLERK_WATCHDOG_URL: 'https://watchdog.example',
    KINGDOM_POST_SYNC_REVIEW_KEY_SHA256: KEY_HASH,
    ...extra,
  };
}

function watchFetch(enabled = true) {
  const old = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    assert.equal(String(url), 'https://watchdog.example/config');
    assert.equal(init.headers['x-watchdog-token'], 'watchdog-token');
    return new Response(JSON.stringify({
      is_default: false,
      config: { people: [{ key: 'david', called: 'David', buttons: enabled, parish: '602757' }] },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  return { calls, restore: () => { globalThis.fetch = old; } };
}

async function links(overrides = {}) {
  const made = await buildRemitActionLinks({ REMIT_WEBHOOK_KEY: LINK_SECRET }, KINGDOM_POST_SYNC_REVIEW_ORIGIN, {
    month: overrides.month || MONTH,
    exp: overrides.exp || EXP,
    people: overrides.people || ['david'],
    payers: [],
  });
  return {
    generate_rrr: made[overrides.person || 'david'].generate_rrr,
    refresh: made[overrides.person || 'david'].refresh,
  };
}

async function body(overrides = {}) {
  return {
    request: 'kingdom_post_sync_link_validation',
    receiptId: `finance-sync:${MONTH}:${DIGEST}`,
    digest: DIGEST,
    parish: '602757',
    month: MONTH,
    periodEnd: PERIOD_END,
    links: await links(),
    linksExpireAt: EXPIRES_AT,
    ...overrides,
  };
}

function request(payload, headers = {}) {
  return new Request(`${KINGDOM_POST_SYNC_REVIEW_ORIGIN}/api/kingdom-post-sync-links`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Clerk-Service': KINGDOM_POST_SYNC_REVIEW_IDENTITY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      ...headers,
    },
    body: JSON.stringify(payload),
  });
}

async function call(payload, headers, extraEnv) {
  return onRequest({ request: request(payload, headers), env: env(extraEnv) });
}

test('validated request returns only David\'s exact existing Generate RRR and Refresh links', async () => {
  const watcher = watchFetch(true);
  try {
    const payload = await body();
    const res = await call(payload);
    const text = await res.text();
    assert.equal(res.status, 200, text);
    const out = JSON.parse(text);
    assert.equal(out.ok, true);
    assert.equal(out.request, 'kingdom_post_sync_link_validation');
    assert.deepEqual(out.links, { david: payload.links });
    assert.equal(out.recipient, 'david');
    assert.equal(out.month, MONTH);
    assert.equal(watcher.calls.length, 1);
    assert.ok(!('reportId' in out), 'app does not certify a caller report claim');
    assert.ok(!('status' in out), 'app does not certify a caller update-status claim');
    assert.ok(!JSON.stringify(out).includes('refresh_attendance'));
    assert.ok(!JSON.stringify(out).includes('paid'));
  } finally {
    watcher.restore();
  }
});

test('wrong or missing dedicated credential and the read-only automation key are refused', async () => {
  const payload = await body();
  assert.equal((await call(payload, { Authorization: 'Bearer wrong' })).status, 401);
  const revokedHash = createHash('sha256').update('kingdom-post-sync-review-v1\0replacement-key').digest('hex');
  assert.equal((await call(payload, {}, { KINGDOM_POST_SYNC_REVIEW_KEY_SHA256: revokedHash })).status, 401, 'old key stops working after rotation');
  assert.equal((await call(payload, {}, { KINGDOM_POST_SYNC_REVIEW_KEY_SHA256: '' })).status, 503, 'an explicit empty override disables the route instead of falling back');
  assert.equal((await call(payload, { Authorization: '' })).status, 401);
  const automationOnly = await call(payload, { Authorization: '', 'X-Automation-Key': 'test-automation-key' });
  assert.equal(automationOnly.status, 401);
  assert.equal((await call(payload, { 'X-Clerk-Service': 'read-only-automation' })).status, 403);
});

test('link scope, correlation receipt, parish, month, expiry and unverifiable report claims fail closed', async () => {
  const base = await body();
  const changes = [
    { request: 'kingdom_finance_sync_verified' },
    { receiptId: `finance-sync:${MONTH}:${'b'.repeat(64)}` },
    { digest: 'b'.repeat(64) },
    { parish: '659840' },
    { month: '2027-02' },
    { periodEnd: '2027-02-10' },
    { reportId: '159679' },
    { status: 'verified' },
    { editable: true },
    { paymentStatus: 'NOT INITIATED' },
    { invoices: 0 },
    { rrr: null },
    { extra: true },
  ];
  for (const change of changes) {
    const watcher = watchFetch(true);
    try {
      const res = await call({ ...base, ...change });
      assert.equal(res.status, 400, JSON.stringify(change));
    } finally {
      watcher.restore();
    }
  }
});

test('issuer validates signature, person, action, month, test flag, origin and original expiry ceiling', async () => {
  const base = await body();
  const divineLinks = await links({ person: 'divine', people: ['divine'] });
  const wrongOrigin = (await links()).generate_rrr.replace(KINGDOM_POST_SYNC_REVIEW_ORIGIN, 'https://elsewhere.example');
  const expired = await links({ exp: Math.floor(Date.now() / 1000) - 60 });
  const tooLong = await links({ exp: EXP + 60 });
  const cases = [
    { ...base.links, generate_rrr: divineLinks.generate_rrr },
    { ...base.links, generate_rrr: wrongOrigin },
    { ...base.links, generate_rrr: expired.generate_rrr },
    { ...base.links, generate_rrr: tooLong.generate_rrr },
    { ...base.links, generate_rrr: base.links.refresh },
  ];
  for (const badLinks of cases) {
    const watcher = watchFetch(true);
    try {
      const res = await call({ ...base, links: badLinks });
      assert.equal(res.status, 400);
    } finally {
      watcher.restore();
    }
  }
  const watcher = watchFetch(true);
  try {
    assert.equal((await call({ ...base, linksExpireAt: new Date((EXP + 1) * 1000).toISOString() })).status, 400);
  } finally {
    watcher.restore();
  }
});

test('current app button settings are required; the static fallback never authorizes the route', async () => {
  const payload = await body();
  const disabled = watchFetch(false);
  try {
    const res = await call(payload);
    assert.equal(res.status, 403);
    assert.match(await res.text(), /buttons are not currently enabled/);
  } finally {
    disabled.restore();
  }
  const noWatchdog = await call(payload, {}, { CLERK_WATCHDOG_TOKEN: '', CLERK_WATCHDOG_URL: '' });
  assert.equal(noWatchdog.status, 403);
});

test('method is limited and no route result exposes the service credential', async () => {
  const payload = await body();
  const direct = await handleKingdomPostSyncLinks(
    new Request(`${KINGDOM_POST_SYNC_REVIEW_ORIGIN}/api/kingdom-post-sync-links`, { method: 'GET' }),
    env(),
    null,
  );
  assert.equal(direct.status, 405);
  const watcher = watchFetch(true);
  try {
    const res = await call(payload);
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.ok(!text.includes(SERVICE_KEY));
    assert.ok(!text.includes(LINK_SECRET));
  } finally {
    watcher.restore();
  }
});
