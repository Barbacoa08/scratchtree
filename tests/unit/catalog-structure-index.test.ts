import { expect, it, vi } from 'vitest';
import {
  catalogStructure,
  structuralOrders,
} from '../../src/lib/catalog/structure';
import { TransferValidation } from '../../src/lib/catalog/transfer-validation';
import { scopeIndex } from '../../src/lib/domain/hierarchy';
import {
  applyInitialStructure,
  captureMoveProof,
} from '../../src/lib/domain/items';
import { emptyWorkspace } from '../../src/lib/domain/notes';
import {
  applyCapturedHistory,
  captureHistoryEdit,
  ChangedHistory,
} from '../../src/lib/domain/workspace-history';
import { item } from '../fixtures/items';

const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const branch = 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB';
const note = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

it('validates catalog orders without deriving a time-dependent Trash summary', () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(365 * 86400000);
  try {
    const parent = item({ id: root, kind: 'tree', deletedAt: 0 });
    const child = item({ id: branch, parentId: root });
    const snapshot = { ...emptyWorkspace(), items: [parent, child] };
    expect(structuralOrders(snapshot, 'epoch')).toEqual([
      { epoch: 'epoch', owner: 'root:trash', ids: [root] },
      { epoch: 'epoch', owner: root, ids: [branch] },
    ]);
    expect(clock).not.toHaveBeenCalled();

    const transfer = new TransferValidation({ undoDeleteIds: [] });
    transfer.accept(['item', parent]);
    transfer.accept(['item', child]);
    expect(transfer.validateTransfer('epoch').summary).toMatchObject({
      expiredTrash: true,
      trash: 2,
    });
  } finally {
    clock.mockRestore();
  }
});

it('resolves exact inherited Trash from child-first input through multiple deletion records', () => {
  const items = [
    item({ id: note, parentId: branch }),
    item({ id: branch, kind: 'tree', parentId: root, deletedAt: 0 }),
    item({ id: root, kind: 'tree', deletedAt: 1 }),
  ];
  expect(scopeIndex(items)).toEqual(
    new Map([
      [root, 'trash'],
      [branch, 'trash'],
      [note, 'trash'],
    ]),
  );
  expect(() =>
    scopeIndex([
      { ...items[0], parentId: branch.toLowerCase() },
      ...items.slice(1),
    ]),
  ).toThrow('Invalid parent note.');
});

it('rejects cycles and non-tree ancestors behind an explicit Trash deletion', () => {
  const deleted = item({
    id: branch,
    kind: 'tree',
    parentId: root,
    deletedAt: 0,
  });
  expect(() =>
    scopeIndex([deleted, item({ id: root, kind: 'tree', parentId: branch })]),
  ).toThrow('Note cycle.');
  expect(() => scopeIndex([deleted, item({ id: root })])).toThrow(
    'Invalid parent note.',
  );
});

it('checks unrelated proof rows and exact sibling orders for a live move and its history', () => {
  const unrelated = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const snapshot = {
    ...emptyWorkspace(),
    items: [
      item({ id: root, kind: 'tree' }),
      item({ id: branch, position: 1, kind: 'tree' }),
      item({ id: unrelated, position: 2 }),
      item({ id: note, parentId: root, markdown: '> **雪**\r\n' }),
    ],
  };
  const request = captureMoveProof(
    snapshot,
    {
      from: { scope: 'live', itemId: root },
      to: { scope: 'live', itemId: branch },
      ids: [note],
      beforeFrom: [note],
      beforeTo: [],
      afterFrom: [],
      afterTo: [note],
    },
    catalogStructure,
  );
  for (const side of ['before', 'after'] as const) {
    const incorrect = structuredClone(request);
    const row = incorrect.proof?.[side].find((row) => row.id === unrelated);
    if (!row) throw Error('Expected the unrelated proof row.');
    row.position++;
    expect(() =>
      applyInitialStructure(structuredClone(snapshot), incorrect),
    ).toThrow();
  }
  const moved = structuredClone(snapshot);
  applyInitialStructure(moved, request);
  const { proof } = request;
  if (!proof) throw Error('Expected a complete move proof.');
  const edit = captureHistoryEdit(proof.before, proof.after, [note]);
  if (!edit) throw Error('Expected a history entry.');
  expect(edit.subtrees).toBeNull();
  const undo = {
    id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    actionId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    edit,
    direction: 'undo' as const,
    deletion: false,
  };
  const changed = structuredClone(moved);
  Object.assign(changed.items[2], { parentId: branch });
  expect(() => applyCapturedHistory(changed, undo, false)).toThrow(
    ChangedHistory,
  );
  applyCapturedHistory(moved, undo, false);
  expect(moved.items[3]).toMatchObject({
    parentId: root,
    position: 0,
    markdown: snapshot.items[3].markdown,
  });
  applyCapturedHistory(moved, { ...undo, direction: 'redo' }, false);
  expect(moved.items[3]).toMatchObject({
    parentId: branch,
    position: 0,
    markdown: snapshot.items[3].markdown,
  });
});

it('keeps inherited Trash age on reorder and carries the earlier date across Trash trees', () => {
  const sibling = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const snapshot = {
    ...emptyWorkspace(),
    items: [
      item({ id: root, kind: 'tree', deletedAt: 100, restoreIndex: 0 }),
      item({
        id: branch,
        position: 1,
        kind: 'tree',
        deletedAt: 200,
        restoreIndex: 1,
      }),
      item({ id: note, parentId: root }),
      item({ id: sibling, parentId: root, position: 1 }),
    ],
  };
  const from = { scope: 'trash', itemId: root } as const;
  const order = [note, sibling],
    reordered = [sibling, note];
  const reorder = captureMoveProof(
    snapshot,
    {
      from,
      to: from,
      ids: [note],
      beforeFrom: order,
      beforeTo: order,
      afterFrom: reordered,
      afterTo: reordered,
    },
    catalogStructure,
  );
  applyInitialStructure(snapshot, reorder);
  expect(snapshot.items[2]).toMatchObject({
    position: 1,
    deletedAt: null,
    restoreIndex: null,
  });
  const move = captureMoveProof(
    snapshot,
    {
      from,
      to: { scope: 'trash', itemId: branch },
      ids: [note],
      beforeFrom: reordered,
      beforeTo: [],
      afterFrom: [sibling],
      afterTo: [note],
    },
    catalogStructure,
  );
  applyInitialStructure(snapshot, move);
  expect(snapshot.items[2]).toMatchObject({
    parentId: branch,
    deletedAt: 100,
    restoreParentId: root,
    restoreIndex: 1,
  });
});
