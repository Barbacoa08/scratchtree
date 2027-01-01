import { seed, edit, checkpoint } from './cloud-device';
import { CatalogDatabase } from '../../src/lib/catalog/database';
import {
  activeCatalog,
  equal,
  freeze,
  readLedger,
  saveLedger,
  segment,
  stored,
  updateLedger,
} from '../../src/lib/catalog/cloud-journal';
import { ordered, readLocal } from '../../src/lib/catalog/cloud-local';
import { syncCatalog } from '../../src/lib/catalog/cloud-sync';
import { mergeRecords } from '../../src/lib/catalog/records/appends';
import {
  CHUNK_BYTES,
  chunkDigest,
  validateShared,
} from '../../src/lib/catalog/cloud-protocol';
import { check } from '../../src/lib/catalog/transfer-validation';
import { encodeRows } from '../../src/lib/catalog/record-layout';
import { rebindDevice } from '../scale-app/records/staging/device';
import { StagingAuthority } from '../scale-app/records/staging/authority';
import {
  createStage,
  uploadStage,
} from '../scale-app/records/staging/transfer';

const account = 'synthetic';
async function localState(db: CatalogDatabase) {
  const current = await activeCatalog(db);
  const tables = await Promise.all(
    db.tables
      .filter((t) => t.name !== 'manifest')
      .map(async (t) => [t.name, await t.toArray()]),
  );
  return { current, tables };
}
// This adapter uses the real reconciliation and adoption code against
// the simulated authority. There is no live service or login in this probe.
async function catchUp(
  db: CatalogDatabase,
  authority: StagingAuthority,
  signal: AbortSignal,
) {
  const result = await syncCatalog(
    db,
    account,
    {
      async head() {
        return authority.active().head;
      },
      async get(head, index) {
        check(equal(head, authority.active().head));
        return segment((await authority.readRecords()).bytes, index, head);
      },
      async prepare() {
        return [];
      },
      async put() {
        throw Error('No separate block writes.');
      },
      async publish(proposal, bytes, guard, frozen) {
        check(bytes !== undefined && frozen && !guard);
        const route = authority.active();
        const head = { ...proposal, bytes, revision: proposal.base + 1 };
        await authority.writeRecords(
          route,
          head,
          encodeRows(head.library, frozen.data),
        );
        return { status: 'accepted', head };
      },
    },
    {
      signal,
      mergeIncoming: mergeRecords,
      adopt: async (commit) => {
        await commit();
      },
    },
  );
  check(
    result.status === 'confirmed' &&
      equal(result.head, authority.active().head),
  );
}

async function interrupt(
  db: CatalogDatabase,
  bind: (db: CatalogDatabase) => Promise<string>,
) {
  const before = await readLedger(db, account, await activeCatalog(db));
  check(before?.baseline);
  const fault = Error('Interrupt local cutover.');
  const fail = () => {
    throw fault;
  };
  // Inject at the final ledger update, after replacing the stored blocks.
  db.manifest.hook('updating', fail);
  let failed = false;
  try {
    await bind(db);
  } catch (error) {
    if (error !== fault) throw error;
    failed = true;
  } finally {
    db.manifest.hook('updating').unsubscribe(fail);
  }
  db.close();
  await db.open();
  check(
    failed &&
      equal(before, await readLedger(db, account, await activeCatalog(db))),
  );
  await stored(db, before.baseline);
}

