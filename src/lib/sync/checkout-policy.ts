// Paddle locks subscription changes during the final 30 minutes. Leave another
// 30 minutes between closing the form and that lock for a buyer to cancel.
export const cancellationLead = 30 * 60_000;
// This interval is anchored to the scheduled first charge, never to a retry.
export const firstPaymentAllowance = 2 * 60 * 60_000;
export const methodLead = 2 * cancellationLead;
export const setupLead = methodLead + 2 * 60_000;
export const cancelBefore = (end: number) =>
  new Date(end - cancellationLead).toISOString();
