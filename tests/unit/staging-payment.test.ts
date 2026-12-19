import { expect, it } from 'vitest';
import { createPaymentHandoff } from '../../server/billing/payment';

const origin = 'https://accounts.example.com';
const transactionId = `txn_${'1'.repeat(26)}`;
const email = 'writer@example.com';
const offer = {
  productId: `pro_${'1'.repeat(26)}`,
  priceId: `pri_${'1'.repeat(26)}`,
  amount: 300,
  interval: 'month' as const,
};
function fixture() {
  let instant = 1000;
  let eligible = true;
  const data = new Map<string, { value: unknown; etag: string }>();
  let etag = 0;
  const payment = createPaymentHandoff({
    checkoutUrl: `${origin}/payments/`,
    clientToken: 'test_fixture',
    now: () => instant,
    current: async () => eligible && 11000,
    store: {
      async read(key) {
        return data.get(key) ?? null;
      },
      async write(key, value, expected) {
        if ((data.get(key)?.etag ?? null) !== expected) return false;
        data.set(key, { value, etag: String(++etag) });
        return true;
      },
    },
  });
  function open(handoff: string, cookie = '', source = origin) {
    return payment.handle(
      new Request(`${origin}/payments/session`, {
        method: 'POST',
        headers: {
          Origin: source,
          'Content-Type': 'application/json',
          ...(cookie ? { Cookie: cookie } : {}),
        },
        body: JSON.stringify({ handoff }),
      }),
    );
  }
  return {
    payment,
    expire: () => {
      eligible = false;
    },
    open,
    move: (ms: number) => {
      instant += ms;
    },
  };
}

it('exchanges a fragment-bound handoff once into a secure session for its exact account and offer', async () => {
  const f = fixture();
  const url = new URL(
    await f.payment.issue('a'.repeat(64), email, transactionId, offer),
  );
  expect(url.pathname).toBe('/payments/');
  expect(url.search).toBe('');
  expect(url.hash).not.toContain(transactionId);
  const handoff = url.hash.slice(1);
  const attempts = await Promise.all([f.open(handoff), f.open(handoff)]);
  expect(attempts.map((r) => r.status).sort()).toEqual([200, 409]);
  const successful = attempts.find((r) => r.ok)!;
  expect(await successful.json()).toMatchObject({
    email,
    transactionId,
    amount: 300,
    interval: 'month',
  });
  expect(successful.headers.get('set-cookie')).toMatch(
    /; Secure; HttpOnly; SameSite=Strict/,
  );
  const cookie = successful.headers.get('set-cookie')!.split(';')[0];
  const other = new URL(
    await f.payment.issue(
      'b'.repeat(64),
      'other@example.com',
      transactionId,
      offer,
    ),
  );
  expect((await f.open(other.hash.slice(1), cookie)).status).toBe(409);
});

it('rejects a cross-origin exchange and expires unused checkout links', async () => {
  const f = fixture();
  const url = new URL(
    await f.payment.issue('a'.repeat(64), email, transactionId, offer),
  );
  expect(
    (await f.open(url.hash.slice(1), '', 'https://unknown.example.com')).status,
  ).toBe(403);
  f.move(300_000);
  expect((await f.open(url.hash.slice(1))).status).toBe(409);
});

it('rechecks coverage on exchange and when the payment page confirms the session', async () => {
  const f = fixture();
  const issue = async () =>
    new URL(
      await f.payment.issue('a'.repeat(64), email, transactionId, offer),
    ).hash.slice(1);
  const pending = await issue();
  const response = await f.open(await issue());
  const cookie = response.headers.get('set-cookie')!.split(';')[0];
  const get = () =>
    f.payment.handle(
      new Request(origin + '/payments/session', { headers: { cookie } }),
    );
  expect(await (await get()).json()).toMatchObject({ remainingMs: 10000 });
  f.expire();
  expect((await f.open(pending)).status).toBe(409);
  expect((await get()).ok).toBe(false);
});

it('binds the free setup and cancellation deadline to the original payment date', async () => {
  const f = fixture();
  const end = Date.parse('2027-02-01T16:00:00Z');
  const deferred = { ...offer, cardless: true as const };
  await expect(
    f.payment.issue('a'.repeat(64), email, transactionId, deferred),
  ).rejects.toThrow();
  const url = new URL(
    await f.payment.issue('a'.repeat(64), email, transactionId, deferred, end),
  );
  const result = await f.open(url.hash.slice(1));
  expect(await result.json()).toMatchObject({
    firstChargeAt: '2027-02-01T16:00:00.000Z',
    cancelBefore: '2027-02-01T15:30:00.000Z',
    mode: 'deferred',
    dueTodayCents: 0,
    amount: 300,
  });
});
