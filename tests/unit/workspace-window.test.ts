import { expect, it, vi } from 'vitest';
import type { WorkspaceSnapshot } from '../../src/lib/domain/notes';
import type { WindowHydration } from '../../src/lib/platform/workspace';
import { WorkspaceController } from '../../src/lib/workspace/controller';
import { siblingOrder, streamSiblings } from '../../src/lib/workspace/window';
import { item } from '../fixtures/items';
import { MemoryRepository } from '../fixtures/memory';

const location = { scope: 'live', itemId: null } as const;
const page = (id = 'first'): WorkspaceSnapshot => ({
  window: {
    epoch: 'current',
    generation: 8,
    revision: 4,
    location,
    order: ['first', 'second', 'third'],
    trash: [],
  },
  items: [item({ id, markdown: 'Saved ' + id })],
  drafts: [],
  undoDeleteIds: [],
});

async function setup() {
  const hydrateWindow =
    vi.fn<
      (base: WorkspaceSnapshot, ids: string[]) => Promise<WindowHydration>
    >();
  const repo = Object.assign(new MemoryRepository(), {
    viewEpoch: 'current',
    hydrateWindow,
  });
  repo.snapshot = page();
  const controller = new WorkspaceController(repo);
  expect(await controller.start()).toBe(true);
  return { controller, hydrateWindow, repo };
}

const candidate = (snapshot: WorkspaceSnapshot) => ({
  snapshot,
  accept: vi.fn(),
});

it('distinguishes unloaded rows and never infers a different sibling order', () => {
  const snapshot = page();
  expect(streamSiblings(snapshot, location)).toEqual([
    snapshot.items[0],
    { id: 'second', unloaded: true },
    { id: 'third', unloaded: true },
  ]);
  expect(siblingOrder(snapshot, { scope: 'trash', itemId: null })).toEqual([]);
  expect(() =>
    siblingOrder(snapshot, { scope: 'live', itemId: 'first' }),
  ).toThrow();
});

it('discards a superseded page and preserves newer typing and an incoming draft', async () => {
  const { controller, hydrateWindow } = await setup();
  try {
    const delayed = Promise.withResolvers<WindowHydration>();
    hydrateWindow.mockReturnValueOnce(delayed.promise);
    const older = controller.loadVisibleRows(['second']);
    await Promise.resolve();
    expect(hydrateWindow).toHaveBeenCalledOnce();
    const newer = controller.loadVisibleRows(['third']);
    const key = controller.state.activeKey;
    controller.editSource('typing during load');
    const incoming = page('third');
    incoming.drafts = [
      { key, markdown: 'old', revision: 0, updatedAt: 1 },
      { key: 'third', markdown: 'Recovered 雪', revision: 3, updatedAt: 2 },
    ];
    const accepted = candidate(incoming);
    const cancelled = candidate(page('second'));
    hydrateWindow.mockResolvedValueOnce(accepted);
    delayed.resolve(cancelled);
    expect(await older).toBe(false);
    expect(await newer).toBe(true);
    expect(cancelled.accept).not.toHaveBeenCalled();
    expect(accepted.accept).toHaveBeenCalledOnce();
    expect(controller.state.source).toBe('typing during load');
    expect(controller.sourceFor(key)).toBe('typing during load');
    expect(controller.sourceFor('third')).toBe('Recovered 雪');
    expect(controller.state.buffers).not.toHaveProperty('third');
    expect(controller.state.error).toBe('');
  } finally {
    controller.dispose();
  }
});

it.each([
  'epoch',
  'generation',
  'revision',
  'order',
  'trash',
  'owner',
  'missing',
] as const)(
  'rejects a mismatched %s without publishing the page',
  async (mismatch) => {
    const { controller, hydrateWindow } = await setup();
    try {
      const before = controller.state.snapshot;
      const incoming = structuredClone(page('second'));
      const w = incoming.window!;
      switch (mismatch) {
        case 'epoch':
          w.epoch = 'retired';
          break;
        case 'generation':
          w.generation++;
          break;
        case 'revision':
          w.revision++;
          break;
        case 'order':
          w.order.reverse();
          break;
        case 'trash':
          w.trash.push('deleted');
          break;
        case 'owner':
          w.location.itemId = 'other';
          break;
        case 'missing':
          incoming.items = [];
          break;
      }
      const rejected = candidate(incoming);
      hydrateWindow.mockResolvedValueOnce(rejected);
      expect(await controller.loadVisibleRows(['second'])).toBe(false);
      expect(rejected.accept).not.toHaveBeenCalled();
      expect(controller.state.snapshot).toBe(before);
      expect(controller.state.windowError).toBeTruthy();
      expect(controller.state.error).toBe('');
    } finally {
      controller.dispose();
    }
  },
);

it('does not interpret omission from a page as remote removal', async () => {
  const { controller, repo } = await setup();
  try {
    controller.editSource('uncheckpointed');
    const load = vi.spyOn(repo, 'loadWorkspace');
    expect(await controller.refreshFromRepository()).toBe(false);
    expect(load).not.toHaveBeenCalled();
    expect(controller.state.source).toBe('uncheckpointed');
  } finally {
    controller.dispose();
  }
});

it('ignores late pages on disposal', async () => {
  const { controller, hydrateWindow } = await setup();
  const before = controller.state.snapshot;
  const pending = Promise.withResolvers<WindowHydration>();
  hydrateWindow.mockReturnValueOnce(pending.promise);
  const work = controller.loadVisibleRows(['second']);
  await Promise.resolve();
  controller.dispose();
  const cancelled = candidate(page('second'));
  pending.resolve(cancelled);
  expect(await work).toBe(false);
  expect(cancelled.accept).not.toHaveBeenCalled();
  expect(controller.state.snapshot).toBe(before);
});

it('keeps the loaded viewport if a pending scroll is abandoned', async () => {
  const { controller, hydrateWindow } = await setup();
  try {
    const before = controller.state.snapshot;
    const pending = Promise.withResolvers<WindowHydration>();
    hydrateWindow.mockReturnValueOnce(pending.promise);
    const pageRequest = new AbortController();
    const work = controller.loadVisibleRows(['second'], pageRequest.signal);
    await Promise.resolve();
    pageRequest.abort();
    const cancelled = candidate(page('second'));
    pending.resolve(cancelled);
    expect(await work).toBe(false);
    expect(cancelled.accept).not.toHaveBeenCalled();
    expect(controller.state.snapshot).toBe(before);
    expect(controller.state.error).toBe('');
  } finally {
    controller.dispose();
  }
});
