import Dexie from 'dexie';
import type { BackupFiles } from '../platform/backup-files';
import type { ScratchtreeDatabase as DB } from './database';
import { applicationFields } from './confirmation';
import {
  activationKey,
  copyAccount,
  readArchive,
  cacheCleanupKey,
  cacheSource,
  cleanupReceipt,
  originalRows,
  readActivation,
  retiredSourceKey,
  type Activation,
} from './detached';
import {
  committedHandoff,
  joiningFence,
  pendingHandoff,
  type Handoff,
} from './handoff';
import { canonicalJson, digest, readJournalMetadata } from './intents';
import { localInputs, releaseInput } from './local-capture';
import { scopedPeerBuffers } from './peer-recovery';
import { readRawBuffers, recoveryChunks } from './recovery';
import type { CopyExport } from './service-types';

const prefix = (account: string) => 'copy-archive:' + account + ':';
export function countCopyArchives(plain: DB, account: string | null) {
  return account
    ? plain.device.where('key').startsWith(prefix(account)).count()
    : Promise.resolve(0);
}
const changed = () =>
  Error('The saved copies changed. Export both copies again before archiving.');

interface CopyBinding {
  plain: DB;
  cache: DB;
  account: string;
  joining?: Handoff;
  detached?: Activation;
  check: () => void;
}
type Proof = { exportedAt: string; signature: string };

// The cache is read only. Hold its read lock through the short plain-store
// decision so that a newer cache write cannot slip between review and commit.
// No file dialog, network request, or user interaction runs inside either lock.
export function inspectCopies(
  { plain, cache, account, joining, detached, check }: CopyBinding,
  reviewed?: Proof,
) {
  return cache.transaction(
    'r',
    [
      cache.libraries,
      cache.notes,
      cache.orders,
      cache.purges,
      cache.witnesses,
      cache.pending,
      cache.drafts,
      cache.undo,
      cache.recovery,
      cache.device,
    ],
    async (lock) => {
      check();
      if (joining) await committedHandoff(cache, joining);
      const sourceDigest = await cacheSource(cache, lock, account);
      const pointers = await cache.libraries.toArray();
      const epoch = pointers.find((row) => row.id === account)?.epoch ?? null;
      if (
        detached
          ? joining || detached.mode === 'attached' || !detached.cleanupNeeded
          : !epoch || (joining && joining.epoch !== epoch)
      )
        throw changed();
      // Logout clears the entire cache. Include older shared generations as
      // well as late device input, even if the first pull has no pointer yet.
      // Select only the named application fields and device records.
      const current = {
        libraryId: account,
        epoch,
        libraries: pointers.map(applicationFields),
        notes: (await cache.notes.toArray()).map(applicationFields),
        orders: (await cache.orders.toArray()).map(applicationFields),
        purges: (await cache.purges.toArray()).map(applicationFields),
        witnesses: (await cache.witnesses.toArray()).map(applicationFields),
        drafts: await cache.drafts.toArray(),
        undo: await cache.undo.toArray(),
        pending: await cache.pending.toArray(),
        recovery: await cache.recovery.toArray(),
        buffers: await readRawBuffers(cache),
        inputs: await localInputs(cache),
        draftMarkers: await cache.device
          .where('key')
          .startsWith('draft-recovery:[')
          .toArray(),
        view:
          (await cache.device.get('library-view:' + account))?.value ?? null,
        journal: await readJournalMetadata(cache),
        archived: await readArchive(cache),
      };
      const cleanup = detached
        ? {
            account,
            epoch: current.epoch,
            signedIn: !!cache.cloud.currentUser.getValue().isLoggedIn,
            source: sourceDigest,
          }
        : null;
      const exportedAt = reviewed?.exportedAt ?? new Date().toISOString();
      return Dexie.waitFor(
        Dexie.ignoreTransaction(() =>
          plain.transaction(reviewed ? 'rw' : 'r', plain.tables, async () => {
            const pending = await pendingHandoff(plain);
            if (canonicalJson(pending) !== canonicalJson(joining ?? null))
              throw changed();
            const fence = joining ? await joiningFence(plain, joining) : null;
            const retired = await plain.device.get(retiredSourceKey);
            if (detached && (await copyAccount(plain, detached)) !== account)
              throw changed();
            const prior = detached
              ? await cleanupReceipt(plain, detached)
              : null;
            if (!fence && !detached) {
              const active = await readActivation(plain);
              if (
                active.mode !== 'attached' ||
                active.account !== account ||
                (retired !== undefined &&
                  (typeof retired.value !== 'string' ||
                    !/^[a-f0-9]{64}$/.test(retired.value)))
              )
                throw changed();
            }
            const rows = await originalRows(plain);
            if (
              [...current.archived, ...rows.archived].some(
                (row) => row.account !== account,
              )
            )
              throw changed();
            const inputs = await localInputs(plain);
            const source = await Dexie.waitFor(digest(rows));
            const holds = await Dexie.waitFor(digest(inputs));
            if (
              !detached &&
              (fence
                ? fence.source === source && fence.inputs === holds
                : retired?.value === source && !inputs.length)
            )
              throw changed();
            const copy = {
              format: 'scratchtree-copy-recovery' as const,
              version: 1 as const,
              exportedAt,
              original: { ...rows, inputs },
              current,
              peerBuffers: await scopedPeerBuffers(plain, account),
            };
            const signature = await Dexie.waitFor(
              digest([
                joining ?? null,
                fence,
                retired ?? null,
                prior,
                cleanup,
                copy,
              ]),
            );
            check();
            if (reviewed) {
              if (!lock.active || signature !== reviewed.signature)
                throw changed();
              // Keep every exact reviewed pair, even if another older editor later
              // writes again. Detach only clears the staging tables, never this key.
              await plain.device.add({
                key: prefix(account) + crypto.randomUUID(),
                value: copy,
              });
              if (cleanup) {
                // The local editor remains active. Preserve its input
                // and authorize only this reviewed cache for later cleanup.
                await plain.device.put({
                  key: cacheCleanupKey,
                  value: cleanup,
                });
              } else if (fence) {
                // Leave the committed receipt and pending decision intact. Normal
                // startup rechecks both and is still the only path to activation.
                await plain.device.put({
                  key: activationKey,
                  value: { ...fence, source, inputs: holds },
                });
              } else {
                for (const input of inputs)
                  await releaseInput(plain, input.epoch, input.request);
                await plain.device.put({
                  key: retiredSourceKey,
                  value: source,
                });
              }
              check();
              if (!lock.active) throw changed();
            }
            return { copy, proof: { exportedAt, signature } };
          }),
        ),
      );
    },
  );
}

