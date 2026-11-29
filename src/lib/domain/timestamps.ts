const dateOptions = { month: 'short', day: 'numeric' } as const;
const timeOptions = { hour: 'numeric', minute: '2-digit' } as const;
const compactFormat = new Intl.DateTimeFormat(undefined, {
  ...dateOptions,
  ...timeOptions,
});
const dateFormat = new Intl.DateTimeFormat(undefined, dateOptions);
const timeFormat = new Intl.DateTimeFormat(undefined, timeOptions);

const numericDate = new Intl.DateTimeFormat(undefined, {
  month: 'numeric',
  day: 'numeric',
});
const numericTime = new Intl.DateTimeFormat(undefined, {
  ...timeOptions,
  hourCycle: 'h23',
});

/** Present accepted v1 timestamps without changing or narrowing stored values. */
export function timestampPresentation(
  timestamp: number,
  style: 'compact' | 'numeric' | 'full' = 'compact',
): {
  label: string;
  datetime?: string;
  lines?: { date: string; time: string };
} {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime()))
    return { label: 'Date unavailable', datetime: undefined };
  const datetime = date.toISOString();
  if (style === 'full') return { label: date.toLocaleString(), datetime };
  if (style === 'numeric') {
    const lines = {
      date: numericDate.format(date),
      time: numericTime.format(date),
    };
    return { label: lines.date + ' ' + lines.time, lines, datetime };
  }
  return {
    label: compactFormat.format(date),
    datetime,
    lines: { date: dateFormat.format(date), time: timeFormat.format(date) },
  };
}
