import { utf8Bytes } from '../domain/utf8';
import { scopeIndex } from '../domain/hierarchy';
import type { WorkspaceSnapshot } from '../domain/notes';
import {
  readSyncCheck,
  syncCheckStages,
  syncCheckFailures,
  syncCheckOutcomes,
  type SyncCheck,
} from './sync-check';
export const day = 86400000;
export const labels = {
  failures: 'Failed write attempts',
  syncStarted: 'Sync started',
  syncSlow: 'Slow sync · 5 seconds or longer',
  syncWaiting: 'Waiting for sync confirmation',
  syncReceiving: 'Checking incoming changes',
  syncReceived: 'Incoming changes confirmed',
  syncIncoming: 'Waiting for remote changes',
  syncSignIn: 'Sign in required to resume sync',
  syncTimeout: 'Sync confirmation timed out',
  syncNetwork: 'Sync connection failed',
  syncUnavailable: 'Sync service unavailable',
  syncDenied: 'Sync access denied',
  syncInvalid: 'Invalid sync response',
  syncCapacity: 'Sync storage limit reached',
  syncAdoption: 'Waiting for the workspace to reopen',
  syncQueued: 'Waiting for connection to sync',
  syncRetry: 'Sync retry requested',
  syncRecovered: 'Sync recovered',
  connectionLost: 'Connection lost',
  connectionRestored: 'Connection restored',
  syncConflict: 'Conflicting changes detected',
  syncOngoing: 'Sync still in progress when session ended',
  syncInProgress: 'Sync already in progress',
  syncCheck: 'Sync check finished',
  interrupted: 'Sync interrupted before confirmation',
  attempts: 'Local write attempts',
  capture: 'New note saved',
  edit: 'Edit saved',
  draft: 'Draft checkpoint saved',
  saveFailed: 'Local write failed',
  full: 'Storage limit reached',
  draftFailed: 'Draft checkpoint failed',
  confirmed: 'Sync confirmed',
  syncFailed: 'Sync failed for an unknown reason',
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
  totalBand?: number;
  attempts?: number;
  sync?: SyncCheck;
}
// Interaction vocabulary is deliberately separate from reportable health codes.
export const actions = {
  note: 'Selected a note',
  tree: 'Selected a tree',
  cleared: 'Cleared selection',
  multiple: 'Changed note selection',
  enter: 'Entered a tree',
  promote: 'Entered selected note, turning it into a tree',
  leave: 'Left a tree',
  demote: 'Left empty tree, turning it back into a note',
  promoted: 'A note became a tree',
  trash: 'Opened Trash',
  root: 'Opened Root',
  color: 'Note color changed',
  resetColor: 'Note color removed',
  composer: 'Focus moved to composer',
  notes: 'Focus moved to notes',
  editor: 'Focus moved to note editor',
  search: 'Focus moved to search',
  sidebar: 'Focus moved to sidebar',
  details: 'Focus moved to Details',
  groups: 'Focus moved to Favorites and groups',
  palette: 'Focus moved to color picker',
  toolbar: 'Focus moved to toolbar',
  help: 'Focus moved to Help',
  dialog: 'Focus moved to dialog',
  completed: 'Marked done',
  reopened: 'Marked incomplete',
} as const;
export type Action = keyof typeof actions;
export type InputMethod = 'keyboard' | 'pointer';
export type SessionEvent =
  Incident | { at: number; action: Action; input?: InputMethod };
