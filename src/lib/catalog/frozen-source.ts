// Operator workflow for a frozen V8 library. All old writers, including the
// scheduled writer, must already be stopped. Matching reads do not lock them.
import { workspaceGroups } from '../domain/groups';
import { validateCloudBackup } from '../sync/backup';
import { cloudConfiguration } from '../sync/configuration';
import {
  readRemoteLibrary,
  sharedKey,
  type RemoteReadOptions,
  type SharedEnvelope,
} from '../sync/confirmation';
import { canonicalJson, digest, libraryIdForUser } from '../sync/intents';
import { validCatalogAccount, type SharedCatalog } from './cloud-protocol';
import { check } from './transfer-validation';

export interface FrozenSourceOptions {
  account: string;
  remote: RemoteReadOptions;
  signal: AbortSignal;
}

async function readFrozenSource(
  {
    account,
    remote: { databaseUrl, token, fetch: request = fetch },
    signal,
  }: FrozenSourceOptions,
  backup: string,
) {
  signal.throwIfAborted();
  check(
    validCatalogAccount(account) &&
      /^https:\/\/[a-z0-9-]+\.dexie\.cloud$/.test(databaseUrl) &&
      databaseUrl !== cloudConfiguration.databaseUrl,
    'Use a separate test account for the transfer.',
  );
  const exported = validateCloudBackup(backup);
  check(!('code' in exported), 'Use a valid personal BackupV8 export.');
  const namespace = await libraryIdForUser(account);
  const read = async () => {
    const view = await readRemoteLibrary({
      databaseUrl,
      token,
      privateAccount: account,
      fetch: async (input, init) => {
        const response = await request(input, {
          ...init,
          redirect: 'error',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
        });
        check(
          !response.redirected &&
            (!response.url || response.url === String(input)) &&
            !response.headers.has('content-range') &&
            !response.headers.has('link'),
          'Incomplete V8 source response.',
        );
        return response;
      },
      signal,
      libraryId: namespace,
    });
    check(!view.notices.length, 'Resolve the V8 notices before transfer.');
    return view;
  };
  const view = await read();
  const { items, purgedIds, groups } = exported.library;
  // The scoped reader sorts by exact IDs. Group and member orders carry
  // meaning, and an omitted Favorites group has the usual default.
  check(
    canonicalJson(
      items.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    ) === canonicalJson(view.items) &&
      canonicalJson(purgedIds.toSorted()) === canonicalJson(view.purgedIds) &&
      canonicalJson(workspaceGroups({ groups })) ===
        canonicalJson(workspaceGroups(view)),
    'The personal BackupV8 and V8 cloud library differ.',
  );
  const sharedRows = sharedKey(view.shared);
  check(
    sharedRows === sharedKey((await read()).shared),
    'The V8 cloud library changed during review.',
  );
  signal.throwIfAborted();
  const rows = JSON.parse(sharedRows) as SharedEnvelope;
  const data: SharedCatalog = {
    items: view.items,
    purges: rows.purges.map(({ id, purgedAt }) => ({ id, purgedAt })),
    ...(view.groups && { groups: view.groups }),
  };
  return {
    archive: {
      format: 'scratchtree-frozen-v8-source',
      version: 1,
      issuer: databaseUrl,
      namespace,
      rows,
    },
    data,
    epoch: view.epoch,
  };
}

export async function captureFrozenSource(
  options: FrozenSourceOptions,
  backup: string,
): Promise<string> {
  const { signal } = options;
  const { archive } = await readFrozenSource(options, backup);
  signal.throwIfAborted();
  return canonicalJson(archive);
}

export async function verifyFrozenSource(
  options: FrozenSourceOptions,
  backup: string,
  archive: string,
): Promise<{ data: SharedCatalog; epoch: string; shared: string }> {
  const { signal } = options;
  const frozen = await readFrozenSource(options, backup);
  check(
    canonicalJson(frozen.archive) === archive,
    'The frozen V8 archive differs from the fresh V8 cloud reads.',
  );
  const shared = await digest(frozen.archive);
  signal.throwIfAborted();
  return { data: frozen.data, epoch: frozen.epoch, shared };
}
