import { InvalidBillingLocation } from '../../server/billing/service';
import { expect, it } from 'vitest';
import { createPaddleBilling } from '../../server/billing/paddle';

const id = (prefix: string, digit = '1') => `${prefix}_${digit.repeat(26)}`;
const transactionId = id('txn');
const subscriptionId = id('sub');
const customerId = id('ctm');
const priceId = id('pri');
const productId = id('pro');
const key = 'a'.repeat(64);
const reservation = '00000000-0000-4000-8000-000000000001';
const offer = { priceId, productId, amount: 200, interval: 'month' as const };
const checkoutUrl = 'https://checkout.example.com/payments/';
const providerUrl = 'https://checkout.example.com/pay/';

function fixture(config?: { checkoutUrl?: string; live?: boolean }) {
  const metadata = {
    product: 'scratchtree',
    environment: config?.live ? 'live' : 'sandbox',
    account_key: key,
    reservation_id: reservation,
  };
  const price = {
    id: priceId,
    product_id: productId,
    tax_mode: 'internal',
    unit_price: { amount: '200', currency_code: 'USD' },
    billing_cycle: { interval: 'month', frequency: 1 },
    trial_period: null,
  };
  const period = {
    starts_at: '2026-12-03T23:59:00.000Z',
    ends_at: '2027-01-03T23:59:00.000Z',
  };
  const transfer = {
    id: transactionId,
    status: 'completed',
    origin: 'api',
    customer_id: customerId,
    subscription_id: subscriptionId,
    custom_data: metadata,
    currency_code: 'USD',
    collection_mode: 'automatic',
    items: [{ quantity: 1, price }],
    billing_period: period as typeof period | null,
    adjustments: [] as object[],
    details: {
      totals: {
        subtotal: '190',
        tax: '10',
        total: '200',
        grand_total: '200',
        discount: '0',
        currency_code: 'USD',
      },
    },
  };
  const sub = {
    id: subscriptionId,
    status: 'active',
    customer_id: customerId,
    custom_data: metadata,
    currency_code: 'USD',
    collection_mode: 'automatic',
    billing_cycle: price.billing_cycle,
    items: transfer.items,
    current_billing_period: period,
    next_billed_at: period.ends_at as string | null,
    canceled_at: null as string | null,
    scheduled_change: null as { action: string; effective_at?: string } | null,
    updated_at: period.starts_at,
  };
  const history = { rows: [transfer] as Record<string, unknown>[] };
  const customer = {
    id: customerId,
    email: 'fixture@example.test',
    status: 'active',
  };
  const client = createPaddleBilling({
    environment: config?.live ? 'live' : 'sandbox',
    key: config?.live ? 'pdl_live_apikey_fixture' : 'pdl_sdbx_apikey_fixture',
    checkoutUrl: config ? config.checkoutUrl : checkoutUrl,
    catalog: { 'standard-monthly': offer },
    fetch: async (url) => {
      const parsed = new URL(String(url));
      expect(parsed.origin).toBe(
        config?.live
          ? 'https://api.paddle.com'
          : 'https://sandbox-api.paddle.com',
      );
      if (parsed.pathname === `/transactions/${transactionId}`)
        return Response.json({ data: transfer });
      if (parsed.pathname === '/transactions') {
        expect(parsed.searchParams.get('subscription_id')).toBe(subscriptionId);
        expect(parsed.searchParams.get('include')).toBe('adjustments');
        return Response.json({
          data: history.rows,
          meta: { pagination: { has_more: false } },
        });
      }
      if (parsed.pathname === `/subscriptions/${subscriptionId}`)
        return Response.json({ data: sub });
      if (parsed.pathname === `/customers/${customerId}`)
        return Response.json({ data: customer });
      if (parsed.pathname === `/adjustments/${id('adj')}`)
        return Response.json({
          data: { id: id('adj'), transaction_id: transactionId },
        });
      throw new Error(`Unexpected provider request ${parsed.pathname}`);
    },
  });
  const event = {
    id: id('evt'),
    type: 'transaction.completed',
    occurredAt: Date.parse(period.starts_at),
    resource: transactionId,
  };
  const quote = async (candidate: string, attempt: string) =>
    candidate === key && attempt === reservation ? offer : undefined;
  return {
    sub,
    period,
    transfer,
    history,
    customer,
    confirmFailure: (firstAt: number, renewalStart: number) =>
      client.confirmRenewalFailure(key, {
        subscriptionId,
        customerId,
        reservationId: reservation,
        offer,
        transactionId,
        periodStart: Date.parse(period.starts_at),
        periodEnd: Date.parse(period.ends_at),
        email: 'fixture@example.test',
        renewalFailure: {
          transactionId: id('txn', '2'),
          start: renewalStart,
          firstAt,
        },
      }),
    inspect: (includeHistory = false) =>
      client.inspectSubscription(key, {
        subscriptionId,
        customerId,
        reservationId: reservation,
        offer,
        ...(includeHistory && {
          transactionId,
          periodStart: Date.parse(period.starts_at),
          periodEnd: Date.parse(period.ends_at),
        }),
      }),
    settle: (incoming = event) => client.settlement(incoming, quote),
    event,
  };
}

