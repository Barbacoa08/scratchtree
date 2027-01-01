import { afterEach, expect, it, vi } from 'vitest';
import { composeKey } from '../../src/lib/domain/hierarchy';
import { item } from '../fixtures/items';
import {
  splitItem,
  type CatalogDatabase,
  type Manifest,
} from '../../src/lib/catalog/database';
import { syncCatalog } from '../../src/lib/catalog/cloud-sync';
import {
  freeze,
  MaintenanceDraftChanged,
} from '../../src/lib/catalog/cloud-journal';
import {
  decodeShared,
  type CatalogPort,
  type Head,
} from '../../src/lib/catalog/cloud-protocol';

const account = 'fixture-account';
afterEach(() => vi.unstubAllGlobals());

function setup(deletedAt: number | null = null) {
  const note = item({
    id: crypto.randomUUID(),
    markdown: 'Saved note',
    deletedAt,
  });
  const epoch = crypto.randomUUID();
  const m: Manifest = {
    key: 'active',
    profile: { kind: 'local' },
    epoch,
    revision: 0,
    sequence: 0,
    items: 1,
    bytes: note.markdown.length,
    drafts: 0,
    draftBytes: 0,
    purges: 0,
    pending: 0,
    undoDeleteIds: [],
  };
  const [header, source] = splitItem(epoch, note, 0);
  const headers = [header];
  const sources = [source];
  const manifests = new Map<string, { key: string }>([['active', m]]);
  const draft = {
    epoch,
    key: composeKey(null),
    revision: 0,
    updatedAt: 0,
    markdown: '',
  };
  const drafts: (typeof draft)[] = [];
  const recovery: { id: string; record: unknown }[] = [];
  function table<T extends { key?: string; id?: string; owner?: string }>(
    rows: T[],
  ) {
    const rowKey = (row: T) => row.key ?? row.owner ?? row.id;
    return {
      where: (index: string) => ({
        equals: () => ({
          count: async () => rows.length,
          toArray: async () => structuredClone(rows),
          primaryKeys: async () => rows.map((row) => [epoch, rowKey(row)]),
          limit: () => ({
            primaryKeys: async () => {
              expect(index).toBe('[epoch+kind]');
              return [];
            },
          }),
        }),
        between: () => ({
          limit: () => ({ toArray: async () => structuredClone(rows) }),
        }),
      }),
      bulkGet: async (keys: [string, string][]) =>
        keys.map(([, key]) =>
          structuredClone(rows.find((row) => rowKey(row) === key)),
        ),
      bulkPut: async (items: T[]) => {
        for (const item of items) {
          const at = rows.findIndex((row) => rowKey(row) === rowKey(item));
          if (at === -1) rows.push(structuredClone(item));
          else rows[at] = structuredClone(item);
        }
      },
      bulkDelete: async (keys: [string, string][]) => {
        for (const [, key] of keys) {
          const at = rows.findIndex((row) => rowKey(row) === key);
          if (at !== -1) rows.splice(at, 1);
        }
      },
      delete: async ([, key]: [string, string]) => {
        const at = rows.findIndex((row) => rowKey(row) === key);
        if (at !== -1) rows.splice(at, 1);
      },
      add: async (item: T) => rows.push(structuredClone(item)),
    };
  }
  const manifest = {
    get: async (key: string) => structuredClone(manifests.get(key)),
    put: async (value: { key: string }) => {
      manifests.set(value.key, structuredClone(value));
    },
    bulkPut: async (values: { key: string }[]) => {
      for (const value of values)
        manifests.set(value.key, structuredClone(value));
    },
    bulkDelete: async (keys: string[]) => {
      for (const key of keys) manifests.delete(key);
    },
  };
  const draftTable = table(drafts);
  const db = {
    name: 'draft-race',
    transaction: async (_: string, ...args: unknown[]) =>
      (args.at(-1) as () => Promise<unknown>)(),
    manifest,
    table: () => manifest,
    holds: table([]),
    orders: table([
      {
        epoch,
        owner: deletedAt === null ? 'root:live' : 'root:trash',
        ids: [note.id],
      },
    ]),
    headers: table(headers),
    sources: table(sources),
    drafts: draftTable,
    recovery: table(recovery),
    tombstones: table([]),
  } as unknown as CatalogDatabase;
  vi.stubGlobal('navigator', {
    locks: {
      request: async (_name: string, _options: object, run: () => unknown) =>
        run(),
    },
  });
  const parts = new Map<string, Uint8Array>();
  let head: Head | null = null;
  const port: CatalogPort = {
    head: vi.fn(async () => head),
    prepare: vi.fn(async () => [0]),
    put: vi.fn(async (p, i, bytes) => {
      parts.set(p.id + ':' + i, bytes);
    }),
    get: vi.fn(async (p, i) => parts.get(p.id + ':' + i)!),
    publish: vi.fn(async (p, bytes, beforeInsert) => {
      await beforeInsert?.();
      head = { ...p, bytes: bytes!, revision: p.base + 1 };
      return { status: 'accepted' as const, head: head! };
    }),
  };
  let beforeAdopt: (() => void) | undefined;
  const sync = (sweepAt?: number) =>
    syncCatalog(db, account, port, {
      signal: new AbortController().signal,
      sweepAt,
      adopt: async (commit) => {
        expect(beforeAdopt).toBeDefined();
        beforeAdopt?.();
        await commit();
      },
    });
  return {
    note,
    port,
    draftTable,
    sync,
    drafts,
    recovery,
    head: () => head,
    published: () => decodeShared(parts.get(head!.id + ':0')!, head!.library),
    replaceSaved(markdown: string) {
      const current = manifests.get('active') as Manifest;
      const revision = current.revision + 1;
      [headers[0], sources[0]] = splitItem(
        epoch,
        { ...note, markdown },
        revision,
      );
      const next: Manifest = {
        ...current,
        revision,
        sequence: current.sequence + 1,
        bytes: markdown.length,
      };
      manifests.set('active', next);
    },
    async peerEdit(markdown: string, atPermit: () => void) {
      beforeAdopt = atPermit;
      const { proposal, bytes } = await freeze(
        account,
        head!.library,
        head!.revision,
        {
          items: [{ ...note, markdown, updatedAt: 10 }],
          purges: [],
        },
      );
      parts.set(proposal.id + ':0', bytes);
      head = {
        ...proposal,
        revision: proposal.base + 1,
        bytes: markdown.length,
      };
    },
    change(key = draft.key) {
      const current = manifests.get('active') as Manifest;
      const markdown = 'Private draft ' + current.revision;
      const at = drafts.findIndex((row) => row.key === key);
      const next = { ...draft, key, markdown, revision: current.revision + 1 };
      const prior = drafts[at]?.markdown.length ?? 0;
      if (at < 0) drafts.push(next);
      else drafts[at] = next;
      manifests.set('active', {
        ...current,
        revision: current.revision + 1,
        drafts: drafts.length,
        draftBytes: current.draftBytes + markdown.length - prior,
      } as Manifest);
    },
  };
}