type Copy = Awaited<ReturnType<typeof inspectCopies>>['copy'];

export function copyArchives(plain: DB, active: Activation) {
  return plain.transaction('r', plain.device, async () => {
    const account = await copyAccount(plain, active);
    if (
      !account ||
      canonicalJson(await readActivation(plain)) !== canonicalJson(active)
    )
      throw changed();
    const keys = await plain.device
      .where('key')
      .startsWith(prefix(account))
      .primaryKeys();
    if (!keys.length) throw changed();
    return keys;
  });
}

// Read one immutable pair at a time when exporting previously archived work.
// Recheck the account for each read and never include other device settings.
export async function* archiveChunks(
  plain: DB,
  active: Activation,
  keys: string[],
) {
  yield '{"format":"scratchtree-copy-archives","version":1,"copies":[';
  for (const [index, key] of keys.entries()) {
    const copy = await plain.transaction('r', plain.device, async () => {
      const account = await copyAccount(plain, active);
      if (
        !account ||
        !key.startsWith(prefix(account)) ||
        canonicalJson(await readActivation(plain)) !== canonicalJson(active)
      )
        throw changed();
      const row = (await plain.device.get(key))?.value as Copy | undefined;
      if (
        !row ||
        row.format !== 'scratchtree-copy-recovery' ||
        row.version !== 1 ||
        row.current.libraryId !== account
      )
        throw changed();
      return row;
    });
    if (index) yield ',';
    yield* recoveryChunks(copy);
  }
  yield ']}';
}

export async function exportCopies(
  files: BackupFiles,
  browser: boolean,
  chunks: AsyncIterable<string>,
  check: () => void,
): Promise<CopyExport | null> {
  async function* checked() {
    for await (const chunk of chunks) {
      check();
      yield chunk;
    }
    check();
  }
  if (browser) {
    const parts: Blob[] = [];
    for await (const chunk of checked()) parts.push(new Blob([chunk]));
    return { file: new Blob(parts, { type: 'application/json' }) };
  }
  if (!files.chooseRecoveryWrite)
    throw Error(
      'A recovery file writer is required. Both copies are retained.',
    );
  return (await files.chooseRecoveryWrite(checked())) ? {} : null;
}
