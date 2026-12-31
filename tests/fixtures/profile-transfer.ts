import { CatalogDatabase } from '../../src/lib/catalog/database';
import { CatalogSession } from '../../src/lib/catalog/session';
import { ScratchtreeDatabase } from '../../src/lib/sync/database-core';
import { PersistentSession } from '../../src/lib/sync/session';
import {
  detach,
  readActivation,
  setActivation,
  type Transfer,
} from '../../src/lib/sync/detached';
import { libraryIdForUser } from '../../src/lib/sync/intents';
import { DexieRepository } from '../../src/lib/sync/repository';
import { item } from './items';

import {
  decodeShared,
  validateShared,
  type CatalogPort,
  type Head,
} from '../../src/lib/catalog/cloud-protocol';
import { syncCatalog } from '../../src/lib/catalog/cloud-sync';
import { stageLibrary } from '../../src/lib/catalog/transfer';
import {
  rollbackV8Profile,
  transferV8Profile,
} from '../../src/lib/catalog/profile-transfer';
import { reconcileTransfer } from '../../src/lib/sync/rejoin';
import { MAX_ENVELOPE, MAX_SOURCE } from '../../src/lib/domain/notes';
import { readV8Profile } from '../../src/lib/catalog/export-v8';

export { transferV8Profile, rollbackV8Profile, CatalogDatabase };

import { readLedger } from '../../src/lib/catalog/cloud-journal';
export { readLedger, verifyTransferCompanion };
import { verifyTransferCompanion } from '../../src/lib/catalog/profile-marker';
export { CatalogSession, readActivation, setActivation, ScratchtreeDatabase };

export const account = 'synthetic-owner';
import { pilotSource } from '../../src/lib/catalog/profile-inventory';
export const sourceName = pilotSource;
export const targetName = 'scratchtree-synthetic-v8-rollback';
export const id = '00000000-0000-4000-8000-000000000001';
const tree = '00000000-0000-4000-8000-000000000002';
const deleted = '00000000-0000-4000-8000-000000000003';
const purged = '00000000-0000-4000-8000-000000000004';
export const catalog = (suffix = 'source') =>
  new CatalogDatabase('scratchtree-synthetic-catalog-transfer-' + suffix);
export function options() {
  return { account, sourceName, signal: new AbortController().signal };
}
const files = {
  chooseRead: async () => null,
  chooseWrite: async () => null,
  writeSafety: async () => {
    throw Error('Unexpected file write.');
  },
};

export function openV8(localName: string) {
  return PersistentSession.open({
    localName,
    databaseUrl: 'https://example.invalid',
    files,
    createDatabase(options) {
      if (options.databaseUrl || options.name !== localName)
        throw Error('Unexpected transport.');
      return new ScratchtreeDatabase(options);
    },
  });
}

export async function seed(subject = account) {
  const identity = await libraryIdForUser(subject);
  const db = new ScratchtreeDatabase({ name: sourceName });
  const epoch = crypto.randomUUID();
  const source: Transfer = {
    epoch,
    pending: [],
    archived: [],
    journal: { sequence: 0, sources: [] },
    purges: [{ id: purged, epoch, purgedAt: 123 }],
    backup: {
      format: 'scratchtree',
      version: 8,
      exportedAt: new Date(0).toISOString(),
      library: {
        items: [
          item({ id: tree, kind: 'tree', markdown: 'Parent', color: 'teal' }),
          item({
            id,
            parentId: tree,
            markdown: 'Before detachment',
            done: true,
          }),
          item({
            id: deleted,
            markdown: 'Trash',
            deletedAt: Date.now(),
            restoreIndex: 1,
          }),
        ],
        groups: [
          { id: 'favorites', name: 'Favorites', itemIds: [deleted, id] },
        ],
        purgedIds: [purged],
      },
      device: {
        drafts: [
          {
            key: 'compose:' + tree,
            markdown: 'Private draft',
            updatedAt: 12,
            revision: 3,
          },
        ],
        undoDeleteIds: [deleted],
        recovery: [
          {
            id: crypto.randomUUID(),
            originEpoch: epoch,
            kind: 'source',
            reason: 'unknown',
            recordedAt: 1,
            itemId: id,
            markdown: 'Private recovery',
          },
        ],
      },
    },
  };
  try {
    const activation = await detach(db, source, identity);
    await setActivation(db, { ...activation, cleanupNeeded: false });
    await db.device.put({ key: 'other-setting', value: 'retained on source' });
  } finally {
    db.close();
  }
  const session = await openV8(sourceName);
  try {
    await session.repository.loadWorkspace();
    await session.repository.saveItemSource(id, 'After detachment 🌲\r\n', {
      key: id,
      revision: 1,
    });
  } finally {
    session.close();
  }
  // Interrupt a second edit after the real journal and recovery commit.
  const writer = new ScratchtreeDatabase({ name: sourceName });
  const repository = new DexieRepository(writer, files);
  try {
    await repository.loadWorkspace();
    writer.witnesses.hook('creating', () => {
      throw Error('interrupt V8 edit');
    });
    await repository
      .saveItemSource(id, 'Uncommitted alternative', { key: id, revision: 2 })
      .then(
        () => {
          throw Error('Expected an interrupted edit.');
        },
        (error) => {
          if (error.message !== 'interrupt V8 edit') throw error;
        },
      );
  } finally {
    repository.close();
  }
  return readV8(sourceName);
}

