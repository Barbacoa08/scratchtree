import { expect, it } from 'vitest';
import { groupRowId } from '../../src/lib/sync/group-metadata';
import { libraryIdForUser } from '../../src/lib/sync/intents';
import {
  inspectRetainedLibrary,
  retireCloudCopy,
  type ErasureRow,
  type RetirementTarget,
  type RetentionEvidence,
} from '../../server/billing/retention';
import { accountKey } from '../../server/billing/service';

const day = 86_400_000;
const expiry = Date.parse('2026-01-01T00:00:00Z');
const limit = expiry + 180 * day;
const subject = 'synthetic@example.com';
const database = 'https://disposable.dexie.cloud';

async function fixture() {
  const target: RetirementTarget = {
    database,
    subject,
    accountKey: accountKey(database, subject),
    libraryId: await libraryIdForUser(subject),
  };
  const own = { owner: subject, realmId: subject };
  let rows: ErasureRow[] = [
    { ...own, table: 'notes', epoch: 'new-epoch', id: 'n1' },
    { ...own, table: 'orders', epoch: 'old-epoch', id: 'o1' },
    { ...own, table: 'purges', epoch: 'old-epoch', id: 'p1' },
    { ...own, table: 'witnesses', epoch: 'new-epoch', id: 'w1' },
    { ...own, table: 'libraries', epoch: 'new-epoch', id: target.libraryId },
  ];
  const removed: string[] = [];
  const removedIds: string[] = [];
  const writes = new Map<string, { value: unknown; etag: string }>();
  let etag = 0;
  const store = {
    async read(key: string) {
      return writes.get(key) ?? null;
    },
    async write(key: string, value: unknown, expected: string | null) {
      if ((writes.get(key)?.etag ?? null) !== expected) return false;
      writes.set(key, { value: structuredClone(value), etag: String(++etag) });
      return true;
    },
  };
  let now = limit;
  let state: RetentionEvidence['state'] = 'expired';
  let generationFence = true;
  let claim: string | undefined;
  let interrupt = false;
  let receipt: unknown;
  const evidence = () => ({
    state,
    effectiveExpiry: expiry,
    observedAt: now,
    version: 1,
    billing: 'closed' as const,
  });
  return {
    target,
    removed,
    removedIds,
    receipt: () => receipt,
    advance: (millis: number) => {
      now += millis;
    },
    renew: () => {
      state = 'paid';
    },
    fence: (allowed: boolean) => {
      generationFence = allowed;
    },
    interrupt: () => {
      interrupt = true;
    },
    addRow: (row: ErasureRow) => rows.push(row),
    options: {
      target,
      store,
      now: () => now,
      authority: {
        evidence: async () => evidence(),
        async claim(_target: RetirementTarget, version: number, jobId: string) {
          if (
            version !== 1 ||
            state !== 'expired' ||
            (claim && claim !== jobId)
          )
            return false;
          claim = jobId;
          return true;
        },
        async holds(_target: RetirementTarget, jobId: string) {
          return claim === jobId && state === 'expired';
        },
        async finish(_target: RetirementTarget, jobId: string, value: unknown) {
          if (claim !== jobId || state !== 'expired') return false;
          receipt = value;
          return true;
        },
      },
      cloud: {
        async inventory() {
          return { complete: true, rows: structuredClone(rows) };
        },
        async verifyFence() {
          return generationFence;
        },
        async remove(_target: RetirementTarget, row: ErasureRow) {
          rows = rows.filter(
            (candidate) =>
              candidate.table !== row.table ||
              candidate.epoch !== row.epoch ||
              candidate.id !== row.id,
          );
          removed.push(row.table);
          removedIds.push(row.id);
          if (interrupt) {
            interrupt = false;
            throw Error('interrupted after remote acknowledgement');
          }
        },
      },
    },
  };
}

it('reports all private generations without mutating the library and refuses a shared row', async () => {
  const f = await fixture();
  expect(await inspectRetainedLibrary(f.options)).toMatchObject({
    generations: 2,
    rows: { notes: 1, orders: 1, purges: 1, witnesses: 1, libraries: 1 },
  });
  expect(f.removed).toEqual([]);
  f.addRow({
    owner: subject,
    realmId: 'another-realm',
    table: 'notes',
    epoch: 'new-epoch',
    id: 'shared',
  });
  await expect(inspectRetainedLibrary(f.options)).rejects.toThrow(
    'outside the exact private library',
  );
});

it('leaves all rows intact before day 180, after renewal, or without a provider fence', async () => {
  const f = await fixture();
  f.advance(-day);
  expect(await retireCloudCopy(f.options)).toBe('held');
  f.advance(day);
  f.fence(false);
  expect(await retireCloudCopy(f.options)).toBe('held');
  f.fence(true);
  f.renew();
  expect(await retireCloudCopy(f.options)).toBe('held');
  expect(f.removed).toEqual([]);
});

