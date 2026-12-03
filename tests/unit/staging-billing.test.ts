import { createHmac } from 'node:crypto';
import { expect, it } from 'vitest';
import { libraryIdForUser } from '../../src/lib/sync/intents';
import {
  accountKey,
  createAccountService,
  type Billing,
} from '../../server/billing/service';
import { createDexieVerification } from '../../server/billing/dexie';

const day = 86_400_000;
const start = Date.parse('2026-12-02T23:59:00Z');
const origin = 'https://editor.example.com';
const databaseUrl = 'https://sandbox1.dexie.cloud';
const subject = 'writer@example.com';
const id = (prefix: string, digit = '1') => `${prefix}_${digit.repeat(26)}`;
const transactionId = id('txn');
const subscriptionId = id('sub');
const customerId = id('ctm');
const checkoutUrl = `https://checkout.example.com/?_ptxn=${transactionId}`;
const offer = {
  priceId: id('pri'),
  productId: id('pro'),
  amount: 200,
  interval: 'month' as const,
};
const secret = 'scratchtree-test-secret';

function store() {
  const values = new Map<string, { etag: string; value: unknown }>();
  let revision = 0;
  return {
    async read(name: string) {
      const row = values.get(name);
      return row ? structuredClone(row) : null;
    },
    async write(name: string, value: unknown, etag: string | null) {
      if ((values.get(name)?.etag ?? null) !== etag) return false;
      values.set(name, {
        etag: String(++revision),
        value: structuredClone(value),
      });
      return true;
    },
  };
}
function webRequest(path: string, body = {}, originValue = origin) {
  return new Request(`https://accounts.example.com/api/account/${path}`, {
    method: 'POST',
    headers: {
      Origin: originValue,
      Authorization: 'Bearer test-access-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}
async function fixture({
  allowed = true,
  lifetime = '',
  providerFails = false,
  initialTime = start,
  lostWithoutMatch = false,
} = {}) {
  let time = initialTime;
  const backing = store();
  const libraryId = await libraryIdForUser(subject);
  let libraryReady = false;
  let creates = 0;
  let voids = 0;
  let reservationId = '';
  let providerSubscription:
    | { collectible: boolean; terminal: boolean; observedAt: number }
    | 'unavailable' = 'unavailable';
  let canonical: Awaited<ReturnType<Billing['settlement']>> = null;
  const handle = createAccountService({
    store: backing,
    databaseUrl,
    origins: new Set([origin]),
    enabled: true,
    signupAllowed: (candidate) => allowed && candidate === subject,
    lifetimeSubject: lifetime,
    now: () => time,
    authenticate: async () => ({ subject, email: subject, libraryId }),
    verifyReady: async (_token, identity, library, epoch) =>
      libraryReady && library === identity.libraryId && epoch === 'epoch-1',
    billing: {
      selling: true,
      catalog: {
        'standard-monthly': offer,
        'generous-monthly': { ...offer, amount: 300, priceId: id('pri', '2') },
      },
      signatureSecret: secret,
      customer: async () => customerId,
      create: async (_key, pending) => {
        creates++;
        reservationId = pending.id;
        if (providerFails) throw Error('Provider connection interrupted');
        return { transactionId, url: checkoutUrl };
      },
      recover: async () =>
        reservationId && !lostWithoutMatch
          ? { transactionId, url: checkoutUrl }
          : null,
      voidCheckout: async (
        _key: string,
        held: { id: string; checkout?: { transactionId: string } },
      ) => {
        voids++;
        return !lostWithoutMatch &&
          held.id === reservationId &&
          held.checkout?.transactionId === transactionId
          ? ('voided' as const)
          : ('pending' as const);
      },
      manage: async () => 'https://sandbox-customer-portal.paddle.com/example',
      settlement: async () => canonical,
      inspectSubscription: async () => {
        if (providerSubscription === 'unavailable')
          throw Error('Sandbox provider unavailable');
        return providerSubscription;
      },
    },
  });
  return {
    request: (path: string, body?: object) => handle(webRequest(path, body)),
    handle,
    shift: (millis: number) => {
      time += millis;
    },
    ready: () => {
      libraryReady = true;
    },
    attempts: () => creates,
    voids: () => voids,
    providerSubscription: (
      state: { collectible: boolean; terminal: boolean } | 'unavailable',
    ) => {
      providerSubscription =
        state === 'unavailable' ? state : { ...state, observedAt: time };
    },
    readyRequest: { libraryId, epoch: 'epoch-1' },
    settle: async (
      kind: NonNullable<typeof canonical>['kind'],
      delivery = '2',
      periodStart = start + day,
      periodEnd = start + 32 * day,
      overrides: Partial<NonNullable<typeof canonical>> = {},
    ) => {
      canonical = {
        kind,
        accountKey: accountKey(databaseUrl, subject),
        reservationId,
        offer,
        transactionId: kind === 'failure' ? id('txn', '2') : transactionId,
        subscriptionId,
        customerId,
        periodStart,
        periodEnd,
        occurredAt: time,
        collectible: true,
        ...overrides,
      };
      const raw = JSON.stringify({
        event_id: id('evt', delivery),
        event_type: 'transaction.completed',
        occurred_at: new Date(time).toISOString(),
        data: { id: transactionId },
      });
      const seconds = Math.floor(time / 1000);
      const digest = createHmac('sha256', secret)
        .update(`${seconds}:${raw}`)
        .digest('hex');
      return handle(
        new Request('https://accounts.example.com/api/account/webhook', {
          method: 'POST',
          headers: { 'Paddle-Signature': `ts=${seconds};h1=${digest}` },
          body: raw,
        }),
      );
    },
  };
}
async function expiredTrialFixture(
  providerFails = false,
  lostWithoutMatch = false,
) {
  const f = await fixture({
    providerFails,
    lostWithoutMatch,
    initialTime: start - 29 * day,
  });
  await f.request('status');
  f.ready();
  await f.request('ready', f.readyRequest);
  f.shift(30 * day);
  return f;
}

async function status(response: Response) {
  expect(response.status).toBe(200);
  return response.json();
}

it('requires an allowed origin and keeps account responses out of caches', async () => {
  const f = await fixture();
  expect(
    (await f.handle(webRequest('status', {}, 'https://unrelated.example.com')))
      .status,
  ).toBe(403);
  const response = await f.request('status');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(response.headers.get('Access-Control-Allow-Origin')).toBe(origin);
});

it('keeps one setup deadline and refuses to restart an abandoned trial', async () => {
  const f = await fixture();
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'setup',
    canSync: true,
    accessUntil: '2026-12-03T00:59:00.000Z',
  });
  f.shift(59 * 60_000);
  expect(await status(await f.request('status'))).toMatchObject({
    accessUntil: '2026-12-03T00:59:00.000Z',
  });
  f.shift(60_000);
  f.ready();
  expect((await f.request('ready', f.readyRequest)).status).toBe(409);
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'expired',
    canSync: false,
    retainUntil: null,
  });
});

