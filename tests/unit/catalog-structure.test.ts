import { expect, it } from 'vitest';
import {
  canonicalProof,
  checkStructuralIntent,
} from '../../src/lib/catalog/structure-intent';
import { canonicalJson } from '../../src/lib/sync/intents';
import { catalogStructure } from '../../src/lib/catalog/structure';
import {
  captureMoveProof,
  moveItems,
  subtreeIds,
} from '../../src/lib/domain/items';
import { emptyWorkspace, type Item } from '../../src/lib/domain/notes';
import {
  validateSnapshot,
  validateSnapshotStructure,
} from '../../src/lib/domain/validation';
import { uuid } from '../performance/catalog/workload';

function notes(size: number) {
  const snapshot = emptyWorkspace();
  snapshot.items = Array.from({ length: size }, (_, i): Item => ({
    id: uuid(i),
    parentId: i === 0 ? null : uuid(0),
    position: i,
    kind: i === 0 ? 'tree' : 'note',
    createdAt: 1,
    updatedAt: 1,
    done: false,
    markdown: '',
    color: null,
    deletedAt: null,
    restoreParentId: null,
    restoreIndex: null,
  }));
  return snapshot;
}

it('uses catalog proof limits only when explicitly selected', () => {
  const snapshot = notes(20001);
  const root = { scope: 'live', itemId: null } as const;
  const trash = { scope: 'trash', itemId: null } as const;
  const request = {
    operationId: uuid(99999),
    ids: [uuid(0)],
    from: root,
    to: trash,
    beforeFrom: [uuid(0)],
    beforeTo: [],
    afterFrom: [],
    afterTo: [uuid(0)],
  };
  expect(validateSnapshot(snapshot)).toHaveProperty('code', 'invalid_backup');
  expect(validateSnapshotStructure(snapshot)).toHaveProperty(
    'code',
    'invalid_backup',
  );
  expect(() => captureMoveProof(snapshot, request)).toThrow();
  const proof = captureMoveProof(snapshot, request, catalogStructure);
  expect(() => moveItems(snapshot, proof)).toThrow();
  moveItems(snapshot, proof, false, catalogStructure);
  expect(snapshot.items[0].deletedAt).toBe(proof.deletedAt);
  expect(snapshot.items.at(-1)?.parentId).toBe(uuid(0));
});

it('walks a wide parent without spreading the entire child list into call arguments', () => {
  const snapshot = notes(150001);
  const ids = subtreeIds(snapshot, uuid(0));
  expect(ids).toHaveLength(snapshot.items.length);
  expect(ids.at(-1)).toBe(uuid(150000));
});

it('serializes a checked proof in exact canonical key order', () => {
  const snapshot = notes(3);
  const root = { scope: 'live', itemId: null } as const;
  const trash = { scope: 'trash', itemId: null } as const;
  const request = captureMoveProof(
    snapshot,
    {
      operationId: uuid(10),
      ids: [uuid(0)],
      from: root,
      to: trash,
      beforeFrom: [uuid(0)],
      beforeTo: [],
      afterFrom: [],
      afterTo: [uuid(0)],
    },
    catalogStructure,
  );
  const proof = request.proof!;
  checkStructuralIntent({ kind: 'moveItems', request });
  expect(canonicalProof(proof)).toBe(canonicalJson(proof));
  Object.assign(proof.before[0], { extra: true });
  expect(() => checkStructuralIntent({ kind: 'moveItems', request })).toThrow();
});
