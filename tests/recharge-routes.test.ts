import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createPendingRechargeStore } from '../server/pending-recharge-store.ts';
import { rechargeRoutes } from '../server/recharge.ts';
import { authorizationUrl, OPENDESIGN_API_URL } from '../server/providers/opendesign.ts';
import { AMR_PROFILE_ENDPOINTS, isTrustedStripeCheckoutUrl, rechargeIntentUrl } from '../shared/link-billing.ts';
import type { PricingCheckoutMode } from '../shared/prism-pricing.ts';

const OP_ID_1 = '11111111-2222-4333-8444-555555555551';
const OP_ID_2 = '11111111-2222-4333-8444-555555555552';
const CLIENT_OP_1 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee1';
const CLIENT_OP_2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee2';

function fixture(t: TestContext, initialMode: PricingCheckoutMode = 'direct') {
  const user: {
    signedIn: boolean;
    accountScope: string;
    workspaceId: string;
    workspaceConfirmationRequired?: boolean;
  } = { signedIn: true, accountScope: 'scope', workspaceId: 'A' };
  const current = { workspaceId: 'A', activeWorkspaceId: 'A', workspaceMemberId: 'member', workspaceName: 'Team',
    role: 'owner', lifecycleState: 'active', permissions: { canManageBilling: true } };
  const snapshot = { ...current, plan: { tier: 'free' }, permissions: { canRecharge: true }, apiWallet: { enabled: true, balanceUsd: '0.0000' } };
  const requests: Request[] = [];
  const profile: { apiUrl: string; token: string; userId?: string } = {
    apiUrl: OPENDESIGN_API_URL,
    token: 'mock-control',
    userId: 'user-owner-1',
  };
  let checkoutMode: PricingCheckoutMode = initialMode;
  const app = rechargeRoutes(
    async () => user,
    async () => profile,
    async () => checkoutMode,
  );
  const headers = { 'X-OpenTV-Account-Scope': 'scope', 'Content-Type': 'application/json' };
  const balance = () => app.request('/balance', { headers });
  const open = (
    amountUsd: unknown,
    workspaceId = 'A',
    extra: Record<string, unknown> = {},
    headerOverrides: Record<string, string> = {},
  ) => app.request('/recharge', {
    method: 'POST',
    headers: { ...headers, ...headerOverrides },
    body: JSON.stringify({ workspaceId, amountUsd, ...extra }),
  });
  const pollStatus = (operationId: string, headerOverrides: Record<string, string> = {}) =>
    app.request(`/recharge/${encodeURIComponent(operationId)}`, {
      method: 'GET',
      headers: { 'X-OpenTV-Account-Scope': 'scope', ...headerOverrides },
    });
  const intent = { status: 200, intentId: 'browser-id' };
  const direct = {
    status: 200,
    operationId: OP_ID_1,
    checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_a1b2c3',
    errorBody: undefined as Record<string, unknown> | undefined,
  };
  const cancel = {
    status: 200,
    body: { status: 'cancelled' } as Record<string, unknown>,
  };
  const statusQuery = {
    status: 200,
    body: {
      operation: {
        operationId: OP_ID_1,
        paymentStatus: 'awaiting_payment',
        entitlementStatus: 'pending',
      },
    } as Record<string, unknown>,
  };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const req = new Request(url, init);
    requests.push(req);
    if (url.endsWith('/current')) return Response.json(current);
    if (url.endsWith('/billing/snapshot')) return Response.json(snapshot);
    if (url.endsWith('/auth/intents')) return Response.json({ intentId: intent.intentId }, { status: intent.status });
    if (url.endsWith('/cancel')) return Response.json(cancel.body, { status: cancel.status });
    if (url.includes('/billing/desktop-recharges/')) {
      return Response.json(statusQuery.body, { status: statusQuery.status });
    }
    if (url.endsWith('/billing/desktop-recharges')) {
      if (direct.status !== 200) {
        return Response.json(direct.errorBody ?? { error: 'unavailable' }, { status: direct.status });
      }
      return Response.json({
        operation: { operationId: direct.operationId },
        checkoutUrl: direct.checkoutUrl,
      });
    }
    throw Error('Unexpected request: ' + url);
  });
  return {
    user,
    current,
    snapshot,
    profile,
    requests,
    balance,
    open,
    pollStatus,
    intent,
    direct,
    cancel,
    statusQuery,
    setMode(mode: PricingCheckoutMode) { checkoutMode = mode; },
    app,
  };
}

test('direct checkout calls Cloud desktop-recharges with expected user header, strips local scope, and validates Stripe URL', async t => {
  const f = fixture(t, 'direct');
  const res = await f.open(20, 'A', {
    expectedBonusCents: 1000,
    clientOperationId: CLIENT_OP_1,
    locale: 'zh-CN',
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await res.json(), {
    mode: 'direct',
    operationId: OP_ID_1,
    checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_a1b2c3',
  });
  const calls = f.requests.splice(0);
  assert.deepEqual(calls.map(req => req.method), ['GET', 'GET', 'POST']);
  const createReq = calls[2];
  assert.equal(createReq.url, OPENDESIGN_API_URL + '/api/v1/workspaces/A/billing/desktop-recharges');
  assert.equal(createReq.headers.get('authorization'), 'Bearer mock-control');
  assert.equal(createReq.headers.get('x-expected-app-user-id'), 'user-owner-1');
  assert.equal(createReq.headers.get('x-opentv-account-scope'), null);
  assert.deepEqual(await createReq.json(), {
    amountUsd: '20',
    clientOperationId: CLIENT_OP_1,
    expectedBonusCents: 1000,
    locale: 'zh-CN',
    source: 'opentv',
    entry: 'desktop_pricing',
  });

  // Locale mapping: ja-JP -> ja, en-US -> en-US, zh-TW -> zh-TW, ko-KR -> ko.
  for (const [inputLocale, expectedLocale] of [
    ['ja-JP', 'ja'],
    ['en-US', 'en-US'],
    ['zh-TW', 'zh-TW'],
    ['ko-KR', 'ko'],
  ] as const) {
    const r = await f.open(40, 'A', { clientOperationId: CLIENT_OP_2, locale: inputLocale });
    assert.equal(r.status, 200);
    const createCall = f.requests.splice(0)[2];
    const body = await createCall.json();
    assert.equal(body.locale, expectedLocale);
  }

  f.snapshot.apiWallet.balanceUsd = '30.0000';
  const balance = await f.balance();
  assert.equal((await balance.json()).balanceCents, 3000);
  assert.equal(f.requests.length, 2);
});

test('direct checkout forwards optional entryId and entryOccurredAt when provided', async t => {
  const f = fixture(t, 'direct');
  const entryId = '550e8400-e29b-41d4-a716-446655440099';
  const entryOccurredAt = '2026-12-21T06:00:00.000Z';
  const res = await f.open(20, 'A', {
    clientOperationId: CLIENT_OP_1,
    locale: 'zh-CN',
    entryId,
    entryOccurredAt,
  });
  assert.equal(res.status, 200);
  const createReq = f.requests.splice(0)[2];
  assert.deepEqual(await createReq.json(), {
    amountUsd: '20',
    clientOperationId: CLIENT_OP_1,
    locale: 'zh-CN',
    source: 'opentv',
    entry: 'desktop_pricing',
    entryId,
    entryOccurredAt,
  });
});

test('console checkoutMode falls back to auth/intents with mode=intent and OpenTV attribution query params', async t => {
  const f = fixture(t, 'console');
  const explicitEntryId = '550e8400-e29b-41d4-a716-446655440100';
  const explicitEntryAt = '2026-12-21T06:15:00.000Z';
  for (const amount of [20, 40, 100, 200, 400, 10, 123, 1000]) {
    const response = await f.open(amount);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await response.json(), { mode: 'intent', intentId: 'browser-id' });
    const calls = f.requests.splice(0);
    assert.deepEqual(calls.map(req => req.method), ['GET', 'GET', 'POST']);
    const intent = calls[2];
    assert.equal(intent.url, OPENDESIGN_API_URL + '/api/v1/auth/intents');
    assert.equal(intent.headers.get('authorization'), 'Bearer mock-control');
    const body = await intent.json() as { target: string };
    assert.ok(body.target.startsWith('/api-keys?'), `unexpected target: ${body.target}`);
    const params = new URLSearchParams(body.target.slice('/api-keys?'.length));
    assert.equal(params.get('workspaceId'), 'A');
    assert.equal(params.get('billing'), 'recharge');
    assert.equal(params.get('rechargeAmount'), String(amount));
    assert.equal(params.get('od_origin'), 'opentv');
    assert.equal(params.get('od_entry_source'), 'opentv_pricing_modal_recharge');
    assert.ok(params.get('od_entry_id')?.trim(), 'expected generated od_entry_id');
    assert.ok(Number.isFinite(Date.parse(params.get('od_entry_at') ?? '')), 'expected ISO od_entry_at');
    assert.equal(params.get('utm_source'), 'opentv');
    assert.equal(params.get('utm_medium'), 'desktop_app');
    assert.equal(params.get('utm_campaign'), 'opentv_pricing');
    assert.equal(params.get('utm_content'), 'pricing_modal_recharge');
  }

  // Caller-supplied entryId and entryOccurredAt are preserved on the internal intent target.
  const explicitRes = await f.open(100, 'A', {
    entryId: explicitEntryId,
    entryOccurredAt: explicitEntryAt,
  });
  assert.equal(explicitRes.status, 200);
  const explicitIntent = f.requests.splice(0)[2];
  const explicitBody = await explicitIntent.json() as { target: string };
  const explicitParams = new URLSearchParams(explicitBody.target.slice('/api-keys?'.length));
  assert.equal(explicitParams.get('od_entry_id'), explicitEntryId);
  assert.equal(explicitParams.get('od_entry_at'), explicitEntryAt);
  // External login URL keeps only intentId and never exposes marketing parameters.
  assert.equal(rechargeIntentUrl('browser-id'), 'https://open-design.ai/cloud/login?intentId=browser-id');
});

