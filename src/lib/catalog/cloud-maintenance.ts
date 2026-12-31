import { expiredTrashIds } from '../domain/trash-retention';
import { pruneGroupMemberships } from '../domain/groups';
import { composeOwner } from '../domain/hierarchy';
import { LIMITS } from './database';
import type { SharedCatalog } from './cloud-protocol';
import { check, integer } from './transfer-validation';

// Plan only from shared content that the server and the local editor agree on.
// Preserve positions, timestamps, unrelated Trash records, and all old facts.
export function expiredCatalogTrash(
  shared: SharedCatalog,
  serverTime: number,
  drafts: readonly string[],
): SharedCatalog | undefined {
  check(integer(serverTime) && serverTime > 0);
  const protectedIds = new Set(
    drafts.map((key) => composeOwner(key)?.ownerId ?? key),
  );
  // Descendants come first, so even a partial batch cannot orphan a child.
  const count = Math.min(4096, LIMITS.purges - shared.purges.length);
  if (count <= 0) return;
  const removed = expiredTrashIds(shared.items, serverTime, protectedIds).slice(
    0,
    count,
  );
  if (!removed.length) return;
  const ids = new Set(removed);
  const next: SharedCatalog = {
    ...shared,
    items: shared.items
      .filter((item) => !ids.has(item.id))
      .map((item) =>
        item.restoreParentId && ids.has(item.restoreParentId)
          ? { ...item, restoreParentId: null }
          : item,
      ),
    purges: [
      ...shared.purges,
      ...removed.map((id) => ({ id, purgedAt: serverTime })),
    ],
  };
  pruneGroupMemberships(next, ids);
  return next;
}