export async function readV8(name: string) {
  const db = new ScratchtreeDatabase({ name });
  try {
    const activation = await readActivation(db);
    const repo = new DexieRepository(db, files);
    const epoch = (await db.libraries.get('local'))!.epoch;
    repo.bindTransferredEpoch(epoch);
    const {
      backup: { library, device },
      ...rest
    } = await repo.readTransfer();
    return {
      activation,
      ...rest,
      library,
      device,
      witnesses: await db.witnesses.toArray(),
      other: await db.device.get('other-setting'),
    };
  } finally {
    db.close();
  }
}

export async function edit(db: CatalogDatabase) {
  const session = await CatalogSession.open(db, { kind: 'local' });
  const command = session.command({
    kind: 'edit',
    id,
    markdown: 'Catalog edit 🧭',
    version: (await session.header(id)).version,
    draft: { key: id, revision: 3 },
  });
  await session.reserve(command);
  await session.commit(command);
  await session.checkpoint({
    key: 'compose:trash',
    markdown: 'More private input',
    updatedAt: 20,
    revision: 2,
  });
  return session.bound;
}

// One synthetic revision, no service or credentials. Lose its first reply
// after publication so the real client must retry its original operation.
export async function interruptedPublication() {
  await seed();
  const db = catalog();
  const peer = catalog('peer');
  let head: Head | null = null;
  let payload: Uint8Array | undefined;
  const port: CatalogPort = {
    head: async () => head,
    prepare: async () => [0],
    put: async (_p, i, block) => {
      if (i !== 0) throw Error('The fixture expects a single chunk.');
      payload = block.slice();
    },
    publish: async (p) => {
      if (!payload) throw Error('Missing synthetic payload.');
      if (!head) {
        const bytes = validateShared(
          decodeShared(payload, p.library),
          p.library,
        );
        head = { ...p, revision: 1, bytes };
        throw Error('Interrupted publication');
      }
      if (p.id !== head.id) throw Error('Retry changed the proposal.');
      return { status: 'accepted', head };
    },
    get: async () => payload!,
  };
  const pass = (handle: CatalogDatabase, subject = account) =>
    syncCatalog(handle, subject, port, {
      signal: options().signal,
      adopt: async (commit) => {
        await commit();
      },
    });
  try {
    await transferV8Profile(db, options());
    const expected = await edit(db);
    const first = await pass(db).catch((error) => error.message);
    db.close();
    await db.open();
    const request = { ...options(), expected, targetName };
    const interrupted = await rollbackV8Profile(db, request).catch(
      (error) => error.message,
    );
    const different = await pass(db, 'wrong-user').catch(
      (error) => error.message,
    );
    const retry = await pass(db);
    await stageLibrary(
      peer,
      { kind: 'local' },
      { items: [], drafts: [], purgedIds: [], undoDeleteIds: [] },
      null,
    );
    const received = await pass(peer);
    const session = await CatalogSession.open(peer, { kind: 'local' });
    const [note] = await session.lookup([id]);
    const privateRows =
      (await peer.drafts.count()) +
      (await peer.recovery.count()) +
      session.info.undoDeleteIds.length;
    await rollbackV8Profile(db, request);
    const target = await readV8(targetName);
    return {
      first,
      different,
      interrupted,
      retry,
      received,
      note,
      privateRows,
      wire: new TextDecoder().decode(payload),
      target,
    };
  } finally {
    peer.close();
    db.close();
  }
}