test('blocks cross-site and cross-origin localhost write requests with 403 and non-JSON Content-Type with 415', async t => {
  const f = fixture(t, 'direct');

  // Sec-Fetch-Site: cross-site
  const crossSite = await f.open(20, 'A', {}, { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(crossSite.status, 403);
  assert.deepEqual(await crossSite.json(), { error: 'cross_origin_forbidden' });

  // External Origin mismatch
  const evilOrigin = await f.open(20, 'A', {}, { Host: '127.0.0.1:3001', Origin: 'https://evil.example' });
  assert.equal(evilOrigin.status, 403);
  assert.deepEqual(await evilOrigin.json(), { error: 'cross_origin_forbidden' });

  // Different loopback port mismatch
  const otherPort = await f.open(20, 'A', {}, { Host: '127.0.0.1:3001', Origin: 'http://127.0.0.1:9999' });
  assert.equal(otherPort.status, 403);
  assert.deepEqual(await otherPort.json(), { error: 'cross_origin_forbidden' });

  // Opaque null Origin
  const nullOrigin = await f.open(20, 'A', {}, { Host: '127.0.0.1:3001', Origin: 'null' });
  assert.equal(nullOrigin.status, 403);
  assert.deepEqual(await nullOrigin.json(), { error: 'cross_origin_forbidden' });

  // Protocol mismatch (https Origin hitting http localhost)
  const protoMismatch = await f.open(20, 'A', {}, { Host: '127.0.0.1:3001', Origin: 'https://127.0.0.1:3001' });
  assert.equal(protoMismatch.status, 403);
  assert.deepEqual(await protoMismatch.json(), { error: 'cross_origin_forbidden' });

  // Non-JSON Content-Type rejected with 415
  const textBody = await f.app.request('/recharge', {
    method: 'POST',
    headers: { 'X-OpenTV-Account-Scope': 'scope', 'Content-Type': 'text/plain', Host: '127.0.0.1:3001', Origin: 'http://127.0.0.1:3001' },
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 20 }),
  });
  assert.equal(textBody.status, 415);
  assert.deepEqual(await textBody.json(), { error: 'unsupported_media_type' });
  assert.equal(f.requests.length, 0);

  // Matching same-origin Host + Origin + application/json succeeds
  const sameOrigin = await f.open(20, 'A', {}, {
    Host: '127.0.0.1:3001',
    Origin: 'http://127.0.0.1:3001',
    'Sec-Fetch-Site': 'same-origin',
    'Content-Type': 'application/json; charset=utf-8',
  });
  assert.equal(sameOrigin.status, 200);
});

test('rejects untrusted or malformed Stripe checkout URLs with 502 invalid_checkout_url', async t => {
  const f = fixture(t, 'direct');
  for (const unsafeUrl of [
    'http://checkout.stripe.com/c/pay/cs_test',
    'https://evil.example/c/pay/cs_test',
    'https://checkout.stripe.com.evil.example/c/pay/cs_test',
    'https://user:pass@checkout.stripe.com/c/pay/cs_test',
    'https://checkout.stripe.com:8443/c/pay/cs_test',
    'https://checkout.stripe.com/c/pay/cs_test\r\nfoo',
    'https://checkout.stripe.com/c/pay/cs_\u0000test',
    'https://checkout.stripe.com/c/pay/cs_\ttest',
    'javascript:alert(1)',
    '',
  ]) {
    assert.equal(isTrustedStripeCheckoutUrl(unsafeUrl), false, unsafeUrl);
    f.direct.checkoutUrl = unsafeUrl;
    const res = await f.open(20);
    assert.equal(res.status, 502, unsafeUrl);
    assert.deepEqual(await res.json(), { error: 'invalid_checkout_url' });
  }
  assert.equal(isTrustedStripeCheckoutUrl('https://checkout.stripe.com/c/pay/cs_live_123'), true);
});

test('synchronously cancels previousOperationId when switching amounts and aborts new order if already_completed', async t => {
  const f = fixture(t, 'direct');

  // 1. Previous order already paid -> stop creating new order and return already_paid with entitlementStatus
  f.cancel.status = 200;
  f.cancel.body = { status: 'already_completed', operation: { operationId: OP_ID_1, entitlementStatus: 'pending' } };
  const alreadyPaid = await f.open(100, 'A', {
    clientOperationId: CLIENT_OP_2,
    previousOperationId: OP_ID_1,
  });
  assert.equal(alreadyPaid.status, 200);
  assert.deepEqual(await alreadyPaid.json(), { mode: 'already_paid', operationId: OP_ID_1, paymentStatus: 'paid', entitlementStatus: 'pending' });
  const paidCalls = f.requests.splice(0);
  assert.equal(paidCalls.length, 3); // current, snapshot, cancel (NO create call)
  assert.equal(paidCalls[2].url, `${OPENDESIGN_API_URL}/api/v1/workspaces/A/billing/desktop-recharges/${OP_ID_1}/cancel`);
  assert.equal(paidCalls[2].headers.get('x-expected-app-user-id'), 'user-owner-1');
  assert.equal(paidCalls[2].headers.get('x-opentv-account-scope'), null);
  assert.deepEqual(await paidCalls[2].json(), {});

  // 2. Previous order cancelled / already_expired / 404 -> proceeds to create new order
  for (const scenario of [
    { status: 200, body: { status: 'cancelled' } },
    { status: 200, body: { status: 'already_expired' } },
    { status: 404, body: { error: 'not_found' } },
  ]) {
    f.cancel.status = scenario.status;
    f.cancel.body = scenario.body;
    f.direct.operationId = OP_ID_2;
    const created = await f.open(100, 'A', {
      clientOperationId: CLIENT_OP_2,
      previousOperationId: OP_ID_1,
    });
    assert.equal(created.status, 200);
    assert.deepEqual(await created.json(), {
      mode: 'direct',
      operationId: OP_ID_2,
      checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_a1b2c3',
    });
    const calls = f.requests.splice(0);
    assert.equal(calls.length, 4); // current, snapshot, cancel, create
  }

  // 3. Cancel failure (503) stops before creating a duplicate order; unknown cancel 409 maps to order_conflict
  f.cancel.status = 503;
  f.cancel.body = { error: 'unavailable' };
  const cancelFailed = await f.open(100, 'A', {
    clientOperationId: CLIENT_OP_2,
    previousOperationId: OP_ID_1,
  });
  assert.equal(cancelFailed.status, 503);
  assert.equal(f.requests.splice(0).length, 3);

  f.cancel.status = 409;
  f.cancel.body = { error: 'operation_locked' };
  const cancelConflict = await f.open(100, 'A', {
    clientOperationId: CLIENT_OP_2,
    previousOperationId: OP_ID_1,
  });
  assert.equal(cancelConflict.status, 409);
  assert.deepEqual(await cancelConflict.json(), { error: 'order_conflict' });
  assert.equal(f.requests.splice(0).length, 3);
});