it('starts one 30-day trial after the exact epoch is ready across concurrent requests', async () => {
  const f = await fixture();
  await f.request('status');
  expect((await f.request('ready', f.readyRequest)).status).toBe(409);
  f.ready();
  expect(
    (await f.request('ready', { ...f.readyRequest, epoch: 'other-epoch' }))
      .status,
  ).toBe(409);
  for (const response of await Promise.all([
    f.request('ready', f.readyRequest),
    f.request('ready', f.readyRequest),
  ])) {
    expect(await status(response)).toMatchObject({
      version: 2,
      state: 'trial',
      accessUntil: '2027-01-01T23:59:00.000Z',
      automaticUpdates: false,
    });
  }
  f.shift(30 * day);
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'expired',
    retainUntil: '2027-06-30T23:59:00.000Z',
  });
});

it('confines the protected lifetime grant to its exact verified subject', async () => {
  const f = await fixture({ allowed: false, lifetime: 'other@example.com' });
  expect((await f.request('status')).status).toBe(403);
  const owner = await fixture({ allowed: false, lifetime: subject });
  expect(await status(await owner.request('status'))).toMatchObject({
    state: 'lifetime',
    canSync: true,
    automaticUpdates: true,
    accessUntil: null,
    retainUntil: null,
  });
});

