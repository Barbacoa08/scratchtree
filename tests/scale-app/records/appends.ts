import { scopeIndex } from '../../../src/lib/domain/hierarchy';
import type { Item } from '../../../src/lib/domain/notes';
import { equal } from '../../../src/lib/catalog/cloud-journal';
import { mergeIncomingShared } from '../../../src/lib/catalog/cloud-merge';
import {
  type SharedCatalog,
  validateShared,
} from '../../../src/lib/catalog/cloud-protocol';

// Two devices may append different notes to the same live stream while
// disconnected. Only combine pure appends. Preserve every cloud position
// and the relative order of the returning device's new notes.
export function mergeRecords(
  base: SharedCatalog,
  local: SharedCatalog,
  remote: SharedCatalog,
  held: ReadonlySet<string> = new Set(),
) {
  const ordinary = () => mergeIncomingShared(base, local, remote, held);
  if (
    held.size ||
    local.items.length <= base.items.length ||
    remote.items.length <= base.items.length
  )
    return ordinary();
  const validation = '00000000-0000-4000-8000-000000000000';
  for (const catalog of [base, local, remote])
    validateShared(catalog, validation);
  const original = new Map(base.items.map((item) => [item.id, item]));
  const live = scopeIndex(base.items);
  function appended(catalog: SharedCatalog) {
    if (
      !equal(catalog.purges, base.purges) ||
      !equal(catalog.groups ?? [], base.groups ?? []) ||
      // The coordinator has fenced replacements and passed only note
      // contents on either side. Only the saved baseline has a marker.
      catalog.generation !== undefined
    )
      return;
    const added: Item[] = [];
    for (const item of catalog.items) {
      const before = original.get(item.id);
      if (before) {
        if (!equal(before, item)) return;
      } else added.push(item);
    }
    if (added.length !== catalog.items.length - original.size) return;
    return added.sort((a, b) => a.position - b.position);
  }
  const a = appended(local),
    b = appended(remote);
  if (!a || !b) return ordinary();
  const parent = a[0].parentId;
  if (parent !== null && live.get(parent) !== 'live') return ordinary();
  let last = -1;
  for (const item of base.items)
    if (item.parentId === parent && item.deletedAt === null)
      last = Math.max(last, item.position);
  if (
    ![a, b].every((items) =>
      items.every(
        (item, i) =>
          item.parentId === parent &&
          item.kind === 'note' &&
          item.deletedAt === null &&
          item.position === last + i + 1,
      ),
    )
  )
    return ordinary();
  const published = new Set(b.map((item) => item.id.toLowerCase()));
  if (a.some((item) => published.has(item.id.toLowerCase()))) return ordinary();
  const shared = {
    ...remote,
    items: [
      ...remote.items,
      ...a.map((item) => ({ ...item, position: item.position + b.length })),
    ],
  };
  validateShared(shared, validation);
  return { shared, recoverySourceIds: new Set<string>() };
}
