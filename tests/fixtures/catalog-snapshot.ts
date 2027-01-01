import type { Slot } from '../../src/lib/catalog/cloud-dexie';

type Mutation = {
  userId: string;
  type: string;
  txid: string;
  values: Record<string, unknown>[];
  keys: string[];
};
type Change = { table: string; muts: Mutation[] };

// Model only the two scoped snapshot schemas. The provider must apply an
// insert conflict to the entire transaction, including its part retirement.
export function snapshotReply(
  body: { schema: Record<string, unknown>; changes: Change[] },
  user: string,
  slots: Map<string, Slot>,
  parts: Map<string, Record<string, unknown>>,
  controls: object[] = [],
  libraries: object[] = [],
) {
  const changes = body.changes ?? [];
  if (changes.length) {
    const ops = changes.flatMap(({ table, muts }) =>
      muts.map((mut) => ({ table, ...mut })),
    );
    if (
      ops.length !== 3 ||
      !ops[0].txid ||
      ops.some((op) => op.txid !== ops[0].txid || op.userId !== user)
    )
      throw Error('Expected one owned batch');
    const slot = ops.find(
      (op) => op.table === 'catalogSlots' && op.type === 'insert',
    )?.values[0] as unknown as Slot;
    const part = ops.find(
      (op) => op.table === 'catalogParts' && op.type === 'insert',
    )?.values[0];
    const old = ops.find(
      (op) => op.table === 'catalogParts' && op.type === 'delete',
    )?.keys[0];
    if (
      !slot ||
      !old ||
      (!parts.has(old) && !slots.has(slot.id)) ||
      typeof part?.data !== 'string' ||
      typeof part.id !== 'string' ||
      part.realmId !== user
    )
      throw Error('Malformed catalog batch');
    if (!slots.has(slot.id) && !parts.has(part.id)) {
      slots.set(slot.id, slot);
      parts.set(part.id, part);
      parts.delete(old);
    }
    return [];
  }
  const rows: Record<string, object[]> = {
    catalogSlots: [...slots.values(), ...controls],
    libraries,
  };
  if (body.schema.catalogParts) rows.catalogParts = [...parts.values()];
  return Object.entries(rows)
    .filter(([, items]) => items.length)
    .map(([table, items]) => ({
      table,
      muts: [
        {
          type: 'upsert',
          keys: items.map((item) => (item as { id: string }).id),
          values: items.map((item) => ({
            owner: user,
            realmId: user,
            ...item,
          })),
        },
      ],
    }));
}