test('forwards 409 offer_changed with actualBonusCents and 409 account_changed', async t => {
  const f = fixture(t, 'direct');

  f.direct.status = 409;
  f.direct.errorBody = { error: 'offer_changed', actualBonusCents: 0 };
  const offerRes = await f.open(20, 'A', { expectedBonusCents: 1000 });
  assert.equal(offerRes.status, 409);
  assert.deepEqual(await offerRes.json(), { error: 'offer_changed', actualBonusCents: 0 });

  f.direct.errorBody = { error: 'account_changed' };
  const accountRes = await f.open(20, 'A', { expectedBonusCents: 0 });
  assert.equal(accountRes.status, 409);
  assert.deepEqual(await accountRes.json(), { error: 'account_changed' });

  // Other Cloud 409 conflicts map to order_conflict rather than masquerading as workspace change.
  f.direct.errorBody = { error: 'operation_already_completed' };
  const conflictRes = await f.open(20, 'A', { expectedBonusCents: 0 });
  assert.equal(conflictRes.status, 409);
  assert.deepEqual(await conflictRes.json(), { error: 'order_conflict' });
});

test('polls GET /recharge/:operationId with UUID validation, scope check, and user header', async t => {
  const f = fixture(t, 'direct');

  // Non-UUID rejected before any upstream call
  const badId = await f.pollStatus('not-a-uuid');
  assert.equal(badId.status, 400);
  assert.deepEqual(await badId.json(), { error: 'invalid_operation_id' });
  assert.equal(f.requests.length, 0);

  // Valid UUID (including uppercase) returns paymentStatus and entitlementStatus without redundant wallet reads
  f.statusQuery.status = 200;
  f.statusQuery.body = {
    operation: {
      operationId: OP_ID_1,
      paymentStatus: 'paid',
      entitlementStatus: 'applied',
    },
  };
  const ok = await f.pollStatus(OP_ID_1.toUpperCase());
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), {
    operationId: OP_ID_1,
    paymentStatus: 'paid',
    entitlementStatus: 'applied',
  });
  const pollCalls = f.requests.splice(0);
  assert.equal(pollCalls.length, 1);
  assert.equal(pollCalls[0].url, `${OPENDESIGN_API_URL}/api/v1/workspaces/A/billing/desktop-recharges/${OP_ID_1.toUpperCase()}`);
  assert.equal(pollCalls[0].headers.get('x-expected-app-user-id'), 'user-owner-1');
  assert.equal(pollCalls[0].headers.get('x-opentv-account-scope'), null);

  // 404 propagates as 404 not_found; non-account 409 maps to 502 instead of locking page as workspaceChanged
  f.statusQuery.status = 404;
  f.statusQuery.body = { error: 'not_found' };
  const missing = await f.pollStatus(OP_ID_1);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'not_found' });

  f.statusQuery.status = 409;
  f.statusQuery.body = { error: 'unexpected_conflict' };
  const pollConflict = await f.pollStatus(OP_ID_1);
  assert.equal(pollConflict.status, 502);
  assert.deepEqual(await pollConflict.json(), { error: 'wallet_unavailable' });

  // Scope mismatch rejected with 409
  const wrongScope = await f.pollStatus(OP_ID_1, { 'X-OpenTV-Account-Scope': 'stale-scope' });
  assert.equal(wrongScope.status, 409);
});

test('denies invalid amounts, missing login, changed scope, stale selection and non-owners without creating orders', async t => {
  const f = fixture(t, 'direct');
  for (const value of [9, 10.1, '10', null, Number.MAX_SAFE_INTEGER]) assert.equal((await f.open(value)).status, 400);
  assert.equal((await f.open(20, 'A', { clientOperationId: 'not-a-uuid' })).status, 400);
  assert.equal((await f.open(20, 'A', { previousOperationId: 'not-a-uuid' })).status, 400);
  assert.equal((await f.open(20, 'A', { expectedBonusCents: -1 })).status, 400);
  f.user.signedIn = false;
  assert.equal((await f.open(20)).status, 401);
  f.user.signedIn = true;
  f.user.accountScope = 'new';
  assert.equal((await f.open(20)).status, 409);
  assert.equal(f.requests.length, 0);
  f.user.accountScope = 'scope';
  assert.equal((await f.open(20, 'B')).status, 409);
  f.user.workspaceId = 'B';
  assert.equal((await f.balance()).status, 409);
  assert.equal((await f.open(20)).status, 409);
  f.user.workspaceId = 'A';
  f.user.workspaceConfirmationRequired = true;
  const requestsBeforeConfirm = f.requests.length;
  assert.equal((await f.balance()).status, 409);
  assert.equal((await f.open(20)).status, 409);
  assert.equal(f.requests.length, requestsBeforeConfirm);
  f.user.workspaceConfirmationRequired = false;
  f.current.role = 'admin';
  assert.equal((await f.open(20)).status, 403);
  f.current.role = 'owner';
  f.current.lifecycleState = 'locked';
  assert.equal((await f.open(20)).status, 403);
  f.current.lifecycleState = 'active';
  f.snapshot.permissions.canRecharge = false;
  assert.equal((await f.open(20)).status, 403);
  f.snapshot.permissions.canRecharge = true;
  f.profile.apiUrl = 'https://staging.invalid';
  assert.equal((await f.open(20)).status, 503);
  f.snapshot.apiWallet.enabled = false;
  assert.notEqual((await f.open(20)).status, 200);
  assert.ok(f.requests.every(r => r.method === 'GET'));
});

test('failed intent and malformed response do not fall back to a different payment path', async t => {
  const f = fixture(t, 'console');
  f.intent.status = 401;
  assert.equal((await f.open(20)).status, 401);
  f.intent.status = 200;
  f.intent.intentId = '';
  assert.equal((await f.open(20)).status, 502);
  assert.equal(f.requests.length, 6);
});

test('connector authorization accepts only trusted origins for the active AMR profile', t => {
  const previous = process.env.OPENTV_AMR_PROFILE;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENTV_AMR_PROFILE;
    else process.env.OPENTV_AMR_PROFILE = previous;
  });
  for (const selected of Object.values(AMR_PROFILE_ENDPOINTS)) {
    process.env.OPENTV_AMR_PROFILE = selected.profileName;
    for (const candidate of Object.values(AMR_PROFILE_ENDPOINTS)) {
      const link = candidate.loginUrl + '?code=sample';
      assert.equal(authorizationUrl(link), candidate === selected ? link : undefined);
    }
    const { hostname } = new URL(selected.loginUrl);
    for (const unsafe of [
      `http://${hostname}/login`, `https://${hostname}.example/login`,
      `https://${hostname}:8443/login`, `https://user@${hostname}/login`,
      selected.loginUrl + '?access_token=sample', selected.loginUrl + '#secret',
    ]) assert.equal(authorizationUrl(unsafe), undefined);
  }
});

