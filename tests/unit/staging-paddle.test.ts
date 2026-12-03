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

function fixture(config?: { checkoutUrl?: string }) {
  const metadata = {
    product: 'scratchtree',
    environment: 'sandbox',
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
    billing_period: period,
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
    scheduled_change: null as { action: string } | null,
    updated_at: period.starts_at,
  };
  const client = createPaddleBilling({
    key: 'pdl_sdbx_apikey_fixture',
    checkoutUrl: config ? config.checkoutUrl : checkoutUrl,
    catalog: { 'standard-monthly': offer },
    fetch: async (url) => {
      const parsed = new URL(String(url));
      expect(parsed.origin).toBe('https://sandbox-api.paddle.com');
      if (parsed.pathname === `/transactions/${transactionId}`)
        return Response.json({ data: transfer });
      if (parsed.pathname === `/subscriptions/${subscriptionId}`)
        return Response.json({ data: sub });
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
    inspect: () =>
      client.inspectSubscription(key, {
        subscriptionId,
        customerId,
        reservationId: reservation,
        offer,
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
    checkout: { url: `${checkoutUrl}?_ptxn=${transactionId}` },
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
    url: `${checkoutUrl}?_ptxn=${transactionId}`,
  });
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
    checkout: { transactionId, url: `${checkoutUrl}?_ptxn=${transactionId}` },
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
