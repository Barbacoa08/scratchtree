import type { RemoteLibrary, SharedEnvelope } from './confirmation';
import { canonicalJson } from './intents';

// Only compare validated note, placement, order, purge, and projected item
// fields. Nested values are limited to the placement record or the sequence
// of IDs in an order. Keep the exact Markdown out of comparison strings.
function sameFields(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b))
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((id, i) => id === b[i])
    );
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) =>
        Object.hasOwn(b, key) &&
        sameFields(
          (a as Record<string, unknown>)[key],
          (b as Record<string, unknown>)[key],
        ),
    )
  );
}

// Outer row order depends on the transport. An order row's own sequence,
// including stale IDs ignored by the projection, is part of the evidence.
function sameTable(a: { id: string }[], b: { id: string }[]) {
  if (a.length !== b.length) return false;
  const remaining = new Map(a.map((row) => [row.id, row]));
  if (remaining.size !== a.length) return false;
  for (const row of b) {
    const expected = remaining.get(row.id);
    if (!expected || !sameFields(expected, row)) return false;
    remaining.delete(row.id);
  }
  return remaining.size === 0;
}

export function sameSharedView(a: SharedEnvelope, b: SharedEnvelope) {
  return (
    a.epoch === b.epoch &&
    canonicalJson(a.groupRow) === canonicalJson(b.groupRow) &&
    sameTable(a.purges, b.purges) &&
    sameTable(a.orders, b.orders) &&
    sameTable(a.notes, b.notes)
  );
}

type Projected = Pick<RemoteLibrary, 'items' | 'purgedIds'>;
export function sameProjection(a: Projected, b: Projected) {
  return (
    a.purgedIds.length === b.purgedIds.length &&
    a.purgedIds.every((id, i) => id === b.purgedIds[i]) &&
    a.items.length === b.items.length &&
    a.items.every((item, i) => sameFields(item, b.items[i]))
  );
}