test('supports explicit OPENTV_AMR_PROFILE=test and feature-test while blocking cross-environment origins', async t => {
  const prevProfile = process.env.OPENTV_AMR_PROFILE;
  t.after(() => {
    if (prevProfile === undefined) delete process.env.OPENTV_AMR_PROFILE;
    else process.env.OPENTV_AMR_PROFILE = prevProfile;
  });

  process.env.OPENTV_AMR_PROFILE = 'test';
  const f = fixture(t, 'console');

  // Prod apiUrl must be rejected when OPENTV_AMR_PROFILE=test.
  assert.equal((await f.open(20)).status, 503);

  // Matching test apiUrl succeeds and returns the paired test loginBaseUrl.
  f.profile.apiUrl = AMR_PROFILE_ENDPOINTS.test.apiUrl;
  const testRes = await f.open(20);
  assert.equal(testRes.status, 200);
  assert.deepEqual(await testRes.json(), {
    mode: 'intent',
    intentId: 'browser-id',
    loginBaseUrl: AMR_PROFILE_ENDPOINTS.test.loginUrl,
  });

  // Feature-test profile routes to amr-feature login origin.
  process.env.OPENTV_AMR_PROFILE = 'feature-test';
  f.profile.apiUrl = AMR_PROFILE_ENDPOINTS['feature-test'].apiUrl;
  const featureRes = await f.open(40);
  assert.equal(featureRes.status, 200);
  assert.deepEqual(await featureRes.json(), {
    mode: 'intent',
    intentId: 'browser-id',
    loginBaseUrl: AMR_PROFILE_ENDPOINTS['feature-test'].loginUrl,
  });

  // This process booted with the production renderer. A development
  // override on the server must not redirect its login intent elsewhere.
  for (const url of [AMR_PROFILE_ENDPOINTS.test.loginUrl, 'https://evil.example/login']) {
    assert.throws(() => rechargeIntentUrl('id-1', url), /environment mismatch/);
  }
  assert.equal(rechargeIntentUrl('id-2'), 'https://open-design.ai/cloud/login?intentId=id-2');
});

test('distinguishes 409 account_changed from 409 workspace_changed across balance, poll, and recharge routes', async t => {
  const f = fixture(t, 'direct');

  // Account scope mismatch returns 409 account_changed
  f.user.accountScope = 'other-account-scope';
  const balAcc = await f.balance();
  assert.equal(balAcc.status, 409);
  assert.deepEqual(await balAcc.json(), { error: 'account_changed' });
  const openAcc = await f.open(20);
  assert.equal(openAcc.status, 409);
  assert.deepEqual(await openAcc.json(), { error: 'account_changed' });
  const pollAcc = await f.pollStatus(OP_ID_1);
  assert.equal(pollAcc.status, 409);
  assert.deepEqual(await pollAcc.json(), { error: 'account_changed' });
  f.user.accountScope = 'scope';

  // Workspace confirmation required / mismatch returns 409 workspace_changed (even when accountScope also rotated)
  f.user.accountScope = 'rotated-on-ws-confirm';
  f.user.workspaceConfirmationRequired = true;
  const balWs = await f.balance();
  assert.equal(balWs.status, 409);
  assert.deepEqual(await balWs.json(), { error: 'workspace_changed' });
  const openWs = await f.open(20);
  assert.equal(openWs.status, 409);
  assert.deepEqual(await openWs.json(), { error: 'workspace_changed' });
  f.user.workspaceConfirmationRequired = false;
  f.user.accountScope = 'scope';
  f.user.workspaceId = 'B';
  const balMismatch = await f.balance();
  assert.equal(balMismatch.status, 409);
  assert.deepEqual(await balMismatch.json(), { error: 'workspace_changed' });
  f.user.workspaceId = 'A';

  // credentials(scope) throwing 409 -> 409 account_changed
  const credApp = rechargeRoutes(
    async () => ({ signedIn: true, accountScope: 'scope', workspaceId: 'A' }),
    async () => { throw Object.assign(new Error('Account changed'), { status: 409 }); },
    async () => 'direct',
  );
  const credRes = await credApp.request('/balance', { headers: { 'X-OpenTV-Account-Scope': 'scope' } });
  assert.equal(credRes.status, 409);
  assert.deepEqual(await credRes.json(), { error: 'account_changed' });
});

test('persists pending direct recharge across restart and reconciles on /balance before reading wallet', async t => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-pending-recharge-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const pendingStorePath = path.join(tmpDir, 'pending-recharge.json');

  const user = { signedIn: true, accountScope: 'scope', workspaceId: 'A' };
  const current = { workspaceId: 'A', activeWorkspaceId: 'A', workspaceMemberId: 'member', workspaceName: 'Team',
    role: 'owner', lifecycleState: 'active', permissions: { canManageBilling: true } };
  const snapshot = { ...current, plan: { tier: 'free' }, permissions: { canRecharge: true }, apiWallet: { enabled: true, balanceUsd: '0.0000' } };
  const profile = { apiUrl: OPENDESIGN_API_URL, token: 'mock-control', userId: 'user-owner-1' };
  const calls: string[] = [];
  let reconcileOutcome: 'paid_applied' | 'timeout' | 'expired' | 'not_found' = 'paid_applied';
  let cancelOutcome: 'already_pending' | 'already_applied' | 'cancelled' = 'already_pending';

  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    if (url.endsWith('/current')) return Response.json(current);
    if (url.endsWith('/billing/snapshot')) return Response.json(snapshot);
    if (url.endsWith('/cancel')) {
      if (cancelOutcome === 'already_pending') {
        return Response.json({ status: 'already_completed', entitlementStatus: 'pending' });
      }
      if (cancelOutcome === 'already_applied') {
        return Response.json({ status: 'already_completed', operation: { operationId: OP_ID_1, entitlementStatus: 'applied' } });
      }
      return Response.json({ status: 'cancelled' });
    }
    if (url.endsWith('/billing/desktop-recharges')) {
      return Response.json({
        operation: { operationId: OP_ID_1 },
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_restart_test',
      });
    }
    if (url.endsWith(`/billing/desktop-recharges/${OP_ID_1}`)) {
      if (reconcileOutcome === 'timeout') throw new Error('network timeout');
      if (reconcileOutcome === 'not_found') return Response.json({ error: 'not_found' }, { status: 404 });
      if (reconcileOutcome === 'expired') {
        return Response.json({
          operation: { operationId: OP_ID_1, paymentStatus: 'expired', entitlementStatus: 'pending' },
        });
      }
      // Simulate Cloud reconcile crediting balance during status poll
      snapshot.apiWallet.balanceUsd = '20.0000';
      return Response.json({
        operation: { operationId: OP_ID_1, paymentStatus: 'paid', entitlementStatus: 'applied' },
      });
    }
    throw new Error('Unexpected fetch: ' + url);
  });

  const headers = { 'X-OpenTV-Account-Scope': 'scope', 'Content-Type': 'application/json' };
  const app1 = rechargeRoutes(async () => user, async () => profile, async () => 'direct', { pendingStorePath });
  const createRes = await app1.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 20, clientOperationId: CLIENT_OP_1 }),
  });
  assert.equal(createRes.status, 200);

  // Verify zero-PII persisted JSON (multi-workspace entries array)
  const saved = JSON.parse(await readFile(pendingStorePath, 'utf8')) as { entries: Array<Record<string, unknown>> };
  assert.deepEqual(Object.keys(saved), ['entries']);
  assert.equal(saved.entries.length, 1);
  assert.deepEqual(Object.keys(saved.entries[0]).sort(), [
    'amountUsd',
    'clientOperationId',
    'expectedBonusCents',
    'operationId',
    'updatedAt',
    'workspaceId',
  ]);
  assert.equal(saved.entries[0].workspaceId, 'A');
  assert.equal(saved.entries[0].operationId, OP_ID_1);
  assert.equal(saved.entries[0].clientOperationId, CLIENT_OP_1);
  assert.equal(saved.entries[0].amountUsd, 20);
  assert.equal(saved.entries[0].expectedBonusCents, 0);

  // Simulate process restart with a fresh rechargeRoutes instance; /balance reconciles BEFORE reading wallet.
  calls.length = 0;
  const app2 = rechargeRoutes(async () => user, async () => profile, async () => 'direct', { pendingStorePath });
  const balRes = await app2.request('/balance', { headers: { 'X-OpenTV-Account-Scope': 'scope' } });
  assert.equal(balRes.status, 200);
  assert.equal((await balRes.json()).balanceCents, 2000);
  assert.equal(calls[0], `${OPENDESIGN_API_URL}/api/v1/workspaces/A/billing/desktop-recharges/${OP_ID_1}`);
  assert.ok(calls[1].endsWith('/current'));

  // File should be cleared once terminal paid+applied was observed, so second /balance skips reconcile.
  calls.length = 0;
  const balRes2 = await app2.request('/balance', { headers: { 'X-OpenTV-Account-Scope': 'scope' } });
  assert.equal(balRes2.status, 200);
  assert.ok(calls.every(u => !u.includes('/desktop-recharges/')));

  // Reconcile failure must fail-open and never block /balance.
  await writeFile(pendingStorePath, JSON.stringify({ workspaceId: 'A', operationId: OP_ID_1, updatedAt: Date.now() }));
  reconcileOutcome = 'timeout';
  const balRes3 = await app2.request('/balance', { headers: { 'X-OpenTV-Account-Scope': 'scope' } });
  assert.equal(balRes3.status, 200);

  // Expired (> 24h) pending record is ignored and cleaned up without calling Cloud reconcile.
  calls.length = 0;
  await writeFile(pendingStorePath, JSON.stringify({ workspaceId: 'A', operationId: OP_ID_1, updatedAt: Date.now() - 25 * 3600_000 }));
  const balRes4 = await app2.request('/balance', { headers: { 'X-OpenTV-Account-Scope': 'scope' } });
  assert.equal(balRes4.status, 200);
  assert.ok(calls.every(u => !u.includes('/desktop-recharges/')));

  // GET /recharge/:operationId terminal states (expired / 404) clear the pending file.
  for (const mode of ['expired', 'not_found'] as const) {
    await writeFile(pendingStorePath, JSON.stringify({ workspaceId: 'A', operationId: OP_ID_1, updatedAt: Date.now() }));
    reconcileOutcome = mode;
    const pollRes = await app2.request(`/recharge/${OP_ID_1}`, { headers: { 'X-OpenTV-Account-Scope': 'scope' } });
    assert.equal(pollRes.status, mode === 'not_found' ? 404 : 200);
    await assert.rejects(() => readFile(pendingStorePath, 'utf8'));
  }

  // POST /recharge cancel: already_completed+pending persists OP_ID_1; already_completed+applied clears it.
  cancelOutcome = 'already_pending';
  const uncredited = await app2.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 40, previousOperationId: OP_ID_1, clientOperationId: CLIENT_OP_2 }),
  });
  assert.equal(uncredited.status, 200);
  assert.deepEqual(await uncredited.json(), { mode: 'already_paid', operationId: OP_ID_1, paymentStatus: 'paid', entitlementStatus: 'pending' });
  const persisted = JSON.parse(await readFile(pendingStorePath, 'utf8')) as { entries: Array<{ operationId: string }> };
  assert.equal(persisted.entries[0]?.operationId, OP_ID_1);

  cancelOutcome = 'already_applied';
  const credited = await app2.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 40, previousOperationId: OP_ID_1, clientOperationId: CLIENT_OP_2 }),
  });
  assert.equal(credited.status, 200);
  assert.deepEqual(await credited.json(), { mode: 'already_paid', operationId: OP_ID_1, paymentStatus: 'paid', entitlementStatus: 'applied' });
  await assert.rejects(() => readFile(pendingStorePath, 'utf8'));
});

