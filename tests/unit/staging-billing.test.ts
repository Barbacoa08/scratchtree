import { createHmac } from 'node:crypto';
import { expect, it } from 'vitest';
import { libraryIdForUser } from '../../src/lib/sync/intents';
import {
  accountKey,
  createAccountService,
  checkoutDeadline,
  type Billing,
} from '../../server/billing/service';
import { createDexieVerification } from '../../server/billing/dexie';
import type { RenewalReminders } from '../../server/billing/reminders';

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
  reminders,
  confirmRenewalFailure,
}: {
  allowed?: boolean;
  lifetime?: string;
  providerFails?: boolean;
  initialTime?: number;
  lostWithoutMatch?: boolean;
  reminders?: RenewalReminders;
  confirmRenewalFailure?: Billing['confirmRenewalFailure'];
} = {}) {
  let time = initialTime;
  const backing = store();
  const libraryId = await libraryIdForUser(subject);
  let libraryReady = false;
  let creates = 0;
  let voids = 0;
  let voidStarted: (() => void) | undefined;
  let blockVoid: Promise<void> | undefined;
  let reservationId = '';
  type Observation = NonNullable<
    Awaited<ReturnType<NonNullable<Billing['inspectSubscription']>>>
  >;
  let providerSubscription: Observation | 'unavailable' = 'unavailable';
  let inspectStarted: (() => void) | undefined;
  let blockInspect: Promise<void> | undefined;
  let canonical: Awaited<ReturnType<Billing['settlement']>> = null;
  const handle = createAccountService({
    store: backing,
    databaseUrl,
    origins: new Set([origin]),
    enabled: true,
    signupAllowed: (candidate) => allowed && candidate === subject,
    lifetimeSubject: lifetime,
    reminders,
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
        voidStarted?.();
        await blockVoid;
        return !lostWithoutMatch &&
          held.id === reservationId &&
          held.checkout?.transactionId === transactionId
          ? ('voided' as const)
          : ('pending' as const);
      },
      manage: async () => 'https://sandbox-customer-portal.paddle.com/example',
      settlement: async () => canonical,
      confirmRenewalFailure,
      inspectSubscription: async (_key, purchase) => {
        const captured = providerSubscription;
        inspectStarted?.();
        await blockInspect;
        if (captured === 'unavailable')
          throw Error('Sandbox provider unavailable');
        const anchor = captured.terminalHistory?.findIndex(
          (item) => item.transactionId === purchase.transactionId,
        );
        return {
          ...captured,
          terminalHistory:
            anchor !== undefined && anchor !== -1
              ? captured.terminalHistory?.slice(anchor)
              : undefined,
        };
      },
    },
  });
  return {
    request: (path: string, body?: object) => handle(webRequest(path, body)),
    handle,
    currentCheckout: (transaction: string, quote = offer) =>
      checkoutDeadline(
        backing,
        { 'standard-monthly': offer },
        accountKey(databaseUrl, subject),
        transaction,
        quote,
        () => time,
      ),
    restorePreviousTrial: async (endsAt?: number) => {
      const key = `accounts/${accountKey(databaseUrl, subject)}`;
      const row = (await backing.read(key))!;
      const account = row.value as {
        trial: { endsAt?: number; term?: string };
      };
      expect(account.trial.endsAt).toBe(start + 14 * day);
      delete account.trial.term;
      if (endsAt === undefined) delete account.trial.endsAt;
      else account.trial.endsAt = endsAt;
      await backing.write(key, account, row.etag);
    },
    markLegacyTerminal: async () => {
      const key = `accounts/${accountKey(databaseUrl, subject)}`;
      const row = await backing.read(key);
      const account = row?.value as { purchase: Record<string, unknown> };
      await backing.write(
        key,
        {
          ...account,
          purchase: {
            ...account.purchase,
            collectible: false,
            subscriptionTerminal: true,
            terminalCutoffVerified: true,
          },
        },
        row!.etag,
      );
    },
    shift: (millis: number) => {
      time += millis;
    },
    ready: () => {
      libraryReady = true;
    },
    attempts: () => creates,
    voids: () => voids,
    holdVoid: () => {
      const started = new Promise<void>((resolve) => (voidStarted = resolve));
      const hold = Promise.withResolvers<void>();
      blockVoid = hold.promise;
      return { started, release: () => hold.resolve() };
    },
    providerSubscription: (
      state:
        | (Omit<Observation, 'observedAt'> & { observedAt?: number })
        | 'unavailable',
    ) => {
      providerSubscription =
        state === 'unavailable' ? state : { observedAt: time, ...state };
    },
    holdProviderRead: () => {
      const started = new Promise<void>((resolve) => {
        inspectStarted = resolve;
      });
      const hold = Promise.withResolvers<void>();
      blockInspect = hold.promise;
      return { started, release: () => hold.resolve() };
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
    initialTime: start - 13 * day,
  });
  await f.request('status');
  f.ready();
  await f.request('ready', f.readyRequest);
  f.shift(14 * day);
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

