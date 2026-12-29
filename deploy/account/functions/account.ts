import { createAccountRuntime, enabled, type DeployContext } from '../runtime';

export const config = { path: ['/api/account/:action', '/payments/session'] };

const inactive = () =>
  Response.json(
    { error: 'Account service unavailable.' },
    { status: 503, headers: { 'Cache-Control': 'no-store' } },
  );

export default async function account(
  request: Request,
  context: DeployContext,
) {
  if (!enabled(context)) return inactive();
  try {
    const runtime = createAccountRuntime();
    if (new URL(request.url).pathname === '/api/account/seat-plan')
      return runtime.seatPlan ? await runtime.seatPlan(request) : inactive();
    try {
      if (new URL(request.url).pathname === '/payments/session')
        return runtime.payment
          ? await runtime.payment.handle(request)
          : inactive();
      return await runtime.handle(request);
    } finally {
      runtime.finishSeats(context);
    }
  } catch {
    return inactive();
  }
}