test('enforces non-empty X-Expected-App-User-Id on all Cloud desktop-recharges calls with refresh fallback and fail-closed guard', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-userid-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pendingStorePath = path.join(dir, 'pending-recharge.json');

  const current = {
    workspaceId: 'A', activeWorkspaceId: 'A', workspaceMemberId: 'member', workspaceName: 'Team',
    role: 'owner', lifecycleState: 'active', permissions: { canManageBilling: true },
  };
  const snapshot = { ...current, plan: { tier: 'free' }, permissions: { canRecharge: true }, apiWallet: { enabled: true, balanceUsd: '0.0000' } };
  const upstreamRecharges: Array<{ url: string; expectedUser: string | null }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const req = new Request(url, init);
    if (url.endsWith('/current')) return Response.json(current);
    if (url.endsWith('/billing/snapshot')) return Response.json(snapshot);
    if (url.includes('/billing/desktop-recharges')) {
      upstreamRecharges.push({ url, expectedUser: req.headers.get('x-expected-app-user-id') });
      if (url.endsWith('/billing/desktop-recharges')) {
        return Response.json({ operation: { operationId: OP_ID_1 }, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_uid_1' });
      }
      return Response.json({ operation: { operationId: OP_ID_1, paymentStatus: 'awaiting_payment', entitlementStatus: 'pending' } });
    }
    throw new Error('Unexpected fetch: ' + url);
  });

  // 1. When credentials(scope) lacks userId, falls back to account(true) refresh userId.
  let refreshCalls = 0;
  const appWithRefresh = rechargeRoutes(
    async (refresh) => {
      if (refresh) {
        refreshCalls += 1;
        return { signedIn: true, accountScope: 'scope', workspaceId: 'A', userId: 'refreshed-uid-42' };
      }
      return { signedIn: true, accountScope: 'scope', workspaceId: 'A' };
    },
    async () => ({ apiUrl: OPENDESIGN_API_URL, token: 'mock-control' }),
    async () => 'direct',
    { pendingStorePath },
  );
  const res1 = await appWithRefresh.request('/recharge', {
    method: 'POST',
    headers: { 'X-OpenTV-Account-Scope': 'scope', 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 20, clientOperationId: CLIENT_OP_1 }),
  });
  assert.equal(res1.status, 200);
  assert.equal(refreshCalls, 1);
  assert.equal(upstreamRecharges.length, 1);
  assert.equal(upstreamRecharges[0].expectedUser, 'refreshed-uid-42');

  // 2. When userId is still empty after refresh, fail-closed with 401 on direct create/poll and skip reconcile on /balance.
  upstreamRecharges.length = 0;
  await writeFile(pendingStorePath, JSON.stringify({ workspaceId: 'A', operationId: OP_ID_1, updatedAt: Date.now() }));
  const appMissingUid = rechargeRoutes(
    async () => ({ signedIn: true, accountScope: 'scope', workspaceId: 'A' }),
    async () => ({ apiUrl: OPENDESIGN_API_URL, token: 'mock-control' }),
    async () => 'direct',
    { pendingStorePath },
  );
  const balRes = await appMissingUid.request('/balance', { headers: { 'X-OpenTV-Account-Scope': 'scope' } });
  assert.equal(balRes.status, 200);
  assert.equal(upstreamRecharges.length, 0);

  const pollRes = await appMissingUid.request(`/recharge/${OP_ID_1}`, { headers: { 'X-OpenTV-Account-Scope': 'scope' } });
  assert.equal(pollRes.status, 401);
  const createRes = await appMissingUid.request('/recharge', {
    method: 'POST',
    headers: { 'X-OpenTV-Account-Scope': 'scope', 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 20, clientOperationId: CLIENT_OP_2 }),
  });
  assert.equal(createRes.status, 401);
  assert.equal(upstreamRecharges.length, 0);
});

