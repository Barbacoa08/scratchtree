import { expect, it } from 'vitest';
import { refreshDueAccounts } from '../../server/billing/due-accounts';

function fixture(keys: string[]) {
  let revision = 0;
  let cursor: unknown;
  const visited: string[] = [];
  return {
    visited,
    store: {
      async read() {
        return revision ? { etag: String(revision), value: cursor } : null;
      },
      async write(_key: string, value: unknown, expected: string | null) {
        if (expected !== (revision ? String(revision) : null)) return false;
        cursor = structuredClone(value);
        revision++;
        return true;
      },
    },
    async *list(prefix: string) {
      yield keys
        .filter((key) => key.startsWith(prefix))
        .map((key) => ({ key }));
    },
    async refresh(key: string) {
      visited.push(key);
      return 'skipped' as const;
    },
  };
}

const key = (n: number) => n.toString(16).padStart(2, '0').padEnd(64, '0');
const path = (n: number) => 'accounts/' + key(n);

it('refreshes only account rows and revisits unresolved or failed lookups on the next sweep', async () => {
  const job = fixture([path(1), path(2), path(3), 'accounts/invalid']);
  let failing = true;
  const refresh = async (account: string) => {
    await job.refresh(account);
    if (failing && account === key(2)) throw Error('provider unavailable');
    if (failing && account === key(1)) return 'unresolved' as const;
    return 'terminal' as const;
  };
  expect(await refreshDueAccounts({ ...job, refresh })).toBe('pending');
  expect((await job.store.read())?.value).toMatchObject({
    lastSweep: { result: 'pending', at: expect.any(Number) },
  });
  failing = false;
  expect(await refreshDueAccounts({ ...job, refresh })).toBe('complete');
  expect((await job.store.read())?.value).toMatchObject({
    lastSweep: { result: 'complete', at: expect.any(Number) },
  });
  expect(job.visited).toEqual([1, 2, 3, 1, 2, 3].map(key));
});

it('resumes after its time budget without starving accounts behind the cursor', async () => {
  const keys = Array.from({ length: 48 }, (_, i) => path(i));
  const job = fixture(keys);
  let time = 0;
  let result = '';
  for (let n = 0; n < 50 && result !== 'complete'; n++) {
    result = await refreshDueAccounts({
      ...job,
      now: () => time,
      async refresh(account) {
        time += 40_000;
        return job.refresh(account);
      },
    });
  }
  expect(result).toBe('complete');
  expect(job.visited).toEqual(keys.map((value) => value.slice(9)));
});
it('keeps the billing cursor independent of a slow seat provider', async () => {
  const job = fixture([path(1), path(2)]);
  const receipts = new Map<string, { etag: string; value: unknown }>();
  const store = {
    async read(k: string) {
      return receipts.get(k) ?? null;
    },
    async write(k: string, value: unknown) {
      receipts.set(k, { etag: '1', value });
      return true;
    },
  };
  let time = 0;
  expect(
    await refreshDueAccounts(
      {
        ...job,
        store,
        now: () => time,
        refresh: async () => {
          time += 95000;
          throw Error('timeout');
        },
      },
      'seats',
    ),
  ).toBe('partial');
  expect(await refreshDueAccounts({ ...job, store })).toBe('complete');
  expect(job.visited).toEqual([key(1), key(2)]);
  expect(receipts.size).toBe(2);
});
