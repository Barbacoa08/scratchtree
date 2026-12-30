import { expect, it } from 'vitest';
import { SessionProjection } from '../../src/lib/catalog/session-projection';
import {
  composeKey,
  itemLabel,
  navigationEntries,
  scopeIndex,
} from '../../src/lib/domain/hierarchy';
import { validateSnapshot } from '../../src/lib/domain/validation';
import type { WorkspaceSnapshot } from '../../src/lib/domain/notes';
import { item } from '../fixtures/items';

const root = { scope: 'live', itemId: null } as const;
const trash = { scope: 'trash', itemId: null } as const;
const epoch = 'wire epoch 雪/2';
const id = (n: number) =>
  'ABCD1234-1234-4567-8123-' + String(n).padStart(12, '0');
const tree = id(200);
const branch = id(201);
const result = { id: id(202), parentId: branch };
const deleted = id(203);
const inherited = id(204);
const draft = (key: string) => ({
  key,
  markdown: 'Draft for ' + key,
  revision: 7,
  updatedAt: 1,
});
function library(): WorkspaceSnapshot {
  return {
    items: [
      item({
        id: tree,
        kind: 'tree',
        position: 200,
        markdown: '🌳'.repeat(35) + '\r\nbody',
      }),
      item({ id: branch, kind: 'tree', parentId: tree, done: true }),
      item({ ...result, markdown: '  Saved \nother' }),
      item({
        id: deleted,
        kind: 'tree',
        position: 1,
        deletedAt: 9,
        restoreIndex: 0,
      }),
      item({ id: inherited, parentId: deleted }),
      item({ id: id(205), deletedAt: 10, restoreIndex: 1 }),
      ...Array.from({ length: 140 }, (_, position) =>
        item({ id: id(position), position, markdown: String(position) }),
      ).reverse(),
    ],
    groups: [
      {
        id: 'favorites',
        name: 'Favorites',
        itemIds: [tree, inherited, result.id],
      },
    ],
    drafts: [
      'compose',
      'compose:trash',
      composeKey(tree),
      id(0),
      id(120),
      result.id,
    ].map(draft),
    undoDeleteIds: [deleted, id(205)],
  };
}
const project = (full = library(), generation = 3) =>
  new SessionProjection(full, epoch, generation, 2);
const keys = (s: WorkspaceSnapshot) => s.drafts.map(({ key }) => key).sort();
const ids = (s: WorkspaceSnapshot) => s.items.map(({ id }) => id);

it('projects complete orders and sidebar labels without revealing off-page bodies or drafts', () => {
  const full = library();
  const original = structuredClone(full);
  const p = project(full);
  const page = p.show(root);
  expect(page.window).toMatchObject({
    epoch,
    generation: 3,
    revision: 2,
    location: root,
    order: [...Array.from({ length: 140 }, (_, i) => id(i)), tree],
    trash: [id(205), deleted],
  });
  expect(ids(page)).toEqual(page.window!.order.slice(0, 40));
  expect(keys(page)).toEqual([id(0), 'compose']);
  expect(page.groups).toEqual(full.groups);
  expect(page.undoDeleteIds).toEqual(full.undoDeleteIds);
  const pins = page.window!.navigation!;
  expect(pins.map((pin) => pin.id).sort()).toEqual([
    tree,
    branch,
    result.id,
    deleted,
    inherited,
  ]);
  for (const pin of pins) {
    expect(pin).not.toHaveProperty('markdown');
    expect(pin.label).toBe(
      itemLabel(full.items.find((row) => row.id === pin.id)!),
    );
  }
  expect(scopeIndex(navigationEntries(page)).get(inherited)).toBe('trash');
  expect(keys(p.show(trash))).toEqual(['compose:trash']);
  expect(keys(p.show({ ...root, itemId: tree }))).toEqual([composeKey(tree)]);
  expect(p.full).toEqual(original);
  expect(() => project(page)).toThrow();
});

it('supports a valid V8 sidebar larger than 1,024 entries', () => {
  const full = library();
  for (let n = 300; n < 1500; n++)
    full.items.push(item({ id: id(n), kind: 'tree', position: n }));
  expect(validateSnapshot(full)).toBe(full);
  const page = project(full).show(root, { focus: 'tail' });
  expect(page.window!.navigation).toHaveLength(1205);
  expect(ids(page).at(-1)).toBe(id(1499));
  expect(page.items).toHaveLength(40);
});

it('distinguishes an exact reveal from a stale hint and rejects invalid ownership', () => {
  const p = project();
  expect(ids(p.show(root, { focus: id(120) }))).toContain(id(120));
  expect(ids(p.show(root, { hint: result.id }))[0]).toBe(id(0));
  expect(() => p.show(root, { focus: result.id })).toThrow();
  expect(() => p.show({ ...root, itemId: id(0) })).toThrow();
  expect(() => p.show({ ...trash, itemId: branch })).toThrow();
  const page = p.show(root, { shown: [id(120)] });
  expect(ids(page)).toEqual([id(120)]);
  expect(() => p.hydrate(page, [id(120).toLowerCase()])).toThrow();
  expect(() => p.hydrate(page, [result.id])).toThrow();
  expect(() => p.hydrate(page, [], { ...result, parentId: tree })).toThrow();
  expect(() =>
    p.hydrate(page, [], { id: inherited, parentId: deleted }),
  ).toThrow();
  expect(() => p.hydrate(page, page.window!.order.slice(0, 129))).toThrow();
});

