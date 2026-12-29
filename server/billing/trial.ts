/** Store the exact deadline once, independently of calendar and billing periods. */
export function newTrial(startedAt: number) {
  return {
    term: '14-days' as const,
    startedAt,
    endsAt: startedAt + 14 * 86_400_000,
  };
}
