import type { Table } from 'dexie';
import { item } from '../../fixtures/items';
import { CatalogDatabase } from '../../../src/lib/catalog/database';
import { stageLibrary, type LibraryInput } from './transfer';
import { profile, uuid } from './workload';
import {
  stagedTransfers,
  reclaimStagedTransfer,
  type Attempt,
} from './transfer-cleanup';

const sample = (n: number) =>
  item({
    id: uuid(n),
    position: n,
    markdown: 'Synthetic 🌴 ' + n,
  });

export async function begin(name: string) {
  const db = new CatalogDatabase(name);
  const seed = (n: number): LibraryInput => ({
    items: [sample(n)],
    drafts: [
      { key: uuid(n), markdown: 'draft ' + n, revision: 1, updatedAt: 2 },
    ],
    purgedIds: [uuid(n + 10)],
    undoDeleteIds: [],
    recovery: [
      {
        id: uuid(n + 20),
        kind: 'source',
        reason: 'rejected',
        itemId: uuid(n),
        originEpoch: 'prior',
        recordedAt: 1,
        markdown: 'kept ' + n,
      },
    ],
  });
  const prior = await stageLibrary(db, profile, seed(1), null);
  const active = await stageLibrary(db, profile, seed(2), prior);
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  async function* items() {
    for (let i = 0; i < 1024; i++) yield sample(i);
    paused.resolve();
    await resume.promise;
    yield sample(1024);
  }
  const writing = stageLibrary(
    db,
    profile,
    {
      items: items(),
      drafts: [],
      purgedIds: [],
      undoDeleteIds: [],
    },
    active,
  );
  await Promise.race([paused.promise, writing]);
  return {
    markers: (await db.manifest.count()) - 1,
    headers: await db.headers.count(),
    active: active.epoch,
    prior: prior.epoch,
  };
}

async function rejected(work: () => Promise<unknown>, reason: string) {
  try {
    await work();
  } catch (error) {
    if (String(error).includes(reason)) return;
    throw error;
  }
  throw Error('Accepted unsafe cleanup: ' + reason);
}

export async function busy(name: string) {
  const db = new CatalogDatabase(name);
  try {
    const [candidate] = await stagedTransfers(db);
    await rejected(() => reclaimStagedTransfer(db, candidate), 'busy');
    return candidate;
  } finally {
    db.close();
  }
}