export async function rejoin(legacyTime?: number) {
  const db = new ScratchtreeDatabase({ name: targetName });
  try {
    const activation = await readActivation(db);
    const reader = new DexieRepository(db, files);
    reader.bindTransferredEpoch((await db.libraries.get('local'))!.epoch);
    const local = await reader.readTransfer();
    const baseline = activation.baseline!;
    const remote: Transfer = {
      ...local,
      epoch: baseline.epoch,
      pending: [],
      archived: [],
      journal: { sequence: 0, sources: [] },
      purges: local.purges.map((row) => ({
        ...row,
        epoch: baseline.epoch,
        purgedAt: legacyTime ?? row.purgedAt,
      })),
      backup: {
        ...local.backup,
        library: structuredClone(baseline.library),
        device: { drafts: [], recovery: [], undoDeleteIds: [] },
      },
    };
    const reconcile = () =>
      reconcileTransfer(local, remote, baseline, activation.account!);
    const matched = reconcile();
    remote.backup.library.items.find((row) => row.id === id)!.markdown =
      'A later V8 edit';
    const conflict = reconcile();
    return {
      ...(legacyTime !== undefined && {
        purgedAt: matched.transfer.purges[0].purgedAt,
      }),
      admitted: matched.admitted.map((p) => p.command.kind),
      conflicts: conflict.admitted,
      remote: conflict.transfer.backup.library.items.find(
        (row) => row.id === id,
      )!.markdown,
      retained: conflict.transfer.backup.device.recovery.some(
        (row) =>
          row.kind === 'library' &&
          row.snapshot.items.some((n) => n.markdown === 'Catalog edit 🧭'),
      ),
    };
  } finally {
    db.close();
  }
}

export async function overCapacity() {
  await seed();
  const db = catalog();
  try {
    await transferV8Profile(db, options());
    const s = await CatalogSession.open(db, { kind: 'local' });
    const text = 'x'.repeat(MAX_SOURCE);
    let last = '';
    for (let i = 0; i < 10; i++) {
      last = crypto.randomUUID();
      const command = s.command({
        kind: 'capture',
        request: {
          id: last,
          location: { itemId: null, scope: 'live' },
          markdown: text,
          draft: { key: 'compose', revision: i + 1 },
        },
      });
      await s.reserve(command);
      await s.commit(command);
    }
    const rollback = () =>
      rollbackV8Profile(db, { ...options(), expected: s.bound, targetName });
    const blocked = await rollback().catch((error) => error.message);
    const opened = await ScratchtreeDatabase.exists(targetName);
    const command = s.command({
      kind: 'edit',
      id: last,
      version: (await s.header(last)).version,
      markdown: 'Reduced',
      draft: { key: last, revision: 1 },
    });
    await s.reserve(command);
    await s.commit(command);
    // The full V8 envelope fits, but the original pending commands and
    // the new replacement cannot fit together. No destination row may leak.
    const { backup } = await readV8Profile(db, s.bound);
    const room =
      MAX_ENVELOPE - new TextEncoder().encode(JSON.stringify(backup)).length;
    await s.checkpoint({
      key: 'compose',
      revision: 20,
      updatedAt: 20,
      markdown: 'y'.repeat(room - 128),
    });
    // Preexisting empty destinations also need the reservation before
    // writing V8. An empty schema can outlive an aborted transaction.
    const destination = new ScratchtreeDatabase({ name: targetName });
    await destination.open();
    destination.close();
    await db.manifest.delete('profile-companion-v1:' + targetName);
    const journal = await rollback().catch((error) => error.message);
    const empty = new ScratchtreeDatabase({ name: targetName });
    const leftover = await Promise.all(empty.tables.map((t) => t.count()));
    empty.close();
    await verifyTransferCompanion(db, targetName);
    await s.discardDraft('compose');
    await rollback();
    const target = await readV8(targetName);
    return {
      blocked,
      opened,
      journal,
      leftover,
      size: target.library.items.filter((n) => n.markdown === text).length,
      items: target.library.items.length,
    };
  } finally {
    db.close();
  }
}

export async function inspectEditor(
  name: string,
  subject: string,
  rollback: boolean,
) {
  const db = new CatalogDatabase(name);
  try {
    const active = (await db.manifest.get('active'))!;
    const { backup, purges } = await readV8Profile(db, active);
    const ledger = await readLedger(db, subject, active);
    const snapshot = {
      library: backup.library,
      device: backup.device,
      purges,
      ledger,
    };
    if (!rollback) return snapshot;
    const request = {
      ...options(),
      account: subject,
      expected: active,
      targetName,
    };
    await rollbackV8Profile(db, request);
    await rollbackV8Profile(db, request);
    return {
      ...snapshot,
      old: await readV8(sourceName),
      restored: await readV8(targetName),
    };
  } finally {
    db.close();
  }
}