it('fetches canonical resources and rejects a divergent product or settled amount', async () => {
  const f = fixture();
  expect(await f.settle()).toMatchObject({
    kind: 'paid',
    accountKey: key,
    customerId,
    periodEnd: Date.parse(f.period.ends_at),
  });
  f.transfer.details.totals.total = '201';
  expect(await f.settle()).toBeNull();
  f.transfer.details.totals.total = '200';
  f.transfer.items[0].price.product_id = id('pro', '2');
  expect(await f.settle()).toBeNull();
});

it('revokes a fully refunded charge and leaves a partial refund covered', async () => {
  const f = fixture();
  const adjustment = {
    id: id('adj'),
    status: 'approved',
    action: 'refund',
    totals: { total: '100' },
  };
  f.transfer.adjustments.push(adjustment);
  const event = {
    ...f.event,
    type: 'adjustment.updated',
    resource: adjustment.id,
  };
  expect(await f.settle(event)).toMatchObject({ kind: 'paid' });
  adjustment.totals.total = '200';
  expect(await f.settle(event)).toMatchObject({ kind: 'revoked' });
});

it('recovers the exact reserved transaction instead of accepting a different checkout or origin', async () => {
  const checkout = {
    id: transactionId,
    status: 'draft',
    origin: 'api',
    customer_id: customerId,
    currency_code: 'USD',
    collection_mode: 'automatic',
    items: [
      {
        quantity: 1,
        price: {
          id: priceId,
          product_id: productId,
          tax_mode: 'internal',
          unit_price: { amount: '200', currency_code: 'USD' },
          billing_cycle: { interval: 'month', frequency: 1 },
          trial_period: null,
        },
      },
    ],
    checkout: { url: `${providerUrl}?_ptxn=${transactionId}` },
    custom_data: {
      product: 'scratchtree',
      environment: 'sandbox',
      account_key: key,
      reservation_id: reservation,
    },
  };
  const client = createPaddleBilling({
    key: 'pdl_sdbx_apikey_fixture',
    checkoutUrl,
    catalog: { 'standard-monthly': offer },
    fetch: async (url, options) => {
      expect(options?.method ?? 'GET').toBe('GET');
      const parsed = new URL(String(url));
      expect(parsed.pathname).toBe('/transactions');
      expect(parsed.searchParams.get('customer_id')).toBe(customerId);
      return Response.json({
        data: [checkout],
        meta: { pagination: { has_more: false } },
      });
    },
  });
  const held = {
    id: reservation,
    offer,
    customerId,
    createdAt: 0,
    dispatchedAt: 0,
  };
  expect(await client.recover(key, held)).toEqual({
    transactionId,
    url: `${providerUrl}?_ptxn=${transactionId}`,
  });
  // Paddle may have created the draft just before the Sandbox route changed.
  checkout.checkout.url = `${checkoutUrl}?_ptxn=${transactionId}`;
  expect(await client.recover(key, held)).toEqual({
    transactionId,
    url: `${providerUrl}?_ptxn=${transactionId}`,
  });
  checkout.checkout.url = `${checkoutUrl}?_ptxn=${transactionId}&_ptxn=${transactionId}`;
  await expect(client.recover(key, held)).rejects.toThrow();
  checkout.checkout.url = `https://unrelated.example.com/?_ptxn=${transactionId}`;
  await expect(client.recover(key, held)).rejects.toThrow();
  checkout.custom_data.reservation_id = '00000000-0000-4000-8000-000000000002';
  expect(await client.recover(key, held)).toBeNull();
});

