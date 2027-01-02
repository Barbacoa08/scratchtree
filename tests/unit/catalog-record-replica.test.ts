import type Dexie from 'dexie';
import type { DBCore, DBCoreMutateRequest, DBCoreTransaction } from 'dexie';
import { expect, it } from 'vitest';
import { catalogSlotId } from '../../src/lib/catalog/cloud-head';
import {
  CHUNK_BYTES,
  chunkDigest,
  encodeShared,
  validateShared,
  type SharedCatalog,
} from '../../src/lib/catalog/cloud-protocol';
import { encodeRows } from '../../src/lib/catalog/record-layout';
import { records } from '../../src/lib/catalog/records/replica';
import { compact, recordTipId } from '../../src/lib/catalog/records/receipt';
import {
  observeRecordChanges,
  type RecordReadCache,
} from '../../src/lib/catalog/records/read-cache';
import { libraryIdForUser } from '../../src/lib/sync/intents';
import { uuid } from '../performance/catalog/workload';

const account = 'fixture-user';
const library = uuid(100);
const note = (id: number, markdown: string) => ({
  id: uuid(id),
  markdown,
  parentId: null,
  kind: 'note' as const,
  position: id,
  color: null,
  done: false,
  createdAt: 4,
  updatedAt: 5,
  deletedAt: null,
  restoreIndex: null,
  restoreParentId: null,
});

async function fixture() {
  type Row = { id: string } & Record<string, unknown>;
  const slots: Row[] = [];
  const parts = new Map<string, Row>();
  const reads = { full: 0, keys: 0, selected: 0 };
  const tables = {
    catalogSlots: { toArray: async () => slots },
    libraries: { toArray: async () => [] },
    catalogParts: {
      async each(read: (row: Row) => void) {
        reads.full++;
        parts.forEach(read);
      },
      toCollection: () => ({
        async primaryKeys() {
          reads.keys++;
          return [...parts.keys()];
        },
      }),
      async bulkGet(keys: string[]) {
        reads.selected += keys.length;
        return keys.map((key) => parts.get(key));
      },
    },
  };
  const db = {
    table: (name: keyof typeof tables) => tables[name],
    async transaction(...args: unknown[]) {
      const run = args.at(-1);
      if (typeof run === 'function') return run();
    },
  } as unknown as Dexie;
  const ns = await libraryIdForUser(account);
  let prior = new Map<string, string>();
  async function apply(data: SharedCatalog) {
    const revision = slots.length + 1;
    const publication = uuid(1000 + revision);
    const bytes = encodeShared(data);
    const chunks: string[] = [];
    for (let i = 0; i < bytes.length; i += CHUNK_BYTES)
      chunks.push(await chunkDigest(bytes.subarray(i, i + CHUNK_BYTES)));
    const head = {
      account,
      library,
      id: publication,
      revision,
      base: revision - 1,
      size: bytes.length,
      chunks,
      bytes: validateShared(data, library),
    };
    const receipt = {
      id: catalogSlotId(ns, revision),
      format: 4,
      head: await compact(head),
      realmId: account,
    };
    slots.push(receipt);
    const next = encodeRows(library, data, prior);
    const changed = new Set<string>();
    for (const key of prior.keys()) {
      if (next.has(key)) continue;
      parts.delete(key);
      changed.add(key);
    }
    for (const [id, value] of next) {
      if (prior.get(id) === value) continue;
      parts.set(id, { id, data: value, publication, realmId: account });
      changed.add(id);
    }
    const tip = recordTipId(library);
    parts.set(tip, { id: tip, publication, realmId: account });
    changed.add(tip);
    prior = next;
    return { changed, head, receipt };
  }
  return {
    apply,
    reads,
    parts,
    slots,
    remote: await records(db, account, 'https://synthetic.invalid'),
    first: {
      items: [note(1, 'long'.repeat(1500)), note(2, 'unrelated')],
      purges: [],
    },
  };
}

it('loads only modified or new values, detects removals from all keys, and proves both receipts', async () => {
  const { apply, first, reads, remote } = await fixture();
  const earlier = await apply(first);
  const cache: RecordReadCache = {};
  await remote.read(undefined, cache);
  const next = {
    items: [note(1, 'short'), note(2, 'unrelated'), note(3, 'new')],
    purges: [],
  };
  const current = await apply(next);
  const warm: RecordReadCache = {
    before: cache.after,
    changes: () =>
      new Set(
        [...current.changed].filter(
          (key) => key.endsWith('-0') || key.endsWith('-tip'),
        ),
      ),
  };
  const baselineFull = reads.full;
  const result = await remote.read(1, warm);
  expect(result.head).toEqual(current.head);
  expect(result.data).toEqual(next);
  expect(result.winner).toEqual(earlier.receipt.head);
  expect(reads.full).toBe(baselineFull);
  expect(reads.keys).toBe(1);
  expect(reads.selected).toBeLessThan(result.rows.size);
});