it('preserves a running trial when exact delayed charging is unavailable', async () => {
  const f = await fixture();
  await f.request('status');
  f.ready();
  await f.request('ready', f.readyRequest);
  expect(
    (await f.request('checkout', { offer: 'standard-monthly' })).status,
  ).toBe(409);
  expect(f.attempts()).toBe(0);
});

it('reuses one exact reservation after ambiguous provider checkout', async () => {
  const f = await expiredTrialFixture(true);
  const offer = { offer: 'standard-monthly' };
  expect((await f.request('checkout', offer)).status).toBe(503);
  expect(await status(await f.request('checkout', offer))).toEqual({
    url: checkoutUrl,
  });
  expect(f.attempts()).toBe(1);
});

it('settles only after a signed callback and keeps the first failed-renewal grace deadline', async () => {
  const f = await expiredTrialFixture();
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  expect(
    (
      await f.handle(
        new Request('https://accounts.example.com/api/account/webhook', {
          method: 'POST',
          body: '{}',
        }),
      )
    ).status,
  ).toBe(401);
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'expired',
  });
  expect((await f.settle('paid')).status).toBe(200);
  expect((await f.settle('paid')).status).toBe(200);
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'paid',
    automaticUpdates: true,
  });
  f.shift(31 * day);
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'checking-renewal',
    canSync: false,
    retainUntil: null,
  });
  expect(
    (await f.settle('failure', '3', start + 32 * day, start + 63 * day)).status,
  ).toBe(200);
  const original = await status(await f.request('status'));
  expect(original).toMatchObject({
    state: 'grace',
    accessUntil: '2027-01-10T23:59:00.000Z',
  });
  f.shift(day);
  expect(
    (await f.settle('failure', '4', start + 32 * day, start + 63 * day)).status,
  ).toBe(200);
  expect(await status(await f.request('status'))).toMatchObject({
    accessUntil: original.accessUntil,
  });
  f.shift(6 * day);
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'checking-renewal',
    canSync: false,
    retainUntil: null,
  });
});

it('requires provider-validated identity with exact issuer, database, scopes, and expiry', async () => {
  const library = await libraryIdForUser(subject);
  const token = 'signed.jwt.token';
  const claims = {
    sub: subject,
    email: subject,
    iss: 'https://dexie.cloud',
    aud: ['sandbox1', databaseUrl],
    exp: start / 1000 + 30,
    scopes: ['ACCESS_DB'],
  };
  let validation: unknown = { valid: true, claims };
  const verification = createDexieVerification({
    databaseUrl,
    now: () => start,
    fetch: async (url, init) => {
      const target = new URL(String(url));
      expect(target.origin).toBe(databaseUrl);
      expect(new Headers(init?.headers).get('Authorization')).toBe(
        `Bearer ${token}`,
      );
      expect(target.pathname).toBe('/token/validate');
      return Response.json(validation);
    },
  });
  const identity = await verification.authenticate(token);
  expect(identity).toEqual({ subject, email: subject, libraryId: library });
  validation = { valid: false, claims };
  expect(await verification.authenticate(token)).toBeNull();
  validation = {
    valid: true,
    claims: { ...claims, aud: ['other', 'https://other.dexie.cloud'] },
  };
  expect(await verification.authenticate(token)).toBeNull();
  validation = {
    valid: true,
    claims: { ...claims, scopes: ['ACCESS_DB', 'GLOBAL_READ'] },
  };
  expect(await verification.authenticate(token)).toBeNull();
  validation = { valid: true, claims: { ...claims, exp: start / 1000 } };
  expect(await verification.authenticate(token)).toBeNull();
});