export async function deviceTrial(scenario: 'peer' | 'rollback' | 'pending') {
  const advance = scenario === 'peer';
  const names = [crypto.randomUUID(), crypto.randomUUID()];
  const dbs = names.map(
    (name) => new CatalogDatabase('scratchtree-synthetic-catalog-' + name),
  );
  const [a, b] = dbs;
  const signal = new AbortController().signal;
  try {
    const length = scenario === 'rollback' ? 300000 : 2000;
    const ids = await seed(names[0], 4, length);
    await seed(names[1], 4, length, ids);
    for (const db of dbs) await db.open();
    const shared = (await readLocal(a, await activeCatalog(a))).shared;
    const library = crypto.randomUUID();
    const original = ordered(shared);
    if (scenario === 'rollback') original.items.reverse();
    const { proposal, bytes } = await freeze(account, library, 32, original);
    if (scenario === 'rollback') {
      const split = CHUNK_BYTES / 2;
      proposal.ends = [split, bytes.length];
      proposal.chunks = [
        await chunkDigest(bytes.subarray(0, split)),
        await chunkDigest(bytes.subarray(split)),
      ];
      check(!equal(original, ordered(original)));
    }
    const head = {
      ...proposal,
      revision: 33,
      bytes: validateShared(shared, library),
    };
    const source = {
      head,
      get: async (index: number) => segment(bytes, index, head),
    };
    for (const db of dbs) {
      const current = await activeCatalog(db);
      check(equal((await readLocal(db, current)).shared, shared));
      await saveLedger(
        db,
        current,
        undefined,
        updateLedger(account, current, head, null),
        signal,
        { proposal, bytes },
      );
    }
    const authority = await StagingAuthority.open(account, source);
    const candidate = crypto.randomUUID();
    const plan = await createStage(account, source, candidate, 4096);
    await uploadStage(plan, authority.upload);
    const fence = authority.fence(authority.active(), candidate);
    await authority.verify(fence);
    const route = await authority.activate(fence);
    await edit(names[1], ids[0], 3500);
    await checkpoint(names[1], ids[1]);
    const before = await Promise.all(dbs.map(localState));
    const bind = (db: CatalogDatabase) =>
      rebindDevice(db, account, authority, signal);
    if (scenario === 'pending') {
      const active = await activeCatalog(b);
      const link = await readLedger(b, account, active);
      const changes = (await readLocal(b, active)).shared;
      const pending = await freeze(account, library, head.revision, changes);
      const unresolved = updateLedger(account, active, head, pending.proposal);
      await saveLedger(b, active, link, unresolved, signal, pending);
      let rejected = false;
      try {
        await bind(b);
      } catch (error) {
        if (!(
          error instanceof Error && error.message.includes('unfinished sync')
        ))
          throw error;
        rejected = true;
      }
      b.close();
      await b.open();
      const after = await readLedger(b, account, await activeCatalog(b));
      check(
        rejected &&
          equal(after, unresolved) &&
          equal((await stored(b, pending.proposal)).data, changes),
      );
      check(equal(before, await Promise.all(dbs.map(localState))));
      return { pendingPreserved: true };
    }
    await interrupt(a, bind);
    check((await bind(a)) === 'rebound');
    if (advance) {
      const changed = ordered(structuredClone(shared));
      changed.items.find((i) => i.id === ids[3])!.done = true;
      const next = await freeze(account, library, 1, changed);
      await authority.writeRecords(
        route,
        {
          ...next.proposal,
          revision: 2,
          bytes: validateShared(changed, library),
        },
        encodeRows(library, changed),
      );
    }
    check((await bind(b)) === 'rebound');
    for (const db of dbs) {
      db.close();
      await db.open();
      check((await bind(db)) === 'unchanged');
      const link = await readLedger(db, account, await activeCatalog(db));
      check(link?.baseline && equal(link.baseline, route.head));
      check(equal((await stored(db, link.baseline)).data, ordered(shared)));
    }
    check(equal(before, await Promise.all(dbs.map(localState))));
    if (advance) {
      const local = await readLocal(b, await activeCatalog(b));
      const priorDrafts = await b.drafts.toArray();
      await catchUp(b, authority, signal);
      await catchUp(a, authority, signal);
      for (const db of dbs) {
        db.close();
        await db.open();
        const current = await readLocal(db, await activeCatalog(db));
        check(current.shared.items.find((i) => i.id === ids[3])?.done);
        check(
          equal(
            current.shared.items.find((i) => i.id === ids[0]),
            local.shared.items.find((i) => i.id === ids[0]),
          ),
        );
      }
      const state = await authority.readRecords();
      check(
        !JSON.stringify(state.data).includes('PRIVATE') &&
          !JSON.stringify(state.data).includes('Original unsent draft'),
      );
      const drafts = await b.drafts.toArray();
      check(
        equal(
          drafts.map(({ epoch, ...d }) => d),
          priorDrafts.map(({ epoch, ...d }) => d),
        ),
        'Device draft changed during catch-up.',
      );
    } else {
      const restored = authority.rollback(route);
      for (const db of dbs) {
        if (db === b) {
          const newer = ordered(structuredClone(shared));
          newer.items[0].done = true;
          const next = await freeze(account, library, head.revision, newer);
          await authority.writeBlocks(restored, {
            head: {
              ...next.proposal,
              revision: head.revision + 1,
              bytes: validateShared(newer, library),
            },
            get: async (i) => segment(next.bytes, i, next.proposal),
          });
        }
        check((await bind(db)) === 'rebound');
        db.close();
        await db.open();
        const link = await readLedger(db, account, await activeCatalog(db));
        check(link?.baseline && equal(link.baseline, head));
        const restoredBytes = (await stored(db, link.baseline)).bytes;
        check(
          restoredBytes.length === bytes.length &&
            restoredBytes.every((b, i) => b === bytes[i]),
        );
      }
      check(equal(before, await Promise.all(dbs.map(localState))));
    }
    return {
      devices: 2,
      revision: authority.active().head.revision,
      drafts: before[1].current.drafts,
    };
  } finally {
    for (const db of dbs) await db.delete();
  }
}
