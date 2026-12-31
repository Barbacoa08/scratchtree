import { test, expect } from 'vitest';
import {
  formatStorage,
  storageDisplay,
  STORAGE_LIMIT,
  storageAdmission,
} from '../../src/lib/sync/storage-usage';

const display = (
  localBytes: number,
  cloudBytes: number | null = localBytes,
  blocked = false,
) => storageDisplay({ localBytes, trashBytes: 0 }, true, cloudBytes, blocked);
test('storage stages have exact decimal boundaries and full can still be completely synced', () => {
  expect(
    [
      27_999_999, 28_000_000, 31_999_999, 32_000_000, 34_999_999, 35_000_000,
      35_999_999, 36_000_000, 36_000_001,
    ].map((n) => display(n, Math.min(n, STORAGE_LIMIT)).stage),
  ).toEqual([
    'normal',
    'approaching',
    'approaching',
    'included',
    'included',
    'near',
    'near',
    'full',
    'paused',
  ]);
  expect(display(STORAGE_LIMIT)).toMatchObject({
    pendingChanges: false,
    remainingBytes: 0,
    freeUpBytes: 0,
  });
  expect(display(36_100_000, 35_800_000)).toMatchObject({
    freeUpBytes: 100000,
    pendingChanges: true,
  });
  expect(display(32_000_000, 36_000_000, true)).toMatchObject({
    stage: 'paused',
    freeUpBytes: 0,
  });
  expect(display(32_000_000, 36_000_000)).toMatchObject({ stage: 'full' });
  expect(
    storageDisplay(
      { localBytes: 40_000_000, trashBytes: 1000 },
      false,
      27_000_000,
      false,
    ),
  ).toMatchObject({
    signedIn: false,
    cloudBytes: null,
    freeUpBytes: 4_000_000,
    pendingChanges: false,
  });
});
test('do not manufacture a confirmed account total from local work', () => {
  expect(display(200, null).cloudBytes).toBeNull();
  expect(storageDisplay(undefined, true, null, false).stage).toBe('unknown');
  expect(formatStorage(35_999_999)).not.toBe('36 MB');
  expect(formatStorage(36_000_000)).toBe('36 MB');
  expect(formatStorage(1, 'up')).toBe('1 byte');
  expect(formatStorage(100001, 'up')).toBe('100.01 KB');
});
test('pause ordinary uploads as a group but protect reductions and exact fits', () => {
  expect(storageAdmission(35_800_000, 36_000_000, 36_000_000)).toBe('allow');
  expect(storageAdmission(35_800_000, 36_100_000, 36_100_000)).toBe('pause');
  expect(storageAdmission(35_800_000, 35_900_000, 37_000_000)).toBe('pause');
  expect(storageAdmission(35_800_000, 35_700_000, 37_000_000)).toBe('allow');
  expect(storageAdmission(37_000_000, 36_800_000, 36_800_000)).toBe('allow');
  expect(storageAdmission(36_000_000, 36_000_000, 36_000_000)).toBe('allow');
});