export async function afterClose(
  name: string,
  candidate: Attempt,
  active: string,
  prior: string,
) {
  const db = new CatalogDatabase(name);
  try {
    await db.open();
    const { epoch } = candidate;
    const remaining = () => db.headers.where('epoch').equals(epoch).count();
    const before = await remaining();
    // Also simulate later staging batches that would have completed before
    // a crash at publication. Keep exact copies in the published generation.
    async function stageBatch<T extends { epoch: string }>(
      table: Table<T, [string, string]>,
    ) {
      const source = await table.where('epoch').equals(active).first();
      if (!source) throw Error('Missing later batch fixture');
      await table.add({ ...source, epoch });
      if ((await table.where('epoch').equals(epoch).count()) !== 1)
        throw Error('Missing staged batch');
    }
    await stageBatch(db.orders);
    await stageBatch(db.drafts);
    await stageBatch(db.tombstones);
    const refuse = (attempt: Attempt) =>
      rejected(() => reclaimStagedTransfer(db, attempt), 'Missing or changed');
    await refuse({ ...candidate, epoch: active });
    await refuse({ ...candidate, epoch: prior });
    await refuse({ ...candidate, token: crypto.randomUUID() });
    await refuse({
      ...candidate,
      profile: { kind: 'offline', account: 'other' },
    });

    await db.manifest.update('active', { epoch });
    await rejected(
      () => reclaimStagedTransfer(db, candidate),
      'Active or unrelated',
    );
    await db.manifest.update('active', { epoch: active });

    // Unexpected protected data at the targeted epoch must abort the whole
    // cleanup transaction, even when the active manifest looks unrelated.
    const id = uuid(90);
    const command = {
      id,
      at: 1,
      bound: { epoch, profile, revision: 0, sequence: 0 },
      change: { kind: 'done' as const, id: uuid(0), done: true, version: 0 },
    };
    const protectedWork = () =>
      rejected(
        () => reclaimStagedTransfer(db, candidate),
        'Protected catalog work',
      );
    await db.holds.add({ epoch, id, command });
    await protectedWork();
    await db.holds.delete([epoch, id]);
    await db.receipts.add({
      epoch,
      id,
      command,
      sequence: 1,
      result: { epoch, revision: 1 },
    });
    await protectedWork();
    await db.receipts.delete([epoch, id]);
    const recovery = await db.recovery.where('epoch').equals(active).first();
    if (!recovery) throw Error('Missing active recovery');
    await db.recovery.add({ ...recovery, epoch });
    await protectedWork();
    await db.recovery.delete([epoch, recovery.id]);

    await db.holds.add({
      epoch: active,
      id,
      command: { ...command, bound: { ...command.bound, epoch: active } },
    });
    const fail = () => {
      throw Error('Interrupted batch');
    };
    db.headers.hook('deleting', fail);
    await rejected(
      () => reclaimStagedTransfer(db, candidate),
      'Interrupted batch',
    );
    db.headers.hook('deleting').unsubscribe(fail);
    const guarded = await remaining();
    const done = await reclaimStagedTransfer(db, candidate);
    db.close();
    await db.open();
    const interrupted = await remaining();
    const [resumed] = await stagedTransfers(db);
    if (resumed.token !== candidate.token)
      throw Error('Lost cleanup ownership');
    let calls = 1;
    while (!(await reclaimStagedTransfer(db, resumed))) {
      if (++calls > 10) throw Error('No cleanup progress');
    }
    await refuse(candidate);
    db.close();
    await db.open();
    return {
      before,
      guarded,
      done,
      interrupted,
      candidates: await stagedTransfers(db),
      active: (await db.manifest.get('active'))?.epoch,
      headers: await db.headers.count(),
      sources: (await db.sources.toArray()).map((row) => row.markdown).sort(),
      orders: await db.orders.count(),
      drafts: (await db.drafts.toArray()).map((row) => row.markdown).sort(),
      purges: await db.tombstones.count(),
      recovery: (await db.recovery.toArray())
        .map(({ record }) => 'markdown' in record && record.markdown)
        .sort(),
      hold: (await db.holds.get([active, id]))?.command.bound.epoch,
    };
  } finally {
    await db.delete();
  }
}

// Simulate a lost lock domain by fencing the attempt just before its next
// content batch, order batch, or publication. No stale action may commit.
export async function staleWriter(name: string) {
  const db = new CatalogDatabase(name);
  try {
    for (const count of [1, 512, 0]) {
      async function* items() {
        for (let i = 0; i < count; i++) yield sample(i);
        const [key] = await db.manifest.toCollection().primaryKeys();
        await db.table('manifest').update(key, { state: 'discarding' });
      }
      await rejected(
        () =>
          stageLibrary(
            db,
            profile,
            {
              items: items(),
              drafts: [],
              purgedIds: [],
              undoDeleteIds: [],
            },
            null,
          ),
        'Missing or changed',
      );
      const [attempt] = await stagedTransfers(db);
      if (
        !attempt ||
        (await db.manifest.get('active')) ||
        (await db.headers.count()) !== (count === 512 ? 512 : 0) ||
        (await db.orders.count())
      )
        throw Error('Stale writer mutated catalog');
      for (let n = 0; !(await reclaimStagedTransfer(db, attempt)); n++)
        if (n >= 2) throw Error('Unexpected staged rows');
    }
  } finally {
    await db.delete();
  }
}

// A second initializer cannot strand the first profile's staged data.
export async function bootstrap(name: string) {
  const db = new CatalogDatabase(name);
  const paused = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  const empty = { drafts: [], purgedIds: [], undoDeleteIds: [] };
  async function* rows() {
    paused.resolve();
    await finish.promise;
    for (let i = 1; i <= 513; i++) yield sample(i);
  }
  const writing = stageLibrary(db, profile, { ...empty, items: rows() }, null);
  try {
    await Promise.race([paused.promise, writing]);
    if (
      (await stagedTransfers(db)).length !== 1 ||
      (await db.headers.count()) !== 0
    )
      throw Error('Missing zero-row staging marker');
    await rejected(
      () =>
        stageLibrary(
          db,
          { kind: 'local' },
          { ...empty, items: [sample(777)] },
          null,
        ),
      'initializing',
    );
  } finally {
    finish.resolve();
    try {
      await writing;
      if (
        (await stagedTransfers(db)).length ||
        (await db.headers.count()) !== 513
      )
        throw Error('Unpublished data after initialization');
    } finally {
      await db.delete();
    }
  }
}
