// Operator workflow for a frozen V8 library. All old writers, including the
// scheduled writer, must already be stopped. Matching reads do not lock them.
import { workspaceGroups } from '../domain/groups';
import { encodeCloudBackup, validateCloudBackup } from '../sync/backup';
import { projectLibrary } from '../sync/canonical';
import { transferOperator } from './build-policy';
import { cloudConfiguration } from '../sync/configuration';
import {
  readRemoteLibrary,
  sharedKey,
  type RemoteReadOptions,
  type SharedEnvelope,
} from '../sync/confirmation';
import { canonicalJson, digest, libraryIdForUser } from '../sync/intents';
import { validCatalogAccount, type SharedCatalog } from './cloud-protocol';
import { check, fields } from './transfer-validation';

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
      (databaseUrl === cloudConfiguration.databaseUrl) === transferOperator,
    'The transfer issuer does not match this build.',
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

// Offline recovery takes a fingerprint saved independently during review.
// It produces a V8 file for inspection without opening a profile or writing
// to either cloud format. Keep the archive for the exact dated purge rows.
export async function recoverFrozenBackup(archive: string, shared: string) {
  const value = JSON.parse(archive);
  check(
    fields(value, ['format', 'version', 'issuer', 'namespace', 'rows']) &&
      value.format === 'scratchtree-frozen-v8-source' &&
      value.version === 1 &&
      typeof value.issuer === 'string' &&
      /^https:\/\/[a-z0-9-]+\.dexie\.cloud$/.test(value.issuer) &&
      typeof value.namespace === 'string' &&
      /^[a-f0-9]{64}$/.test(value.namespace) &&
      canonicalJson(value) === archive &&
      (await digest(value)) === shared,
    'The archive does not match the recorded V8 source.',
  );
  const rows: SharedEnvelope = value.rows;
  check(
    rows &&
      fields(rows, [
        'epoch',
        'notes',
        'orders',
        'purges',
        ...(Object.hasOwn(rows, 'groupRow') ? ['groupRow'] : []),
      ]),
  );
  const { epoch, notes, orders, purges, groupRow } = rows;
  const { notices, ...library } = projectLibrary(
    notes,
    orders,
    purges,
    epoch,
    groupRow,
  );
  check(
    !notices.length &&
      [notes, orders, purges].every((table) =>
        table.every((row) => row.epoch === epoch),
      ),
    'The archived V8 rows do not form one complete library.',
  );
  return encodeCloudBackup({
    library,
    device: { drafts: [], undoDeleteIds: [], recovery: [] },
  });
}