it('starts one 14-day trial after the exact epoch is ready across concurrent requests', async () => {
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
      trialTerm: '14-days',
      accessUntil: '2026-12-16T23:59:00.000Z',
      automaticUpdates: false,
    });
  }
  f.shift(14 * day - 1000);
  expect(await status(await f.request('ready', f.readyRequest))).toMatchObject({
    state: 'trial',
    trialEndsAt: '2026-12-16T23:59:00.000Z',
  });
  f.shift(1000);
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'expired',
    retainUntil: '2027-06-14T23:59:00.000Z',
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

it('sends a reminder only from the scheduled check of the same verified unpaid coverage', async () => {
  const key = accountKey(databaseUrl, subject);
  const candidates: object[] = [];
  let confirmation = false;
  let renewBeforeDispatch: (() => Promise<void>) | undefined;
  const f = await fixture({
    initialTime: start - 13 * day,
    reminders: {
      accountKey: key,
      kind: 'renewal-failed',
      async deliver(candidate, verify, stillCurrent) {
        if (!(await verify())) return 'unresolved';
        await renewBeforeDispatch?.();
        if (!(await stillCurrent())) return 'skipped';
        candidates.push(candidate);
        return 'accepted';
      },
    },
    async confirmRenewalFailure(checkedKey, purchase) {
      expect(checkedKey).toBe(key);
      expect(purchase).toMatchObject({
        email: subject,
        customerId,
        subscriptionId,
        renewalFailure: {
          transactionId: id('txn', '2'),
          start: start + 32 * day,
          firstAt: start + 32 * day,
        },
      });
      return confirmation;
    },
  });
  await f.request('status');
  f.ready();
  await f.request('ready', f.readyRequest);
  f.shift(14 * day);
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  await f.settle('paid');
  f.shift(31 * day);
  await f.settle('failure', '3', start + 32 * day, start + 63 * day);
  expect(candidates).toEqual([]);
  expect(await f.handle.refreshDueAccount(key)).toBe('unresolved');
  expect(candidates).toEqual([]);
  confirmation = true;
  await f.handle.refreshDueAccount(key);
  expect(candidates).toEqual([
    {
      accountKey: key,
      deadline: Date.parse('2027-01-10T23:59:00.000Z'),
      email: subject,
      kind: 'renewal-failed',
      renewalStart: start + 32 * day,
      subscriptionId,
    },
  ]);
  renewBeforeDispatch = async () => {
    await f.settle('paid', '4', start + 32 * day, start + 63 * day, {
      transactionId: id('txn', '2'),
    });
  };
  await f.handle.refreshDueAccount(key);
  expect(candidates).toHaveLength(1);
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
    accessUntil: '2026-12-17T23:59:00.000Z',
  });
  f.shift(14 * day);
  expect((await f.request('setup')).status).toBe(409);
  expect(await status(await f.request('status'))).toMatchObject({
    canResumeSetup: false,
    canCheckout: true,
    retainUntil: '2027-06-15T23:59:00.000Z',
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

it('uses the verified earlier billing date for grace and its settled renewal', async () => {
  const f = await expiredTrialFixture();
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  const paidStart = start + day;
  const oldDue = start + 32 * day;
  const newDue = paidStart + 2 * day;
  await f.settle('paid', '2', paidStart, oldDue, {
    subscriptionTerminal: false,
  });
  f.shift(day);
  const changedAt = start + 2 * day;
  await f.settle('subscription', '3', 0, 0, {
    subscriptionBillingPeriod: { periodStart: paidStart, periodEnd: newDue },
    subscriptionObservedAt: changedAt,
    subscriptionTerminal: false,
  });
  const iso = (time: number) => new Date(time).toISOString();
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'paid',
    accessUntil: iso(newDue),
    renewalStatus: 'renewing',
    renewsAt: iso(newDue),
  });
  await f.settle('subscription', '4', 0, 0, {
    subscriptionBillingPeriod: { periodStart: paidStart, periodEnd: oldDue },
    subscriptionObservedAt: changedAt - 1,
    subscriptionTerminal: false,
  });
  f.shift(day + 60_000);
  const firstFailure = newDue + 60_000;
  await f.settle('failure', '5', newDue, oldDue, {
    subscriptionObservedAt: firstFailure,
    subscriptionTerminal: false,
  });
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'grace',
    accessUntil: iso(firstFailure + 7 * day),
    paymentFailedAt: iso(firstFailure),
  });
  f.shift(day);
  await f.settle('failure', '6', newDue, oldDue, {
    subscriptionTerminal: false,
  });
  await f.settle('subscription', '7', 0, 0, {
    subscriptionBillingPeriod: { periodStart: newDue, periodEnd: oldDue },
    subscriptionTerminal: false,
  });
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'grace',
    accessUntil: iso(firstFailure + 7 * day),
    paymentFailedAt: iso(firstFailure),
  });
  const renewal = {
    transactionId: id('txn', '2'),
    subscriptionTerminal: false,
  };
  await f.settle('paid', '8', newDue, oldDue, renewal);
  const settled = await status(await f.request('status'));
  expect(settled).toMatchObject({
    state: 'paid',
    accessUntil: iso(oldDue),
    renewsAt: iso(oldDue),
    paymentFailedAt: null,
  });
  await f.settle('failure', '9', newDue, oldDue, {
    occurredAt: firstFailure,
    ...renewal,
  });
  expect(await status(await f.request('status'))).toMatchObject({
    version: settled.version,
    state: 'paid',
    paymentFailedAt: null,
  });
});