it('falls back after a missed change and refuses a broken earlier receipt or corrupt current body', async () => {
  const { apply, first, parts, reads, remote, slots } = await fixture();
  await apply(first);
  const cache: RecordReadCache = {};
  await remote.read(undefined, cache);
  const next = {
    ...first,
    items: [note(1, 'glow'.repeat(1500)), first.items[1]],
  };
  const current = await apply(next);
  const warm: RecordReadCache = {
    before: cache.after,
    changes: () => new Set([recordTipId(library)]),
  };
  const baselineFull = reads.full;
  expect((await remote.read(1, warm)).head).toEqual(current.head);
  expect(reads.full).toBeGreaterThan(baselineFull);

  const original = slots[0].head;
  slots[0].head = { ...(original as object), digest: 'e'.repeat(64) };
  const damaged = await remote.read(1, warm);
  expect(damaged.winner).not.toEqual(original);
  slots[0].head = original;

  const text = [...current.changed].find((key) => key.endsWith('-0'))!;
  parts.get(text)!.data = 'null';
  await expect(
    remote.read(1, { ...warm, changes: () => current.changed }),
  ).rejects.toThrow();
});

it('refuses a malformed changed row even when its source bytes match the receipt', async () => {
  const { apply, first, parts, remote } = await fixture();
  await apply(first);
  const cache: RecordReadCache = {};
  await remote.read(undefined, cache);
  const current = await apply({
    items: [...first.items, note(3, 'new')],
    purges: [],
  });
  const id = [...parts.keys()].find((key) => key.endsWith(uuid(1) + '-0'))!;
  parts.get(id)!.realmId = 'other-user';
  current.changed.add(id);
  await expect(
    remote.read(1, { before: cache.after, changes: () => current.changed }),
  ).rejects.toThrow();
});

it('cannot hide an unexpected new record when a mutation hint is missing', async () => {
  const { apply, first, parts, remote } = await fixture();
  await apply(first);
  const cache: RecordReadCache = {};
  await remote.read(undefined, cache);
  const current = await apply({
    items: [...first.items, note(3, 'new')],
    purges: [],
  });
  const id = 'n2-' + library + '-text-' + uuid(99) + '-0';
  parts.set(id, {
    id,
    data: '[null,"unused"]',
    publication: current.head.id,
    realmId: account,
  });
  await expect(
    remote.read(1, { before: cache.after, changes: () => current.changed }),
  ).rejects.toThrow();
});

it('observes keyed puts and deletions and disables reuse for range deletion', async () => {
  const all: DBCoreMutateRequest[] = [];
  const table = {
    schema: { primaryKey: { extractKey: (row: { id: string }) => row.id } },
    async mutate(request: DBCoreMutateRequest) {
      all.push(request);
    },
  };
  const lower = { table: () => table } as unknown as DBCore;
  let observed = lower;
  const db = {
    use(middleware: { create(core: DBCore): DBCore }) {
      observed = middleware.create(lower);
    },
  } as unknown as Dexie;
  const cache: RecordReadCache = {};
  const changed = observeRecordChanges(db, cache);
  const trans = {} as DBCoreTransaction;
  await observed.table('catalogParts').mutate({
    type: 'put',
    trans,
    values: [{ id: 'one' }, { id: 'two' }],
    keys: ['different-key', 'ignored-key'],
  });
  await observed.table('catalogSlots').mutate({
    type: 'add',
    trans,
    values: [{ id: 'slot' }],
  });
  await observed.table('catalogParts').mutate({
    type: 'delete',
    trans,
    keys: ['three'],
  });
  expect([...changed()!]).toEqual(['one', 'two', 'three']);
  await observed.table('catalogParts').mutate({
    type: 'deleteRange',
    trans,
    range: { type: 3, lower: undefined, upper: undefined },
  });
  expect(changed()).toBeUndefined();
  expect(cache.generation).toBe(3);
  expect(all.map((operation) => operation.type)).toEqual([
    'put',
    'add',
    'delete',
    'deleteRange',
  ]);
});

it('requires an observed tip mutation and drops snapshots when a write races the scan', async () => {
  const { apply, first, reads, remote } = await fixture();
  await apply(first);
  const cache: RecordReadCache = {};
  await remote.read(undefined, cache);
  const { changed } = await apply({
    ...first,
    items: [...first.items, note(3, 'new')],
  });
  const warm: RecordReadCache = {
    before: cache.after,
    changes: () => new Set(),
  };
  await remote.read(1, warm);
  expect(reads.full).toBe(2);
  warm.changes = () => changed;
  const scan = remote.read(1, warm);
  warm.generation = 1;
  await scan;
  expect(reads.full).toBe(3);
  expect(warm.after).toBeUndefined();
  cache.after!.invalid = true;
  await remote.read(1, warm);
  expect(reads.full).toBe(4);
});
