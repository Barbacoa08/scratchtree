import { expect, it, vi } from 'vitest';
import {
  emptyWorkspace,
  type WorkspaceSnapshot,
} from '../../src/lib/domain/notes';
import { createMoveDestinationCatalog } from '../../src/lib/move-search/destinations';
import type {
  CaptureItem,
  Repository,
  WindowHydration,
} from '../../src/lib/platform/workspace';
import {
  bindSessionRepository,
  sessionWriteQueue,
  type SessionCommands,
} from '../../src/lib/sync/repository-facade';
import { item } from '../fixtures/items';
import { MemoryRepository } from '../fixtures/memory';

const capture = (): CaptureItem => ({
  id: '22222222-2222-4222-8222-222222222222',
  location: { scope: 'live', itemId: null },
  draft: { key: 'compose', revision: 1 },
  markdown: 'Submitted',
});

function setup() {
  const original = Object.assign(new MemoryRepository(), {
    viewEpoch: 'current',
  });
  const state = {
    repo: original as Repository,
    closed: false,
    local: false,
    preserving: false,
    readOnly: false,
  };
  const host: SessionCommands = {
    current: () => state.repo,
    writes: sessionWriteQueue(),
    closed: () => state.closed,
    recoveryOnly: () => state.readOnly,
    preservingInput: () => state.preserving,
    plainLocal: () => state.local,
    load: () => state.repo.loadWorkspace(),
  };
  return { original, host, state, repo: bindSessionRepository(host) };
}

it('finds an off-page committed capture after a lost reply', async () => {
  const { state, repo } = setup();
  const saved = item({ id: capture().id, markdown: 'Committed' });
  state.repo.readBoundWorkspace = async (epoch, captureId) => ({
    ...emptyWorkspace(),
    items: epoch === 'current' && captureId === saved.id ? [saved] : [],
  });
  const result = await repo.readBoundWorkspace!('current', saved.id);
  expect(result.items).toEqual([saved]);
});

it('keeps the original submission and its draft acknowledgment through a failed earlier turn', async () => {
  const { host, repo, original } = setup();
  await repo.checkpointDraft('compose', 'Later input', 2);
  const prior = host.writes(async () => {
    throw Error('Prior failure');
  });
  const request = capture();
  const saved = repo.captureItem(request);
  request.markdown = 'Changed';
  request.location.scope = 'trash';
  request.draft.revision = 2;
  await expect(prior).rejects.toThrow('Prior failure');
  await saved;
  expect(original.snapshot.items).toMatchObject([
    { markdown: 'Submitted', deletedAt: null },
  ]);
  expect(original.snapshot.drafts).toMatchObject([
    { markdown: 'Later input', revision: 2 },
  ]);
});

it.each([
  'close',
  'same-epoch rebind',
  'epoch change',
  'preservation',
  'read-only recovery',
])('rejects a command held behind a %s', async (change) => {
  const { host, state, repo, original } = setup();
  const replacement = Object.assign(new MemoryRepository(), {
    viewEpoch: 'current',
  });
  const switching = host.writes(async () => {
    if (change === 'close') state.closed = true;
    if (change === 'same-epoch rebind') state.repo = replacement;
    if (change === 'epoch change') original.viewEpoch = 'next';
    if (change === 'preservation') state.preserving = true;
    if (change === 'read-only recovery') state.readOnly = true;
  });
  const saved = repo.captureItem(capture());
  await switching;
  await expect(saved).rejects.toThrow();
  expect(original.snapshot.items).toEqual([]);
  expect(replacement.snapshot.items).toEqual([]);
});

it('permits the engine’s loading barrier during preservation, and blocks recovery-only reads', async () => {
  const { host, state, repo } = setup();
  const snapshot = { ...emptyWorkspace(), items: [item({ id: 'observed' })] };
  host.load = async () => snapshot;
  state.preserving = true;
  expect(await repo.loadWorkspace()).toEqual(snapshot);
  state.readOnly = true;
  await expect(repo.loadWorkspace()).rejects.toThrow();
});

it.each([true, false])(
  'allows early protection only on a plain local profile (local = %s)',
  async (local) => {
    const { host, state, repo, original } = setup();
    state.local = local;
    const held: string[] = [];
    state.repo.reserveCapture = async (request) => {
      held.push(request.markdown);
    };
    state.repo.protectCapture = async (request) => {
      held.push(request.markdown);
    };
    const barrier = Promise.withResolvers<void>();
    const blocked = host.writes(() => barrier.promise);
    const first = repo.reserveCapture!(capture());
    const waiting = repo.protectCapture!({ ...capture(), markdown: 'Waiting' });
    const saved = repo.captureItem(capture());
    await Promise.resolve();
    expect(held).toEqual(local ? ['Submitted', 'Waiting'] : []);
    expect(original.snapshot.items).toEqual([]);
    barrier.resolve();
    await Promise.all([blocked, first, waiting, saved]);
    expect(held).toEqual(['Submitted', 'Waiting']);
    expect(original.snapshot.items).toHaveLength(1);
  },
);

