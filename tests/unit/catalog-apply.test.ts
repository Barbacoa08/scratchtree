import { expect, it, vi } from 'vitest';
import { WorkspaceController } from '../../src/lib/workspace/controller';
import { MemoryRepository } from '../fixtures/memory';
import { item } from '../fixtures/items';

it('accepts a cloud catalog only while the editor has no unsaved work or pending capture', async () => {
  const repo = new MemoryRepository();
  const c = new WorkspaceController(repo);
  await c.start();
  const next = {
    ...repo.snapshot,
    items: [item({ id: crypto.randomUUID(), markdown: 'Incoming' })],
  };
  const replace = vi.fn(async () => next);
  c.editSource('Unacknowledged');
  expect(await c.adoptCatalog(replace)).toBe(false);
  expect(replace).not.toHaveBeenCalled();
  expect(c.state.source).toBe('Unacknowledged');
  expect(await c.flush()).toBe(true);
  const old = c.state.cacheGeneration;
  expect(
    await c.adoptCatalog(async () => {
      expect(c.state.operation).toBe('restore');
      return { ...next, drafts: repo.snapshot.drafts };
    }),
  ).toBe(true);
  expect(c.state.cacheGeneration).toBeGreaterThan(old);
  expect(c.state.source).toBe('Unacknowledged');
  expect(c.state.snapshot.items[0].markdown).toBe('Incoming');
  expect(c.state.operation).toBeNull();
  c.dispose();
});

it('releases a refused incoming generation without resetting selection or buffers', async () => {
  const repo = new MemoryRepository();
  const c = new WorkspaceController(repo);
  await c.start();
  const before = c.state;
  await expect(
    c.adoptCatalog(async () => {
      throw Error('Stale');
    }),
  ).rejects.toThrow('Stale');
  expect(c.state.operation).toBeNull();
  expect(c.state.snapshot).toBe(before.snapshot);
  expect(c.state.buffers).toBe(before.buffers);
  c.dispose();
});

it('keeps a same-generation search and refuses adoption during composition', async () => {
  const repo = new MemoryRepository();
  const epoch = crypto.randomUUID();
  const location = { scope: 'live' as const, itemId: null };
  repo.snapshot.window = {
    epoch,
    revision: 0,
    generation: 0,
    location,
    order: [],
    trash: [],
  };
  const c = new WorkspaceController(repo);
  await c.start();
  c.setQuery('needle');
  const old = c.state.cacheGeneration;
  const update = vi.fn(async () => ({
    ...repo.snapshot,
    window: { ...repo.snapshot.window!, generation: 1 },
  }));
  c.setCatalogComposition(true);
  expect(await c.adoptCatalog(update)).toBe(false);
  expect(update).not.toHaveBeenCalled();
  c.setCatalogComposition(false);
  expect(await c.adoptCatalog(update)).toBe(true);
  expect(c.state.cacheGeneration).toBe(old);
  expect(c.state.query).toBe('needle');
  c.dispose();
});
it('archives accepted input arriving across the activation boundary, including a second late change', async () => {
  const repo = new MemoryRepository(),
    c = new WorkspaceController(repo);
  await c.start();
  const received: string[] = [];
  const result = await c.adoptCatalog(
    async () => {
      c.editSource('First late input');
      expect(await c.submit(c.state.activeKey).saved).toBe(false);
      return repo.snapshot;
    },
    {
      archive: async (buffers) => {
        received.push(buffers[0].markdown);
        if (received.length === 1) c.editSource('Last late input');
        return repo.snapshot;
      },
    },
  );
  expect(result).toBe(true);
  expect(received).toEqual(['First late input', 'Last late input']);
  expect(c.state.status).toContain('Recovery');
  expect(c.state.pendingCaptures).toHaveLength(0);
  c.dispose();
});
it('keeps input available and refuses to save against the wrong generation when archiving fails', async () => {
  const repo = new MemoryRepository(),
    c = new WorkspaceController(repo);
  await c.start();
  expect(
    await c.adoptCatalog(
      async () => {
        c.editSource('Must stay visible');
        return repo.snapshot;
      },
      {
        archive: async () => {
          throw Error('Unable to archive');
        },
      },
    ),
  ).toBe(false);
  expect(c.state.source).toBe('Must stay visible');
  expect(await c.flush()).toBe(false);
  expect(c.state.source).toBe('Must stay visible');
  c.dispose();
});

