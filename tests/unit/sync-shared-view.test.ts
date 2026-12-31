import { describe, expect, it } from 'vitest';
import { projectLibrary } from '../../src/lib/sync/canonical';
import {
  sharedKey,
  type SharedEnvelope,
} from '../../src/lib/sync/confirmation';
import { sameSharedView, sameProjection } from '../../src/lib/sync/shared-view';

const epoch = 'epoch';
const id = (n: number) =>
  'abc00000-0000-0000-0000-' + String(n).padStart(12, '0');
function example(): SharedEnvelope {
  return {
    epoch,
    groupRow: {
      id: 'note-groups:' + epoch,
      epoch,
      ['m_favorites_' + id(1)]: 1,
    },
    notes: [1, 2, 3].map((n) => ({
      id: id(n),
      epoch,
      kind: 'note',
      markdown: 'é\r\n📝\u0000' + n,
      done: false,
      color: null,
      createdAt: 1,
      updatedAt: 2,
      placement: {
        parentId: null,
        deletedAt: n === 3 ? 2 : null,
        restoreParentId: null,
        restoreIndex: null,
      },
    })),
    orders: [
      {
        id: 'root:live',
        epoch,
        parentId: null,
        scope: 'live',
        ids: [id(1), id(2)],
      },
      { id: 'root:trash', epoch, parentId: null, scope: 'trash', ids: [id(3)] },
    ],
    purges: [4, 5].map((n) => ({ epoch, id: id(n), purgedAt: 10 })),
  };
}
function project(view: SharedEnvelope) {
  return projectLibrary(
    view.notes,
    view.orders,
    view.purges,
    view.epoch,
    view.groupRow,
  );
}
describe('shared confirmation equality', () => {
  it('ignores transport order and object property order without changing either input', () => {
    const a = example(),
      b = example();
    b.notes.reverse();
    b.orders.reverse();
    b.purges.reverse();
    b.notes[0] = Object.fromEntries(
      Object.entries(b.notes[0]).reverse(),
    ) as (typeof b.notes)[number];
    const before = structuredClone([a, b]);
    expect(sharedKey(a)).toBe(sharedKey(b));
    expect(sameSharedView(a, b)).toBe(true);
    expect(sameProjection(project(a), project(b))).toBe(true);
    expect([a, b]).toEqual(before);
  });

  const changes: Record<string, (v: SharedEnvelope) => void> = {
    epoch: (v) => (v.epoch = 'other'),
    spelling: (v) => (v.notes[1].id = v.notes[1].id.toUpperCase()),
    source: (v) => (v.notes[2].markdown = 'é\r\n📝\u00009'),
    normalization: (v) =>
      (v.notes[0].markdown = v.notes[0].markdown.normalize('NFD')),
    placement: (v) => (v.notes[2].placement.restoreIndex = 1),
    time: (v) => (v.notes[1].createdAt = 0),
    completion: (v) => (v.notes[0].done = true),
    groups: (v) => (v.groupRow = undefined),
    purge: (v) => v.purges[1].purgedAt++,
    missing: (v) => v.purges.pop(),
    order: (v) => v.orders[0].ids.reverse(),
    repeated: (v) => v.orders[0].ids.push(id(2)),
    extra: (v) => v.orders[0].ids.push(id(9)),
  };
  it.each(Object.keys(changes))(
    'rejects a raw %s change in either direction',
    (key) => {
      const a = example(),
        b = example();
      changes[key](b);
      expect(sharedKey(a)).not.toBe(sharedKey(b));
      expect(sameSharedView(a, b)).toBe(false);
      expect(sameSharedView(b, a)).toBe(false);
    },
  );
  it('rejects duplicate row identities, even if both copies have the same defect', () => {
    const a = example();
    a.notes[1] = a.notes[0];
    expect(sameSharedView(a, structuredClone(a))).toBe(false);
  });
  it('checks the raw order even when the projection ignores a missing note', () => {
    const a = example(),
      b = example();
    changes.extra(b);
    expect(sameProjection(project(a), project(b))).toBe(true);
    expect(sameSharedView(a, b)).toBe(false);
  });
  it('also compares the exact projected items and purge sequence', () => {
    const a = project(example());
    for (const edit of [
      (v: typeof a) => v.items.reverse(),
      (v: typeof a) => (v.items[2].markdown += ' '),
      (v: typeof a) => v.items[0].position++,
      (v: typeof a) => v.purgedIds.reverse(),
    ]) {
      const b = structuredClone(a);
      edit(b);
      expect(sameProjection(a, b)).toBe(false);
    }
  });
});