test('throttles /balance pending-recharge reconciliation and rejects symlink targets in pending store', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-pending-throttle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pendingStorePath = path.join(dir, 'pending-recharge.json');

  // 1. Symlink refusal: createPendingRechargeStore must never overwrite or read through a symlink.
  const targetFile = path.join(dir, 'outside.txt');
  const symlinkPath = path.join(dir, 'pending-link.json');
  await writeFile(targetFile, 'untouched-secret');
  await symlink(targetFile, symlinkPath);
  const symlinkStore = createPendingRechargeStore(symlinkPath);
  await symlinkStore.save({ workspaceId: 'A', operationId: OP_ID_1, updatedAt: Date.now() });
  assert.equal(await symlinkStore.read('A'), null);
  assert.equal(await readFile(targetFile, 'utf8'), 'untouched-secret');

  // 2. Throttle window: repeated /balance calls or /balance after /recharge/:opId skip duplicate status queries.
  const current = {
    workspaceId: 'A', activeWorkspaceId: 'A', workspaceMemberId: 'member', workspaceName: 'Team',
    role: 'owner', lifecycleState: 'active', permissions: { canManageBilling: true },
  };
  const snapshot = { ...current, plan: { tier: 'free' }, permissions: { canRecharge: true }, apiWallet: { enabled: true, balanceUsd: '0.0000' } };
  let statusQueries = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/current')) return Response.json(current);
    if (url.endsWith('/billing/snapshot')) return Response.json(snapshot);
    if (url.endsWith(`/billing/desktop-recharges/${OP_ID_1}`)) {
      statusQueries += 1;
      return Response.json({
        operation: { operationId: OP_ID_1, paymentStatus: 'awaiting_payment', entitlementStatus: 'pending' },
      });
    }
    throw new Error('Unexpected fetch: ' + url);
  });

  await writeFile(pendingStorePath, JSON.stringify({ workspaceId: 'A', operationId: OP_ID_1, updatedAt: Date.now() }));
  const app = rechargeRoutes(
    async () => ({ signedIn: true, accountScope: 'scope', workspaceId: 'A', userId: 'user-owner-1' }),
    async () => ({ apiUrl: OPENDESIGN_API_URL, token: 'mock-control', userId: 'user-owner-1' }),
    async () => 'direct',
    { pendingStorePath, reconcileThrottleMs: 40 },
  );
  const headers = { 'X-OpenTV-Account-Scope': 'scope' };
  assert.equal((await app.request('/balance', { headers })).status, 200);
  assert.equal(statusQueries, 1);
  // Second /balance inside throttle window skips reconcile.
  assert.equal((await app.request('/balance', { headers })).status, 200);
  assert.equal(statusQueries, 1);
  // After throttle expires, explicit poll resets the window so the next /balance skips reconcile too.
  await new Promise(resolve => setTimeout(resolve, 55));
  assert.equal((await app.request(`/recharge/${OP_ID_1}`, { headers })).status, 200);
  assert.equal(statusQueries, 2);
  assert.equal((await app.request('/balance', { headers })).status, 200);
  assert.equal(statusQueries, 2);
});

test('returns 503 wallet_unavailable without console fallback on desktop_recharge_disabled, preserves multi-workspace pending orders, and splits already_completed cancel statuses', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-r03-r05-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pendingStorePath = path.join(dir, 'pending-recharge.json');

  let activeWorkspaceId = 'A';
  const makeWorkspace = (id: string) => ({
    workspaceId: id, activeWorkspaceId: id, workspaceMemberId: 'member', workspaceName: 'Team ' + id,
    role: 'owner', lifecycleState: 'active', permissions: { canManageBilling: true },
  });
  let createStatus = 503;
  let createBody: Record<string, unknown> = { error: 'desktop_recharge_disabled' };
  let cancelStatus = 200;
  let cancelBody: Record<string, unknown> = { status: 'cancelled' };
  const calls: string[] = [];

  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const req = new Request(url, init);
    calls.push(`${req.method} ${new URL(url).pathname}`);
    if (url.endsWith('/current')) return Response.json(makeWorkspace(activeWorkspaceId));
    if (url.endsWith('/billing/snapshot')) {
      return Response.json({
        ...makeWorkspace(activeWorkspaceId),
        plan: { tier: 'free' },
        permissions: { canRecharge: true },
        apiWallet: { enabled: true, balanceUsd: '0.0000' },
      });
    }
    if (url.endsWith('/auth/intents')) return Response.json({ intentId: 'emergency-console-intent' });
    if (url.endsWith('/cancel')) return Response.json(cancelBody, { status: cancelStatus });
    if (url.endsWith('/billing/desktop-recharges')) return Response.json(createBody, { status: createStatus });
    throw new Error('Unexpected fetch: ' + url);
  });

  const makeApp = () => rechargeRoutes(
    async () => ({ signedIn: true, accountScope: 'scope', workspaceId: activeWorkspaceId, userId: 'user-owner-1' }),
    async () => ({ apiUrl: OPENDESIGN_API_URL, token: 'mock-control', userId: 'user-owner-1' }),
    async () => 'direct',
    { pendingStorePath },
  );
  const headers = { 'X-OpenTV-Account-Scope': 'scope', 'Content-Type': 'application/json' };

  // A10: 503 desktop_recharge_disabled stays in-page with 503 wallet_unavailable and never opens /auth/intents.
  const app1 = makeApp();
  const disabledRes = await app1.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 20, clientOperationId: CLIENT_OP_1 }),
  });
  assert.equal(disabledRes.status, 503);
  assert.equal(disabledRes.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await disabledRes.json(), { error: 'wallet_unavailable' });
  assert.equal(calls.includes('POST /api/v1/auth/intents'), false);

  // Ordinary 503 billing_unavailable also returns 503 without calling /auth/intents.
  calls.length = 0;
  createBody = { error: 'billing_unavailable' };
  const ordinary503 = await app1.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 20, clientOperationId: CLIENT_OP_1 }),
  });
  assert.equal(ordinary503.status, 503);
  assert.equal(calls.includes('POST /api/v1/auth/intents'), false);

  // Legacy single-record file format remains backward compatible after restart: cancels OP_ID_1 first.
  await writeFile(pendingStorePath, JSON.stringify({ workspaceId: 'A', operationId: OP_ID_1, updatedAt: Date.now() }));
  const appAfterRestart = makeApp();
  calls.length = 0;
  cancelStatus = 200;
  cancelBody = { status: 'cancelled' };
  createStatus = 200;
  createBody = { operation: { operationId: OP_ID_2 }, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_after_restart' };
  const afterRestartRes = await appAfterRestart.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 40, clientOperationId: CLIENT_OP_2 }),
  });
  assert.equal(afterRestartRes.status, 200);
  assert.deepEqual(await afterRestartRes.json(), {
    mode: 'direct',
    operationId: OP_ID_2,
    checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_after_restart',
  });
  assert.ok(calls.includes(`POST /api/v1/workspaces/A/billing/desktop-recharges/${OP_ID_1}/cancel`));
  assert.ok(calls.includes('POST /api/v1/workspaces/A/billing/desktop-recharges'));

  // Same-session idempotency replay with the same clientOperationId does NOT cancel OP_ID_2.
  calls.length = 0;
  const sameOpReplay = await appAfterRestart.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 40, clientOperationId: CLIENT_OP_2 }),
  });
  assert.equal(sameOpReplay.status, 200);
  assert.equal(calls.some(c => c.endsWith('/cancel')), false);

  // OPEND-7763: Multi-workspace A (OP_ID_2) -> B (OP_ID_B) -> restart -> A ($100) cancels A's OP_ID_2 and keeps B's record.
  const OP_ID_B = '33333333-4444-4555-8666-777777777777';
  const OP_ID_A3 = '44444444-5555-4666-8777-888888888888';
  activeWorkspaceId = 'B';
  calls.length = 0;
  createBody = { operation: { operationId: OP_ID_B }, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_ws_b' };
  const wsBRes = await appAfterRestart.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'B', amountUsd: 40, clientOperationId: CLIENT_OP_1 }),
  });
  assert.equal(wsBRes.status, 200);
  assert.equal(calls.some(c => c.endsWith('/cancel')), false);

  const appRestart2 = makeApp();
  activeWorkspaceId = 'A';
  calls.length = 0;
  createBody = { operation: { operationId: OP_ID_A3 }, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_ws_a3' };
  const wsA100Res = await appRestart2.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 100, clientOperationId: CLIENT_OP_2 }),
  });
  assert.equal(wsA100Res.status, 200);
  assert.ok(calls.includes(`POST /api/v1/workspaces/A/billing/desktop-recharges/${OP_ID_2}/cancel`));
  const storedRaw = JSON.parse(await readFile(pendingStorePath, 'utf8')) as { entries: Array<{ workspaceId: string; operationId: string }> };
  assert.equal(storedRaw.entries.find(e => e.workspaceId === 'B')?.operationId, OP_ID_B);
  assert.equal(storedRaw.entries.find(e => e.workspaceId === 'A')?.operationId, OP_ID_A3);

  // OPEND-7764 / AMR #2131: cancel already_completed with paymentStatus=failed or expired proceeds to create replacement order.
  for (const terminalUnpaid of ['failed', 'expired'] as const) {
    calls.length = 0;
    cancelBody = { status: 'already_completed', operation: { paymentStatus: terminalUnpaid, entitlementStatus: 'not_started' } };
    createBody = { operation: { operationId: OP_ID_1 }, checkoutUrl: `https://checkout.stripe.com/c/pay/cs_after_${terminalUnpaid}` };
    const replacementRes = await appRestart2.request('/recharge', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: 'A', amountUsd: 20, previousOperationId: OP_ID_A3, clientOperationId: CLIENT_OP_1 }),
    });
    assert.equal(replacementRes.status, 200);
    assert.deepEqual(await replacementRes.json(), {
      mode: 'direct',
      operationId: OP_ID_1,
      checkoutUrl: `https://checkout.stripe.com/c/pay/cs_after_${terminalUnpaid}`,
    });
  }

  // cancel already_completed with paymentStatus=paid & entitlementStatus=not_started returns already_paid with both fields.
  cancelBody = { status: 'already_completed', operation: { paymentStatus: 'paid', entitlementStatus: 'not_started' } };
  const paidUnappliedRes = await appRestart2.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 40, previousOperationId: OP_ID_1, clientOperationId: CLIENT_OP_2 }),
  });
  assert.equal(paidUnappliedRes.status, 200);
  assert.deepEqual(await paidUnappliedRes.json(), {
    mode: 'already_paid',
    operationId: OP_ID_1,
    paymentStatus: 'paid',
    entitlementStatus: 'not_started',
  });
});

