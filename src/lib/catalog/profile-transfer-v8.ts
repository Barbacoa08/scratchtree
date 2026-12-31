import Dexie from 'dexie';
import { disposableV8 } from './profile-marker';
import { uuid } from '../domain/validation';
import { MAX_ENVELOPE } from '../domain/notes';
import { utf8Bytes } from '../domain/utf8';
import { ScratchtreeDatabase } from '../sync/database-core';
import { DexieRepository } from '../sync/repository';
import {
  detach,
  localSource,
  readActivation,
  setActivation,
  snapshotOf,
  type Activation,
  type Baseline,
  type Transfer,
} from '../sync/detached';
import {
  digest,
  libraryIdForUser,
  preservePendingIntent,
  type IntentCommand,
  type ExpectedOutcome,
} from '../sync/intents';
import { LOCAL_INPUT_PREFIX } from '../sync/local-capture';
import { countPeerBuffers } from '../sync/peer-recovery';
import { orderRows } from '../sync/representation';
import type { BackupV8 } from '../sync/backup';
import { equal } from './cloud-journal';
import type { CatalogDatabase, Manifest } from './database';
import { readV8Profile } from './export-v8';
import { check, integer } from './transfer-validation';

export interface DetachedSource {
  activation: Activation & { account: string; baseline: Baseline };
  transfer: Transfer;
  stamp: string;
  check(): void;
}
const key = 'catalog-rollback-v1';
function disposable(name: string) {
  check(disposableV8(name), 'Select a disposable V8 profile.');
  return new ScratchtreeDatabase({ name });
}

async function unavailable(): Promise<never> {
  throw Error('File access is unavailable during transfer.');
}

// readTransfer checks the envelope and journal ordering. Verify the original
// captured input and outcome before retaining any pending row for rollback.
async function verifyJournal(
  { pending, archived }: Transfer,
  identity: string,
) {
  check(
    archived.every((row) => row.account === identity) &&
      pending.length <= 1000 &&
      utf8Bytes(JSON.stringify(pending)) <= MAX_ENVELOPE,
    'Invalid V8 journal.',
  );
  await Promise.all(
    pending.map(async (row) => {
      const { epoch, command, expected } = row;
      check(
        uuid(row.id) &&
          integer(row.recordedAt) &&
          typeof row.localApplied === 'boolean' &&
          typeof epoch === 'string' &&
          !!epoch &&
          utf8Bytes(epoch) <= 128 &&
          command &&
          expected &&
          row.fingerprint === (await digest({ epoch, command })) &&
          row.digest === (await digest({ command, expected })),
        'Invalid pending V8 command.',
      );
    }),
  );
}

async function checkRetainedInput(
  plain: ScratchtreeDatabase,
  identity: string,
) {
  check(
    !(await plain.device.get('startup-local-recovery'))?.value &&
      !(await plain.device
        .where('key')
        .startsWith(LOCAL_INPUT_PREFIX)
        .count()) &&
      !(await countPeerBuffers(plain, identity)),
    'Resolve retained V8 input before transfer.',
  );
}
export async function withDetachedProfile<T>(
  sourceName: string,
  account: string,
  signal: AbortSignal,
  work: (source: DetachedSource) => Promise<T>,
) {
  const plain = disposable(sourceName);
  const identity = await libraryIdForUser(account);
  check(await Dexie.exists(sourceName), 'Missing V8 profile.');

  try {
    await plain.open();
    return await plain.transaction('r', plain.tables, async (lock) => {
      const activation = await readActivation(plain);
      check(
        activation.mode === 'detached' &&
          activation.account === identity &&
          activation.baseline &&
          !activation.cleanupNeeded,
        'Finish signing out of the same V8 account before transfer.',
      );
      await checkRetainedInput(plain, identity);
      const pointer = await plain.libraries.get('local');
      check(pointer, 'Missing V8 library.');
      const reader = new DexieRepository(plain, {
        chooseRead: unavailable,
        chooseWrite: unavailable,
        writeSafety: unavailable,
      });
      reader.bindTransferredEpoch(pointer.epoch);
      const transfer = await reader.readTransfer();
      const detached = {
        ...activation,
        account: identity,
        baseline: activation.baseline,
      };
      await Dexie.waitFor(verifyJournal(transfer, identity));
      const stamp = await Dexie.waitFor(
        digest({ sourceName, activation, rows: await localSource(plain) }),
      );
      function current() {
        signal.throwIfAborted();
        check(lock.active, 'The V8 profile changed.');
      }
      current();
      // As in detachCache, keep an IndexedDB read lock until the other
      // database finishes publishing. A crash cannot clear the source.
      return Dexie.waitFor(
        Dexie.ignoreTransaction(() =>
          work({ activation: detached, transfer, stamp, check: current }),
        ),
      );
    });
  } finally {
    plain.close();
  }
}
function byId(a: { id: string }, b: { id: string }) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
function shared({ library }: BackupV8) {
  return {
    ...library,
    items: library.items.toSorted(byId),
    purgedIds: library.purgedIds.toSorted(),
  };
}

