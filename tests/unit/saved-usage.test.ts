import { expect, it } from 'vitest';
import { SessionProjection } from '../../src/lib/catalog/session-projection';
import { readSavedUsage } from '../../src/lib/domain/saved-usage';
import {
  emptyWorkspace,
  type WorkspaceSnapshot,
} from '../../src/lib/domain/notes';
import { item } from '../fixtures/items';

const root = { scope: 'live', itemId: null } as const;
const tree = '12345678-1234-4567-8123-123456789abc';

function workspace(): WorkspaceSnapshot {
  return {
    ...emptyWorkspace(),
    items: [
      item({ id: tree, kind: 'tree', deletedAt: 1, markdown: 'é' }),
      item({
        id: '12345678-1234-4567-8123-123456789abd',
        parentId: tree,
        markdown: '🐈\r\n',
      }),
      item({ id: '12345678-1234-4567-8123-123456789abe', markdown: 'a\n' }),
    ],
    drafts: [
      { key: 'compose', markdown: 'Unsaved', revision: 1, updatedAt: 1 },
    ],
    undoDeleteIds: [tree],
  };
}

it('counts exact saved UTF-8 bytes and includes inherited Trash in local usage', async () => {
  const full = workspace();
  expect(await readSavedUsage(full, false)).toEqual({
    localBytes: 10,
    trashBytes: 0,
  });
  expect(await readSavedUsage(full)).toEqual({ localBytes: 10, trashBytes: 8 });
  expect(await readSavedUsage(emptyWorkspace())).toEqual({
    localBytes: 0,
    trashBytes: 0,
  });
});

it('provides complete Session usage from a page and treats a detached page as unknown', async () => {
  const full = workspace();
  const previous = new SessionProjection(full, 'saved', 1, 1);
  const page = previous.show(root);
  expect(page.items).toHaveLength(1);
  expect(await readSavedUsage(page)).toEqual({ localBytes: 10, trashBytes: 8 });
  expect(await readSavedUsage(structuredClone(page))).toBeUndefined();
  const edited = workspace();
  edited.items[1].markdown = 'x';
  edited.items[0].deletedAt = null;
  edited.items[2].position = 1;
  edited.undoDeleteIds = [];
  const updated = new SessionProjection(edited, 'saved', 2, 2, previous).show(
    root,
  );
  expect(await readSavedUsage(updated)).toEqual({
    localBytes: 5,
    trashBytes: 0,
  });
  expect(await readSavedUsage(page)).toEqual({ localBytes: 10, trashBytes: 8 });
});
