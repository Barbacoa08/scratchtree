import { compact, validateReceipt, reconstruct } from './receipt';
import type Dexie from 'dexie';
import { libraryIdForUser } from '../../../src/lib/sync/intents';
import {
  catalogSlotId,
  privateCatalogRow,
} from '../../../src/lib/catalog/cloud-head';
import {
  assemble,
  segment,
  equal,
} from '../../../src/lib/catalog/cloud-journal';
import {
  encodeShared,
  validateHead,
  validateShared,
  type Head,
  type SharedCatalog,
} from '../../../src/lib/catalog/cloud-protocol';
import { check, fields } from '../../../src/lib/catalog/transfer-validation';
import {
  encodeRows,
  decodeRows,
  changedRows,
  recordDelta,
  type RecordChanges,
  type RecordRows,
} from '../../../src/lib/catalog/record-layout';

export async function records(db: Dexie, account: string) {
  const slots = db.table('catalogSlots');
  const parts = db.table('catalogParts');
  const libraries = db.table('libraries');
  const namespace = await libraryIdForUser(account);
  async function receipt(revision: number) {
    const id = catalogSlotId(namespace, revision);
    const slot = privateCatalogRow(await slots.get(id), id, account);
    check(fields(slot, ['id', 'format', 'head']) && slot.format === 4);
    validateReceipt(slot.head, account, revision);
    return slot.head;
  }
  async function read() {
    const { head: stamp, rows } = await db.transaction(
      'r',
      slots,
      parts,
      libraries,
      async () => {
        check((await libraries.count()) === 0);
        const count = await slots.count();
        const head = count ? await receipt(count) : null;
        const rows: RecordRows = new Map();
        let latest = false;
        await parts.each((row) => {
          const payload = privateCatalogRow(row, row.id, account);
          if (head && payload.id === 'n2-' + head.library + '-tip') {
            check(
              fields(payload, ['id', 'publication']) &&
                payload.publication === head.id,
            );
            latest = true;
            return;
          }
          check(
            fields(payload, ['id', 'data', 'publication']) &&
              typeof payload.publication === 'string' &&
              typeof payload.data === 'string',
          );
          rows.set(row.id, payload.data);
        });
        check(!!head === latest);
        return { head, rows };
      },
    );
    if (!stamp) {
      check(!rows.size);
      return { head: null, rows };
    }
    const data = decodeRows(stamp.library, rows);
    check(validateShared(data, stamp.library) === stamp.bytes);
    const bytes = encodeShared(data);
    const head = await reconstruct(stamp, bytes);
    return { head, rows, data, bytes };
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
    return commit(head, bytes, delta, current, guard);
  }

  async function update(
    base: Head,
    head: Head,
    frozen: { prior: SharedCatalog; data: SharedCatalog; bytes: Uint8Array },
    current: () => void,
  ) {
    validateHead(head, account);
    check(base.library === head.library && base.revision === head.base);
    const expected = await compact(base);
    const { data, bytes, prior } = frozen;
    check(bytes.length === head.size);
    const delta = await db.transaction(
      'r',
      slots,
      parts,
      libraries,
      async () => {
        check(
          (await libraries.count()) === 0 &&
            (await slots.count()) === base.revision,
        );
        check(equal(await receipt(base.revision), expected));
        const tip = 'n2-' + base.library + '-tip';
        check(
          equal(privateCatalogRow(await parts.get(tip), tip, account), {
            id: tip,
            publication: base.id,
          }),
        );
        return recordDelta(base.library, prior, data, async (prefix) => {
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
      },
    );
    return commit(head, bytes, delta, current);
  }

  async function commit(
    head: Head,
    bytes: Uint8Array,
    delta: RecordChanges,
    current: () => void,
    guard?: () => Promise<void>,
  ) {
    const id = catalogSlotId(namespace, head.revision);
    const receipt = { id, format: 4, head: await compact(head) };
    const tip = { id: 'n2-' + head.library + '-tip', publication: head.id };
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
    return { receipt, changes, remove: delta.remove, view: { bytes, head } };
  }
  return { read, write, receipt, update };
}
