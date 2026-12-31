import { describe, expect, it, vi } from 'vitest';
import { prepareIncoming } from '../../src/lib/catalog/cloud-apply';
import { mergeIncomingShared } from '../../src/lib/catalog/cloud-merge';
import type { SharedCatalog } from '../../src/lib/catalog/cloud-protocol';
import type { CatalogDatabase, Manifest } from '../../src/lib/catalog/database';
import { MAX_SOURCE } from '../../src/lib/domain/notes';
import type { RecoveryRecord } from '../../src/lib/sync/backup';
import { item } from '../fixtures/items';

const parentId = 'dafecafe-0000-4000-8000-000000000001';
const childId = 'dafecafe-0000-4000-8000-000000000002';
const nestedId = 'dafecafe-0000-4000-8000-000000000003';
const otherId = 'dafecafe-0000-4000-8000-000000000004';
const parent = item({ id: parentId, kind: 'tree', deletedAt: 10 });
const child = item({
  id: childId,
  parentId,
  kind: 'tree',
  markdown: 'Édit local\r\n',
});
const nested = item({ id: nestedId, parentId: childId, markdown: 'Nested' });
const purged = {
  items: [],
  purges: [{ id: parentId, purgedAt: 9_000 }],
};

function catalog(...items: SharedCatalog['items']): SharedCatalog {
  return { items, purges: [] };
}

describe('incoming Catalog Trash purge', () => {
  it('flags offline edits and held text for device recovery without resurrecting notes', () => {
    const base = catalog(parent, child);
    const remote = {
      ...purged,
      purges: [...purged.purges, { id: childId, purgedAt: 9_000 }],
    };
    const local = catalog({ ...parent, markdown: 'Local edit\r\n' }, child);
    const held = new Set([childId]);

    expect(mergeIncomingShared(base, local, remote, held)).toEqual({
      shared: remote,
      recoverySourceIds: new Set([parentId, childId]),
    });
    expect(mergeIncomingShared(base, base, remote)).toEqual({
      shared: remote,
      recoverySourceIds: new Set(),
    });
  });

  it('archives every source of a truly unpublished subtree without a child purge fact', () => {
    const base = catalog({ ...parent, kind: 'note' });
    const local = catalog(parent, child, nested);

    expect(mergeIncomingShared(base, local, purged)).toEqual({
      shared: purged,
      recoverySourceIds: new Set([childId, nestedId]),
    });
    expect(local.items).toEqual([parent, child, nested]);
  });

  it('keeps an already shared child detached by the remote writer', () => {
    const base = catalog(parent, child);
    const remote = {
      ...purged,
      items: [{ ...child, parentId: null, deletedAt: 15 }],
    };
    const local = catalog(parent, { ...child, markdown: 'New saved source' });

    expect(mergeIncomingShared(base, local, remote)).toEqual({
      shared: {
        ...remote,
        items: [{ ...remote.items[0], markdown: 'New saved source' }],
      },
      recoverySourceIds: new Set(),
    });
  });

  it('keeps a changed local Trash path as a structural conflict', () => {
    const base = catalog(parent);
    const local = catalog({ ...parent, deletedAt: null }, child);

    expect(() => mergeIncomingShared(base, local, purged)).toThrow();
  });

  it('keeps a changed local sibling order as a structural conflict', () => {
    const sibling = item({ id: otherId, deletedAt: 10, position: 1 });
    const base = catalog(parent, sibling);
    const local = catalog(
      { ...parent, position: 1 },
      { ...sibling, position: 0 },
      child,
    );
    const remote = { ...purged, items: [sibling] };

    expect(() => mergeIncomingShared(base, local, remote)).toThrow();
  });

  it('keeps a moved established note in an unpublished subtree as a conflict', () => {
    const other = item({ id: otherId });
    const base = catalog(parent, other);
    const local = catalog(parent, child, { ...other, parentId: childId });
    const remote = { ...purged, items: [other] };

    expect(() => mergeIncomingShared(base, local, remote)).toThrow();
  });

  it('keeps a different remote identity spelling as a conflict', () => {
    const base = catalog(parent);
    const local = catalog(parent, child);
    const remote = {
      ...purged,
      items: [{ ...child, id: childId.toUpperCase(), parentId: null }],
    };

    expect(() => mergeIncomingShared(base, local, remote)).toThrow();
  });

  it('requires recovery space before offering to activate a purge', async () => {
    const captured: Manifest = {
      key: 'active',
      epoch: otherId,
      profile: { kind: 'local' },
      items: 1,
      bytes: 0,
      drafts: 0,
      draftBytes: 0,
      purges: 0,
      revision: 8,
      sequence: 8,
      pending: 0,
      undoDeleteIds: [],
    };
    const markdown = '\u0000'.repeat(MAX_SOURCE);
    const recovery = Array.from({ length: 6 }, (): RecoveryRecord => ({
      id: crypto.randomUUID(),
      kind: 'source',
      itemId: parentId,
      markdown,
      originEpoch: captured.epoch,
      reason: 'detached-conflict',
      recordedAt: 100,
    }));
    const transaction = vi.fn();
    const activate = vi.fn();
    async function* empty() {}

    await expect(
      prepareIncoming(
        { transaction } as unknown as CatalogDatabase,
        captured,
        catalog(parent),
        {
          shared: purged,
          items: empty(),
          drafts: empty(),
          recovery,
          undoDeleteIds: [],
        },
        activate,
      ),
    ).rejects.toThrow('Review competing note changes.');
    expect(transaction).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });
});