export const sessionLimit = 500;
export const sessionLength = 15 * 60_000;
export interface Troubleshooting {
  start: number;
  end?: number;
  total: number;
  events: SessionEvent[];
}
export function problemKind(event: SessionEvent) {
  if ('action' in event) return;
  if (['capture', 'edit', 'draft'].includes(event.code))
    return (event.duration ?? 0) >= 3 ||
      (event.queue ?? 0) >= 3 ||
      (event.totalBand ?? 0) >= 3
      ? 'slow'
      : undefined;
  if (
    [
      'connectionLost',
      'syncSlow',
      'syncWaiting',
      'syncIncoming',
      'syncSignIn',
      'syncConflict',
      'syncAdoption',
    ].includes(event.code)
  )
    return 'warning';
  if (
    ![
      'syncStarted',
      'syncReceiving',
      'syncReceived',
      'confirmed',
      'recovered',
      'attempts',
      'failures',
      'syncRecovered',
      'syncRetry',
      'syncQueued',
      'connectionRestored',
      'syncOngoing',
      'syncInProgress',
      'syncCheck',
    ].includes(event.code)
  )
    return 'error';
}
export function eventCount(n: number) {
  return n + ' event' + (n === 1 ? '' : 's');
}
export function sessionLabel(s: Troubleshooting) {
  return (
    new Date(s.start).toLocaleString(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }) +
    ' · ' +
    eventCount(s.total)
  );
}
export interface Totals {
  notes: number;
  trash: number;
  characters: number;
  bytes: number | null;
  savedBytes?: number;
  trashBytes?: number;
  diskBytes?: number;
}
export type Reading = Totals & { date: number };
export const channels = ['health', 'storage', 'location'] as const;
export type Channel = (typeof channels)[number];
export type Counts = Record<string, number>;
export type Attachment = {
  filename:
    'incident.json' | 'troubleshooting.json' | `troubleshooting-${number}.json`;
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
// Keep the existing App health grant limited to its original metrics.
// Local timeline vocabulary can grow without expanding the sharing contract.
const healthCodes = new Set<Code>([
  'attempts',
  'failures',
  'capture',
  'edit',
  'draft',
  'saveFailed',
  'full',
  'draftFailed',
  'recovered',
  'open',
  'render',
  'recovery',
  'integrity',
  'cleanup',
  'backup',
  'quit',
  'syncStarted',
  'interrupted',
  'confirmed',
  'syncFailed',
]);
export function healthMetric(code: Code) {
  if (healthCodes.has(code)) return code;
  switch (code) {
    case 'syncTimeout':
    case 'syncNetwork':
    case 'syncUnavailable':
    case 'syncDenied':
    case 'syncInvalid':
    case 'syncCapacity':
      return 'syncFailed';
    case 'syncRecovered':
      return 'confirmed';
    default:
      return undefined;
  }
}
export const allowed = new Set<string>([
  ...healthCodes,
  ...timings.flatMap((key) => bands.map((_, i) => key + '_' + i)),
]);
export function measure(
  snapshot: WorkspaceSnapshot,
  bytes: number | null,
): Totals {
  const scopes = scopeIndex(snapshot.items);
  let notes = 0,
    characters = 0,
    savedBytes = 0,
    trashBytes = 0;
  for (const item of snapshot.items) {
    const size = utf8Bytes(item.markdown);
    if (scopes.get(item.id) === 'live') {
      savedBytes += size;
      notes++;
      // UTF-16 length already counts code points unless the text contains
      // a surrogate pair. Avoid a per-character JS loop on ordinary notes.
      characters += item.markdown.length;
      if (
        size !== item.markdown.length &&
        /[\uD800-\uDBFF]/.test(item.markdown)
      ) {
        for (let i = 0; i < item.markdown.length; i++) {
          if (item.markdown.codePointAt(i)! > 0xffff) {
            characters--;
            i++;
          }
        }
      }
    } else trashBytes += size;
  }
  return {
    notes,
    characters,
    trash: snapshot.items.length - notes,
    bytes,
    savedBytes,
    trashBytes,
  };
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
export function describe(event: SessionEvent) {
  if ('action' in event)
    return (
      (event.input === 'keyboard'
        ? 'Keyboard · '
        : event.input === 'pointer'
          ? 'Pointer · '
          : '') + actions[event.action]
    );
  const sync = event.code === 'syncCheck' && readSyncCheck(event.sync);
  if (sync) {
    const { failure, outcome } = sync;
    return (
      syncCheckOutcomes[outcome] +
      (failure
        ? ' · ' +
          syncCheckStages[failure.stage] +
          ' · ' +
          syncCheckFailures[failure.category]
        : '')
    );
  }
  return (
    labels[event.code] +
    (event.attempts ? ' · ' + event.attempts + ' attempts' : '') +
    (event.duration === undefined ? '' : ' · ' + bands[event.duration]) +
    (event.queue === undefined ? '' : ' · Queued ' + bands[event.queue]) +
    (event.totalBand === undefined ? '' : ' · Total ' + bands[event.totalBand])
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
  events: SessionEvent[],
): Attachment {
  return {
    filename,
    text: JSON.stringify(
      events.map((e) => ({
        time: new Date(e.at).toISOString(),
        result: describe(e),
        ...('code' in e &&
          e.code === 'syncCheck' && { sync: readSyncCheck(e.sync) }),
      })),
      null,
      2,
    ),
  };
}
