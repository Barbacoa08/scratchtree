import { afterEach, expect, test, vi } from 'vitest';
import type { SyncState } from '../../src/lib/sync/service-types';
import { Diagnostics } from '../../src/lib/diagnostics/service';
import {
  attachment,
  describe,
  problemKind,
} from '../../src/lib/diagnostics/model';

function fixture() {
  vi.useFakeTimers();
  const values = new Map<string, string>();
  const store = {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => {
      values.set(k, v);
    },
    removeItem: (k: string) => {
      values.delete(k);
    },
  };
  const create = () => new Diagnostics(store, async () => true);
  const d = create();
  d.enable('health', true);
  d.start();
  const state = (state: SyncState['state'], extra: Partial<SyncState> = {}) =>
    d.sync.observe({
      state,
      lastConfirmed: 1,
      detail: null,
      recoveries: 0,
      ...extra,
    });
  const start = () => state('syncing', { pending: true });
  const fail = (issue: SyncState['issue'] = 'syncUnavailable') =>
    state('needs-sync', { issue, detail: 'private raw response' });
  const confirm = (lastConfirmed = 2) => state('up-to-date', { lastConfirmed });
  const events = () => d.sessions.at(-1)!.events;
  const codes = () => events().map((e) => ('code' in e ? e.code : e.action));
  state('up-to-date');
  return { d, create, state, start, fail, confirm, events, codes };
}
afterEach(() => {
  vi.useRealTimers();
});
test.each([0, 999, 1000, 4999, 5000, 9999])(
  'shared changes confirm after %d ms without errors',
  (ms) => {
    const { d, start, confirm, events, codes } = fixture();
    start();
    vi.advanceTimersByTime(ms);
    start();
    confirm();
    confirm();
    expect(codes()).toEqual(
      ms < 5000
        ? ['syncStarted', 'confirmed']
        : ['syncStarted', 'syncSlow', 'confirmed'],
    );
    expect(d.incidents.map((e) => e.code)).toEqual(
      ms < 5000 ? [] : ['syncSlow'],
    );
    expect(events().filter((e) => problemKind(e) === 'error')).toHaveLength(0);
    expect(describe(events()[0])).toBe('Sync started');
  },
);
test('a long receipt wait does not restart when more work arrives', () => {
  const { start, fail, confirm, codes } = fixture();
  start();
  vi.advanceTimersByTime(4000);
  start();
  vi.advanceTimersByTime(6000);
  fail('syncWaiting');
  start();
  fail('syncWaiting');
  confirm(1);
  expect(codes()).toEqual(['syncStarted', 'syncSlow']);
  confirm();
  expect(codes().at(-1)).toBe('confirmed');
});
test('a timeout and a later recovery leave exactly one error without a made-up duration', () => {
  const { d, start, fail, confirm, codes, events } = fixture();
  start();
  vi.advanceTimersByTime(10000);
  fail('syncTimeout');
  start();
  confirm();
  confirm();
  expect(codes()).toEqual([
    'syncStarted',
    'syncSlow',
    'syncTimeout',
    'syncRecovered',
  ]);
  expect(events().filter((e) => problemKind(e) === 'error')).toHaveLength(1);
  expect(d.counts.confirmed).toBe(1);
  expect(d.counts.confirmed_4).toBeUndefined();
});
test('coalesce automatic failures, split deliberate retries, changed cause, and recurrence', () => {
  const { d, create, start, fail, confirm, events, codes, state } = fixture();
  start();
  fail();
  fail();
  start();
  fail();
  start();
  fail();
  expect(describe(events().at(-1)!)).toContain('3 attempts');
  d.sync.retry();
  state('needs-sync', { issue: 'syncUnavailable', attempt: { manual: true } });
  start();
  fail('syncDenied');
  confirm();
  start();
  fail('syncDenied');
  expect(codes()).toEqual([
    'syncStarted',
    'syncUnavailable',
    'syncRetry',
    'syncUnavailable',
    'syncDenied',
    'syncRecovered',
    'syncStarted',
    'syncDenied',
  ]);
  expect(d.incidents).toHaveLength(4);
  d.stop();
  const restored = create().sessions.at(-1)!.events;
  expect(describe(restored[1])).toContain('3 attempts');
  expect(attachment('troubleshooting.json', restored).text).not.toContain(
    'private raw',
  );
});
test('foreground disconnect is a single warning, restored only with fresh proof', () => {
  const { state, confirm, codes, events } = fixture();
  state('offline');
  state('offline');
  state('syncing');
  state('offline');
  expect(codes()).toEqual(['connectionLost']);
  expect(problemKind(events()[0])).toBe('warning');
  confirm();
  expect(codes()).toEqual(['connectionLost', 'connectionRestored']);
});
test('offline edits queue quietly and resume without timing the outage', () => {
  const { state, d, start, confirm, codes } = fixture();
  state('offline');
  d.sync.write();
  d.sync.write();
  vi.advanceTimersByTime(60000);
  expect(codes()).toEqual(['connectionLost', 'syncQueued']);
  start();
  confirm();
  expect(codes()).toEqual([
    'connectionLost',
    'syncQueued',
    'syncStarted',
    'connectionRestored',
    'confirmed',
  ]);
});
test('background, hidden window, local-only writes and cancelled sessions cannot leak a stale warning', () => {
  const { d, start, state, codes, confirm } = fixture();
  start();
  state('offline', { quiet: true });
  vi.advanceTimersByTime(60000);
  confirm();
  state('local-only');
  d.sync.write();
  state('local-only');
  vi.advanceTimersByTime(60000);
  expect(d.incidents).toHaveLength(0);
  expect(codes()).not.toContain('connectionLost');
});
test('a new opt-in never takes ownership of an older batch', () => {
  const { d, start, confirm } = fixture();
  start();
  d.enable('health', false);
  d.enable('health', true);
  vi.advanceTimersByTime(6000);
  confirm();
  expect(d.counts).toEqual({});
});
test('sessions mark partial sync and never edit stopped or cleared history', () => {
  const { d, start, fail, confirm, codes } = fixture();
  start();
  d.stop();
  const first = JSON.stringify(d.sessions[0]);
  expect(codes().at(-1)).toBe('syncOngoing');
  d.start();
  expect(codes()).toEqual(['syncInProgress']);
  fail();
  d.stop();
  const second = JSON.stringify(d.sessions[1]);
  start();
  fail();
  confirm();
  expect(JSON.stringify(d.sessions[0])).toBe(first);
  expect(JSON.stringify(d.sessions[1])).toBe(second);
  d.clear();
  vi.advanceTimersByTime(15000);
  expect(d.sessions).toHaveLength(0);
});
test('integrity and conflict each have one reason and no duplicate generic error', () => {
  const { d, state, codes, events } = fixture();
  state('syncing', { conflict: true });
  state('needs-sync', {
    overflow: { items: 1, correctable: false, invalid: true },
    issue: 'integrity',
  });
  expect(codes()).toEqual(['syncConflict', 'integrity']);
  expect(problemKind(events()[0])).toBe('warning');
  expect(d.urgent).toContain('integrity');
});

