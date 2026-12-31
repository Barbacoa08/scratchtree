import {
  reviewStation,
  stageStation,
  verifyStation,
} from '../../src/lib/catalog/coordinated-transfer';
import { CatalogDatabase } from '../../src/lib/catalog/database';
import { ScratchtreeDatabase } from '../../src/lib/sync/database-core';
import {
  detach,
  setActivation,
  type Transfer,
} from '../../src/lib/sync/detached';
import { libraryIdForUser } from '../../src/lib/sync/intents';
import { initialGroupRow } from '../../src/lib/sync/group-metadata';
import { orderRows, toSharedItem } from '../../src/lib/sync/representation';
import {
  dexieCatalog,
  type CatalogStorage,
} from '../../src/lib/catalog/cloud-dexie';
import { syncCatalog, type JoinReview } from '../../src/lib/catalog/cloud-sync';
import { rollbackV8Profile } from '../../src/lib/catalog/profile-transfer';
import { readV8 } from './profile-transfer';
import { item } from './items';

export async function prepare(mode: 'normal' | 'mixed' | 'empty' = 'normal') {
  const account = 'synthetic-coordinated';
  const namespace = await libraryIdForUser(account);
  const epoch = crypto.randomUUID();
  const tree = crypto.randomUUID(),
    child = crypto.randomUUID(),
    deleted = crypto.randomUUID(),
    purged = crypto.randomUUID();
  const library = {
    items: [
      item({ id: tree, kind: 'tree', markdown: 'Tree 🪴' }),
      item({ id: child, parentId: tree, markdown: '雪\r\n**child**' }),
      item({ id: deleted, deletedAt: 43, markdown: 'Trash', restoreIndex: 1 }),
    ],
    groups: [{ id: 'favorites', name: 'Favorites', itemIds: [child, deleted] }],
    purgedIds: [purged],
  };
  const purges = [{ epoch, id: purged, purgedAt: 191 }];
  const notes = library.items.map((row) => toSharedItem(row, epoch));
  const orders = orderRows(
    { ...library, drafts: [], undoDeleteIds: [deleted] },
    epoch,
  );
  const groups = initialGroupRow(epoch, library)!;
  if (mode !== 'normal') library.groups[0].itemIds = [];
  let reads = 0;
  let driftAt = -1;
  const remote = {
    databaseUrl: 'https://fixture.dexie.cloud',
    token: 'synthetic',
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET')
        throw Error('V8 must stay read-only.');
      const { pathname, searchParams } = new URL(String(input));
      const [, , table, key] = pathname.split('/');
      if (table === 'libraries') {
        if (key === namespace) {
          reads++;
          if (reads === driftAt) purges[0].purgedAt++;
          return Response.json({ id: namespace, epoch });
        }
        if (decodeURIComponent(key) === groups.id)
          return mode === 'empty'
            ? Response.json({ id: groups.id, epoch })
            : mode === 'mixed'
              ? new Response(null, { status: 404 })
              : Response.json(groups);
      }
      if (searchParams.get('epoch') === epoch) {
        if (table === 'purges') return Response.json(purges);
        if (table === 'notes') return Response.json(notes);
        if (table === 'orders') return Response.json(orders);
      }
      throw Error('Unexpected V8 request.');
    },
  };
  async function device(label: string) {
    const sourceName = 'scratchtree-synthetic-v8-station-' + label;
    const old = new ScratchtreeDatabase({ name: sourceName });
    const source: Transfer = {
      epoch,
      pending: [],
      archived: [],
      journal: { sequence: 0, sources: [] },
      purges,
      backup: {
        format: 'scratchtree',
        version: 8,
        exportedAt: new Date(0).toISOString(),
        library,
        device: {
          drafts: [
            {
              key: 'compose:' + tree,
              markdown: 'Draft ' + label,
              revision: 1,
              updatedAt: 17,
            },
          ],
          undoDeleteIds: [deleted],
          recovery: [
            {
              id: crypto.randomUUID(),
              originEpoch: epoch,
              kind: 'source',
              reason: 'unknown',
              recordedAt: 12,
              itemId: child,
              markdown: 'Recovery ' + label,
            },
          ],
        },
      },
    };
    const activation = await detach(old, source, namespace);
    await setActivation(old, { ...activation, cleanupNeeded: false });
    if (mode === 'mixed' && label === 'right')
      await old.libraries.put({ id: groups.id, epoch });
    const db = new CatalogDatabase(
      'scratchtree-synthetic-catalog-station-' + label,
    );
    const options = {
      sourceName,
      account,
      remote,
      signal: new AbortController().signal,
    };
    const original = await readV8(sourceName);
    const review = () => reviewStation(options);
    const stage = (
      checkpoint: Awaited<ReturnType<typeof review>>,
      peer: string,
    ) => stageStation(db, options, checkpoint, peer);
    const pass = (consent?: JoinReview) =>
      syncCatalog(db, account, port(), {
        signal: options.signal,
        adopt: async (commit) => {
          await commit();
        },
        consent,
      });
    const verify = (checkpoint: Awaited<ReturnType<typeof review>>) =>
      verifyStation(db, options, checkpoint, port());
    async function rollback() {
      const targetName = sourceName + '-copy';
      await rollbackV8Profile(db, {
        ...options,
        targetName,
        expected: (await db.manifest.get('active'))!,
      });
      const result = await readV8(targetName);
      return {
        library: result.library,
        device: result.device,
        purges: result.purges,
      };
    }
    return {
      db,
      old,
      options,
      review,
      stage,
      pass,
      verify,
      archive: () =>
        old.device.put({
          key: 'detached-archive',
          value: [
            {
              account: namespace,
              reason: 'replaced',
              intent: {
                epoch,
                id: crypto.randomUUID(),
                sequence: 1,
                digest: '0'.repeat(64),
              },
            },
          ],
        }),
      replace: async () => {
        const manifest = db.table('manifest');
        const ledger = await manifest.get('catalog-account-v1');
        await manifest.put({ ...ledger, replacing: true });
      },
      original,
      rollback,
      read: () => readV8(sourceName),
    };
  }
  const slots = new Map(),
    blocks = new Map<string, Uint8Array>();
  let lose = false;
  const storage: CatalogStorage = {
    slot: async (key) => slots.get(key) ?? null,
    add: async (row) => {
      if (!slots.has(row.id)) slots.set(row.id, structuredClone(row));
      if (lose) {
        lose = false;
        throw Error('Lost initial receipt.');
      }
    },
    read: async (key) => blocks.get(key)?.slice() ?? null,
    put: async (key, data) => {
      blocks.set(key, data.slice());
    },
    remove: async (key) => {
      blocks.delete(key);
    },
  };
  function port() {
    return dexieCatalog(account, storage);
  }
  const left = await device('left'),
    right = await device('right');
  return {
    left,
    right,
    purges,
    notes,
    orders,
    driftNextPair: () => {
      driftAt = reads + 2;
    },
    count: () => slots.size,
    lose: () => {
      lose = true;
    },
    corrupt: () => {
      for (const value of blocks.values()) value[0] ^= 1;
    },
  };
}
