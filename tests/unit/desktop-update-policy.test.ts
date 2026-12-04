import { invoke } from '@tauri-apps/api/core';
import { macDesktopUpdates } from '../../src/lib/platform/desktop-updates';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  observeMacAutomaticUpdates,
  type AutomaticDesktopUpdate,
  type DesktopUpdateAccess,
  scheduleDesktopUpdates,
} from '../../src/lib/platform/desktop-update-policy';

describe('the desktop update schedule', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('checks at startup and then on the local clock hour', () => {
    vi.setSystemTime(new Date(2026, 10, 28, 9, 58));
    const check = vi.fn();
    const schedule = scheduleDesktopUpdates(check);
    expect(check).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(119_999);
    expect(check).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(check).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(3_600_000);
    expect(check).toHaveBeenCalledTimes(3);
    schedule.stop();
    vi.advanceTimersByTime(3_600_000);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('coalesces delayed checks and resumes on the next future hour', () => {
    vi.setSystemTime(new Date(2026, 10, 28, 9, 58));
    const check = vi.fn();
    const schedule = scheduleDesktopUpdates(check);
    vi.setSystemTime(new Date(2026, 10, 28, 13, 47));
    schedule.resume();
    schedule.resume();
    expect(check).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(780_000);
    expect(check).toHaveBeenCalledTimes(3);
  });
});

it('ignores a native alpha grant result for a displaced account', async () => {
  let observe!: (access: DesktopUpdateAccess) => void;
  const requests = new Map<string, (eligible: boolean) => void>();
  const checks: AutomaticDesktopUpdate[] = [];
  const schedule = observeMacAutomaticUpdates(
    (listener) => {
      observe = listener;
      listener(null);
      return () => {};
    },
    (account) => new Promise((resolve) => requests.set(account, resolve)),
    async () => {},
    (check) => checks.push(check),
  );
  expect(checks).toHaveLength(0);
  observe({ account: 'older' });
  const old = checks[0].verify();
  observe({ account: 'current' });
  const current = checks[1].verify();
  requests.get('older')!(true);
  expect(await old).toBe(false);
  requests.get('current')!(true);
  expect(await current).toBe(true);
  schedule.stop();
  expect(await checks[1].verify()).toBe(false);
});

describe('the Mac billing update schedule', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 28, 9, 58));
  });
  afterEach(() => vi.useRealTimers());

  function billingSchedule() {
    const now = Date.now();
    let paidUntil: number | null = null;
    let rejectStatus = false;
    let account: string | null = 'buyer';
    let publish!: (access: DesktopUpdateAccess) => void;
    const checks: AutomaticDesktopUpdate[] = [];
    const refresh = vi.fn(async () => {
      if (rejectStatus) throw new Error('account service unreachable');
      publish(account ? { account, paidUntil } : null);
    });
    const legacyGrant = vi.fn(async () => true);
    const schedule = observeMacAutomaticUpdates(
      (listener) => {
        publish = listener;
        publish({ account: 'buyer', paidUntil: null });
        return () => {};
      },
      legacyGrant,
      refresh,
      (check) => checks.push(check),
    );
    return {
      checks,
      schedule,
      legacyGrant,
      refresh,
      purchase: (until = now + 300_000) => (paidUntil = until),
      setCoverage(until: number | null) {
        paidUntil = until;
        publish({ account: 'buyer', paidUntil });
      },
      disconnect() {
        account = null;
        publish(null);
      },
      reconnect() {
        account = 'buyer';
        publish({ account, paidUntil });
      },
      offline: () => (rejectStatus = true),
    };
  }

  it('discovers a purchase for the attached account on focus and keeps the hourly cadence', async () => {
    const scope = billingSchedule();
    await vi.advanceTimersByTimeAsync(0);
    expect(scope.checks).toHaveLength(0);
    scope.purchase();
    scope.schedule.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(scope.checks).toHaveLength(1);
    expect(await scope.checks[0].verify()).toBe(true);
    scope.schedule.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(scope.checks).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(scope.checks).toHaveLength(2);
    expect(await scope.checks[1].verify()).toBe(true);
    expect(scope.legacyGrant).not.toHaveBeenCalled();
    scope.schedule.stop();
  });

  it('keeps paid-through cancellation eligible until the exact deadline', async () => {
    const scope = billingSchedule();
    await vi.advanceTimersByTimeAsync(0);
    const until = Date.now() + 60_000;
    scope.setCoverage(until);
    expect(scope.checks).toHaveLength(1);
    scope.setCoverage(until);
    expect(scope.checks).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(await scope.checks[0].verify()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(scope.checks[0].current()).toBe(false);
    expect(await scope.checks[0].verify()).toBe(false);
    scope.schedule.stop();
  });

  it('discards an older request after revocation and a same-account reconnect', async () => {
    const scope = billingSchedule();
    await vi.advanceTimersByTimeAsync(0);
    scope.setCoverage(Infinity);
    const [oldCheck] = scope.checks;
    scope.setCoverage(null);
    expect(await oldCheck.verify()).toBe(false);
    scope.setCoverage(Infinity);
    const newCheck = scope.checks[1];
    expect(await oldCheck.verify()).toBe(false);
    expect(await newCheck.verify()).toBe(true);
    scope.disconnect();
    expect(await newCheck.verify()).toBe(false);
    scope.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(scope.checks).toHaveLength(3);
    expect(await newCheck.verify()).toBe(false);
    expect(await scope.checks[2].verify()).toBe(true);
    scope.schedule.stop();
  });

  it('suppresses a held discovery when a status refresh fails', async () => {
    const scope = billingSchedule();
    await vi.advanceTimersByTimeAsync(0);
    scope.setCoverage(Infinity);
    scope.offline();
    scope.schedule.resume();
    expect(await scope.checks[0].verify()).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(scope.checks).toHaveLength(1);
    scope.disconnect();
    const attempts = scope.refresh.mock.calls.length;
    scope.schedule.resume();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(scope.refresh).toHaveBeenCalledTimes(attempts);
    scope.schedule.stop();
  });
});

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

it('starts no updater account work when the native update channel is absent', async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(invoke).mockResolvedValueOnce(false);
    const refresh = vi.fn(async () => {});
    const observeAccess = vi.fn(
      (listener: (access: DesktopUpdateAccess) => void) => {
        listener({ account: 'buyer', paidUntil: Infinity });
        return () => {};
      },
    );
    const updates = macDesktopUpdates(observeAccess, refresh);
    const request = vi.fn();
    const schedule = updates.observeAutomatic!(request);
    await vi.advanceTimersByTimeAsync(0);
    schedule.resume();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(observeAccess).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    schedule.stop();
  } finally {
    vi.useRealTimers();
  }
});