test('group automatic retries independently inside a second session', () => {
  const { d, start, fail, events } = fixture();
  start();
  fail();
  d.stop();
  const stopped = JSON.stringify(d.sessions[0]);
  d.start();
  start();
  fail();
  start();
  fail();
  expect(
    events().filter((e) => 'code' in e && e.code === 'syncUnavailable'),
  ).toHaveLength(1);
  expect(describe(events().at(-1)!)).toContain('2 attempts');
  expect(describe(d.incidents[0])).toContain('3 attempts');
  expect(JSON.stringify(d.sessions[0])).toBe(stopped);
});
test('only the first failure of a timed batch counts as an interruption', () => {
  const { d, start, fail, confirm } = fixture();
  start();
  fail();
  start();
  fail();
  confirm();
  expect(d.counts.interrupted).toBe(1);
  expect(d.counts.syncFailed).toBe(2);
  expect(d.counts.confirmed).toBe(1);
});
test('suspension cancels slow alarms and duration without manufacturing an outage', () => {
  const { d, start, confirm, events, codes } = fixture();
  start();
  d.sync.background();
  vi.advanceTimersByTime(60000);
  confirm();
  expect(codes()).toEqual(['syncStarted', 'confirmed']);
  expect(events()[1]).not.toHaveProperty('duration', expect.any(Number));
  expect(d.incidents).toEqual([]);
});
test('consent changes during a failure cannot backfill retries or recovery', () => {
  const { d, start, fail, confirm } = fixture();
  fail();
  d.enable('health', false);
  d.enable('health', true);
  start();
  fail();
  confirm();
  expect(d.counts).toEqual({});
});
test('clearing history and signing out leave no stale recovery in a new workspace', () => {
  const { d, start, fail, confirm, state } = fixture();
  start();
  fail();
  d.clear();
  state('local-only');
  d.start();
  confirm();
  vi.advanceTimersByTime(6000);
  expect(d.sessions[0].events).toEqual([]);
  expect(d.incidents).toEqual([]);
});

