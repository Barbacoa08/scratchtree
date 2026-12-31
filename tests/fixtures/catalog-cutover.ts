import { equal } from '../../src/lib/catalog/cloud-journal';
import { checkEditorAdmission } from '../../src/lib/catalog/editor-admission';
export { exercise } from './catalog-after-activation';
import {
  upgradeStation,
  stationId,
} from '../../src/lib/catalog/upgrade-station';
import { catalogStorage } from '../../src/lib/catalog/cloud-rest';
import type { UpgradeControl } from '../../src/lib/catalog/cloud-activation';
import type { Slot } from '../../src/lib/catalog/cloud-head';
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

function fillLibrary(
  library: { items: ReturnType<typeof item>[] },
  parentId: string,
) {
  const first = library.items.length;
  const count = 20_000 - first;
  for (let index = 0; index < count; index++) {
    library.items.push(
      item({
        id: crypto.randomUUID(),
        parentId,
        position: index + 1,
        markdown: 'Synthetic ' + index + ' **雪**\r\n',
      }),
    );
  }
  const budget = 10_450_000;
  const bytes = () => new TextEncoder().encode(JSON.stringify(library)).length;
  const gap = budget - bytes();
  if (gap < 0) throw Error('Unexpected V8 fixture size.');
  for (let index = 0; index < count; index++)
    library.items[first + index].markdown += 'A'.repeat(
      Math.floor(gap / count) + Number(index < gap % count),
    );
  if (bytes() !== budget) throw Error('Unexpected V8 library size.');
}

