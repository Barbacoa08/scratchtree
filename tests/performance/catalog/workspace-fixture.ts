import { composeKey } from '../../../src/lib/domain/hierarchy';
import type { Item } from '../../../src/lib/domain/notes';
import type { CatalogDatabase } from '../../../src/lib/catalog/database';
import { stageLibrary } from './transfer';
import { profile, uuid } from './workload';

export function workspaceFixture(db: CatalogDatabase, largePins = false) {
  const items: Item[] = Array.from({ length: 602 }, (_, i) => ({
    id: uuid(i),
    kind: i < 2 ? 'tree' : 'note',
    parentId: i < 2 ? null : uuid(i % 2),
    position: i < 2 ? i : Math.floor((i - 2) / 2),
    markdown:
      i < 2
        ? 'Folder ' + i
        : 'Row ' +
          i +
          ' 雪' +
          (i % 4 === 0
            ? '\n**Details**\n- one\n- two'
            : '\n' + 'word '.repeat(230)),
    deletedAt: null,
    restoreParentId: null,
    restoreIndex: null,
    color: null,
    done: false,
    createdAt: i + 1,
    updatedAt: i + 1,
  }));
  for (const n of [2, 4]) items[n].markdown += '\ndeletionpair';
  const favorites = [uuid(150)];
  if (largePins) {
    for (let i = 230; i < 242; i++) {
      items[i].markdown = 'Pinned ' + i + '\n' + 'a'.repeat(768 * 1024);
      if (i % 2) items[i].kind = 'tree';
      else favorites.push(items[i].id);
    }
  }
  const draft = (key: string, markdown: string) => ({
    key,
    markdown,
    revision: 4,
    updatedAt: 705,
  });
  return stageLibrary(
    db,
    profile,
    {
      items,
      drafts: [
        draft(composeKey(uuid(0)), 'First draft'),
        draft(composeKey(uuid(1)), 'Second draft'),
        draft(uuid(598), 'Edit draft'),
      ],
      groups: [{ id: 'favorites', name: 'Favorites', itemIds: favorites }],
      purgedIds: [],
      undoDeleteIds: [],
    },
    null,
  );
}
