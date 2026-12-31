import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { CatalogStore } from '../../server/catalog/store';
import {
  ALLOWANCE,
  CHUNK_BYTES,
  chunkDigest,
  encodeShared,
  type CatalogPort,
  type Proposal,
  type SharedCatalog,
} from '../../src/lib/catalog/cloud-protocol';
import { item } from '../fixtures/items';

const account = 'synthetic-store-account';
const library = 'abcabcab-cabc-abca-bcab-cabcabcabcab';
const uuid = () => crypto.randomUUID();
const empty = (): SharedCatalog => ({ items: [], purges: [] });
const databases: DatabaseSync[] = [];
const directories: string[] = [];
function open(path = ':memory:') {
  const db = new DatabaseSync(path);
  databases.push(db);
  return { db, store: new CatalogStore(db) };
}
function file() {
  const directory = mkdtempSync(join(tmpdir(), 'scratchtree-catalog-test-'));
  directories.push(directory);
  return join(directory, 'catalog.sqlite');
}
afterEach(() => {
  vi.useRealTimers();
  for (const db of databases.splice(0)) if (db.isOpen) db.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

async function manifest(
  data: SharedCatalog | Uint8Array,
  options: Partial<Pick<Proposal, 'account' | 'library' | 'base'>> = {},
) {
  const wire = data instanceof Uint8Array ? data : encodeShared(data);
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset < wire.length; offset += CHUNK_BYTES)
    parts.push(wire.slice(offset, offset + CHUNK_BYTES));
  const proposal: Proposal = {
    account,
    library,
    id: uuid(),
    base: 0,
    chunks: await Promise.all(parts.map(chunkDigest)),
    size: wire.length,
    ...options,
  };
  return { parts, proposal };
}
async function upload(
  port: CatalogPort,
  value: Awaited<ReturnType<typeof manifest>>,
) {
  const { proposal, parts } = value;
  const indexes = await port.prepare(proposal);
  for (const index of indexes) await port.put(proposal, index, parts[index]);
  return port.publish(proposal);
}

it('resumes missing chunks across restart and retains receipts past later revisions', async () => {
  const path = file();
  const first = open(path);
  const initial = await manifest({
    items: [0, 1, 2].map((position) =>
      item({
        id: uuid(),
        position,
        markdown: 'é'.repeat(524288),
      }),
    ),
    purges: [],
  });
  const port = first.store.forAccount(account);
  expect(await port.prepare(initial.proposal)).toEqual([0, 1]);
  await port.put(initial.proposal, 0, initial.parts[0]);
  await expect(port.publish(initial.proposal)).rejects.toThrow();
  expect(await port.head()).toBeNull();
  first.db.close();

  const second = open(path);
  const resumed = second.store.forAccount(account);
  expect(await resumed.prepare(initial.proposal)).toEqual([1]);
  const accepted = await upload(resumed, initial);
  expect(accepted).toMatchObject({
    status: 'accepted',
    head: { revision: 1, bytes: 3 * 1048576 },
  });
  if (accepted.status !== 'accepted') throw Error('Expected acceptance.');
  expect(await resumed.get(accepted.head, 0)).toEqual(initial.parts[0]);
  const next = {
    ...initial.proposal,
    id: uuid(),
    base: 1,
  };
  expect(await resumed.prepare(next)).toEqual([]);
  expect(await resumed.publish(next)).toMatchObject({
    status: 'accepted',
    head: { revision: 2 },
  });
  second.db.close();

  const restarted = open(path).store.forAccount(account);
  expect(await restarted.prepare(initial.proposal)).toEqual([]);
  expect(await restarted.publish(initial.proposal)).toEqual(accepted);
  expect(await restarted.head()).toMatchObject({ id: next.id, revision: 2 });
  await expect(restarted.get(accepted.head, 0)).rejects.toThrow();
  await expect(
    restarted.publish({ ...initial.proposal, base: 1 }),
  ).rejects.toThrow();
});

it('requires the bound account, exact proposal, chunk index, length, and digest', async () => {
  const { store } = open();
  const port = store.forAccount(account);
  const owner = await manifest(empty());
  const { proposal, parts } = owner;
  const other = store.forAccount('other-account');
  await expect(other.prepare(proposal)).rejects.toThrow();
  await expect(port.put(proposal, 0, parts[0])).rejects.toThrow();
  await port.prepare(proposal);
  await expect(
    port.prepare({ ...proposal, library: uuid() }),
  ).rejects.toThrow();
  await expect(port.publish({ ...proposal, id: uuid() })).rejects.toThrow();
  await expect(port.put(proposal, -1, parts[0])).rejects.toThrow();
  await expect(port.put(proposal, 0, parts[0].slice(1))).rejects.toThrow();
  await expect(
    port.put(proposal, 0, new Uint8Array(parts[0].length)),
  ).rejects.toThrow();
  expect(await port.prepare(proposal)).toEqual([0]);
  const accepted = await upload(port, owner);
  expect(accepted.status).toBe('accepted');
  if (accepted.status !== 'accepted') throw Error('Expected acceptance.');
  await expect(port.get({ ...accepted.head, bytes: 1 }, 0)).rejects.toThrow();
  await expect(
    other.get({ ...accepted.head, account: 'other-account' }, 0),
  ).rejects.toThrow();
  expect(await other.head()).toBeNull();
  expect(
    await other.prepare({ ...proposal, account: 'other-account' }),
  ).toEqual([0]);
});

it('allows exactly one concurrent CAS winner through separate handles', async () => {
  const path = file();
  const first = open(path).store.forAccount(account);
  const second = open(path).store.forAccount(account);
  const proposals = await Promise.all(
    ['first', 'second'].map((markdown) =>
      manifest(
        { items: [item({ id: uuid(), markdown })], purges: [] },
        { library: uuid() },
      ),
    ),
  );
  await Promise.all(
    proposals.map(async ({ proposal, parts }, index) => {
      const port = index === 0 ? first : second;
      await port.prepare(proposal);
      await port.put(proposal, 0, parts[0]);
    }),
  );
  // Both connections must capture their pre-publication snapshot before
  // either can validate and enter the head transaction.
  const gate = Promise.withResolvers<void>();
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  const paused = vi
    .spyOn(crypto.subtle, 'digest')
    .mockImplementation(async (algorithm, data) => {
      await gate.promise;
      return digest(algorithm, data);
    });
  const pending = Promise.all([
    first.publish(proposals[0].proposal),
    second.publish(proposals[1].proposal),
  ]);
  try {
    expect(paused).toHaveBeenCalledTimes(2);
  } finally {
    gate.resolve();
    paused.mockRestore();
  }
  const results = await pending;
  expect(results.map((r) => r.status).sort()).toEqual(['accepted', 'stale']);
  expect(await first.head()).toEqual(await second.head());
  expect(results[0].head).toEqual(results[1].head);
  await expect(
    first.prepare({ ...proposals[0].proposal, id: uuid() }),
  ).rejects.toThrow();
  await expect(
    first.prepare(
      (await manifest(empty(), { library: uuid(), base: 1 })).proposal,
    ),
  ).rejects.toThrow();
});

it('requires purge proof for disappearance and preserves exact old purge facts', async () => {
  const port = open().store.forAccount(account);
  const note = item({ id: uuid(), deletedAt: 1 });
  expect(
    (await upload(port, await manifest({ items: [note], purges: [] }))).status,
  ).toBe('accepted');
  await expect(
    upload(port, await manifest(empty(), { base: 1 })),
  ).rejects.toThrow();
  const purge = await manifest(
    { items: [], purges: [{ id: note.id, purgedAt: 2 }] },
    { base: 1 },
  );
  expect((await upload(port, purge)).status).toBe('accepted');
  await expect(
    upload(port, await manifest({ items: [note], purges: [] }, { base: 2 })),
  ).rejects.toThrow();
  await expect(
    upload(
      port,
      await manifest(
        { items: [], purges: [{ id: note.id, purgedAt: 3 }] },
        { base: 2 },
      ),
    ),
  ).rejects.toThrow();
  expect(await port.head()).toMatchObject({
    revision: 2,
    id: purge.proposal.id,
  });
});

it('rejects noncanonical or invalid data and enforces paid source bytes', async () => {
  const port = open().store.forAccount(account);
  const malformed = await manifest(
    new TextEncoder().encode('{"items":[],"purges":[]} '),
  );
  await expect(upload(port, malformed)).rejects.toThrow();
  const beyond = '🌲'.repeat(262144);
  const oversized = await manifest({
    items: Array.from(
      { length: Math.floor(ALLOWANCE / 1048576) + 1 },
      (_, position) => item({ id: uuid(), position, markdown: beyond }),
    ),
    purges: [],
  });
  expect(await upload(port, oversized)).toEqual({ status: 'full', head: null });
  expect(await port.head()).toBeNull();
  expect((await upload(port, await manifest(empty()))).status).toBe('accepted');
});

it('bounds abandoned staging, reclaims expired chunks, and retains shared head bytes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { store, db } = open();
  const port = store.forAccount(account);
  const initial = await manifest(empty());
  expect((await upload(port, initial)).status).toBe('accepted');
  const staged = await manifest(
    { items: [item({ id: uuid(), markdown: 'abandoned' })], purges: [] },
    { base: 1 },
  );
  const reused = { ...initial.proposal, id: uuid(), base: 1 };
  await port.prepare(staged.proposal);
  await port.put(staged.proposal, 0, staged.parts[0]);
  expect(await port.prepare(reused)).toEqual([]);
  const third = { ...reused, id: uuid() };
  await expect(port.prepare(third)).rejects.toThrow();

  vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
  expect(await port.prepare(third)).toEqual([]);
  const row = db.prepare('SELECT COUNT(*) AS count FROM catalog_chunks').get();
  expect(row?.count).toBe(1);
  expect(await port.prepare(staged.proposal)).toEqual([0]);
  const current = await port.head();
  if (!current) throw Error('Expected current head.');
  expect(await port.get(current, 0)).toEqual(initial.parts[0]);
});

