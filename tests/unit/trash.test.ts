import { it, expect } from 'vitest';
import { MemoryRepository } from '../fixtures/memory';
import { WorkspaceController } from '../../src/lib/workspace/controller';
const root = '00000000-0000-4000-8000-000000000001';
it('opens Trash as a separate location with its own compose draft and clears navigation search', async () => {
  const c = new WorkspaceController(new MemoryRepository());
  await c.start();
  c.editSource('Home draft');
  c.setQuery('live query');
  expect(await c.openLocation({ scope: 'trash', itemId: null })).toBe(true);
  expect(c.state.activeKey).toBe('compose:trash');
  expect(c.state.query).toBe('');
  c.editSource('Trash draft');
  await c.openTree(null);
  expect(c.state.source).toBe('Home draft');
  c.dispose();
});
it('Undo while viewing restored tree follows the live scope without losing its composer', async () => {
  const r = new MemoryRepository();
  await r.createChildTree({
    id: root,
    parent: { scope: 'live', itemId: null },
  });
  const c = new WorkspaceController(r);
  await c.start();
  await c.remove(root);
  await c.openTree(root);
  c.editSource('tree draft');
  expect(await c.undoRemove()).toBe(true);
  expect(c.state.location).toEqual({ scope: 'live', itemId: root });
  expect(c.state.activeKey).toBe(`compose:${root}`);
  expect(c.state.source).toBe('tree draft');
  c.dispose();
});
for (const direction of ['delete', 'restore'])
  it(`lost capture acknowledgment reconciles the same child identity after owner ${direction}`, async () => {
    const r = new MemoryRepository();
    await r.createChildTree({
      id: root,
      parent: { scope: 'live', itemId: null },
    });
    if (direction === 'restore') await r.deleteItem(root);
    const capture = r.captureItem.bind(r);
    let lost = true;
    r.captureItem = async (request) => {
      const s = await capture(request);
      if (lost) {
        lost = false;
        throw Error('lost reply');
      }
      return s;
    };
    const c = new WorkspaceController(r);
    await c.start();
    await c.openTree(root);
    c.editSource('original child');
    expect(await c.save()).toBe(false);
    const child = r.snapshot.items.find((x) => x.id !== root)!;
    if (direction === 'delete') await c.remove(root);
    else await c.restoreItem(root);
    await c.openTree(root);
    c.editSource('newer draft');
    expect(c.state.pendingCaptures).toHaveLength(0);
    expect(r.snapshot.items.filter((x) => x.id !== root)).toEqual([child]);
    expect(c.state.source).toBe('newer draft');
    c.dispose();
  });

it('Retry follows an already committed child across scopes but never retargets the queued sibling', async () => {
  const repo = new MemoryRepository();
  await repo.createChildTree({
    id: root,
    parent: { scope: 'live', itemId: null },
  });
  const capture = repo.captureItem.bind(repo);
  let lost = true;
  repo.captureItem = async (request) => {
    const saved = await capture(request);
    if (lost) {
      lost = false;
      throw Error('lost reply');
    }
    return saved;
  };
  const c = new WorkspaceController(repo);
  try {
    await c.start();
    await c.openTree(root);
    c.editSource('first');
    const first = c.save();
    c.editSource('second');
    const second = c.save();
    expect(await first).toBe(false);
    expect(await second).toBe(false);
    const original = repo.snapshot.items.find((x) => x.parentId === root)!;
    await repo.deleteItem(root);
    expect(await c.retryCaptures()).toBe(false);
    expect(c.state.pendingCaptures.map((x) => x.markdown)).toEqual(['second']);
    expect(repo.snapshot.items.filter((x) => x.parentId === root)).toEqual([
      original,
    ]);
    expect(c.returnFailedCapture()).toBe(true);
    expect(c.state.source).toBe('second');
  } finally {
    c.dispose();
  }
});