it('advances the hourly cursor across other products without processing their events', async () => {
  const after = id('evt', '1');
  const when = '2026-12-03T23:59:00.000Z';
  const first = id('evt', '2');
  const unrelated = id('evt', '3');
  const client = createPaddleBilling({
    key: 'pdl_sdbx_apikey_fixture',
    checkoutUrl,
    catalog: { 'standard-monthly': offer },
    fetch: async (url) => {
      const target = new URL(String(url));
      expect(target.pathname).toBe('/events');
      expect(target.searchParams.get('after')).toBe(after);
      expect(target.searchParams.get('from')).toBe('2026-12-03T23:00:00.000Z');
      expect(target.searchParams.get('to')).toBe('2026-12-04T00:00:00.000Z');
      return Response.json({
        data: [
          {
            event_id: first,
            event_type: 'transaction.completed',
            occurred_at: when,
            data: {
              id: transactionId,
              custom_data: {
                product: 'scratchtree',
                environment: 'sandbox',
                account_key: key,
                reservation_id: reservation,
              },
            },
          },
          {
            event_id: unrelated,
            event_type: 'transaction.completed',
            occurred_at: when,
            data: {
              id: id('txn', '2'),
              custom_data: { product: 'other-product' },
            },
          },
        ],
        meta: { pagination: { has_more: true } },
      });
    },
  });
  const page = await client.listEvents(
    Date.parse('2026-12-03T23:00:00Z'),
    Date.parse('2026-12-04T00:00:00Z'),
    after,
  );
  expect(page).toEqual({
    events: [
      {
        id: first,
        type: 'transaction.completed',
        resource: transactionId,
        occurredAt: Date.parse(when),
      },
    ],
    after: unrelated,
  });
});

it('records only an allowlisted provider error code and fixed checkout stage', async () => {
  const diagnostics: unknown[] = [];
  const forbiddenDetail =
    'writer@example.com txn_sensitive https://example.com/?token=sensitive';
  let code = 'transaction_checkout_url_domain_is_not_approved';
  const client = createPaddleBilling({
    key: 'pdl_sdbx_apikey_fixture',
    checkoutUrl,
    catalog: { 'standard-monthly': offer },
    diagnostic: (event: unknown) => diagnostics.push(event),
    fetch: async () =>
      Response.json(
        {
          error: { type: 'request_error', code, detail: forbiddenDetail },
          meta: { request_id: 'private-identifier' },
        },
        { status: 400 },
      ),
  });
  const held = {
    id: reservation,
    offer,
    customerId,
    createdAt: 0,
    dispatchedAt: 0,
  };
  await expect(client.create(key, held)).rejects.toThrow();
  code = 'txn_12345678901234567890123456';
  await expect(client.create(key, held)).rejects.toThrow();
  expect(diagnostics).toEqual([
    {
      stage: 'transaction-create',
      reason: 'provider-response',
      httpStatus: 400,
      paddleCode: 'transaction_checkout_url_domain_is_not_approved',
    },
    {
      stage: 'transaction-create',
      reason: 'provider-response',
      httpStatus: 400,
    },
  ]);
});

it('reports a known internal quote mismatch without logging the price or provider payload', async () => {
  const diagnostics: unknown[] = [];
  const client = createPaddleBilling({
    key: 'pdl_sdbx_apikey_fixture',
    checkoutUrl,
    catalog: { 'standard-monthly': offer },
    diagnostic: (event: unknown) => diagnostics.push(event),
    fetch: async () =>
      Response.json({ data: { status: 'draft', id: priceId } }),
  });
  await expect(client.validateOffer(offer)).rejects.toThrow();
  expect(diagnostics).toEqual([
    { stage: 'price-check', reason: 'quote-mismatch' },
  ]);
});

