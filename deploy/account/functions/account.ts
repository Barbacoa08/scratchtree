import { createStagingRuntime, enabled, type DeployContext } from '../runtime';

export const config = { path: ['/api/account/:action', '/payments/session'] };

const inactive = () =>
  Response.json(
    { error: 'Staging account service unavailable.' },
    { status: 503, headers: { 'Cache-Control': 'no-store' } },
  );

export default async function account(
  request: Request,
  context: DeployContext,
) {
  if (!enabled(context)) return inactive();
  try {
    const runtime = createStagingRuntime();
    if (new URL(request.url).pathname === '/payments/session')
      return runtime.payment ? runtime.payment.handle(request) : inactive();
    return runtime.handle(request);
  } catch {
    return inactive();
  }
}
