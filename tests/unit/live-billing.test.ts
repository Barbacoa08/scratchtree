import { expect, it, vi } from 'vitest';
import { createPaddleBilling } from '../../server/billing/paddle';
import { accountKey } from '../../server/billing/service';
import { createPaymentHandoff } from '../../server/billing/payment';
const liveUrl = 'https://scratchtree.barbajoe.tech/payments/';
const liveKey = 'pdl_live_apikey_fixture';
const sandboxKey = 'pdl_sdbx_apikey_fixture';
const customer = 'ctm_' + '1'.repeat(26);
const subscription = 'sub_' + '1'.repeat(26);

it('isolates account hashes without changing existing staging account keys', () => {
  const id = ['https://synthetic.dexie.cloud', 'private-fixture'] as const;
  expect(accountKey(...id)).toEqual(accountKey(...id, 'sandbox'));
  expect(accountKey(...id, 'live')).not.toEqual(accountKey(...id));
});

it('rejects cross-environment credentials and unapproved live checkouts before making a request', () => {
  const send = vi.fn();
  for (const [environment, key, checkoutUrl] of [
    ['live', sandboxKey, liveUrl],
    ['sandbox', liveKey, 'https://staging.example.invalid/payments/'],
    ['live', liveKey, 'https://untrusted.example.invalid/payments/'],
    ['sandbox', sandboxKey, liveUrl],
  ] as const)
    expect(() =>
      createPaddleBilling({
        environment,
        key,
        catalog: {},
        checkoutUrl,
        fetch: send,
      }),
    ).toThrow();
  expect(send).not.toHaveBeenCalled();
});

it('permits a live client token only with the exact approved Scratchtree checkout', () => {
  const settings = {
    store: { read: vi.fn(), write: vi.fn() },
    current: vi.fn(),
    checkoutUrl: liveUrl,
    clientToken: 'live_' + 'a'.repeat(27),
    environment: 'live' as const,
  };
  expect(() => createPaymentHandoff(settings)).not.toThrow();
  for (const checkoutUrl of [
    liveUrl + '?bad',
    liveUrl + '#other',
    'https://other.example.invalid/payments/',
    'https://user@scratchtree.barbajoe.tech/payments/',
  ])
    expect(() => createPaymentHandoff({ ...settings, checkoutUrl })).toThrow();
  expect(() =>
    createPaymentHandoff({ ...settings, clientToken: 'test_fixture' }),
  ).toThrow();
  expect(() =>
    createPaymentHandoff({ ...settings, environment: 'sandbox' }),
  ).toThrow();
});

it('queries the live API and refuses a Sandbox portal session', async () => {
  let origin = 'https://customer-portal.paddle.com';
  const send = vi.fn(
    async (url: URL | string | Request, init?: RequestInit) => {
      expect(String(url)).toBe(
        'https://api.paddle.com/customers/' + customer + '/portal-sessions',
      );
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).get('Authorization')).toBe(
        'Bearer ' + liveKey,
      );
      return Response.json({
        data: {
          customer_id: customer,
          urls: { general: { overview: origin + '/portal' } },
        },
      });
    },
  );
  const provider = createPaddleBilling({
    environment: 'live',
    key: liveKey,
    checkoutUrl: liveUrl,
    catalog: {},
    fetch: send,
  });
  expect(await provider.manage(customer, subscription)).toBe(
    origin + '/portal',
  );
  origin = 'https://sandbox-customer-portal.paddle.com';
  await expect(provider.manage(customer, subscription)).rejects.toThrow();
});