it('only voids the exact unpaid provider transaction and requires confirmed cancellation', async () => {
  const pending = {
    id: transactionId,
    status: 'ready',
    origin: 'api',
    customer_id: customerId,
    subscription_id: null,
    payments: [] as object[],
    currency_code: 'USD',
    collection_mode: 'automatic',
    items: [
      {
        quantity: 1,
        price: {
          id: priceId,
          product_id: productId,
          tax_mode: 'internal',
          unit_price: { amount: '200', currency_code: 'USD' },
          billing_cycle: { interval: 'month', frequency: 1 },
          trial_period: null,
        },
      },
    ],
    custom_data: {
      product: 'scratchtree',
      environment: 'sandbox',
      account_key: key,
      reservation_id: reservation,
    },
  };
  const methods: string[] = [];
  let confirmed = false;
  const client = createPaddleBilling({
    key: 'pdl_sdbx_apikey_fixture',
    checkoutUrl,
    catalog: { 'standard-monthly': offer },
    fetch: async (input, init) => {
      expect(new URL(String(input)).pathname).toBe(
        `/transactions/${transactionId}`,
      );
      methods.push(init?.method ?? 'GET');
      if (init?.method === 'PATCH') {
        expect(JSON.parse(String(init.body))).toEqual({ status: 'canceled' });
        return Response.json({
          data: { ...pending, status: confirmed ? 'canceled' : 'ready' },
        });
      }
      return Response.json({ data: pending });
    },
  });
  const held = {
    id: reservation,
    offer,
    customerId,
    createdAt: 0,
    dispatchedAt: 0,
    checkout: { transactionId, url: `${providerUrl}?_ptxn=${transactionId}` },
  };
  pending.payments = [{ status: 'authorized' }];
  expect(await client.voidCheckout(key, held)).toBe('pending');
  expect(methods).toEqual(['GET']);
  pending.payments = [];
  expect(await client.voidCheckout(key, held)).toBe('pending');
  confirmed = true;
  expect(await client.voidCheckout(key, held)).toBe('voided');
  expect(methods).toEqual(['GET', 'GET', 'PATCH', 'GET', 'PATCH']);
});

it('distinguishes a scheduled end and a resumable pause from a terminal subscription', async () => {
  const f = fixture();
  for (const action of ['cancel', 'pause']) {
    f.sub.scheduled_change = { action };
    expect(await f.inspect()).toMatchObject({
      collectible: false,
      terminal: false,
    });
  }
  f.sub.status = 'paused';
  expect(await f.inspect()).toMatchObject({
    collectible: false,
    terminal: false,
  });
  f.sub.status = 'active';
  f.sub.scheduled_change = null;
  expect(await f.inspect()).toMatchObject({
    collectible: true,
    terminal: false,
  });
  f.sub.status = 'canceled';
  expect(await f.inspect()).toMatchObject({
    collectible: false,
    terminal: true,
  });
  f.sub.customer_id = id('ctm', '2');
  expect(await f.inspect()).toBeNull();
});

it('observes a changed billing date only for a collecting active subscription with matching canonical dates', async () => {
  const f = fixture();
  const newDue = '2027-01-01T23:59:00.000Z';
  f.sub.current_billing_period = { ...f.period, ends_at: newDue };
  const event = {
    ...f.event,
    type: 'subscription.updated',
    resource: subscriptionId,
  };
  expect(await f.settle(event)).not.toHaveProperty('subscriptionBillingPeriod');
  f.sub.next_billed_at = newDue;
  const billingPeriod = {
    periodStart: Date.parse(f.period.starts_at),
    periodEnd: Date.parse(newDue),
  };
  expect(await f.settle(event)).toMatchObject({
    kind: 'subscription',
    subscriptionBillingPeriod: billingPeriod,
  });
  expect(await f.inspect()).toMatchObject({ billingPeriod });
  f.sub.scheduled_change = { action: 'cancel' };
  expect(await f.settle(event)).not.toHaveProperty('subscriptionBillingPeriod');
  f.sub.next_billed_at = null;
  f.sub.scheduled_change = { action: 'cancel', effective_at: newDue };
  expect(await f.settle(event)).toMatchObject({
    collectible: false,
    subscriptionBillingPeriod: billingPeriod,
    scheduledCancellationPeriod: billingPeriod,
  });
  f.sub.scheduled_change = { action: 'pause', effective_at: newDue };
  expect(await f.settle(event)).not.toHaveProperty(
    'scheduledCancellationPeriod',
  );
  f.sub.scheduled_change = null;
  f.sub.status = 'past_due';
  expect(await f.settle(event)).not.toHaveProperty('subscriptionBillingPeriod');
});

