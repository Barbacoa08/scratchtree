// A live move changes the root edge and two sibling orders. Every descendant
// stays attached, and neither ancestry may cross a deletion marker. Include
// both complete sibling lists and the exact ancestors that prove this. Never
// use this projection for a Trash transition, purge, or full replacement.
import Dexie from 'dexie';
import type { Location, Item, WorkspaceSnapshot } from '../domain/notes';
import {
  ChangedHistory,
  type HistoryRequest,
} from '../domain/workspace-history';
import {
  exactKey,
  ownerKey,
  type CatalogDatabase,
  type Header,
  type Manifest,
  type Order,
} from './database';
import { catalogStructure } from './structure';
import { rootIndex } from './root-index';
import { integer } from './transfer-validation';
import { MAX_SOURCE } from '../domain/notes';

function requireLive(ok: unknown): asserts ok {
  if (!ok) throw new ChangedHistory();
}

export function historyOwners(request: HistoryRequest) {
  const { edit } = request;
  if (request.deletion || edit.subtrees || edit.ids.length !== 1) return;
  const [id] = edit.ids;
  const before = edit.placements.before,
    after = edit.placements.after;
  if (before.length !== 1 || after.length !== 1) return;
  const from = before[0].placement.parentId,
    to = after[0].placement.parentId;
  if (
    from === to ||
    (edit.promotedDestination && edit.promotedDestination !== to)
  )
    return;
  for (const side of ['before', 'after'] as const) {
    const groups = edit.groups[side];
    const [{ id: target, placement }] = edit.placements[side];
    if (
      target !== id ||
      placement.deletedAt !== null ||
      placement.restoreParentId !== null ||
      placement.restoreIndex !== null ||
      groups.length !== 2 ||
      ![from, to].every((parent) =>
        groups.some(
          (g) => g.location.scope === 'live' && g.location.itemId === parent,
        ),
      )
    )
      return;
  }
  return [from, to].map((itemId) => ({ scope: 'live' as const, itemId }));
}

export async function liveMoveRows(
  db: CatalogDatabase,
  m: Manifest,
  from: Location,
  to: Location,
) {
  requireLive(
    m.profile.kind === 'local' &&
      from.scope === 'live' &&
      to.scope === 'live' &&
      from.itemId !== to.itemId,
  );
  const epoch = m.epoch;
  const owners = [ownerKey(from), ownerKey(to)];
  const orders = new Map<string, Order>();
  const headers = new Map<string, Header>();
  const items: Item[] = [];
  const lookedUp = new Map<string, Promise<Order | undefined>>();
  function order(owner: string) {
    let read = lookedUp.get(owner);
    if (!read) {
      read = db.orders.get([epoch, owner]).then((row) => {
        if (row)
          requireLive(
            row.epoch === epoch &&
              row.owner === owner &&
              Array.isArray(row.ids) &&
              row.ids.length > 0 &&
              row.ids.length <= m.items &&
              (row.positions === undefined ||
                (Array.isArray(row.positions) &&
                  row.positions.length === row.ids.length)),
          );
        return row;
      });
      lookedUp.set(owner, read);
    }
    return read;
  }
  function add(
    h: Header | undefined,
    id: string,
    owner: string,
    position: number,
  ) {
    requireLive(
      h &&
        h.epoch === epoch &&
        h.id === id &&
        h.key === exactKey(id) &&
        (h.parentId ?? 'root:live') === owner &&
        h.deletedAt === null &&
        h.restoreParentId === null &&
        h.restoreIndex === null &&
        !headers.has(id) &&
        !Object.hasOwn(h, 'position') &&
        !Object.hasOwn(h, 'markdown') &&
        integer(h.version) &&
        h.version <= m.revision &&
        integer(h.bytes) &&
        h.bytes <= MAX_SOURCE &&
        typeof h.title === 'string',
    );
    headers.set(id, h);
    const {
      epoch: _epoch,
      key: _key,
      bytes: _bytes,
      title: _title,
      version: _version,
      sourceVersion: _sourceVersion,
      ...meta
    } = h;
    items.push({ ...meta, position, markdown: '' });
  }
  // Match both root orders against the sparse index maintained by header
  // writes. The full export validation also checks physical rows and totals.
  async function rootRows(live: Order | undefined) {
    const trash = await order('root:trash');
    const remainingLive = new Set(live?.ids);
    const remainingTrash = new Set(trash?.ids);
    requireLive(
      remainingLive.size === (live?.ids.length ?? 0) &&
        remainingTrash.size === (trash?.ids.length ?? 0) &&
        remainingLive.size + remainingTrash.size <= m.items,
    );
    const rows = new Map<string, Header>();
    let after = '';
    for (;;) {
      const limit = Math.min(512, remainingLive.size + remainingTrash.size + 1);
      const page = await db.headers
        .where(rootIndex)
        .between([epoch, after], [epoch, Dexie.maxKey], false, true)
        .limit(limit)
        .toArray();
      for (const header of page) {
        requireLive(
          header.epoch === epoch &&
            header.key === exactKey(header.id) &&
            header.key > after &&
            header.parentId === null,
        );
        if (header.deletedAt === null) {
          requireLive(remainingLive.delete(header.id));
          rows.set(header.id, header);
        } else {
          requireLive(
            integer(header.deletedAt) && remainingTrash.delete(header.id),
          );
        }
        after = header.key;
      }
      if (page.length < limit) break;
    }
    requireLive(!remainingLive.size && !remainingTrash.size);
    return rows;
  }
  for (const owner of owners) {
    const row = await order(owner);
    const roots = owner === 'root:live' ? await rootRows(row) : undefined;
    if (!roots)
      requireLive(
        (row?.ids.length ?? 0) ===
          (await db.headers
            .where('[epoch+parentId]')
            .equals([epoch, owner])
            .count()),
      );
    if (!row) continue;
    orders.set(owner, row);
    let last = -1;
    for (let start = 0; start < row.ids.length; start += 512) {
      const ids = row.ids.slice(start, start + 512);
      const rows = roots
        ? ids.map((id) => roots.get(id))
        : await db.headers.bulkGet(ids.map((id) => [epoch, exactKey(id)]));
      for (const [i, id] of ids.entries()) {
        const rank = row.positions ? row.positions[start + i] : start + i;
        requireLive(integer(rank) && rank > last);
        last = rank;
        add(rows[i], id, owner, rank);
      }
    }
  }
  for (const loc of [from, to]) {
    let id = loc.itemId;
    const visited = new Set<string>();
    while (id !== null) {
      requireLive(!visited.has(id) && visited.size < m.items);
      visited.add(id);
      let h = headers.get(id);
      if (!h) {
        h = await db.headers.get([epoch, exactKey(id)]);
        requireLive(h);
        const parent = h.parentId ?? 'root:live';
        const row = await order(parent);
        requireLive(row && !orders.has(parent));
        const i = row.ids.indexOf(id);
        requireLive(i >= 0 && row.ids.lastIndexOf(id) === i);
        const rank = row.positions ? row.positions[i] : i;
        requireLive(integer(rank));
        add(h, id, parent, rank);
      }
      id = h.parentId;
    }
  }
  requireLive(items.length <= m.items);
  const snapshot: WorkspaceSnapshot = { items, drafts: [], undoDeleteIds: [] };
  catalogStructure.validate(snapshot);
  return { snapshot, owners, orders, headers };
}