it('keeps a later billing date on the same paid term through scheduled cancellation', async () => {
  const f = await expiredTrialFixture();
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  const paidStart = start + day;
  const oldDue = start + 32 * day;
  const newDue = oldDue + 3 * day;
  await f.settle('paid', '2', paidStart, oldDue);
  f.shift(day);
  await f.settle('subscription', '3', 0, 0, {
    collectible: false,
    subscriptionBillingPeriod: { periodStart: paidStart, periodEnd: newDue },
    subscriptionTerminal: false,
    scheduledCancellationPeriod: { periodStart: paidStart, periodEnd: newDue },
  });
  f.shift(31 * day);
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'paid',
    accessUntil: new Date(newDue).toISOString(),
    renewalStatus: 'ending',
    renewsAt: null,
    canCheckout: false,
    retainUntil: null,
  });
});

it.each(['paid', 'failure'] as const)(
  'recovers an early renewal settled as %s after Paddle has already advanced the period',
  async (kind) => {
    const f = await expiredTrialFixture();
    await status(await f.request('checkout', { offer: 'standard-monthly' }));
    const paidStart = start + day;
    const oldDue = start + 32 * day;
    const newDue = paidStart + 2 * day;
    await f.settle('paid', '2', paidStart, oldDue, {
      subscriptionObservedAt: paidStart,
      subscriptionTerminal: false,
    });
    f.shift(2 * day + 60_000);
    const observedAt = newDue + 60_000;
    const nextTerm = {
      transactionId: id('txn', '2'),
      subscriptionObservedAt: observedAt,
      subscriptionTerminal: false,
    };
    await f.settle(kind, '3', newDue, oldDue, {
      ...nextTerm,
      confirmedRecurringTerm: true,
      subscriptionObservedAt: paidStart - 1,
    });
    expect(await status(await f.request('status'))).toMatchObject({
      state: 'paid',
      accessUntil: new Date(oldDue).toISOString(),
      paymentFailedAt: null,
    });
    // A delayed subscription event may have already observed the new provider period.
    await f.settle('subscription', '4', 0, 0, {
      subscriptionObservedAt: observedAt,
      subscriptionTerminal: false,
    });
    await f.settle(kind, '5', newDue, oldDue, {
      ...nextTerm,
      confirmedRecurringTerm: true,
    });
    expect(await status(await f.request('status'))).toMatchObject(
      kind === 'paid'
        ? {
            state: 'paid',
            accessUntil: new Date(oldDue).toISOString(),
            paymentFailedAt: null,
          }
        : {
            state: 'grace',
            accessUntil: new Date(observedAt + 7 * day).toISOString(),
            paymentFailedAt: new Date(observedAt).toISOString(),
          },
    );
    if (kind === 'paid') {
      // The prior transaction has the same original period end as this renewal.
      await f.settle('revoked', '6', paidStart, oldDue);
      expect(await status(await f.request('status'))).toMatchObject({
        state: 'paid',
        accessUntil: new Date(oldDue).toISOString(),
      });
    }
  },
);