it('isolates lossless Unicode account IDs and rejects lossy SQLite bind values', async () => {
  const { store } = open();
  const composed = 'synthetic-café';
  const decomposed = 'synthetic-cafe\u0301';
  const ready = await manifest(empty(), { account: composed });
  const source = store.forAccount(composed);
  const separate = store.forAccount(decomposed);
  expect((await upload(source, ready)).status).toBe('accepted');
  expect(await separate.head()).toBeNull();
  expect(
    await separate.prepare({ ...ready.proposal, account: decomposed }),
  ).toEqual([0]);
  expect(() => store.forAccount('synthetic\0store')).toThrow();
  expect(() => store.forAccount('synthetic\ud800store')).toThrow();
});

it('never publishes a validated snapshot after staging expires and its bytes are removed', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const port = open().store.forAccount(account);
  const { proposal, parts } = await manifest(empty());
  await port.prepare(proposal);
  await port.put(proposal, 0, parts[0]);

  const digest = crypto.subtle.digest.bind(crypto.subtle);
  const gate = Promise.withResolvers<void>();
  const paused = vi
    .spyOn(crypto.subtle, 'digest')
    .mockImplementationOnce(async (algorithm, body) => {
      await gate.promise;
      return digest(algorithm, body);
    });
  const publishing = port.publish(proposal);
  try {
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
    expect(await port.prepare(proposal)).toEqual([0]);
    gate.resolve();
    await expect(publishing).rejects.toThrow();
    expect(await port.head()).toBeNull();
  } finally {
    gate.resolve();
    paused.mockRestore();
  }
});

