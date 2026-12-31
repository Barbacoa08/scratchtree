import { billingEnabled, type DeployContext } from '../runtime';

export const config = { schedule: '@hourly' };

export default async function billingHourly(
  _request: Request,
  context: DeployContext,
) {
  const secret = process.env.SCRATCHTREE_BILLING_WORKER_SECRET;
  const site = context.site?.url ?? process.env.URL;
  if (!billingEnabled(context) || !secret || secret.length < 32 || !site)
    return new Response(null, { status: 204 });
  const url = new URL('/.netlify/functions/billing-reconcile', site);
  if (
    url.protocol !== 'https:' ||
    (process.env.SCRATCHTREE_BILLING_ENVIRONMENT !== 'live' &&
      process.env.SCRATCHTREE_PADDLE_CHECKOUT_URL &&
      url.origin !==
        new URL(process.env.SCRATCHTREE_PADDLE_CHECKOUT_URL).origin)
  )
    throw Error('Invalid billing worker origin.');
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}` },
    redirect: 'error',
    signal: AbortSignal.timeout(7000),
  });
  if (response.status !== 202)
    throw Error('The billing worker was not dispatched.');
  return new Response(null, { status: 204 });
}