it('confirms a recurring rollover only when the canonical resources agree on the period', async () => {
  const f = fixture();
  f.transfer.origin = 'subscription_recurring';
  expect(await f.settle()).toMatchObject({
    kind: 'paid',
    confirmedRecurringTerm: true,
  });
  f.sub.current_billing_period = {
    ...f.period,
    ends_at: '2027-01-10T23:59:00.000Z',
  };
  f.sub.next_billed_at = f.sub.current_billing_period.ends_at;
  expect(await f.settle()).toMatchObject({
    kind: 'paid',
    confirmedRecurringTerm: true,
    periodEnd: Date.parse(f.period.ends_at),
    subscriptionBillingPeriod: {
      periodEnd: Date.parse(f.sub.next_billed_at),
    },
  });
  f.sub.current_billing_period = {
    ...f.period,
    starts_at: '2026-12-20T23:59:00.000Z',
  };
  f.sub.status = 'past_due';
  f.transfer.status = 'past_due';
  const failed = { ...f.event, type: 'transaction.past_due' };
  expect(await f.settle(failed)).not.toHaveProperty('confirmedRecurringTerm');
  f.sub.current_billing_period = f.period;
  expect(await f.settle(failed)).toMatchObject({
    kind: 'failure',
    confirmedRecurringTerm: true,
  });
  f.transfer.status = 'canceled';
  expect(await f.settle(failed)).toBeNull();
  f.transfer.status = 'completed';
  f.transfer.billing_period = null;
  Object.assign(f.transfer, { billed_at: f.period.starts_at });
  expect(await f.settle()).toBeNull();
});

it('confirms the unpaid renewal only for an exactly bound customer and unambiguous live payment history', async () => {
  const f = fixture();
  const renewalDates = {
    starts_at: f.period.ends_at,
    ends_at: '2027-02-03T23:59:00.000Z',
  };
  const failedAt = '2027-01-04T00:00:00.000Z';
  const renewal = {
    ...f.transfer,
    id: id('txn', '2'),
    status: 'past_due',
    origin: 'subscription_recurring',
    billing_period: renewalDates,
    payments: [{ status: 'error', created_at: failedAt }],
  };
  f.sub.status = 'past_due';
  f.sub.updated_at = failedAt;
  f.sub.current_billing_period = renewalDates;
  f.history.rows = [renewal, f.transfer];
  const confirm = () =>
    f.confirmFailure(Date.parse(failedAt), Date.parse(renewalDates.starts_at));
  expect(await confirm()).toBe(true);
  f.customer.email = 'other@example.test';
  expect(await confirm()).toBe(false);
  f.customer.email = 'fixture@example.test';
  renewal.payments.push({
    status: 'pending_no_action_required',
    created_at: failedAt,
  });
  expect(await confirm()).toBe(false);
  renewal.payments.pop();
  f.history.rows = [
    { ...renewal, id: id('txn', '3'), status: 'completed' },
    renewal,
    f.transfer,
  ];
  expect(await confirm()).toBe(false);
  f.history.rows = [renewal, f.transfer];
  f.sub.status = 'active';
  expect(await confirm()).toBe(false);
});

it('verifies canceled-subscription history from the exact paid transaction and holds unsupported charges', async () => {
  const f = fixture();
  f.sub.status = 'canceled';
  f.sub.canceled_at = f.period.ends_at;
  f.sub.updated_at = f.period.ends_at;
  const renewal = {
    ...f.transfer,
    id: id('txn', '2'),
    origin: 'subscription_recurring',
    billing_period: {
      starts_at: f.period.ends_at,
      ends_at: '2027-02-03T23:59:00.000Z',
    },
  };
  f.history.rows = [renewal, f.transfer];
  expect(await f.inspect(true)).toMatchObject({
    terminal: true,
    canceledAt: Date.parse(f.period.ends_at),
    terminalHistory: [
      { kind: 'paid', transactionId },
      { kind: 'paid', transactionId: renewal.id },
    ],
  });
  const paymentMethodChange = {
    id: id('txn', '3'),
    subscription_id: subscriptionId,
    customer_id: customerId,
    collection_mode: 'automatic',
    currency_code: 'USD',
    origin: 'subscription_payment_method_change',
    status: 'ready',
    custom_data: null,
    billing_period: f.period,
    items: [{ proration: { rate: '0', billing_period: f.period } }],
    payments: [],
    details: {
      totals: {
        currency_code: 'USD',
        subtotal: '0',
        tax: '0',
        discount: '0',
        total: '0',
        grand_total: '0',
      },
    },
  };
  f.history.rows = [paymentMethodChange, renewal, f.transfer];
  expect(await f.inspect(true)).toMatchObject({
    terminalHistory: [
      { kind: 'paid', transactionId },
      { kind: 'paid', transactionId: renewal.id },
    ],
  });
  paymentMethodChange.details.totals.grand_total = '1';
  expect(await f.inspect(true)).not.toHaveProperty('terminalHistory');
  f.history.rows = [
    {
      ...renewal,
      status: 'canceled',
      payments: [{ status: 'error', created_at: f.period.ends_at }],
    },
    f.transfer,
  ];
  expect(await f.inspect(true)).toMatchObject({
    terminalHistory: [
      { kind: 'paid', transactionId },
      {
        kind: 'failure',
        transactionId: renewal.id,
        firstAt: Date.parse(f.period.ends_at),
      },
    ],
  });
  f.history.rows = [
    {
      ...renewal,
      details: {
        totals: { ...renewal.details.totals, grand_total: '175' },
      },
    },
    f.transfer,
  ];
  expect(await f.inspect(true)).not.toHaveProperty('terminalHistory');
  f.history.rows = [renewal];
  expect(await f.inspect(true)).not.toHaveProperty('terminalHistory');
});