it('rolls back a failed receipt and allows the exact upload to retry', async () => {
  const { db, store } = open();
  const port = store.forAccount(account);
  const initial = await manifest(empty());
  const first = await upload(port, initial);
  expect(first.status).toBe('accepted');

  const next = await manifest(
    { items: [item({ id: uuid(), markdown: 'after rollback' })], purges: [] },
    { base: 1 },
  );
  await port.prepare(next.proposal);
  await port.put(next.proposal, 0, next.parts[0]);
  db.exec(`
    CREATE TRIGGER test_receipt_failure BEFORE INSERT ON catalog_receipts
    BEGIN SELECT RAISE(ABORT, 'synthetic receipt failure'); END
  `);
  await expect(port.publish(next.proposal)).rejects.toThrow(
    'synthetic receipt failure',
  );
  expect(await port.head()).toEqual(first.head);
  expect(await port.prepare(next.proposal)).toEqual([]);

  db.exec('DROP TRIGGER test_receipt_failure');
  expect(await port.publish(next.proposal)).toMatchObject({
    status: 'accepted',
    head: { id: next.proposal.id, revision: 2 },
  });
});

it('releases rejected leases and never enqueues phantom payloads', async () => {
  const { db, store } = open();
  const port = store.forAccount(account);
  const missing = {
    ...(await manifest(empty())).proposal,
    chunks: Array.from({ length: 40 }, (_, i) =>
      i.toString(16).padStart(64, '0'),
    ),
    size: 40 * CHUNK_BYTES,
  };
  expect(await port.prepare(missing)).toHaveLength(40);
  for (let i = 0; i < 3; i++) {
    const malformed = await manifest(new TextEncoder().encode('invalid ' + i));
    await expect(upload(port, malformed)).rejects.toThrow();
    expect(
      db.prepare('SELECT count(*) AS count FROM catalog_uploads').get()?.count,
    ).toBe(1);
  }
  expect((await upload(port, await manifest(empty()))).status).toBe('accepted');
  expect(
    db.prepare('SELECT count(*) AS count FROM catalog_garbage').get()?.count,
  ).toBe(0);
});