it('publishes an exact saved note even when the next draft checkpoints during discovery', async () => {
  const catalog = setup();
  vi.mocked(catalog.port.head).mockImplementationOnce(async () => {
    catalog.change();
    return null;
  });
  await expect(catalog.sync()).resolves.toMatchObject({ status: 'confirmed' });
  expect(catalog.port.publish).toHaveBeenCalledTimes(1);
  expect(catalog.published().items).toEqual([catalog.note]);
});

it('confirms an unchanged head with a private checkpoint at every remote read', async () => {
  const catalog = setup();
  await expect(catalog.sync()).resolves.toMatchObject({ status: 'confirmed' });
  vi.mocked(catalog.port.head)
    .mockClear()
    .mockImplementation(async () => {
      catalog.change();
      return catalog.head();
    });
  await expect(catalog.sync()).resolves.toMatchObject({ status: 'confirmed' });
  expect(vi.mocked(catalog.port.head).mock.calls.length).toBeLessThanOrEqual(2);
  expect(catalog.port.publish).toHaveBeenCalledTimes(1);
});

it('honors a draft on expired Trash created while confirming an unchanged head', async () => {
  const catalog = setup(1);
  await expect(catalog.sync()).resolves.toMatchObject({ status: 'confirmed' });
  vi.mocked(catalog.port.head)
    .mockImplementationOnce(async () => catalog.head())
    .mockImplementationOnce(async () => {
      catalog.change(catalog.note.id);
      return catalog.head();
    });
  await expect(catalog.sync(200 * 86_400_000)).resolves.toMatchObject({
    status: 'confirmed',
  });
  expect(catalog.port.publish).toHaveBeenCalledTimes(1);
  expect(catalog.published().items).toEqual([catalog.note]);
});

it('preserves a real transport failure during a draft checkpoint', async () => {
  const catalog = setup();
  await expect(catalog.sync()).resolves.toMatchObject({ status: 'confirmed' });
  const offline = Error('Synthetic connection failure');
  vi.mocked(catalog.port.head).mockImplementationOnce(async () => {
    catalog.change();
    throw offline;
  });
  await expect(catalog.sync()).rejects.toBe(offline);
});

