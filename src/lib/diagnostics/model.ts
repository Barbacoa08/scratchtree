import { scopeIndex } from '../domain/hierarchy';
import type { WorkspaceSnapshot } from '../domain/notes';
export const day = 86400000;
export const labels = {
  failures: 'Failed write attempts',
  syncStarted: 'Online sync batches started',
  interrupted: 'Sync interrupted before confirmation',
  attempts: 'Local write attempts',
  capture: 'New note saved',
  edit: 'Edit saved',
  draft: 'Draft checkpoint saved',
  saveFailed: 'Local write failed',
  full: 'Storage limit reached',
  draftFailed: 'Draft checkpoint failed',
  confirmed: 'Sync confirmed',
  syncFailed: 'Sync needs attention',
  recovered: 'Local writes recovered',
  open: 'Library could not open',
  render: 'View failed',
  recovery: 'Recovery failed',
  integrity: 'Library validation failed',
  cleanup: 'Local Trash cleanup failed',
  backup: 'Backup failed',
  quit: 'Window could not open',
} as const;
export type Code = keyof typeof labels;
export const bands = [
  'under 100 ms',
  '100–499 ms',
  '500–999 ms',
  '1–4.9 s',
  '5 s or longer',
];
export const band = (ms: number) =>
  [100, 500, 1000, 5000, Infinity].findIndex((n) => ms < n);
export interface Incident {
  at: number;
  code: Code;
  duration?: number;
  queue?: number;
}
export interface Troubleshooting {
  start: number;
  events: Incident[];
}
export interface Totals {
  notes: number;
  trash: number;
  characters: number;
  bytes: number | null;
}
export type Reading = Totals & { date: number };
export const channels = ['health', 'storage', 'location'] as const;
export type Channel = (typeof channels)[number];
export type Counts = Record<string, number>;
export type Attachment = {
  filename: 'incident.json' | 'troubleshooting.json';
  text: string;
};
export type Report =
  | { kind: 'health'; counts: Counts }
  | { kind: 'location' }
  | { kind: 'urgent'; code: Code }
  | { kind: 'storage'; counts: Counts }
  | {
      kind: 'support';
      message: string;
      email?: string;
      attachments: Attachment[];
    };
export type Sink = (report: Report, signal: AbortSignal) => Promise<boolean>;
export const codes = Object.keys(labels) as Code[];
export const timings = [
  'capture',
  'edit',
  'draft',
  'confirmed',
  'queue',
  'total',
] as const;
export const allowed = new Set<string>([
  ...codes,
  ...timings.flatMap((key) => bands.map((_, i) => key + '_' + i)),
]);
export function measure(
  snapshot: WorkspaceSnapshot,
  bytes: number | null,
): Totals {
  const scopes = scopeIndex(snapshot.items);
  let notes = 0,
    characters = 0;
  for (const item of snapshot.items)
    if (scopes.get(item.id) === 'live') {
      notes++;
      for (let i = 0; i < item.markdown.length; i++) {
        characters++;
        if (item.markdown.codePointAt(i)! > 0xffff) i++;
      }
    }
  return { notes, characters, trash: snapshot.items.length - notes, bytes };
}
export const ranges = {
  notes: [10, 100, 500, 1000, 5000, 10000],
  characters: [1000, 10000, 100000, 1000000, 5000000],
  bytes: [65536, 262144, 1048576, 5242880, 8388608],
};
export function storageSummary(current: Totals, previous?: Totals): Counts {
  const summary: Counts = {};
  for (const key of ['notes', 'characters', 'bytes'] as const) {
    const n = current[key];
    if (n === null) continue;
    const i = ranges[key].filter((limit) => n >= limit).length;
    summary[key + '_band_' + i] = 1;
    const old = previous?.[key];
    if (old != null) {
      const direction =
        Math.abs(n - old) <= old * 0.05
          ? 'steady'
          : n > old
            ? 'grew'
            : 'shrank';
      summary[key + '_' + direction] = 1;
    }
  }
  return summary;
}
export function describe(event: Incident) {
  return (
    labels[event.code] +
    (event.duration === undefined ? '' : ' · ' + bands[event.duration]) +
    (event.queue === undefined ? '' : ' · Queued ' + bands[event.queue])
  );
}
export function summaryLabel(key: string) {
  const [name, unit, index] = key.split('_');
  if (Object.hasOwn(ranges, name)) {
    const label =
      name === 'bytes'
        ? 'Backup bytes'
        : name === 'notes'
          ? 'Notes'
          : 'Characters';
    if (unit !== 'band') return label + ' · ' + unit + ' over 30 days';
    const limits = ranges[name as keyof typeof ranges],
      low = limits[+index - 1] ?? 0,
      high = limits[+index];
    return (
      label +
      ' · ' +
      low.toLocaleString() +
      (high ? '–' + (high - 1).toLocaleString() : '+')
    );
  }
  return (
    (name === 'queue'
      ? 'Time queued'
      : name === 'total'
        ? 'Submit to saved'
        : labels[name as Code]) + (unit ? ' · ' + bands[+unit] : '')
  );
}
export function attachment(
  filename: Attachment['filename'],
  events: Incident[],
): Attachment {
  return {
    filename,
    text: JSON.stringify(
      events.map((e) => ({
        time: new Date(e.at).toISOString(),
        result: describe(e),
      })),
      null,
      2,
    ),
  };
}