it('resumes after interruption, removes the pointer last, and writes a content-free receipt', async () => {
  const f = await fixture();
  for (const epoch of ['new-epoch', 'old-epoch']) {
    f.addRow({
      table: 'libraries',
      epoch,
      id: groupRowId(epoch),
      owner: subject,
      realmId: subject,
    });
  }
  f.interrupt();
  await expect(retireCloudCopy(f.options)).rejects.toThrow(
    'interrupted after remote acknowledgement',
  );
  expect(await retireCloudCopy(f.options)).toBe('erased');
  expect(f.removed).toEqual([
    'notes',
    'orders',
    'purges',
    'witnesses',
    'libraries',
    'libraries',
    'libraries',
  ]);
  expect(f.removedIds.slice(-3)).toEqual([
    groupRowId('new-epoch'),
    groupRowId('old-epoch'),
    f.target.libraryId,
  ]);
  expect(f.receipt()).toEqual({
    accountKey: f.target.accountKey,
    libraryId: f.target.libraryId,
    cutoff: limit,
    verifiedAt: limit,
    generations: 2,
    retiredEpochs: ['new-epoch', 'old-epoch'],
  });
  expect(await retireCloudCopy(f.options)).toBe('erased');
});

it('stops when the retained generation changes after an interrupted removal', async () => {
  const f = await fixture();
  f.interrupt();
  await expect(retireCloudCopy(f.options)).rejects.toThrow(
    'interrupted after remote acknowledgement',
  );
  f.addRow({
    owner: subject,
    realmId: subject,
    table: 'notes',
    epoch: 'unexpected',
    id: 'other',
  });
  await expect(retireCloudCopy(f.options)).rejects.toThrow(
    'changed after the erasure inventory',
  );
  expect(f.removed).toEqual(['notes']);
  expect(f.receipt()).toBeUndefined();
});

it('inspects only the verified disposable realm and returns counts without note contents', async () => {
  const { inspectDexieRetention } =
    await import('../../server/billing/retention-read');
  const f = await fixture();
  let paginated = false;
  let exactReads = 0;
  let filteredEpoch = 'e1';
  let groupKey = groupRowId('older');
  const fetchStub: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(database);
    expect(init?.method ?? 'GET').toBe('GET');
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      'Bearer disposable',
    );
    if (url.pathname === '/token/validate')
      return Response.json({
        valid: true,
        claims: {
          iss: 'https://dexie.cloud',
          aud: ['disposable', database],
          scopes: ['ACCESS_DB'],
          sub: subject,
          email: subject,
          exp: limit / 1000 + 60,
        },
      });
    if (url.pathname === `/my/libraries/${f.target.libraryId}`) {
      exactReads++;
      return Response.json({
        id: f.target.libraryId,
        epoch: 'e1',
        owner: subject,
        realmId: subject,
      });
    }
    expect(url.searchParams.get('realmId')).toBe(subject);
    const id = url.pathname === '/my/libraries' ? f.target.libraryId : 'row';
    return Response.json(
      [
        {
          id,
          epoch: url.pathname === '/my/libraries' ? filteredEpoch : 'e1',
          owner: subject,
          realmId: subject,
          markdown: 'private test source',
        },
        ...(url.pathname === '/my/libraries'
          ? [{ id: groupKey, epoch: 'older', owner: subject, realmId: subject }]
          : []),
      ],
      { headers: paginated ? { Link: '</next>; rel=next' } : undefined },
    );
  };
  const params = {
    database,
    subject,
    token: 'disposable',
    now: () => limit,
    fetch: fetchStub,
  };
  expect(await inspectDexieRetention(params)).toEqual({
    generations: 2,
    rows: { notes: 1, orders: 1, purges: 1, witnesses: 1, libraries: 2 },
  });
  expect(exactReads).toBe(2);
  groupKey = groupRowId('wrong-generation');
  await expect(inspectDexieRetention(params)).rejects.toThrow(
    'outside the exact private library',
  );
  groupKey = groupRowId('older');
  filteredEpoch = 'old';
  await expect(inspectDexieRetention(params)).rejects.toThrow(
    'exact library pointer',
  );
  filteredEpoch = 'e1';
  paginated = true;
  await expect(inspectDexieRetention(params)).rejects.toThrow(
    'complete private table',
  );
});

it('lets a renewal win just before claiming the day-180 erasure', async () => {
  const f = await fixture();
  const original = f.options.authority.claim;
  f.options.authority.claim = async (...args) => {
    f.renew();
    return original(...args);
  };
  expect(await retireCloudCopy(f.options)).toBe('held');
  expect(f.removed).toEqual([]);
});

it('holds a new erasure when the deterministic library pointer is missing', async () => {
  const f = await fixture();
  f.addRow({
    table: 'libraries',
    epoch: 'old',
    id: groupRowId('old'),
    owner: subject,
    realmId: subject,
  });
  const original = f.options.cloud.inventory;
  f.options.cloud.inventory = async () => {
    const snapshot = await original();
    return {
      ...snapshot,
      rows: snapshot.rows.filter((row) => row.id !== f.target.libraryId),
    };
  };
  expect(await retireCloudCopy(f.options)).toBe('held');
  expect(f.removed).toEqual([]);
});