it('checks the acknowledged saved note through late draft checkpoints', async () => {
  const catalog = setup();
  await expect(catalog.sync()).resolves.toMatchObject({ status: 'confirmed' });
  catalog.replaceSaved('Next note');
  vi.mocked(catalog.port.head)
    .mockClear()
    .mockImplementation(async () => {
      catalog.change();
      return catalog.head();
    });
  await expect(catalog.sync()).resolves.toMatchObject({ status: 'confirmed' });
  expect(vi.mocked(catalog.port.head).mock.calls.length).toBeLessThanOrEqual(3);
  expect(catalog.port.publish).toHaveBeenCalledTimes(2);
  expect(catalog.published().items[0].markdown).toBe('Next note');
  expect(catalog.drafts[0].markdown).toMatch(/^Private draft/);
});

it('does not confirm a same-sized saved edit made during final confirmation', async () => {
  const catalog = setup();
  await expect(catalog.sync()).resolves.toMatchObject({ status: 'confirmed' });
  vi.mocked(catalog.port.head)
    .mockImplementationOnce(async () => catalog.head())
    .mockImplementationOnce(async () => {
      catalog.change();
      catalog.replaceSaved('Later note');
      return catalog.head();
    });
  await expect(catalog.sync()).rejects.toThrow(
    'The library changed during confirmation.',
  );
  expect(catalog.published().items).toEqual([catalog.note]);
});

it.each(['worker', 'foreground'])(
  'retains expired Trash when the %s pre-insert guard observes a new draft',
  async (where) => {
    const catalog = setup(1);
    await expect(catalog.sync()).resolves.toMatchObject({
      status: 'confirmed',
    });
    vi.mocked(catalog.port.publish).mockImplementationOnce(
      async (_, _bytes, verify) => {
        if (where === 'worker') {
          catalog.change(catalog.note.id);
          await verify?.();
          throw Error('Expected the maintenance guard to refuse insertion.');
        }
        await verify?.();
        catalog.change(catalog.note.id);
        throw new MaintenanceDraftChanged();
      },
    );
    await expect(catalog.sync(200 * 86_400_000)).resolves.toMatchObject({
      status: 'confirmed',
    });
    expect(catalog.published().items).toEqual([catalog.note]);
    // The aborted sweep must leave no pending upload to replay.
    await expect(catalog.sync(200 * 86_400_000)).resolves.toMatchObject({
      status: 'confirmed',
    });
    expect(catalog.port.publish).toHaveBeenCalledTimes(2);
  },
);

it('keeps a late draft in recovery when the incoming note source changed', async () => {
  const catalog = setup();
  await expect(catalog.sync()).resolves.toMatchObject({ status: 'confirmed' });
  await catalog.peerEdit('Peer note', () => {
    catalog.change();
    catalog.change(catalog.note.id);
  });
  await expect(catalog.sync()).resolves.toMatchObject({ status: 'confirmed' });
  expect(catalog.port.publish).toHaveBeenCalledTimes(1);
  expect(catalog.published().items[0].markdown).toBe('Peer note');
  expect(catalog.drafts).toEqual([
    expect.objectContaining({ key: composeKey(null) }),
  ]);
  expect(catalog.recovery).toEqual([
    expect.objectContaining({
      record: expect.objectContaining({
        kind: 'draft',
        draftKey: catalog.note.id,
        markdown: 'Private draft 1',
      }),
    }),
  ]);
});

it('finishes reading stable private drafts before taking the editor permit', async () => {
  const catalog = setup();
  await catalog.sync();
  catalog.change();
  const reads = vi.spyOn(catalog.draftTable, 'bulkGet');
  await catalog.peerEdit('Peer note', () => {
    expect(reads).toHaveBeenCalledTimes(1);
  });
  await expect(catalog.sync()).resolves.toMatchObject({ status: 'confirmed' });
  expect(reads).toHaveBeenCalledTimes(1);
});

it('discards stale draft recovery prepared before the permit', async () => {
  const catalog = setup();
  await catalog.sync();
  catalog.change(catalog.note.id);
  await catalog.peerEdit('Peer note', () => catalog.change(catalog.note.id));
  await expect(catalog.sync()).resolves.toMatchObject({ status: 'confirmed' });
  expect(catalog.recovery.map(({ record }) => record)).toEqual([
    expect.objectContaining({ markdown: 'Private draft 1' }),
  ]);
});
