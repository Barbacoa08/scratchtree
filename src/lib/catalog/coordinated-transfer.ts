// Offline operator workflow. Keep the ordinary first-sign-in guard in force.
// The two machines and the scheduled V8 writer must already be stopped.
// Matching reads can detect drift, but they cannot lock another writer.
import {
  readRemoteLibrary,
  sharedKey,
  type RemoteReadOptions,
} from '../sync/confirmation';
import { stationId } from './editor-admission';
import { digest, libraryIdForUser } from '../sync/intents';
import { workspaceGroups } from '../domain/groups';
import { cloudConfiguration } from '../sync/configuration';
import { verifyTransferCompanion } from './profile-marker';
import { withDetachedProfile, verifyCopy } from './profile-transfer-v8';
import { transferV8Profile, type ProfileTransfer } from './profile-transfer';
import { activeCatalog, assemble, equal, readLedger } from './cloud-journal';
import { ordered } from './cloud-local';
import {
  validCatalogAccount,
  validateHead,
  type CatalogPort,
} from './cloud-protocol';
import type { CatalogDatabase } from './database';
import { check } from './transfer-validation';

export interface Station extends ProfileTransfer {
  // The caller supplies a fresh scoped grant for the verified subject.
  remote: RemoteReadOptions;
}

export interface Checkpoint {
  shared: string;
  source: string;
}

export function captureStation({
  sourceName,
  account,
  remote,
  signal,
}: Station): Station {
  const { databaseUrl, token, fetch } = remote;
  return { sourceName, account, signal, remote: { databaseUrl, token, fetch } };
}

export async function inspectStation({
  account,
  remote,
  sourceName,
  signal,
}: Station) {
  signal.throwIfAborted();
  check(
    validCatalogAccount(account) &&
      /^https:\/\/[a-z0-9-]+\.dexie\.cloud$/.test(remote.databaseUrl) &&
      remote.databaseUrl !== cloudConfiguration.databaseUrl,
    'Use a separate test account for the transfer.',
  );
  const libraryId = await libraryIdForUser(account);
  const read = () => readRemoteLibrary({ ...remote, libraryId, signal });
  const view = await read();
  check(!view.notices.length, 'Resolve the V8 notices before transfer.');
  const remoteData = ordered({
    items: view.items,
    groups: workspaceGroups(view),
    purges: view.shared.purges.map(({ id, purgedAt }) => ({ id, purgedAt })),
  });
  const { stamp, data } = await withDetachedProfile(
    sourceName,
    account,
    signal,
    async (source) => {
      const {
        transfer,
        activation: { baseline },
      } = source;
      check(
        !transfer.pending.length && !baseline.pendingIds.length,
        'Resolve pending V8 changes before transfer.',
      );
      check(
        !transfer.archived.length,
        'A retained V8 recovery archive blocks automatic transfer. Keep the original profile.',
      );
      const { items, groups } = transfer.backup.library;
      const local = ordered({
        items,
        ...(groups && { groups }),
        purges: transfer.purges.map(({ id, purgedAt }) => ({ id, purgedAt })),
      });
      // V8 can omit an empty Favorites row when it detaches a device.
      // Compare its meaning here, and require the same physical form on
      // both devices so joining cannot create a second catalog revision.
      check(
        transfer.epoch === view.epoch &&
          baseline.epoch === view.epoch &&
          equal({ ...local, groups: workspaceGroups(local) }, remoteData),
        'The signed-out notes differ from the V8 cloud copy.',
      );
      return { stamp: source.stamp, data: local };
    },
  );
  const rows = sharedKey(view.shared);
  check(
    rows === sharedKey((await read()).shared),
    'The V8 cloud copy changed during review.',
  );
  const shared = await digest([
    remote.databaseUrl,
    libraryId,
    rows,
    data.groups ?? null,
  ]);
  signal.throwIfAborted();
  return { checkpoint: { shared, source: stamp }, data, epoch: view.epoch };
}

// Only the shared fingerprint is compared across devices. The private
// checkpoint includes this device's drafts, journals, and archives.
export async function reviewStation(options: Station): Promise<Checkpoint> {
  return (await inspectStation(captureStation(options))).checkpoint;
}

export async function stageStation(
  db: CatalogDatabase,
  options: Station,
  reviewed: Checkpoint,
  peerShared: string,
) {
  const { shared, source } = reviewed;
  check(shared === peerShared, 'The devices reviewed different V8 libraries.');
  const station = captureStation(options);
  const { checkpoint } = await inspectStation(station);
  check(
    checkpoint.shared === shared && checkpoint.source === source,
    'Review this V8 transfer again.',
  );
  const { sourceName, account, signal } = station;
  const reservation = await stationId(db);
  return transferV8Profile(db, {
    sourceName,
    account,
    signal,
    expectedSource: source,
    reservation,
  });
}

// Re-read all blocks from a fresh port, never the local proposal cache.
// This receipt authorizes no deletion of either V8 source.
export async function verifyStation(
  db: CatalogDatabase,
  options: Station,
  reviewed: Checkpoint,
  port: CatalogPort,
) {
  const station = captureStation(options);
  const { account, sourceName, signal } = station;
  const { shared, source } = reviewed;
  const proof = { source, account };
  await verifyTransferCompanion(db, sourceName, proof);
  const m = await activeCatalog(db);
  const ledger = await readLedger(db, account, m);
  const head = await port.head();
  validateHead(head, account);
  check(
    head.revision === 1 &&
      ledger?.baseline &&
      !ledger.pending &&
      !ledger.replacing &&
      !ledger.priorUpload &&
      !ledger.maintenanceRevision &&
      equal(ledger.baseline, head),
    'Wait for catalog confirmation on this device.',
  );
  const { data } = await assemble(head, (i) => port.get(head, i));
  const frozen = await inspectStation(station);
  check(
    frozen.checkpoint.shared === shared &&
      frozen.checkpoint.source === source &&
      equal(frozen.data, ordered(data)),
    'The original and new libraries differ.',
  );
  await withDetachedProfile(sourceName, account, signal, async (original) => {
    check(original.stamp === source, 'The V8 profile changed.');
    await verifyCopy(db, m, original.transfer);
    original.check();
  });
  check(
    equal(await port.head(), head) &&
      equal(await activeCatalog(db), m) &&
      equal(await readLedger(db, account, m), ledger),
    'Check the transfer again after sync settles.',
  );
  await verifyTransferCompanion(db, sourceName, proof);
  signal.throwIfAborted();
  return { shared, head };
}
