import { createPaymentHandoff } from '../../server/billing/payment';
import { expect, it, vi } from 'vitest';
import {
  createAccountService,
  InvalidBillingLocation,
  TemporaryProviderError,
  accountKey,
  offers,
  checkoutDeadline,
  type Billing,
  type Catalog,
  type EarlyPreparation,
  type OfferName,
  type Settlement,
} from '../../server/billing/service';

const origin = 'https://editor.example.org',
  subject = 'buyer@example.org',
  key = accountKey(origin, subject);
const end = Date.parse('2027-01-15T16:00:00Z');
const id = (prefix: string, n = 1) => prefix + '_' + String(n).repeat(26);
const catalog: Catalog = Object.fromEntries(
  Object.entries(offers).map(([name, terms], i) => [
    name,
    {
      ...terms,
      productId: id('pro'),
      priceId: id('pri', i + 1),
      cardless: true,
    },
  ]),
);
const quote = (offer: OfferName = 'standard-monthly') => ({
  offer,
  mode: 'deferred',
  firstChargeAt: new Date(end).toISOString(),
  cancelBefore: new Date(end - 1800000).toISOString(),
  dueTodayCents: 0,
});
function fixture() {
  let now = Date.parse('2027-01-01T16:00:00Z');
  let row: { value: any; etag: string } | null = null;
  const events = new Map();
  const store = {
    async read(k: string) {
      return k.startsWith('events/') ? events.get(k) : row;
    },
    async write(k: string, value: unknown, etag: string | null) {
      if (k.startsWith('events/')) {
        events.set(k, { value, etag: 'evt' });
        return true;
      }
      if ((row?.etag ?? null) !== etag) return false;
      row = { value, etag: String(Number(etag) + 1) };
      return true;
    },
  };
  const create = vi.fn<NonNullable<Billing['early']>['setup']>(async () =>
      id('sub'),
    ),
    cancel = vi.fn(async () => {}),
    inspect = vi.fn<NonNullable<Billing['early']>['inspect']>(async () => ({
      state: 'pending',
    }));
  let result: Settlement | null = null;
  const handoffs = new Map<string, { value: unknown; etag: string }>();
  const address = vi.fn(async () => id('add'));
  let beforeClear: (() => Promise<unknown>) | undefined;
  const payment = createPaymentHandoff({
    store: {
      async read(k) {
        return handoffs.get(k) ?? null;
      },
      async write(k, value, expected) {
        if ((value as { expiresAt: number }).expiresAt === 0)
          await beforeClear?.();
        if ((handoffs.get(k)?.etag ?? null) !== expected) return false;
        handoffs.set(k, { value, etag: String(Number(expected) + 1) });
        return true;
      },
    },
    checkoutUrl: origin + '/payments/',
    clientToken: 'test_fixture',
    now: () => now,
    current: (k, txn, offer) =>
      checkoutDeadline(
        store,
        catalog,
        k,
        txn,
        offer,
        () => now,
        async () => true,
      ),
    early: {
      pendingDeadline: (intent): Promise<number | false> =>
        service.pendingDeadline(intent),
      prepareEarly: (intent, country, postal): Promise<EarlyPreparation> =>
        service.prepareEarly(intent, country, postal),
    },
  });
  const service = createAccountService({
    store,
    origins: new Set([origin]),
    databaseUrl: origin,
    enabled: true,
    signupAllowed: () => true,
    lifetimeSubject: '',
    authenticate: async () => ({ subject, email: subject, libraryId: 'one' }),
    verifyReady: async () => true,
    now: () => now,
    paymentHandoff: payment.issue,
    earlyHandoff: payment.issueEarly,
    billing: {
      selling: true,
      signatureSecret: 'test',
      catalog: {},
      customer: async () => id('ctm'),
      validateOffer: async () => {},
      create: vi.fn(),
      recover: vi.fn(),
      settlement: async () => result,
      early: {
        catalog,
        enabled: true,
        address,
        setup: create,
        method: async () => id('txn'),
        inspect,
        cancel,
      },
    },
  });
  async function request(action: string, body = {}) {
    return service(
      new Request(origin + '/api/account/' + action, {
        method: 'POST',
        headers: {
          Origin: origin,
          Authorization: 'Bearer token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
    );
  }
  async function start() {
    await request('status');
    await request('ready', { libraryId: 'one', epoch: '123' });
    now += 9 * 86400000;
  }
  async function browser(cookie: string, body?: object, source = origin) {
    return payment.handle(
      new Request(origin + '/payments/session', {
        method: body ? 'POST' : 'GET',
        headers: {
          Cookie: cookie,
          Origin: source,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
    );
  }
  async function open(name?: OfferName) {
    const response = await request('checkout', quote(name));
    expect(response.status).toBe(200);
    const handoff = new URL((await response.json()).url).hash.slice(1);
    const exchange = await browser('', { handoff });
    const cookie = exchange.headers.get('set-cookie')!.split(';')[0];
    const view = await exchange.json();
    const fields = {
      action: 'prepare',
      checkoutId: view.checkoutId,
      country: 'US',
      postalCode: '60601',
    };
    return { view, cookie, fields, submit: () => browser(cookie, fields) };
  }
  async function checkout(name?: OfferName) {
    const page = await open(name);
    return page.view.transactionId ? browser(page.cookie) : page.submit();
  }
  return {
    browser,
    clear(
      cookie: string,
      checkoutId: string,
      interleave?: () => Promise<unknown>,
    ) {
      beforeClear = interleave;
      return payment.handle(
        new Request(origin + '/payments/session', {
          method: 'DELETE',
          headers: {
            Cookie: cookie,
            Origin: origin,
            'X-Checkout-Id': checkoutId,
          },
        }),
      );
    },
    open,
    checkout,
    address,
    handoffs,
    request,
    start,
    store,
    service,
    create,
    cancel,
    inspect,
    set: (time: number) => (now = time),
    held: () => row?.value.reservation,
    settle: async (value: Settlement) => {
      result = value;
      await service.processEvent({
        id: 'evt_' + value.transactionId,
        type: 'transaction.completed',
        resource: value.transactionId,
        occurredAt: now,
      });
    },
  };
}
it.each(Object.keys(offers) as OfferName[])(
  'preserves the trial on %s setup and cancellation',
  async (name) => {
    const f = fixture();
    await f.start();
    expect(await (await f.request('status')).json()).toMatchObject({
      canSubscribeEarly: true,
      canCheckout: false,
    });
    expect((await f.checkout(name)).status).toBe(200);
    const held = f.held();
    expect(
      await checkoutDeadline(
        f.store,
        catalog,
        key,
        id('txn'),
        held.offer,
        () => end - 7200000,
        async () => true,
      ),
    ).toBe(end - 60 * 60000);
    f.inspect.mockResolvedValue({ state: 'scheduled' });
    const status = await (
      await f.request('status', { refreshSubscription: true })
    ).json();
    expect(status).toMatchObject({
      state: 'trial',
      offer: name,
      automaticUpdates: false,
      firstChargeAt: quote().firstChargeAt,
      canCheckout: false,
      canSubscribeEarly: false,
    });
    expect((await f.request('cancel-early', { id: 'wrong' })).status).toBe(409);
    f.inspect.mockResolvedValue({ state: 'canceled' });
    expect(
      await (await f.request('cancel-early', { id: status.earlyId })).json(),
    ).toMatchObject({
      state: 'trial',
      trialEndsAt: quote().firstChargeAt,
      canSync: true,
      canSubscribeEarly: true,
    });
    expect(f.cancel).toHaveBeenCalledOnce();
  },
);
it('rejects stale, incomplete, and near-cutoff quotes and serializes duplicate dispatch', async () => {
  const f = fixture();
  await f.start();
  for (const bad of [
    { firstChargeAt: null },
    { dueTodayCents: 200 },
    { country: '' },
    { mode: 'immediate' },
  ])
    expect((await f.request('checkout', { ...quote(), ...bad })).ok).toBe(
      false,
    );
  expect(f.create).not.toHaveBeenCalled();
  const a = await f.open(),
    b = await f.open('standard-annual');
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  f.address.mockImplementationOnce(() => {
    started.resolve();
    return release.promise;
  });
  const first = a.submit();
  await started.promise;
  const second = await b.submit();
  release.resolve(id('add'));
  const responses = [await first, second];
  expect(responses.filter((r) => r.ok)).toHaveLength(1);
  expect(f.address).toHaveBeenCalledOnce();
  expect(f.create).toHaveBeenCalledOnce();
  f.set(end - 1800000);
  expect((await f.request('checkout', quote())).status).toBe(409);
  f.set(end);
  expect((await f.request('checkout', quote())).status).toBe(409);
  expect(await (await f.request('status')).json()).toMatchObject({
    state: 'checking-renewal',
    canSync: false,
    canCheckout: false,
    retainUntil: null,
  });
});
it('keeps verified coverage through a temporary outage but drops contradictory evidence', async () => {
  const f = await scheduledTrial();
  f.set(end);
  f.inspect.mockRejectedValueOnce(new TemporaryProviderError());
  expect(await f.status()).toMatchObject({
    canSync: true,
    earlyStatus: 'unknown',
    automaticUpdates: false,
  });
  f.inspect.mockRejectedValueOnce(new Error('ownership mismatch'));
  expect((await f.status()).canSync).toBe(false);
  f.inspect.mockRejectedValueOnce(new TemporaryProviderError());
  expect((await f.status()).canSync).toBe(false);
});

function eventFor(
  q: {
    offer: Settlement['offer'];
    id: string;
    early: { subscriptionId: string };
    customerId: string;
  },
  kind: 'failure' | 'subscription',
): Settlement {
  return {
    kind,
    accountKey: key,
    offer: q.offer,
    reservationId: q.id,
    transactionId: kind === 'failure' ? id('txn', 4) : '',
    subscriptionId: q.early.subscriptionId,
    customerId: q.customerId,
    periodStart: kind === 'failure' ? end : 0,
    periodEnd: kind === 'failure' ? end + 31 * 86400000 : 0,
    occurredAt: end,
    collectible: false,
    subscriptionTerminal: kind === 'subscription',
  };
}

it('remembers a terminal subscription webhook even when Paddle is unavailable', async () => {
  const f = await scheduledTrial();
  f.set(end);
  await f.settle(eventFor(f.held(), 'subscription'));
  f.inspect.mockRejectedValueOnce(new TemporaryProviderError());
  expect(await f.status()).toMatchObject({
    canSync: false,
    canCheckout: false,
  });
  expect(f.held()).toBeTruthy();
  expect((await f.status()).canSync).toBe(false);
});

it('uses newer webhook evidence when an unchanged status check finishes late', async () => {
  const f = await scheduledTrial();
  f.set(end);
  f.inspect.mockResolvedValue({ state: 'collecting' });
  expect((await f.status()).canSync).toBe(true);
  f.inspect.mockImplementationOnce(async () => {
    await f.settle(eventFor(f.held(), 'failure'));
    return { state: 'collecting' };
  });
  expect(await f.status()).toMatchObject({
    canSync: false,
    earlyStatus: 'failed',
  });
});

it.each(['failed', 'unverified', 'canceled'] as const)(
  'keeps %s evidence across a concurrent collecting write',
  async (state) => {
    const f = await scheduledTrial();
    f.set(end);
    f.inspect.mockResolvedValue({ state: 'collecting' });
    f.inspect.mockImplementationOnce(async () => {
      expect((await f.status()).canSync).toBe(true);
      return { state };
    });
    expect((await f.status()).canSync).toBe(false);
    f.inspect.mockRejectedValueOnce(new TemporaryProviderError());
    expect((await f.status()).canSync).toBe(false);
  },
);

async function scheduledTrial(term = '14-days') {
  const f = fixture();
  await f.start();
  if (term !== '14-days') {
    const row = (await f.store.read('accounts/' + key))!;
    const trial = row.value.trial;
    delete trial.term;
    trial.startedAt = end - (term === 'month' ? 31 : 30) * 86400000;
    if (term === '30-days') delete trial.endsAt;
  }
  await f.checkout();
  const status = async () => (await f.request('status')).json();
  f.inspect.mockResolvedValue({ state: 'scheduled' });
  await status();
  return { ...f, status };
}

it.each([
  ['14-days', 600000],
  ['month', 7200000],
  ['30-days', 7200000],
] as const)(
  'anchors the %s allowance to the verified first charge',
  async (term, allowance) => {
    const f = await scheduledTrial(term);
    const until = new Date(end + allowance).toISOString();
    expect((await f.status()).firstPaymentSyncUntil).toBeUndefined();
    f.set(end - 60000);
    expect(await f.status()).toMatchObject({
      state: 'trial',
      trialTerm: term,
      accessUntil: quote().firstChargeAt,
      firstPaymentSyncUntil: until,
    });
    f.inspect.mockResolvedValue({ state: 'collecting' });
    for (const now of [end, end + 60000, end + allowance - 1]) {
      f.set(now);
      expect(await f.status()).toMatchObject({
        state: 'checking-renewal',
        earlyStatus: 'collecting',
        canSync: true,
        accessUntil: until,
        automaticUpdates: false,
        canCheckout: false,
        trialEndsAt: quote().firstChargeAt,
        retainUntil: null,
      });
    }
    f.set(end + allowance);
    expect(await f.status()).toMatchObject({
      canSync: false,
      accessUntil: quote().firstChargeAt,
      canCheckout: false,
    });
    f.set(end + allowance + 1);
    expect((await f.status()).canSync).toBe(false);
  },
);

it('rejects unverified collection, cancellation, and a changed schedule', async () => {
  const pending = fixture();
  await pending.start();
  await pending.checkout();
  pending.set(end);
  pending.inspect.mockResolvedValue({ state: 'collecting' });
  expect((await (await pending.request('status')).json()).canSync).toBe(false);
  for (const change of ['deadline', 'cancel', 'subscription', 'transaction']) {
    const f = await scheduledTrial();
    const q = f.held();
    if (change === 'deadline') q.early.end++;
    if (change === 'cancel') q.early.cancelRequested = true;
    if (change === 'subscription') q.early.subscriptionId = id('sub', 9);
    if (change === 'transaction') q.checkout.transactionId = id('txn', 9);
    f.inspect.mockResolvedValue({ state: 'collecting' });
    f.set(end);
    expect((await f.status()).canSync, change).toBe(false);
  }
});

it('ends temporary sync on decline and never restores it from stale collection', async () => {
  const f = await scheduledTrial();
  f.set(end);
  expect((await f.status()).canSync).toBe(true);
  f.inspect.mockResolvedValue({ state: 'failed' });
  expect(await f.status()).toMatchObject({
    canSync: false,
    earlyStatus: 'failed',
  });
  f.inspect.mockResolvedValue({ state: 'collecting' });
  expect(await f.status()).toMatchObject({
    canSync: false,
    earlyStatus: 'failed',
  });
});

it('requires the exact first recurring settlement before authorizing paid sync', async () => {
  const f = fixture();
  await f.start();
  await f.checkout();
  const q = f.held();
  f.inspect.mockResolvedValue({ state: 'scheduled' });
  await f.request('status');
  const payment: Settlement = {
    kind: 'paid',
    accountKey: key,
    offer: q.offer,
    reservationId: q.id,
    transactionId: id('txn', 2),
    subscriptionId: id('sub'),
    customerId: id('ctm'),
    periodStart: end,
    periodEnd: end + 31 * 86400000,
    occurredAt: end,
    collectible: true,
    confirmedRecurringTerm: true,
    subscriptionBillingPeriod: {
      periodStart: end,
      periodEnd: end + 31 * 86400000,
    },
  };
  await f.settle({
    ...payment,
    transactionId: id('txn', 3),
    periodStart: end - 1000,
  });
  expect(f.held()).toBeTruthy();
  f.set(end);
  expect((await (await f.request('status')).json()).canSync).toBe(true);
  await f.settle({ ...payment, kind: 'failure', transactionId: id('txn', 4) });
  expect(await (await f.request('status')).json()).toMatchObject({
    state: 'checking-renewal',
    canSync: false,
  });
  await f.settle(payment);
  await f.settle(payment);
  expect(await (await f.request('status')).json()).toMatchObject({
    state: 'paid',
    renewsAt: '2027-02-15T16:00:00.000Z',
    canSync: true,
    automaticUpdates: true,
  });
  expect((await f.service.seatPlan(key))?.decision).toBe('production');
  const purchase = (await f.store.read('accounts/' + key))!.value.purchase;
  purchase.renewalFailure = {
    firstAt: purchase.periodEnd,
    start: purchase.periodEnd,
    transactionId: id('txn', 5),
  };
  f.set(purchase.periodEnd);
  expect((await f.service.seatPlan(key))?.decision).toBe('production');
  f.set(purchase.periodEnd + 7 * 86400000);
  expect((await f.service.seatPlan(key))?.decision).toBe('hold');
  Object.assign(purchase, {
    collectible: false,
    subscriptionTerminal: true,
    terminalCutoffEvidence: 'failed-renewal',
  });
  expect((await f.service.seatPlan(key))?.decision).toBe('release');
});
it('does not commit a late cancellation during the Paddle billing lock', async () => {
  const f = fixture();
  await f.start();
  await f.checkout();
  f.inspect.mockResolvedValue({ state: 'scheduled' });
  f.set(end - 1800000);
  expect((await f.request('cancel-early', { id: f.held().id })).status).toBe(
    409,
  );
  expect(f.cancel).not.toHaveBeenCalled();
  expect(f.held().early.cancelRequested).toBeUndefined();
  expect(await (await f.request('status')).json()).toMatchObject({
    firstChargeAt: quote().firstChargeAt,
    canSubscribeEarly: false,
    canSync: true,
  });
});
it('recovers a lost setup result without sending another creation request', async () => {
  const f = fixture();
  await f.start();
  f.create.mockRejectedValueOnce(Error('Response lost'));
  expect((await f.checkout()).status).toBe(503);
  expect((await f.checkout()).status).toBe(200);
  expect(f.create.mock.calls.map((args: unknown[]) => args[2])).toEqual([
    true,
    false,
  ]);
  expect(f.held().early.subscriptionId).toBe(id('sub'));
});
it('holds ambiguous setup until a confirmed empty recovery read and retains the original end', async () => {
  const f = fixture();
  await f.start();
  f.create
    .mockRejectedValueOnce(Error('Interrupted before POST'))
    .mockRejectedValueOnce(Error('Unknown'));
  await f.checkout();
  expect(await (await f.request('status')).json()).toMatchObject({
    canSubscribeEarly: false,
    earlyStatus: 'unknown',
  });
  f.create.mockResolvedValueOnce(null);
  f.set(end);
  await f.service.refreshDueAccount(key);
  expect(await (await f.request('status')).json()).toMatchObject({
    state: 'expired',
    canCheckout: true,
    retainUntil: new Date(end + 180 * 86400000).toISOString(),
  });
});

it('waits for the matching browser session and validated location before contacting Paddle', async () => {
  const f = fixture();
  await f.start();
  const a = await f.open(),
    b = await f.open('generous-annual');
  expect(a.view).toMatchObject({
    amount: 200,
    mode: 'deferred',
    checkoutId: expect.any(String),
  });
  expect(a.view.transactionId).toBeUndefined();
  expect((await f.browser('', a.fields)).ok).toBe(false);
  expect((await f.browser(b.cookie, a.fields)).ok).toBe(false);
  expect(
    (await f.browser(a.cookie, a.fields, 'https://elsewhere.invalid')).status,
  ).toBe(403);
  for (const bad of [
    { country: 'usa' },
    { postalCode: '123' },
    { country: 'CA', postalCode: '<tag>' },
  ])
    expect((await f.browser(a.cookie, { ...a.fields, ...bad })).status).toBe(
      400,
    );
  expect(f.address).not.toHaveBeenCalled();
  expect(f.held()).toBeUndefined();
  expect(await (await a.submit()).json()).toMatchObject({
    transactionId: id('txn'),
    checkoutId: a.view.checkoutId,
  });
  expect(f.address).toHaveBeenCalledWith(id('ctm'), 'US', '60601');
  expect(f.held().early.addressId).toBe(id('add'));
  const saved = JSON.stringify([
    await f.store.read('accounts/' + key),
    ...f.handoffs.values(),
  ]);
  expect(saved).not.toMatch(/"US"|"60601"|"postalCode"|"country"/);
  expect((await b.submit()).ok).toBe(false);
  expect((await f.browser(a.cookie)).ok).toBe(true);
  expect((await f.open()).view.transactionId).toBe(id('txn'));
  expect(f.address).toHaveBeenCalledOnce();
  expect(f.create).toHaveBeenCalledOnce();
});
it('expires open forms on account changes, timeout, and the setup cutoff', async () => {
  for (const reason of ['version', 'session', 'cutoff']) {
    const f = fixture();
    await f.start();
    if (reason === 'cutoff') f.set(end - 63 * 60000);
    const a = await f.open();
    if (reason === 'version') {
      const row = await f.store.read('accounts/' + key);
      await f.store.write(
        'accounts/' + key,
        { ...row.value, version: row.value.version + 1 },
        row.etag,
      );
    } else f.set(reason === 'cutoff' ? end - 62 * 60000 : end - 86400000);
    expect((await a.submit()).ok).toBe(false);
    expect(f.address).not.toHaveBeenCalled();
  }
});

it('allows a definite location rejection to be corrected only on the original session', async () => {
  const f = fixture();
  await f.start();
  const page = await f.open();
  f.address.mockRejectedValueOnce(new InvalidBillingLocation());
  expect((await page.submit()).status).toBe(400);
  expect(f.held()).toBeUndefined();
  expect(f.create).not.toHaveBeenCalled();
  expect(
    (await f.browser(page.cookie, { ...page.fields, postalCode: '01001' })).ok,
  ).toBe(true);
  expect(f.create).toHaveBeenCalledOnce();
});
it('does not acknowledge clear after another tab changes the same checkout', async () => {
  const f = fixture();
  await f.start();
  const page = await f.open();
  expect((await f.clear(page.cookie, 'stale')).status).toBe(409);
  const raced = await f.clear(page.cookie, page.fields.checkoutId, page.submit);
  expect(raced.status).toBe(409);
  expect(raced.headers.get('Set-Cookie')).toBeNull();
  expect((await f.browser(page.cookie)).ok).toBe(true);
  expect((await f.clear(page.cookie, page.fields.checkoutId)).ok).toBe(true);
  expect((await f.browser(page.cookie)).ok).toBe(false);
});

it('drops old links while a browser is preparing and releases a preflight after a lost address response', async () => {
  const f = fixture();
  await f.start();
  const a = await f.open(),
    b = await f.open();
  f.address.mockRejectedValueOnce(Error('No provider response'));
  expect((await a.submit()).status).toBe(503);
  expect((await b.submit()).ok).toBe(false);
  expect(f.address).toHaveBeenCalledOnce();
  expect(f.held()).toBeUndefined();
  expect((await f.checkout()).ok).toBe(true);
  expect(f.create).toHaveBeenCalledOnce();
});

it('invalidates a concurrently verified checkout on a conflicting provider response', async () => {
  const f = fixture();
  await f.start();
  await f.checkout();
  f.set(end);
  const status = async () => (await f.request('status')).json();
  f.inspect.mockResolvedValue({ state: 'scheduled' });
  f.inspect.mockImplementationOnce(async () => {
    expect((await status()).canSync).toBe(true);
    throw Error('wrong customer');
  });
  expect((await status()).canSync).toBe(false);
  f.inspect.mockRejectedValueOnce(new TemporaryProviderError());
  expect((await status()).canSync).toBe(false);
});

it('requires schedule proof for a production seat and retains a canceled trial', async () => {
  const f = fixture();
  await f.start();
  expect((await f.service.seatPlan(key))?.decision).toBe('evaluation');
  await f.checkout();
  expect((await f.service.seatPlan(key))?.decision).toBe('evaluation');
  f.inspect.mockResolvedValue({ state: 'scheduled' });
  await f.request('status');
  expect((await f.service.seatPlan(key))?.decision).toBe('production');
  f.inspect.mockResolvedValue({ state: 'canceled' });
  await f.request('status');
  expect((await f.service.seatPlan(key))?.decision).toBe('evaluation');
  f.set(end);
  expect((await f.service.seatPlan(key))?.decision).toBe('release');
});
it('holds the seat when collection is ambiguous and refuses a mismatched subject or lifetime account', async () => {
  const f = await scheduledTrial();
  f.set(end + 599999);
  expect((await f.service.seatPlan(key))?.decision).toBe('production');
  f.set(end + 600000);
  expect((await f.service.seatPlan(key))?.decision).toBe('hold');
  const account = (await f.store.read('accounts/' + key))!.value;
  account.lifetime = true;
  expect(await f.service.seatPlan(key)).toBeNull();
  account.lifetime = false;
  account.seatSubject = 'other';
  expect(await f.service.seatPlan(key)).toBeNull();
});
