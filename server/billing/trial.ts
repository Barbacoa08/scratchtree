/** Add one calendar month in UTC without overflowing into the month after it. */
export function calendarTrialEnd(startedAt: number) {
  const end = new Date(startedAt);
  const day = end.getUTCDate();
  end.setUTCMonth(end.getUTCMonth() + 2, 0);
  return end.setUTCDate(Math.min(day, end.getUTCDate()));
}