export async function prepare(
  mode: 'normal' | 'mixed' | 'empty' | 'near-capacity' = 'normal',
) {
  const account = 'synthetic-coordinated';
  const namespace = await libraryIdForUser(account);
  const epoch = crypto.randomUUID();
  const tree = crypto.randomUUID(),
    child = crypto.randomUUID(),
    deleted = crypto.randomUUID(),
    purged = crypto.randomUUID();
  // The post-transfer edit shortens this specific note. A changed reverse
  // copy must fit both the V8 backup and a separate journal with sibling IDs.
  const padding = mode === 'near-capacity' ? 'B'.repeat(1_000_000) : '';
  const library = {
    items: [
      item({ id: tree, kind: 'tree', markdown: 'Tree 🪴' }),
      item({
        id: child,
        parentId: tree,
        markdown: '雪\r\n**child**' + padding,
      }),
      item({ id: deleted, deletedAt: 43, markdown: 'Trash', restoreIndex: 1 }),
    ],
    groups: [{ id: 'favorites', name: 'Favorites', itemIds: [child, deleted] }],
    purgedIds: [purged],
  };
  if (mode === 'near-capacity') fillLibrary(library, tree);
  const purges = [{ epoch, id: purged, purgedAt: 191 }];
  const notes = library.items.map((row) => toSharedItem(row, epoch));
  const orders = orderRows(
    { ...library, drafts: [], undoDeleteIds: [deleted] },
    epoch,
  );
  const groups = initialGroupRow(epoch, library)!;
  if (mode === 'mixed' || mode === 'empty') library.groups[0].itemIds = [];
  let reads = 0;
  let cancelRead: AbortController | undefined,
    offset = 0;
  let abortRelay = false;
  let cancelInsert = '',
    delayInsert = '';
  let delayed: (() => void) | undefined;
  let driftAt = -1;
  const remote = {
    databaseUrl: 'https://fixture.dexie.cloud',
    token: 'synthetic',
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname, searchParams } = new URL(String(input));
      const [, , table, key] = pathname.split('/');
      if (table === 'catalogSlots' || table === 'catalogParts') {
        if (
          !pathname.startsWith('/my/') ||
          !init?.headers ||
          new Headers(init.headers).get('Authorization') !== 'Bearer synthetic'
        )
          throw Error('Wrong scope');
        if (table === 'catalogParts' && init.method === 'DELETE') {
          parts.delete(key);
          return Response.json({});
        }
        if (table === 'catalogParts' && init.method === 'POST') {
          for (const row of JSON.parse(String(init.body)))
            parts.set(row.id, row);
          return Response.json({});
        }
        if (init.method !== 'GET' && init.method !== 'HEAD')
          throw Error('Unexpected write');
        const row = table === 'catalogSlots' ? slots.get(key) : parts.get(key);
        if (!row) return new Response(null, { status: 404 });
        if (init.method === 'HEAD') return new Response(null, { status: 405 });
        return Response.json({ ...row, realmId: account });
      }
      if (init?.method && init.method !== 'GET')
        throw Error('V8 must stay read-only.');
      if (table === 'libraries') {
        if (key === namespace) {
          reads++;
          if (cancelRead) {
            const pending = cancelRead;
            cancelRead = undefined;
            offset = reads;
            pending.abort(Error('Guard cancelled'));
            if (!init?.signal?.aborted) throw Error('Unbound guard');
            init.signal.throwIfAborted();
          }
          if (reads === driftAt) purges[0].purgedAt++;
          return Response.json({ id: namespace, epoch, realmId: account });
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
    async function rollback(suffix = '-copy') {
      const targetName = sourceName + suffix;
      await rollbackV8Profile(db, {
        ...options,
        targetName,
        expected: (await db.manifest.get('active'))!,
      });
      const result = await readV8(targetName);
      if (result.purges.some((row) => row.epoch !== result.epoch))
        throw Error('Rollback did not bind purge facts to its own epoch.');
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
  const parts = new Map();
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
  let loseNext = '',
    driftBefore = '';
  const insert = async (
    _subject: string,
    row: Slot | UpgradeControl,
    signal: AbortSignal,
    guard?: (attempt: AbortSignal) => Promise<void>,
  ) => {
    signal.throwIfAborted();
    if (_subject !== account || !guard) throw Error('Missing safety check.');
    if (driftBefore && row.id.startsWith(driftBefore)) purges[0].purgedAt++;
    if (abortRelay && row.id.startsWith('a1-')) {
      abortRelay = false;
      const controller = new AbortController();
      const stop = setTimeout(
        () => controller.abort(Error('Peer unavailable')),
        40,
      );
      try {
        await guard(AbortSignal.any([signal, controller.signal]));
      } finally {
        clearTimeout(stop);
      }
      throw Error('Missing peer accepted');
    }
    if (cancelInsert && row.id.startsWith(cancelInsert)) {
      cancelInsert = '';
      cancelRead = new AbortController();
      await guard(AbortSignal.any([signal, cancelRead.signal]));
      throw Error('Cancelled guard completed');
    }
    await guard(signal);
    signal.throwIfAborted();
    if (delayInsert && row.id.startsWith(delayInsert)) {
      delayInsert = '';
      delayed = () => {
        if (!slots.has(row.id)) slots.set(row.id, structuredClone(row));
      };
      throw Error('Pending delivery');
    }
    if (!slots.has(row.id)) slots.set(row.id, structuredClone(row));
    if (loseNext && row.id.startsWith(loseNext)) {
      loseNext = '';
      throw Error('Lost reply');
    }
  };
  type Device = typeof left;
  const upgrade = async (
    device: Device,
    review: Awaited<ReturnType<Device['review']>>,
    subject = account,
  ) => {
    const pair = {
      lead: await stationId(left.db),
      peer: await stationId(right.db),
    };
    const peer = device === left ? right : left;
    return upgradeStation(device.db, device.options, review, pair, {
      // The two isolated stations share this one browser context. Hide
      // only the peer's known stores, including its reverse copies.
      inventory: async () => {
        const other = new Set([
          peer.db.name,
          peer.options.sourceName,
          peer.options.sourceName + '-before',
          peer.options.sourceName + '-copy',
        ]);
        return (await indexedDB.databases()).filter(
          ({ name }) => !name || !other.has(name),
        );
      },
      identity: {
        issuer: remote.databaseUrl,
        subject: () => account,
        token: async () => 'synthetic',
        addControl: insert,
        addSeed: insert,
      },
      grant: {
        matches: (_, candidate) => candidate === subject,
        current: () => {},
        signal: device.options.signal,
        setup: false,
      },
    });
  };
  function ordinary(device: Device) {
    const guarded = catalogStorage({
      url: remote.databaseUrl,
      signal: device.options.signal,
      account,
      request: remote.fetch,
      station: device.db,
      token: async () => 'synthetic',
      add: async (slot) => {
        await insert(account, slot, device.options.signal, async () => {
          const seed = await guarded.authority();
          if (
            !seed ||
            seed.head.library !== slot.head.library ||
            slot.head.base === 0
          )
            throw Error('Expected an activated transfer.');
        });
      },
    });
    return dexieCatalog(account, guarded);
  }
  return {
    upgrade,
    ordinary,
    claim: (device: Device) => stationId(device.db),
    admit: (device: Device) =>
      checkEditorAdmission(device.db, remote.databaseUrl),
    interruptRelay: () => {
      abortRelay = true;
    },
    abortDuringGuard: (prefix: string) => {
      cancelInsert = prefix;
    },
    cancelledReads: () => reads - offset,
    delay: (prefix: string) => {
      delayInsert = prefix;
    },
    deliver: () => {
      if (!delayed) throw Error('Missing delayed insert');
      delayed();
    },
    parts: () => [...parts.keys()] as string[],
    loseReply: (prefix: string) => {
      loseNext = prefix;
    },
    driftBefore: (prefix: string) => {
      driftBefore = prefix;
    },
    keys: () => [...slots.keys()].map((k) => String(k).slice(0, 2)).sort(),
    left,
    right,
    purges,
    child,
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

export async function seedPair(mode: 'normal' | 'near-capacity') {
  const f = await prepare(mode);
  const { left, right } = f;
  const x = await left.review(),
    y = await right.review();
  await left.stage(x, y.shared);
  await right.stage(y, x.shared);
  if (mode === 'near-capacity') {
    // Repeat staging, then reverse an unchanged full-size copy before
    // the first publication.
    await left.stage(x, y.shared);
    const copy = await left.rollback('-before');
    const { library, device, purges } = left.original;
    if (!equal(copy, { library, device, purges }))
      throw Error('The unchanged V8 copy differs from its source.');
  }
  const a = await f.upgrade(left, x),
    b = await f.upgrade(right, y);
  await a.begin(y.shared);
  const seed = await a.seed();
  if (seed.status !== 'confirmed' || !seed.head) throw Error('Expected seed');
  const join = await b.seed(seed.head);
  if (join.status !== 'merge') throw Error('Expected review');
  await b.seed(seed.head, join.review);
  await b.seed(seed.head);

  return { f, leadReview: x, lead: a, peer: b, head: seed.head };
}
