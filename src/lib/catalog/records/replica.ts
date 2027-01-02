import { compact, recordSlot, recordTipId, reconstruct } from './receipt';
import type Dexie from 'dexie';
import { libraryIdForUser } from '../../sync/intents';
import { catalogSlotId, privateCatalogRow } from '../cloud-head';
import { assemble, segment, equal } from '../cloud-journal';
import {
  encodeShared,
  validateHead,
  validateShared,
  type Head,
  type SharedCatalog,
} from '../cloud-protocol';
import { check, fields } from '../transfer-validation';
import {
  encodeRows,
  decodeRows,
  changedRows,
  type RecordChanges,
  type RecordRows,
} from '../record-layout';

import { recordHistory, retainedRelease } from './history';
import { recordChangeLimit, type RecordReadCache } from './read-cache';

const cacheWireLimit = 64 * 1024 * 1024;
const cachePartLimit = 80_000;

export async function records(db: Dexie, account: string, issuer: string) {
  const slots = db.table('catalogSlots');
  const parts = db.table('catalogParts');
  const libraries = db.table('libraries');
  const namespace = await libraryIdForUser(account);
  async function receipt(revision: number) {
    const id = catalogSlotId(namespace, revision);
    const slot = privateCatalogRow(await slots.get(id), id, account);
    return recordSlot(slot, account, revision).head;
  }
  async function scan(
    resolveRevision?: number,
    before?: RecordReadCache['before'],
    changed?: ReadonlySet<string>,
  ) {
    const { pointers, history, rows, marker, blocks } = await db.transaction(
      'r',
      slots,
      parts,
      libraries,
      async () => {
        const pointers = await libraries.toArray();
        const history = await slots.toArray();
        const rows: RecordRows = new Map();
        const blocks = new Set<string>();
        let marker: Record<string, unknown> | undefined;
        function admit(row: unknown, id: string) {
          const payload = privateCatalogRow(row, id, account);
          if (/^p1-[a-f0-9-]{36}-[a-f0-9]{64}$/.test(id)) {
            check(
              fields(payload, ['id', 'data']) &&
                typeof payload.data === 'string',
            );
            blocks.add(id);
          } else if (id.endsWith('-tip')) {
            check(!marker);
            marker = payload;
          } else {
            check(
              fields(payload, ['id', 'data', 'publication']) &&
                typeof payload.publication === 'string' &&
                typeof payload.data === 'string',
            );
            rows.set(id, payload.data);
          }
        }
        if (before && changed) {
          const load: string[] = [];
          for (const id of await parts.toCollection().primaryKeys()) {
            check(typeof id === 'string');
            if (!changed.has(id) && before.rows.has(id))
              rows.set(id, before.rows.get(id)!);
            else if (!changed.has(id) && before.blocks.has(id)) blocks.add(id);
            else load.push(id);
            check(load.length <= recordChangeLimit);
          }
          const fetched = await parts.bulkGet(load);
          for (const [index, id] of load.entries()) admit(fetched[index], id);
        } else await parts.each((row) => admit(row, row.id));
        return { pointers, history, rows, marker, blocks };
      },
    );
    const trace = await recordHistory(issuer, account, pointers, history);
    if (before)
      check(
        equal(
          trace.records[before.head.revision - trace.blocks.length - 1]?.head,
          await compact(before.head),
        ),
      );
    const stamp = trace.records.at(-1)?.head;
    if (!stamp) {
      check(
        !history.length &&
          !pointers.length &&
          !rows.size &&
          !marker &&
          !blocks.size,
      );
      return { head: null, rows, blocks };
    }
    check(
      (!blocks.size || trace.blocks.length) &&
        marker &&
        equal(marker, {
          id: recordTipId(stamp.library),
          publication: stamp.id,
        }),
    );
    const data = decodeRows(stamp.library, rows, stamp.bytes);
    const bytes = encodeShared(data);
    const head = await reconstruct(stamp, bytes);
    // Interrupted work may predate the format transition. Resolve the exact
    // occupied slot from the same fully validated snapshot as the latest tip.
    const winner =
      resolveRevision && resolveRevision <= head.revision
        ? (trace.blocks[resolveRevision - 1]?.head ??
          trace.records[resolveRevision - trace.blocks.length - 1].head)
        : undefined;
    return { head, rows, blocks, data, bytes, winner };
  }
  async function read(resolveRevision?: number, cache?: RecordReadCache) {
    const generation = cache?.generation;
    const changed = cache?.changes?.();
    let view;
    if (
      cache?.before &&
      !cache.before.invalid &&
      resolveRevision === cache.before.head.revision &&
      changed?.has(recordTipId(cache.before.head.library))
    ) {
      try {
        const candidate = await scan(resolveRevision, cache.before, changed);
        if (generation === cache.generation) view = candidate;
      } catch {
        // Unsupported mutations, missed hints, and unreadable rows cannot
        // settle anything. Retry with the independent full read.
      }
    }
    view ??= await scan(resolveRevision);
    if (cache)
      cache.after =
        generation === cache.generation &&
        view.head &&
        view.head.size <= cacheWireLimit &&
        view.rows.size + view.blocks.size <= cachePartLimit
          ? { head: view.head, rows: view.rows, blocks: view.blocks }
          : undefined;
    return view;
  }
  async function write(
    before: Awaited<ReturnType<typeof read>>,
    head: Head,
    data: SharedCatalog,
    current: () => void,
    guard?: () => Promise<void>,
  ) {
    validateHead(head, account);
    check(
      head.base === (before.head?.revision ?? 0) &&
        (!before.head || before.head.library === head.library),
    );
    check(head.bytes === validateShared(data, head.library));
    const bytes = encodeShared(data);
    await assemble(head, async (i) => segment(bytes, i, head));
    const rows = encodeRows(head.library, data, before.rows);
    check(equal(decodeRows(head.library, rows), data));
    const delta = changedRows(before.rows, rows);
    return commit(head, delta, current, guard);
  }

  async function update(
    base: Head,
    head: Head,
    compute: (
      load: (prefix: string) => Promise<RecordRows>,
    ) => Promise<RecordChanges>,
    current: () => void,
  ) {
    validateHead(head, account);
    check(base.library === head.library && base.revision === head.base);
    const expected = await compact(base);
    await db.transaction('r', slots, parts, libraries, async () => {
      // This writer is reused only after a full validated read. A released
      // legacy pointer has two extra control rows outside the sequence.
      // A prior push can also receive changes. Recheck both retained rows
      // locally and stop if even one additional row appears.
      const prep = await retainedRelease(
        issuer,
        namespace,
        account,
        await libraries.limit(3).toArray(),
        async (id) => privateCatalogRow(await slots.get(id), id, account),
      );
      check((await slots.count()) === base.revision + (prep ? 2 : 0));
      check(equal(await receipt(base.revision), expected));
      const tip = recordTipId(base.library);
      check(
        equal(privateCatalogRow(await parts.get(tip), tip, account), {
          id: tip,
          publication: base.id,
        }),
      );
    });
    // The issuer lock owns the disposable replica until the write finishes.
    // Do not hold an IndexedDB transaction open across worker messages.
    const delta = await compute(async (prefix) => {
      current();
      const rows: RecordRows = new Map();
      await parts
        .where(':id')
        .startsWith(prefix)
        .each((row) => {
          const value = privateCatalogRow(row, row.id, account);
          check(
            fields(value, ['id', 'data', 'publication']) &&
              typeof value.data === 'string' &&
              typeof value.publication === 'string',
          );
          rows.set(row.id, value.data);
        });
      return rows;
    });
    return commit(head, delta, current);
  }

  async function commit(
    head: Head,
    delta: RecordChanges,
    current: () => void,
    guard?: () => Promise<void>,
  ) {
    const id = catalogSlotId(namespace, head.revision);
    const receipt = { id, format: 4, head: await compact(head) };
    const tip = { id: recordTipId(head.library), publication: head.id };
    const changes = [
      ...delta.put.map((row) => ({ ...row, publication: head.id })),
      tip,
    ];
    await guard?.();
    current();
    await db.transaction('rw', slots, parts, async () => {
      current();
      await slots.add(structuredClone(receipt));
      await parts.bulkPut(structuredClone(changes));
      if (delta.remove.length) await parts.bulkDelete(delta.remove);
      current();
    });
    current();
    await db.cloud.sync({ purpose: 'push', wait: true });
    current();
    return { receipt, changes, remove: delta.remove };
  }
  return { read, write, update };
}