it('uses the exact private pointer even when a filtered query falsely returns an empty list', async () => {
  const library = await libraryIdForUser(subject);
  const identity = { subject, email: subject, libraryId: library };
  const exact = {
    id: library,
    epoch: 'test-epoch',
    owner: subject,
    realmId: subject,
  };
  let result: unknown = exact;
  let headers: Record<string, string> = {};
  let responseCode = 200;
  const verification = createDexieVerification({
    databaseUrl,
    fetch: async (url, init) => {
      const target = new URL(String(url));
      expect(target.origin).toBe(databaseUrl);
      expect(new Headers(init?.headers).get('Authorization')).toBe(
        'Bearer verified-synthetic',
      );
      if (target.pathname === '/my/libraries') return Response.json([]);
      expect(target.pathname).toBe(`/my/libraries/${library}`);
      expect(target.search).toBe('');
      return Response.json(result, { headers, status: responseCode });
    },
  });
  const ready = (epoch = exact.epoch) =>
    verification.verifyReady('verified-synthetic', identity, library, epoch);
  expect(await ready()).toBe(true);
  expect(await ready('different-epoch')).toBe(false);
  for (const other of [
    [],
    { ...exact, id: 'other' },
    { ...exact, owner: 'other@example.com' },
    { ...exact, realmId: 'other-realm' },
    { ...exact, realmId: undefined },
  ]) {
    result = other;
    expect(await ready()).toBe(false);
  }
  result = exact;
  headers = { 'Content-Range': 'items 0-0/1' };
  expect(await ready()).toBe(false);
  headers = { Link: '</next>; rel=next' };
  expect(await ready()).toBe(false);
  headers = {};
  responseCode = 404;
  expect(await ready()).toBe(false);
});

it('keeps renewal grace when a later event confirms the already-paid previous term', async () => {
  const f = await expiredTrialFixture();
  await f.request('checkout', { offer: 'standard-monthly' });
  await f.settle('paid');
  f.shift(31 * day);
  await f.settle('failure', '3', start + 32 * day, start + 63 * day);
  f.shift(day);
  await f.settle('paid', '4');
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'grace',
    accessUntil: '2027-01-10T23:59:00.000Z',
  });
});

it('makes at most one provider transaction when devices request checkout together', async () => {
  const f = await expiredTrialFixture();
  const offer = { offer: 'standard-monthly' };
  const responses = await Promise.all([
    f.request('checkout', offer),
    f.request('checkout', offer),
  ]);
  expect(responses.some((response) => response.ok)).toBe(true);
  expect(f.attempts()).toBe(1);
  expect(await status(await f.request('checkout', offer))).toEqual({
    url: checkoutUrl,
  });
});

it('resumes the exact missed-event page after interruption and advances only after success', async () => {
  const { reconcileBillingEvents } =
    await import('../../server/billing/reconcile');
  const backing = store();
  const first = id('evt', '1');
  const second = id('evt', '2');
  const starts: Array<[number, number, string | undefined]> = [];
  const applied: string[] = [];
  let time = start;
  let interrupted = true;
  const job = {
    store: backing,
    now: () => time,
    async listEvents(from: number, to: number, after?: string) {
      starts.push([from, to, after]);
      if (after && interrupted) throw Error('temporary provider outage');
      const selected = after ? second : first;
      return {
        events: [
          {
            id: selected,
            resource: transactionId,
            type: 'transaction.completed',
            occurredAt: start - day,
          },
        ],
        after: after ? undefined : first,
      };
    },
    async process(event: { id: string }) {
      applied.push(event.id);
    },
  };
  await expect(reconcileBillingEvents(job)).rejects.toThrow(
    'temporary provider outage',
  );
  interrupted = false;
  time += 3_600_000;
  expect(await reconcileBillingEvents(job)).toBe('complete');
  expect(starts[2]).toEqual(starts[1]);
  expect(applied).toEqual([first, second]);
});

