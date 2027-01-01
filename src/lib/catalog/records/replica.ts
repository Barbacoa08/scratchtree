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
  async function read(resolveRevision?: number) {
    const { pointers, history, rows, marker, hasBlocks } = await db.transaction(
      'r',
      slots,
      parts,
      libraries,
      async () => {
        const pointers = await libraries.toArray();
        const history = await slots.toArray();
        const rows: RecordRows = new Map();
        let marker: Record<string, unknown> | undefined;
        let hasBlocks = false;
        await parts.each((row) => {
          const payload = privateCatalogRow(row, row.id, account);
          if (/^p1-[a-f0-9-]{36}-[a-f0-9]{64}$/.test(row.id)) {
            check(
              fields(payload, ['id', 'data']) &&
                typeof payload.data === 'string',
            );
            hasBlocks = true;
          } else if (row.id.endsWith('-tip')) {
            check(!marker);
            marker = payload;
          } else {
            check(
              fields(payload, ['id', 'data', 'publication']) &&
                typeof payload.publication === 'string' &&
                typeof payload.data === 'string',
            );
            rows.set(row.id, payload.data);
          }
        });
        return { pointers, history, rows, marker, hasBlocks };
      },
    );
    const trace = await recordHistory(issuer, account, pointers, history);
    const stamp = trace.records.at(-1)?.head;
    if (!stamp) {
      check(
        !history.length &&
          !pointers.length &&
          !rows.size &&
          !marker &&
          !hasBlocks,
      );
      return { head: null, rows };
    }
    check(
      (!hasBlocks || trace.blocks.length) &&
        marker &&
        equal(marker, {
          id: recordTipId(stamp.library),
          publication: stamp.id,
        }),
    );
    const data = decodeRows(stamp.library, rows);
    check(validateShared(data, stamp.library) === stamp.bytes);
    const bytes = encodeShared(data);
    const head = await reconstruct(stamp, bytes);
    // Interrupted work may predate the format transition. Resolve the exact
    // occupied slot from the same fully validated snapshot as the latest tip.
    const winner =
      resolveRevision && resolveRevision <= head.revision
        ? (trace.blocks[resolveRevision - 1]?.head ??
          trace.records[resolveRevision - trace.blocks.length - 1].head)
        : undefined;
    return { head, rows, data, bytes, winner };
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