it('admits exactly one hydration for the same presentation, even at an unchanged revision', () => {
  const p = project();
  const page = p.show(root);
  const pending = p.hydrate(page, [id(120)]);
  const winner = p.hydrate(page, [id(90), id(90)]);
  expect(ids(winner.snapshot)).toEqual([id(90)]);
  expect(() => p.hydrate(pending.snapshot, [id(0)])).toThrow();
  winner.accept();
  expect(() => pending.accept()).toThrow();
  expect(() => winner.accept()).toThrow();
  expect(() => p.hydrate(page, [id(0)])).toThrow();
  const late = p.hydrate(winner.snapshot, [id(99)]);
  p.show(root);
  expect(() => late.accept()).toThrow();
  const other = project();
  other.show(root);
  expect(() => other.hydrate(page, [id(0)])).toThrow();
});

it.each([result, { id: id(120), parentId: null }])(
  'preserves the explicit indexed edit $id across paging and a draft-only generation',
  (edit) => {
    const p = project();
    const page = p.show(root, { shown: [id(0)] });
    const start = p.hydrate(page, [], edit);
    expect(ids(start.snapshot).sort()).toEqual([id(0), edit.id]);
    start.accept();
    const scroll = p.hydrate(start.snapshot, [id(111)]);
    scroll.accept();
    const full = library();
    const changed = full.drafts.find(({ key }) => key === edit.id)!;
    changed.revision++;
    changed.markdown = 'New checkpoint';
    const next = project(full, 4);
    const fresh = next.refresh(scroll.snapshot);
    expect(fresh.window).toMatchObject({
      generation: 4,
      revision: 2,
      location: root,
    });
    expect(ids(fresh).sort()).toEqual([id(111), edit.id]);
    expect(fresh.drafts).toContainEqual(changed);
    expect(keys(fresh)).toEqual([edit.id, 'compose']);
    expect(ids(next.hydrate(fresh, [id(112)]).snapshot).sort()).toEqual([
      id(112),
      edit.id,
    ]);
  },
);

it('drops stale edits, keeps surviving visible rows, and resets to Root on replacement', () => {
  const page = project().show(root, {
    shown: [id(100), id(101)],
    edit: result,
  });
  const full = library();
  Object.assign(
    full.items.find((row) => row.id === result.id)!,
    { parentId: null, position: 300 },
  );
  full.items = full.items.filter((row) => row.id !== id(100));
  const next = project(full, 4);
  expect(ids(next.refresh(page))).toEqual([id(101)]);
  expect(ids(next.refresh(page, id(130)))).toContain(id(130));
  const old = next.show(
    { ...root, itemId: tree },
    { edit: { id: result.id, parentId: null } },
  );
  const replacement = new SessionProjection(full, 'other', 5, 3).refresh(old);
  expect(replacement.window!.location).toEqual(root);
  expect(ids(replacement)).not.toContain(result.id);
});

it('follows the current tree across scopes and falls back along the old ancestry after removal', () => {
  const page = project().show({ ...root, itemId: branch });
  const full = library();
  const owner = full.items.find((row) => row.id === tree)!;
  owner.deletedAt = 10;
  owner.restoreIndex = 0;
  const moved = project(full, 4).refresh(page);
  expect(moved.window!.location).toEqual({ ...trash, itemId: branch });
  const partial = {
    items: full.items.filter((row) => row.parentId === null),
    drafts: [],
    undoDeleteIds: [],
  };
  expect(validateSnapshot(partial)).toBe(partial);
  expect(project(partial, 5).refresh(moved).window!.location).toEqual({
    ...trash,
    itemId: tree,
  });
  expect(project(partial, 5).refresh(page).window!.location).toEqual(root);
  const empty = { items: [], drafts: [], undoDeleteIds: [] };
  expect(project(empty, 6).refresh(moved).window!.location).toEqual(trash);
});

it('returns to the parent composer when an empty open tree becomes a note', () => {
  const full = library();
  const page = project(full).show({ ...root, itemId: branch });
  const current = library();
  current.items = current.items.filter((row) => row.id !== result.id);
  current.items.find((row) => row.id === branch)!.kind = 'note';
  current.groups![0].itemIds = [tree];
  current.drafts = current.drafts.filter((row) => row.key !== result.id);
  expect(validateSnapshot(current)).toBe(current);
  const fresh = project(current, 4).refresh(page);
  expect(fresh.window!.location).toEqual({ ...root, itemId: tree });
  expect(keys(fresh)).toEqual([composeKey(tree)]);
  expect(ids(fresh)).toEqual([branch]);
});

it('does not expose mutable Session rows through a projected page', () => {
  const full = library();
  const before = structuredClone(full);
  const page = project(full).show(root);
  page.items[0].markdown = 'Changed';
  page.drafts[0].markdown = 'Changed';
  page.groups![0].itemIds.pop();
  page.undoDeleteIds.pop();
  expect(full).toEqual(before);
});

it('rechecks the source generation both when hydrating and before admission', () => {
  const p = project();
  const page = p.show(root);
  const pending = p.hydrate(page, [id(120)]);
  page.window!.generation++;
  expect(() => p.hydrate(page, [id(120)])).toThrow();
  expect(() => pending.accept()).toThrow();
});