it('a failed cleanup does not revoke an accepted write or block receipt replay', async () => {
  const { db, store } = open();
  const port = store.forAccount(account);
  const saved = await manifest(empty());
  await upload(port, saved);
  const next = await manifest(
    { items: [item({ id: uuid() })], purges: [] },
    { base: 1 },
  );
  db.exec(
    "CREATE TRIGGER fail_sweep BEFORE DELETE ON catalog_chunks BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;",
  );
  const result = await upload(port, next);
  expect(result.status).toBe('accepted');
  expect(await port.prepare(next.proposal)).toEqual([]);
  expect(await port.publish(next.proposal)).toEqual(result);
  expect(await port.head()).toEqual(result.head);
  db.exec('DROP TRIGGER fail_sweep');
  await port.prepare((await manifest(empty(), { base: 2 })).proposal);
  expect(
    db.prepare('SELECT count(*) AS count FROM catalog_garbage').get()?.count,
  ).toBe(0);
});

it('stops reading payloads at the first invalid record without materializing the wire', async () => {
  const { db, store } = open();
  const port = store.forAccount(account);
  const { proposal, parts } = await manifest(new Uint8Array(3 * CHUNK_BYTES));
  await port.prepare(proposal);
  await port.put(proposal, 0, parts[0]);
  let reads = 0;
  const prepare = db.prepare.bind(db);
  const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
    if (/SELECT body FROM catalog_chunks/.test(sql)) reads++;
    return prepare(sql);
  });
  try {
    await expect(port.publish(proposal)).rejects.toThrow();
    expect(reads).toBe(1);
  } finally {
    spy.mockRestore();
  }
});

it('keeps verified parts across a storage failure reading the second block', async () => {
  const { db, store } = open();
  const port = store.forAccount(account);
  const { proposal, parts } = await manifest({
    items: Array.from({ length: 3 }, (_, position) =>
      item({ position, id: uuid(), markdown: 'x'.repeat(800000) }),
    ),
    purges: [],
  });
  expect(await port.prepare(proposal)).toEqual([0, 1]);
  for (const [i, part] of parts.entries()) await port.put(proposal, i, part);
  let reads = 0;
  const prepare = db.prepare.bind(db);
  const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
    if (/SELECT body FROM catalog_chunks/.test(sql) && ++reads === 2)
      throw Error('Synthetic read failure');
    return prepare(sql);
  });
  try {
    await expect(port.publish(proposal)).rejects.toThrow();
  } finally {
    spy.mockRestore();
  }
  expect(await port.prepare(proposal)).toEqual([]);
  expect(await port.publish(proposal)).toMatchObject({
    status: 'accepted',
    head: { bytes: 2400000 },
  });
});