test('distinct automatic checks count once each, with queued manual Retry kept separate', () => {
  const { d, state, events, codes } = fixture();
  const fail = (attempt: { manual: boolean }) =>
    state('needs-sync', { issue: 'syncSignIn', attempt });
  const first = { manual: false };
  fail(first);
  fail(first);
  d.sync.retry();
  fail({ manual: false });
  const manual = { manual: true };
  fail(manual);
  fail(manual);
  fail({ manual: false });
  expect(codes()).toEqual(['syncSignIn', 'syncRetry', 'syncSignIn']);
  expect(describe(events()[0])).toContain('3 attempts');
  expect(describe(events()[2])).not.toContain('attempts');
});
test('a replaced library retires timers, errors and deferred Retry outcomes', () => {
  const { d, state, fail, start, codes } = fixture();
  const scope = {};
  state('up-to-date', { scope });
  start();
  fail();
  const rejected = d.sync.retry();
  state('syncing', { scope: {} });
  rejected();
  state('up-to-date', { lastConfirmed: 2 });
  vi.advanceTimersByTime(9000);
  expect(codes()).toEqual(['syncStarted', 'syncUnavailable', 'syncRetry']);
});
test('successful verification in the same clock tick still resolves a disconnect once', () => {
  const { state, codes } = fixture();
  const attempt = { manual: false };
  state('offline');
  state('up-to-date', { attempt });
  state('up-to-date', { attempt });
  expect(codes()).toEqual(['connectionLost', 'connectionRestored']);
});
test('foreground waiting restarts after a blur and never includes the background duration', () => {
  const { d, start, codes, confirm, events } = fixture();
  start();
  vi.advanceTimersByTime(3000);
  d.sync.background();
  vi.advanceTimersByTime(30000);
  d.sync.foreground();
  vi.advanceTimersByTime(4999);
  expect(codes()).toEqual(['syncStarted']);
  vi.advanceTimersByTime(1);
  confirm();
  expect(codes()).toEqual(['syncStarted', 'syncSlow', 'confirmed']);
  expect(events()[2]).not.toHaveProperty('duration', expect.any(Number));
});

test('opening sign-in from Retry does not turn the next automatic check into a manual failure', () => {
  const { d, state, events, codes } = fixture();
  const check = () =>
    state('needs-sync', { issue: 'syncSignIn', attempt: { manual: false } });
  check();
  d.sync.retry();
  check();
  expect(codes()).toEqual(['syncSignIn', 'syncRetry']);
  expect(describe(events()[0])).toContain('2 attempts');
});

test('a rejected manual pull records its own failure before any confirmation turn', () => {
  const { d, start, fail, confirm, codes } = fixture();
  start();
  fail();
  const rejected = d.sync.retry();
  rejected();
  confirm();
  expect(codes()).toEqual([
    'syncStarted',
    'syncUnavailable',
    'syncRetry',
    'syncFailed',
    'syncRecovered',
  ]);
});

test('offline interruption survives restart without transmitting the local connectivity timeline', () => {
  const { create, start, state } = fixture();
  start();
  state('offline', { pending: true });
  expect(create().counts).toEqual({ syncStarted: 1, interrupted: 1 });
});
test('a proven network failure followed by the offline signal produces one problem for that outage', () => {
  const { start, state, fail, confirm, codes, events } = fixture();
  start();
  fail('syncNetwork');
  state('offline', { pending: true });
  confirm();
  expect(events().filter((e) => problemKind(e))).toHaveLength(1);
  expect(codes()).toContain('syncNetwork');
  expect(codes()).toContain('syncRecovered');
});

test.each(['syncWaiting', 'syncIncoming'] as const)(
  'healthy overdue %s stays pending and never becomes an interrupted batch',
  (issue) => {
    const { d, start, fail, confirm, codes } = fixture();
    start();
    fail(issue);
    start();
    fail(issue);
    expect(d.sync.inProgress).toBe(true);
    expect(d.counts.interrupted).toBeUndefined();
    vi.advanceTimersByTime(6000);
    confirm();
    expect(codes()).toEqual(['syncStarted', issue, 'confirmed']);
    expect(d.counts.confirmed_4).toBe(1);
  },
);
test('conflict wording does not promise that an alternative was retained', () => {
  const { state, events } = fixture();
  state('syncing', { conflict: true });
  expect(describe(events()[0])).toBe('Conflicting changes detected');
});