it('adopts a consumed active billing date from the scheduled read without rewriting it later', async () => {
  const f = await expiredTrialFixture();
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  const paidStart = start + day;
  const oldDue = start + 32 * day;
  const newDue = start + 3 * day;
  await f.settle('paid', '2', paidStart, oldDue, {
    subscriptionTerminal: false,
  });
  f.shift(day);
  await f.settle('subscription', '3', 0, 0, { subscriptionTerminal: false });
  f.providerSubscription({
    collectible: true,
    terminal: false,
    billingPeriod: { periodStart: paidStart, periodEnd: newDue },
  });
  const key = accountKey(databaseUrl, subject);
  await f.handle.refreshDueAccount(key);
  const repaired = await status(await f.request('status'));
  expect(repaired).toMatchObject({
    state: 'paid',
    renewsAt: new Date(newDue).toISOString(),
  });
  await f.handle.refreshDueAccount(key);
  expect(await status(await f.request('status'))).toMatchObject({
    version: repaired.version,
  });
});

it('settles an early completed renewal after a newer subscription observation moves that term’s endpoint', async () => {
  const f = await expiredTrialFixture();
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  const paidStart = start + day;
  const firstDue = start + 32 * day;
  const rollover = paidStart + 2 * day;
  const transactionEnd = firstDue + 2 * day;
  const revisedEnd = transactionEnd + 3 * day;
  await f.settle('paid', '2', paidStart, firstDue, {
    subscriptionTerminal: false,
  });
  f.shift(3 * day);
  await f.settle('subscription', '3', 0, 0, {
    subscriptionBillingPeriod: {
      periodStart: rollover,
      periodEnd: revisedEnd,
    },
    subscriptionTerminal: false,
  });
  await f.settle('paid', '4', rollover, transactionEnd, {
    transactionId: id('txn', '2'),
    subscriptionObservedAt: rollover,
    subscriptionTerminal: false,
    confirmedRecurringTerm: true,
  });
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'paid',
    accessUntil: new Date(revisedEnd).toISOString(),
    renewsAt: new Date(revisedEnd).toISOString(),
  });
});

it('holds stale cancellation history when canonical payment advances the account during the read', async () => {
  const f = await expiredTrialFixture();
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  const paidStart = start + day;
  const due = start + 32 * day;
  const nextDue = start + 63 * day;
  await f.settle('paid', '2', paidStart, due, {
    subscriptionTerminal: false,
  });
  f.shift(31 * day);
  f.providerSubscription({
    collectible: false,
    terminal: true,
    terminalHistory: [
      { kind: 'paid', transactionId, periodStart: paidStart, periodEnd: due },
    ],
  });
  const provider = f.holdProviderRead();
  const pending = f.request('status');
  await provider.started;
  await f.settle('paid', '3', due, nextDue, {
    transactionId: id('txn', '2'),
    subscriptionTerminal: true,
    collectible: false,
  });
  provider.release();
  expect(await status(await pending)).toMatchObject({
    state: 'paid',
    accessUntil: new Date(nextDue).toISOString(),
    canCheckout: false,
    retainUntil: null,
  });
});