// A retry may follow a lost activation reply. Validate all copied rows,
// including device recovery, before reporting the earlier copy as complete.
// A caller writing a receipt must run the returned recheck inside the
// Catalog write transaction. An inspection alone acquires no write lock.
export async function verifyCopy(
  db: CatalogDatabase,
  m: Manifest,
  source: Transfer,
) {
  const { backup, purges, recheck } = await readV8Profile(db, m);
  check(
    equal(shared(backup), shared(source.backup)) &&
      equal(backup.device, source.backup.device) &&
      equal(
        purges.toSorted(byId),
        source.purges
          .map(({ id, purgedAt }) => ({ id, purgedAt }))
          .toSorted(byId),
      ),
    'The copied V8 data changed.',
  );
  return recheck;
}
// V8 rejoin only applies a replacement against its original, unchanged
// baseline. Carry the new branch as an unconfirmed operation. Never infer
// V8 acceptance from a catalog receipt or synthesize a V8 witness.
async function recordReplacement(
  target: ScratchtreeDatabase,
  previousEpoch: string,
  epoch: string,
  backup: BackupV8,
) {
  const command: IntentCommand = {
    kind: 'replaceLibrary',
    previousEpoch,
    newEpoch: epoch,
    backup,
  };
  const expected: ExpectedOutcome = {
    items: [],
    purgedIds: backup.library.purgedIds,
    orders: orderRows(snapshotOf(backup), epoch).map(
      ({ scope, parentId, ids }) => ({
        group: { scope, itemId: parentId },
        ids,
      }),
    ),
  };
  await preservePendingIntent(target, {
    id: crypto.randomUUID(),
    epoch,
    recordedAt: Date.now(),
    sequence: 0,
    command,
    expected,
    localApplied: true,
    fingerprint: await Dexie.waitFor(digest({ epoch, command })),
    digest: await Dexie.waitFor(digest({ command, expected })),
  });
}

// Inspect only the explicitly selected, disposable destination. Use the
// existing schema and recheck every table inside the actual write transaction.
export async function emptyDestination(name: string) {
  check(disposableV8(name));
  if (!(await Dexie.exists(name))) return true;
  const target = new Dexie(name);
  try {
    await target.open();
    if (!target.tables.length) return true;
    return await target.transaction('r', target.tables, async () => {
      for (const table of target.tables) if (await table.count()) return false;
      return true;
    });
  } finally {
    target.close();
  }
}

export async function restoreProfile(
  db: CatalogDatabase,
  m: Manifest,
  name: string,
  copy: Awaited<ReturnType<typeof readV8Profile>>,
  source: DetachedSource,
  current: () => void,
) {
  const { activation, transfer } = source;
  const target = disposable(name);
  const { backup, purges } = copy;
  await copy.recheck();
  const changed =
    !equal(shared(backup), shared(transfer.backup)) ||
    !equal(
      purges.toSorted(byId),
      transfer.purges
        .map(({ id, purgedAt }) => ({ id, purgedAt }))
        .toSorted(byId),
    );
  const epoch = changed ? crypto.randomUUID() : transfer.epoch;
  const receipt = {
    catalog: db.name,
    epoch: m.epoch,
    revision: m.revision,
    source: source.stamp,
  };
  current();
  await Dexie.waitFor(
    Dexie.ignoreTransaction(async () => {
      try {
        await target.open();
        await target.transaction('rw', target.tables, async () => {
          const prior = await target.device.get(key);
          if (prior) {
            await checkRetainedInput(target, activation.account);
            check(
              equal(await readActivation(target), activation) &&
                equal(prior.value, {
                  ...receipt,
                  rows: await localSource(target),
                }),
              'The V8 rollback copy changed.',
            );
            current();
            return;
          }
          for (const table of target.tables)
            check(!(await table.count()), 'Choose an empty V8 destination.');
          current();
          await detach(
            target,
            {
              ...transfer,
              epoch,
              backup,
              purges: purges.map((p) => ({ ...p, epoch })),
            },
            activation.account,
          );
          // This is a separate offline copy. It has no SDK login to clean up,
          // and the original detached baseline still owns prior pending IDs.
          await setActivation(target, activation);
          if (changed)
            await recordReplacement(
              target,
              activation.baseline.epoch,
              epoch,
              backup,
            );
          // Seed the exact view a normal detached V8 open would write. A
          // read-only reopen must preserve the receipt, including its view.
          const reader = new DexieRepository(target, {
            chooseRead: unavailable,
            chooseWrite: unavailable,
            writeSafety: unavailable,
          });
          reader.bindTransferredEpoch(epoch);
          // V8 normalizes sparse sibling ranks in both the view and Undo
          // facts. Use the ordinary reader so both agree on the first reopen.
          const initialized = await reader.loadWorkspace();
          check(
            equal(initialized.undoDeleteIds, backup.device.undoDeleteIds),
            'Rollback cannot preserve Undo.',
          );
          await target.device.add({
            key,
            value: { ...receipt, rows: await localSource(target) },
          });
          current();
        });
      } finally {
        target.close();
      }
    }),
  );
}