it('derives terminal revocation from the decisive approved adjustment', async () => {
  const f = fixture();
  f.sub.status = 'canceled';
  f.transfer.adjustments = [
    {
      action: 'refund',
      status: 'approved',
      totals: { total: '200' },
      updated_at: '2026-12-10T00:00:00Z',
    },
    {
      action: 'credit',
      status: 'approved',
      totals: { total: '1' },
      updated_at: '2026-12-11T00:00:00Z',
    },
  ];
  expect(await f.inspect(true)).toMatchObject({
    terminalHistory: [
      { kind: 'paid', revokedAt: Date.parse('2026-12-10T00:00:00Z') },
    ],
  });
});

it('still reads and settles an existing subscription without a checkout URL', async () => {
  const f = fixture({});
  expect(await f.inspect()).toMatchObject({
    collectible: true,
    terminal: false,
  });
  expect(await f.settle()).toMatchObject({
    kind: 'paid',
    subscriptionTerminal: false,
  });
});

function cardlessFixture() {
  const { sub, transfer } = fixture();
  const end = Date.parse(sub.current_billing_period.ends_at);
  const addressId = id('add');
  const trialOffer = { ...offer, cardless: true as const };
  const price = {
    ...sub.items[0].price,
    status: 'active',
    quantity: { minimum: 1, maximum: 1 },
    trial_period: {
      interval: 'month',
      frequency: 1,
      requires_payment_method: false,
    },
  };
  const items = [
    {
      quantity: 1,
      price,
      trial_dates: { ends_at: sub.current_billing_period.ends_at },
    },
  ];
  const subscription = {
    ...sub,
    items,
    status: 'trialing',
    address_id: addressId,
    next_billed_at: null as string | null,
  };
  const q = {
    id: reservation,
    offer: trialOffer,
    customerId,
    createdAt: 0,
    dispatchedAt: 1,
    early: { addressId, subscriptionId, end },
    checkout: { transactionId, url: '' },
  };
  const method = {
    ...transfer,
    address_id: addressId,
    status: 'ready',
    origin: 'subscription_payment_method_change',
    details: { totals: { total: '0', grand_total: '0', currency_code: 'USD' } },
  };
  const setup = {
    ...method,
    items,
    origin: 'api',
    status: 'completed',
    id: id('txn', '2'),
  };
  const history: unknown[] = [setup, method];
  const client = createPaddleBilling({
    key: 'pdl_sdbx_apikey_synthetic',
    catalog: {},
    early: { enabled: true, catalog: { 'standard-monthly': trialOffer } },
    fetch: async (input, init) => {
      expect(init?.method).toEqual('GET');
      const url = new URL(String(input));
      if (url.pathname === '/transactions')
        return Response.json({
          data: history,
          meta: { pagination: { has_more: false } },
        });
      if (url.pathname === '/transactions/' + transactionId)
        return Response.json({ data: method });
      if (url.pathname === '/transactions/' + id('txn', '3'))
        return Response.json({ data: history.at(-1) });
      if (url.pathname === '/subscriptions/' + subscriptionId)
        return Response.json({ data: subscription });
      if (url.pathname === '/prices/' + priceId)
        return Response.json({ data: price });
      throw Error('Unexpected provider call');
    },
  });
  const provider = client.early!;
  return {
    subscription,
    q,
    method,
    price,
    provider,
    history,
    setup,
    client,
    trialOffer,
  };
}
it('checks recurring invoice evidence even when the subscription snapshot is still active', async () => {
  const { provider, q, subscription, history } = cardlessFixture();
  const starts_at = subscription.current_billing_period.ends_at;
  subscription.status = 'active';
  subscription.current_billing_period = {
    starts_at,
    ends_at: '2027-02-03T23:59:00.000Z',
  };
  subscription.next_billed_at = subscription.current_billing_period.ends_at;
  const invoice = {
    ...fixture().transfer,
    items: subscription.items,
    id: id('txn', '3'),
    origin: 'subscription_recurring',
    status: 'past_due',
    updated_at: starts_at,
    billing_period: subscription.current_billing_period,
  };
  history.push(invoice);
  expect(await provider.inspect(key, q)).toMatchObject({ state: 'failed' });
  subscription.status = 'trialing';
  subscription.current_billing_period = fixture().sub.current_billing_period;
  subscription.next_billed_at = starts_at;
  expect(await provider.inspect(key, q, Date.parse(starts_at))).toMatchObject({
    state: 'failed',
  });
  subscription.status = 'active';
  subscription.current_billing_period = invoice.billing_period;
  subscription.next_billed_at = invoice.billing_period.ends_at;
  invoice.status = 'completed';
  invoice.customer_id = id('ctm', '5');
  expect(await provider.inspect(key, q)).toMatchObject({ state: 'unverified' });
});