it('validates a missing cancellation at status and preserves the hold on provider outage', async () => {
  const f = await expiredTrialFixture();
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  const due = start + 32 * day;
  await f.settle('paid', '2', start + day, due, {
    subscriptionObservedAt: start + day,
    subscriptionTerminal: false,
  });
  f.shift(30 * day);
  const scheduled = { periodStart: start + day, periodEnd: due };
  await f.settle('subscription', '3', 0, 0, {
    collectible: false,
    subscriptionTerminal: false,
    subscriptionBillingPeriod: scheduled,
    scheduledCancellationPeriod: scheduled,
  });
  // The latest provider schedule is newer than this delivered observation.
  await f.settle('subscription', '4', 0, 0, {
    collectible: true,
    subscriptionTerminal: false,
    subscriptionObservedAt: due - 2 * day,
  });
  f.shift(day);
  const held = {
    state: 'expired',
    canManage: true,
    canSync: false,
    canCheckout: false,
    retainUntil: null,
  };
  const dueAccount = accountKey(databaseUrl, subject);
  expect(await status(await f.request('status'))).toMatchObject(held);
  await expect(f.handle.refreshDueAccount(dueAccount)).rejects.toThrow(
    'Sandbox provider unavailable',
  );
  f.providerSubscription({
    collectible: false,
    terminal: true,
    observedAt: start,
  });
  expect(await status(await f.request('status'))).toMatchObject(held);
  f.providerSubscription({ collectible: false, terminal: true });
  expect(await status(await f.request('status'))).toMatchObject({
    ...held,
    state: 'checking-renewal',
  });
  expect(
    (await f.request('checkout', { offer: 'generous-monthly' })).status,
  ).toBe(409);
  const terminalHistory = [
    {
      kind: 'paid' as const,
      transactionId,
      periodStart: start + day,
      periodEnd: due,
    },
  ];
  f.shift(60_000);
  f.providerSubscription({
    collectible: false,
    terminal: true,
    canceledAt: due + 60_000,
    terminalHistory,
  });
  expect(await status(await f.request('status'))).toMatchObject({
    ...held,
    state: 'checking-renewal',
  });
  f.shift(60_000);
  f.providerSubscription({
    collectible: false,
    terminal: true,
    canceledAt: due,
    terminalHistory,
  });
  const expired = {
    state: 'expired',
    canManage: true,
    canSync: false,
    canCheckout: true,
    retainUntil: new Date(due + 180 * day).toISOString(),
  };
  const resolved = await status(await f.request('status'));
  expect(resolved).toMatchObject(expired);
  await expect(f.handle.refreshDueAccount(dueAccount)).resolves.toBe(
    'terminal',
  );
  expect(await status(await f.request('status'))).toMatchObject({
    ...expired,
    version: resolved.version,
  });
});

it.each(['anchor', 'renewal'] as const)(
  'holds an unknown cutoff after an unobserved extension beyond the last paid %s',
  async (lastPaid) => {
    const f = await expiredTrialFixture();
    const change = { offer: 'generous-monthly' };
    await status(await f.request('checkout', { offer: 'standard-monthly' }));
    const paidStart = start + day;
    const due = start + 32 * day;
    const renewedDue = start + 63 * day;
    const canceledAt = start + 91 * day;
    await f.settle('paid', '2', paidStart, due);
    f.shift(91 * day);
    const terminalHistory = [
      {
        kind: 'paid' as const,
        transactionId,
        periodStart: paidStart,
        periodEnd: due,
      },
    ];
    if (lastPaid === 'renewal') {
      terminalHistory.push({
        kind: 'paid',
        transactionId: id('txn', '2'),
        periodStart: due,
        periodEnd: renewedDue,
      });
    }
    f.providerSubscription({
      collectible: false,
      terminal: true,
      canceledAt,
      terminalHistory,
    });
    expect(await status(await f.request('status'))).toMatchObject({
      state: 'checking-renewal',
      canSync: false,
      canCheckout: false,
      retainUntil: null,
    });
    expect((await f.request('checkout', change)).status).toBe(409);
  },
);

