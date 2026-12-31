import { timingSafeEqual } from 'node:crypto';
import {
  billingEnabled,
  createAccountRuntime,
  type DeployContext,
} from '../runtime';

export const config = { background: true };

export default async function billingReconcile(
  request: Request,
  context: DeployContext,
) {
  if (!billingEnabled(context) || request.method !== 'POST') return;
  const secret = process.env.SCRATCHTREE_BILLING_WORKER_SECRET;
  if (!secret || secret.length < 32) return;
  const expected = Buffer.from(`Bearer ${secret}`);
  const received = Buffer.from(request.headers.get('Authorization') ?? '');
  if (
    received.length !== expected.length ||
    !timingSafeEqual(received, expected)
  )
    return;
  const reconcile = createAccountRuntime().reconcile;
  if (!reconcile)
    throw Error('Scratchtree billing reconciliation is not configured.');
  const result = await reconcile();
  console.info(`Scratchtree billing reconciliation ${result}.`);
}
