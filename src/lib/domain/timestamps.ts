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

const createdOptions = {
  month: 'long',
  day: 'numeric',
  year: 'numeric',
  era: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  timeZoneName: 'longGeneric',
} satisfies Intl.DateTimeFormatOptions;
const ordinalRules = new Intl.PluralRules('en-US', { type: 'ordinal' });

function createdZone(viewerZone: string, displayName: string) {
  if (viewerZone === 'America/Chicago') return 'US Central';
  if (['UTC', 'Etc/UTC', 'Etc/GMT', 'GMT'].includes(viewerZone)) return 'UTC';
  if (/^(?:GMT|UTC)[+-]/.test(displayName) && !viewerZone.startsWith('Etc/'))
    return viewerZone.split('/').at(-1)?.replaceAll('_', ' ') ?? displayName;
  return displayName;
}

function createdLines(date: Date) {
  const createdFormat = new Intl.DateTimeFormat('en-US', createdOptions);
  const viewerZone = createdFormat.resolvedOptions().timeZone;
  const parts = Object.fromEntries(
    createdFormat.formatToParts(date).map(({ type, value }) => [type, value]),
  );
  const ordinal = ordinalRules.select(Number(parts.day));
  const suffix = {
    zero: 'th',
    one: 'st',
    two: 'nd',
    few: 'rd',
    many: 'th',
    other: 'th',
  }[ordinal];
  const year = parts.era === 'BC' ? parts.year + ' BC' : parts.year;
  // A named region uses the same label during standard and daylight time.
  const zone = createdZone(viewerZone, parts.timeZoneName);
  return {
    date: `${parts.month} ${parts.day}${suffix} ${year}`,
    time: `${parts.hour}:${parts.minute}:${parts.second} ${zone}`,
  };
}

/** Present accepted v1 timestamps without changing or narrowing stored values. */
export function timestampPresentation(
  timestamp: number,
  style: 'compact' | 'numeric' | 'full' | 'created' = 'compact',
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
  if (style === 'created') {
    const lines = createdLines(date);
    return { label: lines.date + ' ' + lines.time, datetime, lines };
  }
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