it('recovers only a unique completed cardless setup and excludes the card update', async () => {
  const { provider, history, setup, q } = cardlessFixture();
  await expect(provider.setup(key, q, false)).resolves.toBe(subscriptionId);
  await expect(provider.setup('b'.repeat(64), q, false)).rejects.toThrow();
  history.push(setup);
  await expect(provider.setup(key, q, false)).rejects.toThrow();
});
it('checks exact trial policy, unpaid method, and unchanged schedule before collecting a card', async () => {
  const { provider, price, q, method, subscription, client, trialOffer } =
    cardlessFixture();
  await client.validateOffer(trialOffer);
  await expect(client.validateOffer(offer)).rejects.toThrow();
  expect(await provider.current!(key, q)).toBe(true);
  method.details.totals.total = '1';
  await expect(provider.current!(key, q)).rejects.toThrow();
  method.details.totals.total = '0';
  subscription.items[0].trial_dates.ends_at = '2027-01-01T00:00:00Z';
  expect(await provider.current!(key, q)).toBe(false);
  price.trial_period.requires_payment_method = true;
  await expect(client.validateOffer(trialOffer)).rejects.toThrow();
});
it('requires terminal evidence before releasing a pending trial and never grants from a card update', async () => {
  const { provider, q, subscription, history } = cardlessFixture();
  expect(await provider.inspect(key, q)).toEqual({ state: 'pending' });
  subscription.next_billed_at = subscription.current_billing_period.ends_at;
  expect(await provider.inspect(key, q)).toEqual({ state: 'scheduled' });
  subscription.status = 'active';
  expect(await provider.inspect(key, q)).toEqual({ state: 'unverified' });
  subscription.current_billing_period.starts_at =
    subscription.current_billing_period.ends_at;
  expect(await provider.inspect(key, q)).toEqual({ state: 'collecting' });
  subscription.status = 'past_due';
  expect(await provider.inspect(key, q)).toEqual({ state: 'failed' });
  subscription.status = 'canceled';
  subscription.next_billed_at = null;
  expect(await provider.inspect(key, q)).toEqual({ state: 'canceled' });
  history.push({
    origin: 'subscription_recurring',
    subscription_id: subscriptionId,
    status: 'billed',
  });
  expect(await provider.inspect(key, q)).toEqual({ state: 'unverified' });
});
it('reuses an outstanding zero-value payment update and holds incomplete history', async () => {
  const { provider, q, subscription, history } = cardlessFixture();
  expect(await provider.method(key, q)).toEqual(transactionId);
  subscription.status = 'canceled';
  history.length = 0;
  expect(await provider.inspect(key, q)).toEqual({ state: 'unverified' });
});
it('requires terminal evidence of the original unpaid invoice with no live attempt', async () => {
  const { provider, q, subscription, history, setup } = cardlessFixture();
  subscription.status = 'canceled';
  subscription.canceled_at = '2027-01-06T00:00:00Z';
  const failed = {
    ...setup,
    id: id('txn', '3'),
    origin: 'subscription_recurring',
    status: 'past_due',
    billing_period: {
      starts_at: '2027-01-03T23:59:00Z',
      ends_at: '2027-02-03T23:59:00Z',
    },
    details: {
      totals: {
        currency_code: 'USD',
        total: '200',
        grand_total: '200',
        discount: '0',
        tax: '0',
        subtotal: '200',
      },
    },
    payments: [{ status: 'error', created_at: '2027-01-04T00:00:00Z' }],
  };
  history.push(failed);
  expect(await provider.inspect(key, q)).toEqual({ state: 'canceled' });
  failed.payments.push({
    status: 'authorized',
    created_at: '2027-01-04T06:00:00Z',
  });
  expect(await provider.inspect(key, q)).toEqual({ state: 'unverified' });
});