it('reopens legacy terminal verification after a scheduled cancellation was withdrawn', async () => {
  const f = await expiredTrialFixture();
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  const periodStart = start + day;
  const periodEnd = start + 32 * day;
  const period = { periodStart, periodEnd };
  await f.settle('paid', '2', periodStart, periodEnd, {
    subscriptionTerminal: false,
  });
  f.shift(day);
  await f.settle('subscription', '3', 0, 0, {
    collectible: false,
    subscriptionTerminal: false,
    scheduledCancellationPeriod: period,
  });
  f.shift(day);
  await f.settle('subscription', '4', 0, 0, {
    collectible: true,
    subscriptionTerminal: false,
  });
  f.shift(30 * day);
  await f.markLegacyTerminal();
  f.providerSubscription({
    collectible: false,
    terminal: true,
    canceledAt: periodEnd,
    terminalHistory: [{ ...period, kind: 'paid', transactionId }],
  });
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'checking-renewal',
    canCheckout: false,
    retainUntil: null,
  });
});

it.each(['paid', 'failure'] as const)(
  'recovers a missing %s renewal before publishing the cancellation cutoff',
  async (kind) => {
    const f = await expiredTrialFixture();
    const change = { offer: 'generous-monthly' };
    await status(await f.request('checkout', { offer: 'standard-monthly' }));
    const paidStart = start + day;
    const due = start + 32 * day;
    const nextDue = start + 63 * day;
    await f.settle('paid', '2', paidStart, due);
    if (kind === 'paid') {
      f.shift(32 * day);
      const scheduled = { periodStart: due, periodEnd: nextDue };
      await f.settle('subscription', '4', 0, 0, {
        collectible: false,
        subscriptionTerminal: false,
        subscriptionBillingPeriod: scheduled,
        scheduledCancellationPeriod: scheduled,
      });
      f.shift(31 * day);
    } else f.shift(63 * day);
    await f.settle('subscription', '3', 0, 0, {
      collectible: false,
      subscriptionTerminal: true,
    });
    expect(await status(await f.request('status'))).toMatchObject({
      canCheckout: false,
      retainUntil: null,
    });
    const firstAt = due + 60_000;
    const renewal = {
      transactionId: id('txn', '2'),
      periodStart: due,
      periodEnd: nextDue,
    };
    f.providerSubscription({
      collectible: false,
      terminal: true,
      canceledAt: nextDue,
      terminalHistory: [
        { kind: 'paid', transactionId, periodStart: paidStart, periodEnd: due },
        kind === 'failure'
          ? { ...renewal, kind, firstAt }
          : { ...renewal, kind },
      ],
    });
    expect(await status(await f.request('status'))).toMatchObject({
      state: 'expired',
      canCheckout: true,
      accessUntil: new Date(
        kind === 'paid' ? nextDue : firstAt + 7 * day,
      ).toISOString(),
      retainUntil: new Date(
        (kind === 'paid' ? nextDue : firstAt + 7 * day) + 180 * day,
      ).toISOString(),
    });
    await status(await f.request('checkout', change));
  },
);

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
  const history = [
    {
      kind: 'paid' as const,
      transactionId,
      periodStart: start + day,
      periodEnd: start + 32 * day,
      revokedAt: start + day,
    },
  ];
  f.providerSubscription({
    collectible: false,
    terminal: true,
    terminalHistory: history,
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
  f.providerSubscription({
    collectible: false,
    terminal: true,
    terminalHistory: history,
  });
  await status(await f.request('checkout', change));
  expect(f.attempts()).toBe(2);
});

it('keeps a previously issued 30-day promise on readiness retries', async () => {
  const f = await fixture();
  await f.request('status');
  f.ready();
  await f.request('ready', f.readyRequest);
  await f.restorePreviousTrial();
  expect(await status(await f.request('ready', f.readyRequest))).toMatchObject({
    trialEndsAt: '2027-01-01T23:59:00.000Z',
  });
  f.shift(30 * day);
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'expired',
  });
});

