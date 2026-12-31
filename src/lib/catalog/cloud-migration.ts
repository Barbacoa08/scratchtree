// One-time operator entry points. The editor never starts a transfer. All
// V8 writers must stay stopped through verification and retirement. Matching
// reads can detect a change, but cannot exclude a concurrent V8 write.
import { digest, libraryIdForUser } from '../sync/intents';
import type { catalogGrantService } from './cloud-account-grant';
import {
  activationId,
  preparationId,
  readinessId,
  resolutionId,
} from './cloud-activation';
import { dexieCatalog, type Slot } from './cloud-dexie';
import { catalogSlotId } from './cloud-head';
import type { TransferIdentity } from './cloud-identity';
import { assemble, equal, freeze, segment } from './cloud-journal';
import { ALLOWANCE, validateShared } from './cloud-protocol';
import type { CloudReceipt } from './cloud-release';
import { catalogStorage } from './cloud-rest';
import {
  captureFrozenSource,
  recoverFrozenBackup,
  verifyFrozenSource,
} from './frozen-source';
import { check } from './transfer-validation';

interface Access {
  account: string;
  identity: TransferIdentity;
  grant: Awaited<ReturnType<ReturnType<typeof catalogGrantService>>>;
}

// Derive stable UUIDs from the exact archived source. Retrying from a clean
// operator profile must find the same immutable seed and content addresses.
async function migrationId(shared: string, role: 'library' | 'publication') {
  const h = await digest(['scratchtree-cloud-v1', role, shared]);
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    '8' + h.slice(13, 16),
    'a' + h.slice(17, 20),
    h.slice(20, 32),
  ].join('-');
}

function session({ account, identity, grant }: Access) {
  const issuer = identity.issuer;
  const signal = AbortSignal.any([grant.signal, AbortSignal.timeout(600_000)]);
  function current(attempt = signal) {
    signal.throwIfAborted();
    attempt.throwIfAborted();
    grant.current();
    check(
      !grant.setup &&
        grant.matches(identity, account) &&
        identity.issuer === issuer &&
        identity.subject() === account,
    );
  }
  async function token(attempt: AbortSignal, force?: boolean) {
    current(attempt);
    const value = await identity.token(account, attempt, force);
    current(attempt);
    return value;
  }
  async function source(attempt = signal) {
    return {
      account,
      signal: attempt,
      remote: { databaseUrl: issuer, token: await token(attempt) },
    };
  }
  function storage(attempt = signal) {
    current(attempt);
    return catalogStorage({
      account,
      url: issuer,
      signal: attempt,
      token: (force) => token(attempt, force),
      add: async () => {
        throw Error('Read-only migration check.');
      },
    });
  }
  current();
  return { issuer, signal, current, source, storage };
}

// Save this artifact outside the old profiles. Reopen both files and call
// verifyMigrationBackup before authorizing any local cleanup.
export async function archiveCloud(access: Access, backup: string) {
  const { source, current } = session(access);
  const archive = await captureFrozenSource(await source(), backup);
  current();
  return archive;
}

// Bind the private file to the operator review. Its fingerprint never
// appears in the shared preparation or release.
function reviewId(backup: string, preparation: CloudReceipt) {
  return digest(['scratchtree-reviewed-transfer-v1', backup, preparation]);
}

export async function verifyMigrationBackup(
  access: Access,
  backup: string,
  archive: string,
) {
  const { data, preparation, phase, auth } = await planMigration(
    access,
    backup,
    archive,
  );
  check(
    (await phase()) === 'empty',
    'A transfer or Catalog already exists. Keep the original profiles.',
  );
  // Prove that the standalone archive can produce a validated V8 export
  // before the operator relies on it for recovery.
  await recoverFrozenBackup(archive, preparation.shared);
  const review = await reviewId(backup, preparation);
  auth.current();
  return {
    shared: preparation.shared,
    review,
    items: data.items.length,
    purges: data.purges.length,
    groups: data.groups?.length ?? 0,
  };
}