it('reads the current window capabilities lazily and keeps queued hydration on the requested page', async () => {
  const { state, repo } = setup();
  expect(repo.hydrateWindow).toBeUndefined();
  expect(repo.workspaceIndex).toBeUndefined();
  expect(repo.refreshFromRemote).toBeUndefined();
  const distant = item({ id: 'off-page' });
  const page: WorkspaceSnapshot = {
    ...emptyWorkspace(),
    window: {
      epoch: 'next',
      revision: 5,
      generation: 6,
      location: capture().location,
      order: [distant.id],
      trash: [],
    },
  };
  const accept = vi.fn();
  state.repo = Object.assign(new MemoryRepository(), {
    viewEpoch: 'next',
    cleanupFailed: true,
    workspaceIndex: {
      async search() {
        return { matches: [], total: 0 };
      },
      async openMove(): Promise<never> {
        throw Error('No destinations');
      },
      dispose() {},
    },
    async hydrateWindow(snapshot: WorkspaceSnapshot, ids: string[]) {
      return {
        snapshot: {
          ...snapshot,
          items: ids.includes(distant.id) ? [distant] : [],
        },
        accept,
      };
    },
  });
  expect(repo.viewEpoch).toBe('next');
  expect(repo.cleanupFailed).toBe(true);
  expect(await repo.workspaceIndex!.search('query', 'live', 5)).toEqual({
    matches: [],
    total: 0,
  });
  const ids = [distant.id];
  const loaded = repo.hydrateWindow!(page, ids);
  ids.length = 0;
  const window = await loaded;
  expect(window.snapshot.items).toEqual([distant]);
  expect(accept).not.toHaveBeenCalled();
  window.accept();
  expect(accept).toHaveBeenCalledOnce();
});

it('leaves ownership of the remote refresh turn with the session', async () => {
  const { host, original } = setup();
  const repo = bindSessionRepository({
    ...host,
    refresh: () =>
      host.writes(async () => ({
        workspace: await original.loadWorkspace(),
        removedIds: [],
        originEpoch: 'current',
        replaced: false,
      })),
  });
  const refresh = repo.refreshFromRemote!([]);
  const saved = repo.captureItem(capture());
  expect((await refresh).workspace.items).toEqual([]);
  await saved;
  expect(original.snapshot.items).toHaveLength(1);
});

it('discards stale Search results and Move queries across same-epoch rebinds without blocking writes', async () => {
  const { state, repo, original } = setup();
  const pending = Promise.withResolvers<void>();
  const destinations = createMoveDestinationCatalog([], new Map()).capture([]);
  state.repo = Object.assign(original, {
    workspaceIndex: {
      async search() {
        await pending.promise;
        return { matches: [], total: 0 };
      },
      async openMove() {
        return { destinations, search: async () => ['trash'] };
      },
      dispose() {},
    },
  });
  const index = repo.workspaceIndex!;
  const search = index.search('query', 'live', 5);
  const move = await index.openMove([capture().id], 5);
  await repo.captureItem(capture());
  expect(original.snapshot.items).toHaveLength(1);
  state.repo = Object.assign(new MemoryRepository(), { viewEpoch: 'current' });
  pending.resolve();
  await expect(search).rejects.toThrow();
  await expect(
    move.search('trash', new AbortController().signal),
  ).rejects.toThrow();
});

it('rejects a held page reader after a same-epoch rebind before invocation', async () => {
  const { repo, state } = setup();
  let reads = 0;
  const hydrateWindow = async (s: WorkspaceSnapshot) => {
    reads++;
    return { snapshot: s, accept: vi.fn() };
  };
  state.repo.hydrateWindow = hydrateWindow;
  const held = repo.hydrateWindow!;
  state.repo = Object.assign(new MemoryRepository(), {
    viewEpoch: 'current',
    hydrateWindow,
  });
  await expect(held(emptyWorkspace(), ['old'])).rejects.toThrow(
    'active notes changed',
  );
  expect(reads).toBe(0);
});

it('discards a late page from a retired repository', async () => {
  const { repo, state } = setup();
  const delay = Promise.withResolvers<WindowHydration>();
  state.repo.hydrateWindow = () => delay.promise;
  const loading = repo.hydrateWindow!(emptyWorkspace(), ['old']);
  await Promise.resolve();
  state.repo = Object.assign(new MemoryRepository(), { viewEpoch: 'current' });
  delay.resolve({ snapshot: emptyWorkspace(), accept: vi.fn() });
  await expect(loading).rejects.toThrow('active notes changed');
});

it('rejects acceptance after a same-epoch rebind following the read', async () => {
  const { repo, state } = setup();
  const accept = vi.fn();
  state.repo.hydrateWindow = async (snapshot) => ({ snapshot, accept });
  const page = await repo.hydrateWindow!(emptyWorkspace(), ['old']);
  state.repo = Object.assign(new MemoryRepository(), { viewEpoch: 'current' });
  expect(() => page.accept()).toThrow('active notes changed');
  expect(accept).not.toHaveBeenCalled();
});

it('never retargets held reservation, protection, or recovery methods', async () => {
  const { repo, state } = setup();
  let calls = 0;
  const methods = {
    reserveCapture: async () => {
      calls++;
    },
    protectCapture: async () => {
      calls++;
    },
    readBoundWorkspace: async () => {
      calls++;
      return emptyWorkspace();
    },
    viewEpoch: 'current',
  };
  Object.assign(state.repo, methods);
  const { reserveCapture, protectCapture, readBoundWorkspace } = repo;
  state.repo = Object.assign(new MemoryRepository(), methods);
  await expect(reserveCapture!(capture())).rejects.toThrow(
    'active notes changed',
  );
  await expect(protectCapture!(capture())).rejects.toThrow(
    'active notes changed',
  );
  await expect(readBoundWorkspace!('current')).rejects.toThrow(
    'active notes changed',
  );
  expect(calls).toBe(0);
});
