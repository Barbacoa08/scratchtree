import { liveCheckout } from '../../src/lib/sync/production';
export type BillingEnvironment = 'sandbox' | 'live';
export { liveCheckout };

export const paddleEnvironment = {
  sandbox: {
    api: 'https://sandbox-api.paddle.com',
    portal: 'https://sandbox-customer-portal.paddle.com',
    keyPrefix: 'pdl_sdbx_apikey_',
    clientToken: /^test_[A-Za-z0-9_]+$/,
  },
  live: {
    api: 'https://api.paddle.com',
    portal: 'https://customer-portal.paddle.com',
    keyPrefix: 'pdl_live_apikey_',
    clientToken: /^live_[A-Za-z0-9]{27}$/,
  },
} as const;

export function paymentPage(
  value: string | undefined,
  environment: BillingEnvironment,
) {
  if (!value) return;
  if (environment === 'live')
    return value === liveCheckout ? new URL(value) : undefined;
  try {
    const url = new URL(value);
    if (
      url.protocol === 'https:' &&
      url.origin !== new URL(liveCheckout).origin &&
      value === url.origin + '/payments/'
    )
      return url;
  } catch {
    // A missing or invalid page disables new sales independently of servicing.
  }
}
