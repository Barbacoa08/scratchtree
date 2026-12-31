import { expect, it, vi } from 'vitest';
import type { Item } from '../../src/lib/domain/notes';
import type {
  Change,
  Manifest,
  Receipt,
  SnapshotHeader,
} from '../../src/lib/catalog/database';
import { splitItem } from '../../src/lib/catalog/database';
import type {
  SearchOperation,
  SearchRequest,
  SearchResponse,
} from '../../src/lib/catalog/search-protocol';
import { item } from '../fixtures/items';

it('indexes content receipts across device revisions and rejects gaps and stale reads', async () => {
  const epoch = 'synthetic';
  const profile = { kind: 'offline', account: 'synthetic-account' } as const;
  let revision = 0;
  let sequence = 0;
  let drafts = 0;
  let confirmed: Manifest['confirmed'];
  function checkpoint() {
    drafts++;
    revision++;
  }
  function acknowledge() {
    confirmed = { through: sequence, peerEpoch: 'peer' };
    revision++;
  }
  const store = new Map<string, ReturnType<typeof splitItem>>();
  const receipts = new Map<string, Receipt>();
  const initial = item({
    id: 'a0000000-0000-4000-8000-000000000002',
    markdown: 'Original beacon',
  });
  const captured = item({
    id: 'a0000000-0000-4000-8000-000000000001',
    markdown: 'Captured signal',
    updatedAt: 1,
  });
  const revised = { ...initial, markdown: 'Revised signal', updatedAt: 2 };
  store.set(initial.id, splitItem(epoch, initial, revision));
  const active = (): Manifest => ({
    key: 'active',
    epoch,
    profile,
    revision,
    sequence,
    items: store.size,
    bytes: 0,
    drafts,
    confirmed,
    draftBytes: 0,
    purges: 0,
    pending: 0,
    undoDeleteIds: [],
  });
  function commit(change: Change, saved: Item): Receipt {
    const bound = active();
    const next = ++revision;
    sequence++;
    const id = `command-${next}`;
    const receipt = {
      epoch,
      id,
      sequence,
      command: { id, at: saved.updatedAt, bound, change },
      result: { epoch, revision: next },
    };
    store.set(saved.id, splitItem(epoch, saved, next));
    receipts.set(id, receipt);
    return receipt;
  }
  function edit(saved: Item): Change {
    return {
      kind: 'edit',
      id: saved.id,
      markdown: saved.markdown,
      draft: { key: `edit:${saved.id}`, revision: 0 },
      version: revision,
    };
  }
  let concurrent: Receipt | undefined;
  let changeAfterPage: (() => void) | undefined = () => {
    commit(
      {
        kind: 'capture',
        request: {
          id: captured.id,
          markdown: captured.markdown,
          location: { scope: 'live', itemId: null },
          draft: { key: 'compose', revision: 0 },
        },
      },
      captured,
    );
    checkpoint();
    concurrent = commit(edit(revised), revised);
    acknowledge();
  };
  let readSources = false;
  let sourceReads = 0;
  let holdManifest: { entered: () => void; release: Promise<void> } | undefined;
  const database = {
    manifest: {
      get: async () => {
        if (holdManifest) {
          const hold = holdManifest;
          holdManifest = undefined;
          hold.entered();
          await hold.release;
        }
        return active();
      },
    },
    headers: {
      bulkGet: async (keys: [string, string][]) =>
        keys.map(([, id]) => store.get(id)?.[0]),
      where: () => ({
        between: ([, after]: [string, string]) => ({
          limit: (limit: number) => ({
            toArray: async () =>
              [...store.values()]
                .map(([header]) => header)
                .filter(({ key }) => key > after)
                .sort((a, b) => a.key.localeCompare(b.key))
                .slice(0, limit),
          }),
        }),
      }),
    },
    sources: {
      where: () => ({
        between: ([, first]: [string, string], [, last]: [string, string]) => ({
          limit: (limit: number) => ({
            toArray: async () => {
              const rows = [...store.values()]
                .map(([, source]) => source)
                .filter(({ key }) => key >= first && key <= last)
                .sort((a, b) => a.key.localeCompare(b.key))
                .slice(0, limit);
              readSources = rows.length !== 0;
              sourceReads += rows.length;
              return rows;
            },
          }),
        }),
      }),
      bulkGet: async (keys: [string, string][]) => {
        readSources = keys.length !== 0;
        sourceReads += keys.length;
        return keys.map(([, id]) => store.get(id)?.[1]);
      },
    },
    receipts: {
      get: async ([, id]: [string, string]) => receipts.get(id),
      where: () => ({
        between: (
          [, after]: [string, number],
          [, until]: [string, number],
        ) => ({
          toArray: async () =>
            [...receipts.values()].filter(
              ({ sequence }) => sequence > after && sequence <= until,
            ),
        }),
      }),
    },
    transaction: async (...args: unknown[]) => {
      readSources = false;
      const result = await (args.at(-1) as () => Promise<unknown>)();
      if (readSources && changeAfterPage) {
        const change = changeAfterPage;
        changeAfterPage = undefined;
        change();
      }
      return result;
    },
    close: vi.fn(),
  };
  vi.doMock('../../src/lib/catalog/database', async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../src/lib/catalog/database')
    >()),
    CatalogDatabase: class {
      constructor() {
        return database;
      }
    },
  }));
  vi.stubGlobal('onmessage', null);
  const reply = new Map<number, (response: SearchResponse) => void>();
  const postMessage = vi.fn((response: SearchResponse) =>
    reply.get(response.id)?.(response),
  );
  vi.stubGlobal('postMessage', postMessage);
  try {
    await import('../../src/lib/catalog/search.worker');
    let requestId = 0;
    function dispatch(request: SearchRequest) {
      const worker = globalThis as unknown as {
        onmessage: (event: MessageEvent<SearchRequest>) => void;
      };
      worker.onmessage(new MessageEvent('message', { data: request }));
    }
    function send(operation: SearchOperation) {
      const request = { ...operation, id: ++requestId };
      return new Promise<SearchResponse>((resolve) => {
        reply.set(request.id, resolve);
        dispatch(request);
      });
    }
    const build = (bound: SnapshotHeader = active()) =>
      send({
        kind: 'build',
        database: 'scratchtree-synthetic-catalog-worker-test',
        bound,
      });
    const query = (text: string) =>
      send({ kind: 'query', text, scope: 'live' });
    const move = (text: string, excluded: string[] = [], bound = active()) =>
      send({ kind: 'move-query', text, excluded, bound });
    const start = active();
    checkpoint();
    await expect(build(start)).resolves.toMatchObject({ result: undefined });
    await expect(
      send({ kind: 'update', receipt: concurrent! }),
    ).resolves.toMatchObject({ result: undefined });
    await expect(query('signal')).resolves.toMatchObject({
      result: {
        total: 2,
        matches: [
          { id: initial.id, lineIndex: 0 },
          { id: captured.id, lineIndex: 0 },
        ],
      },
    });
    await expect(query('original')).resolves.toMatchObject({
      result: { total: 0 },
    });
    const sourceReadsBeforeMove = sourceReads;
    await expect(move('signal')).resolves.toMatchObject({
      result: [captured.id, initial.id],
    });
    await expect(move('signal', [captured.id])).resolves.toMatchObject({
      result: [initial.id],
    });
    await expect(move('original')).resolves.toMatchObject({ result: [] });
    await expect(move('Root')).resolves.toMatchObject({ result: ['live'] });
    await expect(move('Trash', ['trash'])).resolves.toMatchObject({
      result: [],
    });
    expect(sourceReads).toBe(sourceReadsBeforeMove);

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    holdManifest = { entered: entered.resolve, release: release.promise };
    const running = requestId + 1;
    void move('signal');
    await entered.promise;
    const queued = requestId + 1;
    void move('root');
    dispatch({ kind: 'cancel-move', id: running });
    dispatch({ kind: 'cancel-move', id: queued });
    release.resolve();
    await expect(move('signal')).resolves.toMatchObject({
      result: [captured.id, initial.id],
    });
    expect(
      postMessage.mock.calls.map(([response]) => response.id),
    ).not.toContain(running);
    expect(
      postMessage.mock.calls.map(([response]) => response.id),
    ).not.toContain(queued);

    checkpoint();
    acknowledge();
    await expect(query('signal')).resolves.toMatchObject({
      result: { total: 2 },
    });
    await expect(move('signal')).resolves.toMatchObject({
      result: [captured.id, initial.id],
    });

    const beforeEdits = active();
    const first = { ...revised, markdown: 'Next version', updatedAt: 3 };
    const third = commit(edit(first), first);
    const fourth = commit(edit({ ...first, markdown: 'Latest body' }), {
      ...first,
      markdown: 'Latest body',
    });
    await expect(query('signal')).resolves.toMatchObject({
      error: 'Catalog search needs committed updates.',
    });
    await expect(move('signal', [], beforeEdits)).resolves.toMatchObject({
      error: 'Move destinations changed after opening the dialog.',
    });
    await expect(
      send({ kind: 'update', receipt: fourth }),
    ).resolves.toMatchObject({
      error: 'Catalog index receipt is out of order.',
    });
    await expect(
      send({ kind: 'update', receipt: third }),
    ).resolves.toMatchObject({
      error: 'Catalog search receipt has been superseded.',
    });
    const sourceReadsBeforeCatchUp = sourceReads;
    await expect(
      send({ kind: 'catch-up', bound: active() }),
    ).resolves.toMatchObject({
      result: { revision, sequence },
    });
    expect(sourceReads - sourceReadsBeforeCatchUp).toBe(1);
    await expect(query('latest')).resolves.toMatchObject({
      result: { total: 1, matches: [{ id: initial.id, lineIndex: 0 }] },
    });
    await expect(move('latest')).resolves.toMatchObject({
      result: [initial.id],
    });
    await expect(query('next version')).resolves.toMatchObject({
      result: { total: 0, matches: [] },
    });
    await expect(
      build({ ...active(), revision: revision + 1 }),
    ).resolves.toMatchObject({
      error: 'Catalog index epoch, profile, revision, or sequence changed.',
    });
    await expect(build()).resolves.toMatchObject({ result: undefined });
    const last = {
      ...first,
      markdown: 'Saved independent source',
      updatedAt: 5,
    };
    checkpoint();
    const fifth = commit(edit(last), last);
    acknowledge();
    await expect(
      send({ kind: 'update', receipt: fifth }),
    ).resolves.toMatchObject({ result: undefined });
    await expect(query('independent')).resolves.toMatchObject({
      result: { total: 1, matches: [{ id: initial.id, lineIndex: 0 }] },
    });
    await expect(move('independent')).resolves.toMatchObject({
      result: [initial.id],
    });
    await expect(move('latest')).resolves.toMatchObject({ result: [] });
    await expect(move('independent', [], beforeEdits)).resolves.toMatchObject({
      error: 'Move destinations changed after opening the dialog.',
    });

    changeAfterPage = () => {
      const missing = commit(edit(last), last);
      receipts.delete(missing.id);
    };
    checkpoint();
    await expect(build()).resolves.toMatchObject({
      error: 'Catalog search receipts have a gap.',
    });
    await expect(query('independent')).resolves.toMatchObject({
      error: 'Catalog search has no verified snapshot.',
    });
    await expect(
      build({
        ...active(),
        profile: { kind: 'offline', account: 'other-account' },
      }),
    ).resolves.toMatchObject({
      error: 'Catalog index epoch, profile, revision, or sequence changed.',
    });
  } finally {
    vi.doUnmock('../../src/lib/catalog/database');
    vi.unstubAllGlobals();
  }
});