it('continues past a failed settlement and retains it for a later reconciliation run', async () => {
  const { reconcileBillingEvents } =
    await import('../../server/billing/reconcile');
  const backing = store();
  const events = ['1', '2'].map((key) => ({
    id: id('evt', key),
    resource: transactionId,
    type: 'transaction.completed',
    occurredAt: start,
  }));
  const applied: string[] = [];
  let firstRun = true;
  const job = {
    store: backing,
    now: () => (firstRun ? start : start + day),
    listEvents: async () => ({ events: firstRun ? events : [] }),
    process: async (event: { id: string }) => {
      if (firstRun && event.id === events[0].id)
        throw Error('Unresolved canonical transaction');
      applied.push(event.id);
    },
  };
  expect(await reconcileBillingEvents(job)).toBe('pending');
  expect(applied).toEqual([events[1].id]);
  firstRun = false;
  expect(await reconcileBillingEvents(job)).toBe('complete');
  expect(applied).toEqual([events[1].id, events[0].id]);
});

it('offers a bounded explicit setup retry and blocks checkout before library readiness', async () => {
  const f = await fixture();
  await f.request('status');
  f.shift(day);
  expect(await status(await f.request('status'))).toMatchObject({
    canResumeSetup: true,
    canCheckout: false,
    state: 'expired',
  });
  expect(
    (await f.request('checkout', { offer: 'standard-monthly' })).status,
  ).toBe(409);
  expect(f.attempts()).toBe(0);
  const results = await Promise.all([f.request('setup'), f.request('setup')]);
  for (const result of results) {
    expect(await status(result)).toMatchObject({
      state: 'setup',
      canResumeSetup: false,
      accessUntil: '2026-12-04T00:59:00.000Z',
      version: 2,
    });
  }
  f.shift(60 * 60_000);
  expect((await f.request('setup')).status).toBe(409);
  const hold = await status(await f.request('status'));
  expect(hold).toMatchObject({
    canResumeSetup: false,
    canCheckout: false,
    state: 'expired',
    retainUntil: null,
  });
});

it('starts the original one-time trial when readiness succeeds during an explicit retry', async () => {
  const f = await fixture();
  await f.request('status');
  f.shift(day);
  await f.request('setup');
  f.ready();
  expect(await status(await f.request('ready', f.readyRequest))).toMatchObject({
    state: 'trial',
    accessUntil: '2027-01-02T23:59:00.000Z',
  });
  f.shift(30 * day);
  expect((await f.request('setup')).status).toBe(409);
  expect(await status(await f.request('status'))).toMatchObject({
    canResumeSetup: false,
    canCheckout: true,
    retainUntil: '2027-07-01T23:59:00.000Z',
  });
});

it('keeps an ambiguous dispatch held even if a canonical search finds no transaction', async () => {
  const f = await expiredTrialFixture(true, true);
  const checkout = { offer: 'standard-monthly' };
  expect((await f.request('checkout', checkout)).status).toBe(503);
  expect((await f.request('checkout', checkout)).status).toBe(503);
  expect((await f.request('checkout', checkout)).status).toBe(503);
  expect(f.attempts()).toBe(1);
});

it('binds an initial refunded transaction and blocks duplicate subscription while Paddle still collects it', async () => {
  const f = await expiredTrialFixture();
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  expect((await f.settle('revoked')).status).toBe(200);
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'expired',
    canSync: false,
    canManage: true,
    canCheckout: false,
    subscriptionCollectible: true,
    retainUntil: null,
  });
  f.providerSubscription({ collectible: true, terminal: false });
  expect(
    (await f.request('checkout', { offer: 'generous-monthly' })).status,
  ).toBe(409);
  expect(f.attempts()).toBe(1);
  expect(await status(await f.request('manage'))).toMatchObject({
    url: 'https://sandbox-customer-portal.paddle.com/example',
  });
  f.shift(day);
  await f.settle('paid', '3');
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'paid',
    canSync: true,
  });
});