it('distinguishes a rejected billing address from an uncertain provider failure', async () => {
  for (const status of [400, 503]) {
    const provider = createPaddleBilling({
      key: 'pdl_sdbx_apikey_synthetic',
      catalog: {},
      early: { enabled: true, catalog: {} },
      fetch: async () =>
        Response.json({ error: { code: 'invalid_field' } }, { status }),
    }).early!;
    const failure = provider.address(customerId, 'US', '00000');
    if (status === 400)
      await expect(failure).rejects.toBeInstanceOf(InvalidBillingLocation);
    else
      await expect(failure).rejects.not.toBeInstanceOf(InvalidBillingLocation);
  }
});

it('settles only live Scratchtree transactions with live credentials', async () => {
  const live = fixture({
    live: true,
    checkoutUrl: 'https://scratchtree.barbajoe.tech/payments/',
  });
  expect(await live.settle()).toMatchObject({ kind: 'paid', accountKey: key });
  live.transfer.custom_data.environment = 'sandbox';
  expect(await live.settle()).toBeNull();
  const staging = fixture();
  staging.transfer.custom_data.environment = 'live';
  expect(await staging.settle()).toBeNull();
});

it('uses the approved Scratchtree payment link and rejects the app handoff as a provider URL', async () => {
  const app = 'https://scratchtree.barbajoe.tech/payments/';
  const link = 'https://scratchtree.barbajoe.tech/pay/';
  let returned = link;
  let sent = '';
  const provider = createPaddleBilling({
    environment: 'live',
    key: 'pdl_live_apikey_fixture',
    checkoutUrl: app,
    catalog: { 'standard-monthly': offer },
    fetch: async (url, options) => {
      expect(String(url)).toBe('https://api.paddle.com/transactions');
      const request = JSON.parse(String(options?.body));
      sent = request.checkout.url;
      return Response.json({
        data: {
          ...request,
          id: transactionId,
          origin: 'api',
          status: 'draft',
          items: fixture().transfer.items,
          checkout: { url: returned + '?_ptxn=' + transactionId },
        },
      });
    },
  });
  const held = {
    id: reservation,
    offer,
    customerId,
    createdAt: 0,
    dispatchedAt: 0,
  };
  expect(await provider.create(key, held)).toEqual({
    transactionId,
    url: link + '?_ptxn=' + transactionId,
  });
  expect(sent).toBe(link);
  returned = app;
  await expect(provider.create(key, held)).rejects.toThrow();
});

it('pins cardless setup to Scratchtree instead of falling back to the merchant default', async () => {
  const { q, trialOffer, setup } = cardlessFixture();
  let target = '';
  const provider = createPaddleBilling({
    environment: 'live',
    key: 'pdl_live_apikey_fixture',
    checkoutUrl: 'https://scratchtree.barbajoe.tech/payments/',
    catalog: {},
    early: { enabled: true, catalog: { 'standard-monthly': trialOffer } },
    fetch: async (input, init) => {
      expect(String(input)).toBe('https://api.paddle.com/transactions');
      const body = JSON.parse(String(init?.body));
      target = body.checkout?.url;
      return Response.json({
        data: { ...setup, custom_data: body.custom_data },
      });
    },
  });
  await provider.early!.setup(
    key,
    { ...q, early: { ...q.early, end: Date.now() + 86400000 } },
    true,
  );
  expect(target).toBe('https://scratchtree.barbajoe.tech/pay/');
});