test('seam closure: handles missing checkoutUrl by paymentStatus, remaps rotated clientOperationId, preserves strict URL validation, and tracks 409 checkout_payment_pending', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-seam-closure-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pendingStorePath = path.join(dir, 'pending-recharge.json');

  const current = {
    workspaceId: 'A', activeWorkspaceId: 'A', workspaceMemberId: 'member', workspaceName: 'Team A',
    role: 'owner', lifecycleState: 'active', permissions: { canManageBilling: true },
  };
  const snapshot = {
    ...current,
    plan: { tier: 'free' },
    permissions: { canRecharge: true },
    apiWallet: { enabled: true, balanceUsd: '10.0000' },
  };

  const OP_NEW_1 = '55555555-6666-4777-8888-999999999991';
  const OP_NEW_2 = '55555555-6666-4777-8888-999999999992';
  const createBodies: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  let createQueue: Array<{ status: number; body: Record<string, unknown> }> = [];
  let cancelResponse: { status: number; body: Record<string, unknown> } = { status: 200, body: { status: 'cancelled' } };
  let reconcileResponse: { status: number; body: Record<string, unknown> } = {
    status: 200,
    body: { operation: { operationId: OP_ID_1, paymentStatus: 'paid', entitlementStatus: 'applied' } },
  };

  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const req = new Request(url, init);
    const pathname = new URL(url).pathname;
    calls.push(`${req.method} ${pathname}`);
    if (pathname.endsWith('/current')) return Response.json(current);
    if (pathname.endsWith('/billing/snapshot')) return Response.json(snapshot);
    if (pathname.endsWith('/cancel')) return Response.json(cancelResponse.body, { status: cancelResponse.status });
    if (pathname.endsWith('/billing/desktop-recharges') && req.method === 'POST') {
      createBodies.push(await req.json() as Record<string, unknown>);
      const next = createQueue.shift();
      assert.ok(next, 'Unexpected POST /desktop-recharges call');
      return Response.json(next.body, { status: next.status });
    }
    if (pathname.includes('/billing/desktop-recharges/') && req.method === 'GET') {
      return Response.json(reconcileResponse.body, { status: reconcileResponse.status });
    }
    throw new Error('Unexpected fetch: ' + url);
  });

  const app = rechargeRoutes(
    async () => ({ signedIn: true, accountScope: 'scope', workspaceId: 'A', userId: 'user-owner-1' }),
    async () => ({ apiUrl: OPENDESIGN_API_URL, token: 'mock-control', userId: 'user-owner-1' }),
    async () => 'direct',
    { pendingStorePath },
  );
  const headers = { 'X-OpenTV-Account-Scope': 'scope', 'Content-Type': 'application/json' };

  // 1. Same clientOperationId returns 200 failed without checkoutUrl -> auto-cancels OP_ID_1 & creates OP_NEW_1 with fresh clientOperationId.
  calls.length = 0;
  createBodies.length = 0;
  createQueue = [
    { status: 200, body: { operation: { operationId: OP_ID_1, paymentStatus: 'failed', entitlementStatus: 'not_started' } } },
    { status: 200, body: { operation: { operationId: OP_NEW_1 }, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_retry_failed' } },
  ];
  cancelResponse = { status: 200, body: { status: 'cancelled' } };
  const afterFailed = await app.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 20, clientOperationId: CLIENT_OP_1 }),
  });
  assert.equal(afterFailed.status, 200);
  assert.deepEqual(await afterFailed.json(), {
    mode: 'direct',
    operationId: OP_NEW_1,
    checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_retry_failed',
  });
  assert.equal(createBodies.length, 2);
  assert.equal(createBodies[0]?.clientOperationId, CLIENT_OP_1);
  assert.notEqual(createBodies[1]?.clientOperationId, CLIENT_OP_1);
  const rotatedClientOp = String(createBodies[1]?.clientOperationId);
  assert.ok(calls.includes(`POST /api/v1/workspaces/A/billing/desktop-recharges/${OP_ID_1}/cancel`));

  // Subsequent same-amount click with original CLIENT_OP_1 remaps to rotatedClientOp and does NOT cancel OP_NEW_1.
  calls.length = 0;
  createBodies.length = 0;
  createQueue = [
    { status: 200, body: { operation: { operationId: OP_NEW_1 }, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_retry_failed' } },
  ];
  const replayRotated = await app.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 20, clientOperationId: CLIENT_OP_1 }),
  });
  assert.equal(replayRotated.status, 200);
  assert.equal(createBodies[0]?.clientOperationId, rotatedClientOp);
  assert.equal(calls.some(c => c.endsWith('/cancel')), false);

  // 2. Same clientOperationId returns 200 expired without checkoutUrl -> auto-cancels & creates OP_NEW_2 with fresh clientOperationId.
  calls.length = 0;
  createBodies.length = 0;
  createQueue = [
    { status: 200, body: { operation: { operationId: OP_ID_2, paymentStatus: 'expired', entitlementStatus: 'not_started' } } },
    { status: 200, body: { operation: { operationId: OP_NEW_2 }, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_retry_expired' } },
  ];
  cancelResponse = { status: 200, body: { status: 'already_expired' } };
  const afterExpired = await app.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 40, previousOperationId: OP_NEW_1, clientOperationId: CLIENT_OP_2 }),
  });
  assert.equal(afterExpired.status, 200);
  assert.deepEqual(await afterExpired.json(), {
    mode: 'direct',
    operationId: OP_NEW_2,
    checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_retry_expired',
  });
  assert.equal(createBodies.length, 2);
  assert.notEqual(createBodies[1]?.clientOperationId, CLIENT_OP_2);

  // 3. Same clientOperationId returns 200 paid (pending) without checkoutUrl -> GET reconcile -> returns already_paid applied & clears store.
  calls.length = 0;
  createBodies.length = 0;
  createQueue = [
    { status: 200, body: { operation: { operationId: OP_ID_1, paymentStatus: 'paid', entitlementStatus: 'pending' } } },
  ];
  reconcileResponse = {
    status: 200,
    body: { operation: { operationId: OP_ID_1, paymentStatus: 'paid', entitlementStatus: 'applied' } },
  };
  const paidWithoutUrl = await app.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 20, previousOperationId: OP_NEW_2, clientOperationId: CLIENT_OP_1 }),
  });
  assert.equal(paidWithoutUrl.status, 200);
  assert.deepEqual(await paidWithoutUrl.json(), {
    mode: 'already_paid',
    operationId: OP_ID_1,
    paymentStatus: 'paid',
    entitlementStatus: 'applied',
  });
  assert.ok(calls.includes(`GET /api/v1/workspaces/A/billing/desktop-recharges/${OP_ID_1}`));

  // 4. Same clientOperationId returns 200 awaiting_payment without checkoutUrl -> returns already_paid awaiting_payment & persists store.
  calls.length = 0;
  createQueue = [
    { status: 200, body: { operation: { operationId: OP_ID_2, paymentStatus: 'awaiting_payment', entitlementStatus: 'not_started' } } },
  ];
  const awaitingWithoutUrl = await app.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 20, clientOperationId: CLIENT_OP_2 }),
  });
  assert.equal(awaitingWithoutUrl.status, 200);
  assert.deepEqual(await awaitingWithoutUrl.json(), {
    mode: 'already_paid',
    operationId: OP_ID_2,
    paymentStatus: 'awaiting_payment',
    entitlementStatus: 'not_started',
  });

  // 5. Malicious non-Stripe checkoutUrl alongside valid operation MUST still fail closed with 502 invalid_checkout_url.
  createQueue = [
    { status: 200, body: { operation: { operationId: OP_ID_1, paymentStatus: 'failed', entitlementStatus: 'not_started' }, checkoutUrl: 'https://evil.example/pay' } },
  ];
  const evilUrl = await app.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 20, previousOperationId: OP_ID_2, clientOperationId: CLIENT_OP_1 }),
  });
  assert.equal(evilUrl.status, 502);
  assert.deepEqual(await evilUrl.json(), { error: 'invalid_checkout_url' });

  // 6. Seam Gap 2: cancel returning 409 checkout_payment_pending returns 200 already_paid awaiting_payment without creating a duplicate order.
  calls.length = 0;
  createBodies.length = 0;
  cancelResponse = { status: 409, body: { error: 'checkout_payment_pending', operation: { operationId: OP_ID_2 } } };
  const pendingCancelRes = await app.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 100, previousOperationId: OP_ID_2, clientOperationId: CLIENT_OP_1 }),
  });
  assert.equal(pendingCancelRes.status, 200);
  assert.deepEqual(await pendingCancelRes.json(), {
    mode: 'already_paid',
    operationId: OP_ID_2,
    paymentStatus: 'awaiting_payment',
    entitlementStatus: 'not_started',
  });
  assert.equal(createBodies.length, 0);
  const stored = JSON.parse(await readFile(pendingStorePath, 'utf8')) as { entries: Array<{ workspaceId: string; operationId: string }> };
  assert.equal(stored.entries.find(e => e.workspaceId === 'A')?.operationId, OP_ID_2);

  // 7. Seam Gap 1 + 2 combined: failed without checkoutUrl whose auto-cancel returns 409 checkout_payment_pending returns already_paid awaiting_payment.
  await rm(pendingStorePath, { force: true });
  calls.length = 0;
  createBodies.length = 0;
  createQueue = [
    { status: 200, body: { operation: { operationId: OP_ID_1, paymentStatus: 'failed', entitlementStatus: 'not_started' } } },
  ];
  cancelResponse = { status: 409, body: { error: 'checkout_payment_pending', operation: { operationId: OP_ID_1 } } };
  const combinedRes = await app.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 20, clientOperationId: CLIENT_OP_1 }),
  });
  assert.equal(combinedRes.status, 200);
  assert.deepEqual(await combinedRes.json(), {
    mode: 'already_paid',
    operationId: OP_ID_1,
    paymentStatus: 'awaiting_payment',
    entitlementStatus: 'not_started',
  });
  assert.equal(createBodies.length, 1);
});