it('switches offers only after the exact previous unpaid transaction is voided', async () => {
  const f = await expiredTrialFixture();
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  await status(await f.request('checkout', { offer: 'generous-monthly' }));
  expect(f.voids()).toBe(1);
  expect(f.attempts()).toBe(2);
  await status(await f.request('checkout', { offer: 'generous-monthly' }));
  expect(f.attempts()).toBe(2);
});

it('keeps a prior ambiguous checkout reserved when it cannot verify a void', async () => {
  const f = await expiredTrialFixture(true, true);
  expect(
    (await f.request('checkout', { offer: 'standard-monthly' })).status,
  ).toBe(503);
  expect(
    (await f.request('checkout', { offer: 'generous-monthly' })).status,
  ).toBe(409);
  expect(f.voids()).toBe(1);
  expect(f.attempts()).toBe(1);
});

it('preserves newer collectible subscription evidence across a paid rollover', async () => {
  const f = await expiredTrialFixture();
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  await f.settle('paid');
  f.shift(31 * day);
  const newer = start + 32 * day;
  const older = start + 31 * day;
  await f.settle('subscription', '3', 0, 0, { occurredAt: newer });
  await f.settle('subscription', '4', 0, 0, {
    occurredAt: older,
    collectible: false,
  });
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'checking-renewal',
    subscriptionCollectible: true,
  });
  await f.settle('paid', '5', start + 32 * day, start + 63 * day, {
    transactionId: id('txn', '3'),
    subscriptionObservedAt: older,
    collectible: false,
  });
  await f.settle('subscription', '6', 0, 0, {
    occurredAt: older,
    collectible: false,
  });
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'paid',
    subscriptionCollectible: true,
  });
});

it('holds replacement after a refund and a scheduled cancellation or pause', async () => {
  const f = await expiredTrialFixture();
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  await f.settle('revoked', '2', undefined, undefined, {
    collectible: false,
    subscriptionTerminal: false,
  });
  f.providerSubscription({ collectible: false, terminal: false });
  expect(await status(await f.request('status'))).toMatchObject({
    canManage: true,
    canCheckout: false,
    subscriptionCollectible: false,
    retainUntil: null,
  });
  expect(
    (await f.request('checkout', { offer: 'generous-monthly' })).status,
  ).toBe(409);
  expect(f.attempts()).toBe(1);
});

it('requires a fresh terminal subscription read despite cached cancellation and preserves management on outages', async () => {
  const f = await expiredTrialFixture();
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  await f.settle('revoked');
  f.shift(day);
  await f.settle('subscription', '3', 0, 0, {
    collectible: false,
    subscriptionTerminal: true,
  });
  expect(await status(await f.request('status'))).toMatchObject({
    canManage: true,
    canCheckout: true,
  });
  const change = { offer: 'generous-monthly' };
  f.providerSubscription('unavailable');
  expect((await f.request('checkout', change)).status).toBe(503);
  expect(await status(await f.request('status'))).toMatchObject({
    canManage: true,
  });
  expect(f.attempts()).toBe(1);
  f.shift(day);
  f.providerSubscription({ collectible: true, terminal: false });
  expect((await f.request('checkout', change)).status).toBe(409);
  expect(await status(await f.request('status'))).toMatchObject({
    canCheckout: false,
    subscriptionCollectible: true,
  });
  expect(f.attempts()).toBe(1);
  f.shift(day);
  f.providerSubscription({ collectible: false, terminal: true });
  await status(await f.request('checkout', change));
  expect(f.attempts()).toBe(2);
});
