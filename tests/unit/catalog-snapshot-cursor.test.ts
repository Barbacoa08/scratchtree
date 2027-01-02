import Dexie from 'dexie';
import { afterEach, expect, it, vi } from 'vitest';
import { SnapshotCursor } from '../../src/lib/catalog/cloud-publication';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function fixture() {
  vi.useFakeTimers();
  const removed = vi.spyOn(Dexie, 'delete').mockResolvedValue(undefined);
  const cursor = new SnapshotCursor(60_000);
  cursor.keep('proof', 'account', 'token', 1);
  return { cursor, removed };
}

it('hands off a proof only once and cancels its cleanup when the writer takes ownership', () => {
  const { cursor, removed } = fixture();
  expect(cursor.take('account', 'token', 1)?.name).toBe('proof');
  expect(cursor.take('account', 'token', 1)).toBeUndefined();
  vi.advanceTimersByTime(60_000);
  expect(removed).not.toHaveBeenCalled();
});

it('discards an expired proof even when background timers are suspended', () => {
  const { cursor, removed } = fixture();
  vi.setSystemTime(Date.now() + 60_001);
  expect(cursor.take('account', 'token', 1)).toBeUndefined();
  expect(removed).toHaveBeenCalledWith('proof');
});

it('removes an idle proof and clears it on changes of login, account, or token', () => {
  const { cursor, removed } = fixture();
  vi.advanceTimersByTime(60_000);
  expect(removed).toHaveBeenCalledWith('proof');
  for (const [account, token, login] of [
    ['other', 'token', 1],
    ['account', 'other', 1],
    ['account', 'token', 2],
  ] as const) {
    cursor.keep('another', 'account', 'token', 1);
    expect(cursor.take(account, token, login)).toBeUndefined();
  }
  expect(removed).toHaveBeenCalledTimes(4);
});