async function planMigration(access: Access, backup: string, archive: string) {
  const { account } = access;
  const auth = session(access);
  const { issuer, signal, current, source, storage } = auth;
  const { data, epoch, shared } = await verifyFrozenSource(
    await source(),
    backup,
    archive,
  );
  const namespace = await libraryIdForUser(account);
  const library = await migrationId(shared, 'library');
  const size = validateShared(data, library);
  check(size <= ALLOWANCE);
  const { proposal, bytes } = await freeze(account, library, 0, data);
  proposal.id = await migrationId(shared, 'publication');
  const first: Slot = {
    id: catalogSlotId(namespace, 1),
    head: { ...proposal, revision: 1, bytes: size },
    sources: proposal.chunks.map(() => proposal.id),
  };
  const preparation: CloudReceipt = {
    id: preparationId(namespace),
    mode: 'cloud-v1',
    issuer,
    epoch,
    shared,
    seed: await digest(first),
  };
  const release = { ...preparation, id: resolutionId(namespace) };

  // Only these contiguous states can result from interruption. Never adopt an
  // existing library, mix protocols, or overwrite a mismatched attempt.
  async function phase(attempt = signal) {
    const { readControl, slot } = storage(attempt);
    const prepared = await readControl(preparation.id);
    check(
      (await readControl(readinessId(namespace))) === null &&
        (await readControl(activationId(namespace))) === null,
      'Paired transfer records already exist.',
    );
    const seed = await slot(first.id);
    const released = await readControl(release.id);
    current(attempt);
    if (released !== null) {
      check(
        equal(prepared, preparation) &&
          equal(seed, first) &&
          equal(released, release),
        'The release does not match the reviewed transfer.',
      );
      return 'released';
    }
    check(
      (await slot(catalogSlotId(namespace, 2))) === null,
      'A later revision exists without a release.',
    );
    if (prepared === null) {
      check(seed === null, 'An existing catalog has no migration preparation.');
      return 'empty';
    }
    check(
      equal(prepared, preparation),
      'The preparation belongs to a different transfer.',
    );
    if (seed === null) return 'prepared';
    check(
      equal(seed, first),
      'The first revision differs from the reviewed transfer.',
    );
    return 'seeded';
  }

  return { auth, data, proposal, bytes, first, preparation, release, phase };
}

export async function migrateCloud(
  access: Access,
  backup: string,
  archive: string,
  review: string,
) {
  const { account, identity } = access;
  const { auth, data, proposal, bytes, first, preparation, release, phase } =
    await planMigration(access, backup, archive);
  const { signal, current, source, storage } = auth;
  const { shared, epoch } = preparation;
  check(
    (await reviewId(backup, preparation)) === review,
    'Resume only the reviewed migration.',
  );
  async function confirmSource(attempt: AbortSignal) {
    const verified = await verifyFrozenSource(
      await source(attempt),
      backup,
      archive,
    );
    check(verified.shared === shared && verified.epoch === epoch);
    current(attempt);
  }
  async function verifySeed(attempt: AbortSignal) {
    const port = dexieCatalog(account, storage(attempt));
    const copy = await assemble(first.head, (i) => port.get(first.head, i));
    check(
      equal(data, copy.data),
      'The reconstructed library differs from the archive.',
    );
    current(attempt);
  }
  async function guard(
    expected: 'empty' | 'prepared' | 'seeded',
    attempt: AbortSignal,
  ) {
    if (expected === 'seeded') await verifySeed(attempt);
    await confirmSource(attempt);
    check((await phase(attempt)) === expected);
    current(attempt);
  }
  let state = await phase();
  if (state === 'empty') {
    await identity.addControl(account, preparation, signal, (attempt) =>
      guard('empty', attempt),
    );
    state = await phase();
    check(state === 'prepared');
  }
  if (state === 'prepared') {
    // This operator is the only writer allowed before release. Disable the
    // ordinary client admission check only for this exact first slot.
    const port = dexieCatalog(account, {
      ...storage(),
      authority: undefined,
      confirmUnprepared: undefined,
      remove: async () => {
        throw Error('Migration cannot retire data.');
      },
      add: async (slot) => {
        check(equal(slot, first));
        await identity.addSeed(account, slot, signal, (attempt) =>
          guard('prepared', attempt),
        );
      },
    });
    for (const i of await port.prepare(proposal)) {
      current();
      await port.put(proposal, i, segment(bytes, i, proposal));
    }
    check(
      (await port.publish(proposal, first.head.bytes)).status === 'accepted',
    );
    state = await phase();
    check(state === 'seeded');
  }
  if (state === 'seeded') {
    await identity.addControl(account, release, signal, (attempt) =>
      guard('seeded', attempt),
    );
    check((await phase()) === 'released');
  }
  // Use ordinary, unpinned discovery. A retry after a subsequent edit may
  // find retired seed blocks. Report progress without replaying the import.
  const reader = dexieCatalog(account, storage());
  const head = await reader.head();
  check(head && head.library === first.head.library);
  let items = data.items.length;
  if (head.revision === 1) {
    check(equal(head, first.head));
    await verifySeed(signal);
  } else {
    // A post-release retry verifies the current copy but never treats later
    // edits as an exact comparison against the original backup.
    items = (await assemble(head, (i) => reader.get(head, i))).data.items
      .length;
  }
  await confirmSource(signal);
  return { shared, revision: head.revision, items };
}
