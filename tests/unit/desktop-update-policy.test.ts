import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  observeAutomaticUpdates,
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

it('revokes eligibility immediately and ignores late results for displaced accounts', async () => {
  let observe!: (account: string | null) => void;
  const requests = new Map<string, (eligible: boolean) => void>();
  const changes = vi.fn();
  const stop = observeAutomaticUpdates(
    (listener) => {
      observe = listener;
      listener(null);
      return () => {};
    },
    (account) => new Promise((resolve) => requests.set(account, resolve)),
    changes,
  );
  expect(requests.size).toBe(0);
  observe('older');
  observe('current');
  requests.get('older')!(true);
  await Promise.resolve();
  expect(changes).not.toHaveBeenCalledWith(true);
  requests.get('current')!(true);
  await Promise.resolve();
  expect(changes).toHaveBeenLastCalledWith(true);
  observe(null);
  expect(changes).toHaveBeenLastCalledWith(false);
  observe('next');
  stop();
  requests.get('next')!(true);
  await Promise.resolve();
  expect(changes).toHaveBeenLastCalledWith(false);
});
