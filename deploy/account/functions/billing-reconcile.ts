import { timingSafeEqual } from 'node:crypto';
import { createStagingRuntime, enabled, type DeployContext } from '../runtime';

export const config = { background: true };

export default async function billingReconcile(
  request: Request,
  context: DeployContext,
) {
  if (!enabled(context) || request.method !== 'POST') return;
  const secret = process.env.SCRATCHTREE_BILLING_WORKER_SECRET;
  if (!secret || secret.length < 32) return;
  const expected = Buffer.from(`Bearer ${secret}`);
  const received = Buffer.from(request.headers.get('Authorization') ?? '');
  if (
    received.length !== expected.length ||
    !timingSafeEqual(received, expected)
  )
    return;
  const reconcile = createStagingRuntime().reconcile;
  if (!reconcile)
    throw Error('Staging billing reconciliation is not configured.');
  const result = await reconcile();
  console.info(`Staging billing reconciliation ${result}.`);
}