it('requires confirmed recovery eligibility for a new checkout, including at day 180', async () => {
  const f = await expiredTrialFixture();
  f.shift(180 * day - 1);
  expect(await status(await f.request('status'))).toMatchObject({
    canCheckout: true,
  });
  f.shift(1);
  expect(await status(await f.request('status'))).toMatchObject({
    canCheckout: false,
  });
  expect(
    (await f.request('checkout', { offer: 'standard-monthly' })).status,
  ).toBe(409);
  expect(f.attempts()).toBe(0);
});

it('only confirms the current checkout for the exact quote before the retention deadline', async () => {
  const f = await expiredTrialFixture();
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  expect(await f.currentCheckout(transactionId)).toBe(start + 181 * day);
  expect(await f.currentCheckout(id('txn', '2'))).toBe(false);
  expect(
    await f.currentCheckout(transactionId, { ...offer, amount: 300 }),
  ).toBe(false);
  f.shift(180 * day);
  expect(await f.currentCheckout(transactionId)).toBe(false);
});

it('explicit refresh observes a portal cancellation before renewal without changing the paid term', async () => {
  const f = await expiredTrialFixture();
  const period = { periodStart: start + day, periodEnd: start + 32 * day };
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  await f.settle('paid', '2', period.periodStart, period.periodEnd, {
    subscriptionObservedAt: start + day,
    subscriptionBillingPeriod: period,
    subscriptionTerminal: false,
  });
  f.shift(day);
  f.providerSubscription({
    collectible: false,
    terminal: false,
    billingPeriod: period,
    scheduledCancellationPeriod: period,
  });
  expect(await status(await f.request('status'))).toMatchObject({
    renewalStatus: 'renewing',
  });
  expect(
    await status(await f.request('status', { refreshSubscription: true })),
  ).toMatchObject({
    renewalStatus: 'ending',
    renewsAt: null,
    state: 'paid',
    canSync: true,
  });
});
it('never advertises an old renewal date after a newer observation without a matching date', async () => {
  const f = await expiredTrialFixture();
  const period = { periodStart: start + day, periodEnd: start + 32 * day };
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  await f.settle('paid', '2', period.periodStart, period.periodEnd, {
    subscriptionObservedAt: start + day,
    subscriptionBillingPeriod: period,
    subscriptionTerminal: false,
  });
  f.shift(day);
  await f.settle('subscription', '3', 0, 0, {
    subscriptionTerminal: false,
    collectible: true,
  });
  expect(await status(await f.request('status'))).toMatchObject({
    renewalStatus: 'unknown',
    renewsAt: null,
    state: 'paid',
    accessUntil: new Date(period.periodEnd).toISOString(),
  });
});

it('voids only an unpaid bound reservation after recovery closes and never extends access', async () => {
  const f = await expiredTrialFixture();
  const key = accountKey(databaseUrl, subject);
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  f.shift(180 * day - 1);
  await f.handle.refreshDueAccount(key);
  expect(f.voids()).toBe(0);
  f.shift(1);
  await f.handle.refreshDueAccount(key);
  await f.handle.refreshDueAccount(key);
  expect(f.voids()).toBe(1);
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'expired',
    canCheckout: false,
    canSync: false,
  });
});
it('does not discard a genuine settlement that wins the provider cancellation race', async () => {
  const f = await expiredTrialFixture();
  await status(await f.request('checkout', { offer: 'standard-monthly' }));
  f.shift(180 * day);
  const hold = f.holdVoid();
  const sweep = f.handle.refreshDueAccount(accountKey(databaseUrl, subject));
  await hold.started;
  await f.settle('paid', '2', start + 181 * day, start + 212 * day);
  hold.release();
  await sweep;
  expect(f.voids()).toBe(1);
  expect(await status(await f.request('status'))).toMatchObject({
    state: 'paid',
    canCheckout: false,
  });
});

it('keeps a stored calendar-month deadline through retries', async () => {
  const f = await fixture();
  await f.request('status');
  f.ready();
  await f.request('ready', f.readyRequest);
  await f.restorePreviousTrial(start + 31 * day);
  f.shift(15 * day);
  expect(await status(await f.request('ready', f.readyRequest))).toMatchObject({
    trialTerm: 'month',
    state: 'trial',
    trialEndsAt: '2027-01-02T23:59:00.000Z',
  });
});