test('self-heals 503 creation-failed deadlock via clientOperationId rotation and preserves rotated id across timeout retries', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-self-heal-503-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pendingStorePath = path.join(dir, 'pending-recharge.json');

  const current = {
    workspaceId: 'A', activeWorkspaceId: 'A', workspaceMemberId: 'member', workspaceName: 'Team A',
    role: 'owner', lifecycleState: 'active', permissions: { canManageBilling: true },
  };
  const snapshot = {
    ...current,
    plan: { tier: 'free' },
    permissions: { canRecharge: true },
    apiWallet: { enabled: true, balanceUsd: '10.0000' },
  };

  const OP_FRESH = '66666666-7777-4888-9999-aaaaaaaaaaa1';
  const createBodies: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  let createQueue: Array<{ status: number; body: Record<string, unknown> } | 'network_error'> = [];
  let cancelResponse: { status: number; body: Record<string, unknown> } = { status: 200, body: { status: 'already_expired' } };

  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const req = new Request(url, init);
    const pathname = new URL(url).pathname;
    calls.push(`${req.method} ${pathname}`);
    if (pathname.endsWith('/current')) return Response.json(current);
    if (pathname.endsWith('/billing/snapshot')) return Response.json(snapshot);
    if (pathname.endsWith('/cancel')) return Response.json(cancelResponse.body, { status: cancelResponse.status });
    if (pathname.endsWith('/billing/desktop-recharges') && req.method === 'POST') {
      createBodies.push(await req.json() as Record<string, unknown>);
      const next = createQueue.shift();
      assert.ok(next, 'Unexpected POST /desktop-recharges call');
      if (next === 'network_error') throw new TypeError('network timeout');
      return Response.json(next.body, { status: next.status });
    }
    throw new Error('Unexpected fetch: ' + url);
  });

  const app = rechargeRoutes(
    async () => ({ signedIn: true, accountScope: 'scope', workspaceId: 'A', userId: 'user-owner-1' }),
    async () => ({ apiUrl: OPENDESIGN_API_URL, token: 'mock-control', userId: 'user-owner-1' }),
    async () => 'direct',
    { pendingStorePath },
  );
  const headers = { 'X-OpenTV-Account-Scope': 'scope', 'Content-Type': 'application/json' };

  // 1. AMR returns 503 with operation.paymentStatus='failed' (checkoutCreateState='failed') -> rotates and succeeds in 1 click.
  createQueue = [
    { status: 503, body: { error: 'billing_unavailable', operation: { operationId: OP_ID_1, paymentStatus: 'failed', entitlementStatus: 'not_started' } } },
    { status: 200, body: { operation: { operationId: OP_FRESH }, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_healed_503' } },
  ];
  const healed = await app.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 20, clientOperationId: CLIENT_OP_1 }),
  });
  assert.equal(healed.status, 200);
  assert.deepEqual(await healed.json(), {
    mode: 'direct',
    operationId: OP_FRESH,
    checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_healed_503',
  });
  assert.equal(createBodies.length, 2);
  assert.equal(createBodies[0]?.clientOperationId, CLIENT_OP_1);
  assert.notEqual(createBodies[1]?.clientOperationId, CLIENT_OP_1);

  // 2. If rotated retry fails with a network timeout, next retry with original CLIENT_OP_2 reuses the pre-recorded rotated ID.
  await rm(pendingStorePath, { force: true });
  createBodies.length = 0;
  createQueue = [
    { status: 503, body: { error: 'billing_unavailable', operation: { operationId: OP_ID_2, paymentStatus: 'failed', entitlementStatus: 'not_started' } } },
    'network_error',
    { status: 200, body: { operation: { operationId: OP_FRESH }, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_healed_after_timeout' } },
  ];
  const timedOut = await app.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 40, clientOperationId: CLIENT_OP_2 }),
  });
  assert.equal(timedOut.status, 502);
  const rotatedId = String(createBodies[1]?.clientOperationId);
  assert.notEqual(rotatedId, CLIENT_OP_2);

  const retried = await app.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 40, clientOperationId: CLIENT_OP_2 }),
  });
  assert.equal(retried.status, 200);
  assert.equal(createBodies[2]?.clientOperationId, rotatedId);

  // 3. Cancel returning 503 desktop_recharge_disabled surfaces 503 wallet_unavailable cleanly.
  cancelResponse = { status: 503, body: { error: 'desktop_recharge_disabled' } };
  const disabledCancel = await app.request('/recharge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 100, previousOperationId: OP_FRESH, clientOperationId: CLIENT_OP_1 }),
  });
  assert.equal(disabledCancel.status, 503);
  assert.deepEqual(await disabledCancel.json(), { error: 'wallet_unavailable' });
});