it('restores both composer and active inline buffers on a same-epoch pull', async () => {
  const repo = new MemoryRepository();
  const id = crypto.randomUUID();
  repo.snapshot.items = [item({ id, markdown: 'In progress' })];
  const c = new WorkspaceController(repo);
  await c.start();
  const composer = c.state.activeKey;
  c.editSource('Personal draft');
  expect(await c.flush()).toBe(true);
  expect(await c.selectNote(id)).toBe(true);
  const epoch = crypto.randomUUID();
  const location = { scope: 'live' as const, itemId: null };
  c.state.snapshot.window = {
    epoch,
    revision: 0,
    generation: 0,
    location,
    order: [id],
    trash: [],
  };
  const before = c.state.buffers[composer];
  expect(
    await c.adoptCatalog(async () => ({
      ...c.state.snapshot,
      window: { ...c.state.snapshot.window!, generation: 1 },
    })),
  ).toBe(true);
  expect(c.state.activeKey).toBe(id);
  expect(c.state.buffers[composer]).toEqual(before);
  expect(c.state.buffers[id].source).toBe('In progress');
  c.dispose();
});

it('retries recovery without publishing twice, even if the first rebind failed', async () => {
  const repo = new MemoryRepository(),
    c = new WorkspaceController(repo);
  await c.start();
  const activate = vi.fn(async () => {
    c.editSource('Must survive');
    throw Error('Rebind failed');
  });
  let pending = true;
  const rebind = vi.fn(async () => {
    pending = false;
    return repo.snapshot;
  });
  const archive = vi
    .fn(async (_late: { markdown: string }[]) => repo.snapshot)
    .mockRejectedValueOnce(Error('Storage busy'));
  expect(
    await c.adoptCatalog(activate, {
      pendingBinding: () => (pending ? rebind : undefined),
      archive,
    }),
  ).toBe(false);
  expect(c.state.catalogRecovery).toEqual(['Must survive']);
  expect(await c.flush()).toBe(false);
  expect(c.state.catalogRecovery).toEqual(['Must survive']);
  expect(await c.submit(c.state.activeKey).saved).toBe(false);
  expect(await c.adoptCatalog(activate)).toBe(false);
  c.editSource('Final revision');
  expect(c.state.catalogRecovery).toEqual(['Final revision']);
  expect(await c.flush()).toBe(true);
  expect(archive.mock.calls.map(([b]) => b[0].markdown)).toEqual([
    'Must survive',
    'Must survive',
    'Final revision',
  ]);
  expect(activate).toHaveBeenCalledTimes(1);
  expect(rebind).toHaveBeenCalledTimes(1);
  expect(c.state.catalogRecovery).toBeUndefined();
  expect(c.state.status).toContain('Recovery');
  expect(c.state.error).toBe('');
  c.dispose();
});

it('a temporarily unreadable rollback checkpoints late input only on the verified original generation', async () => {
  const repo = new MemoryRepository(),
    c = new WorkspaceController(repo);
  await c.start();
  const read = vi.fn(async () => null).mockRejectedValueOnce(Error('Busy'));
  const archive = vi.fn();
  const key = c.state.activeKey;
  expect(
    await c.adoptCatalog(
      async () => {
        c.editSource('Draft at rollback');
        return read();
      },
      { pendingBinding: () => read, archive },
    ),
  ).toBe(false);
  expect(c.state.catalogRecovery).toEqual(['Draft at rollback']);
  expect(repo.snapshot.drafts).toEqual([]);
  repo.failCheckpointCall = 1;
  expect(await c.flush()).toBe(false);
  expect(c.state.catalogRecovery).toEqual(['Draft at rollback']);
  expect(repo.snapshot.drafts).toEqual([]);
  expect(await c.flush()).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  expect(c.state.catalogRecovery).toBeUndefined();
  expect(repo.snapshot.drafts.find((d) => d.key === key)?.markdown).toBe(
    'Draft at rollback',
  );
  expect(archive).not.toHaveBeenCalled();
  c.dispose();
});
