import { createDexieVerification } from './dexie';
import { inspectRetainedLibrary, type ErasureRow } from './retention';
import { accountKey, record } from './service';

/** Review only. The disposable user's own credential is sufficient for this scoped read. */
export async function inspectDexieRetention(options: {
  database: string;
  subject: string;
  token: string;
  fetch?: typeof fetch;
  now?: () => number;
}) {
  const { database, subject, token } = options;
  if (
    !/^https:\/\/[a-z0-9-]+\.dexie\.cloud$/.test(database) ||
    database === 'https://z9hvfxrwq.dexie.cloud'
  )
    throw Error(
      'Use only a disposable Scratchtree database for retention review.',
    );
  const send = options.fetch ?? fetch;
  const verification = createDexieVerification({
    databaseUrl: database,
    fetch: send,
    now: options.now,
  });
  const identity = await verification.authenticate(token);
  if (!identity || identity.subject !== subject)
    throw Error(
      'The retention review credential does not match its disposable subject.',
    );
  const target = {
    database,
    subject,
    accountKey: accountKey(database, subject),
    libraryId: identity.libraryId,
  };
  return inspectRetainedLibrary({
    target,
    cloud: {
      async inventory() {
        const pointer = await verification.readLibraryPointer(token, identity);
        if (!pointer)
          throw Error(
            'Dexie did not return the exact library pointer for retention review.',
          );
        const rows: ErasureRow[] = [];
        for (const table of [
          'notes',
          'orders',
          'purges',
          'witnesses',
          'libraries',
        ] as const) {
          const url = new URL(`/my/${table}`, database);
          url.searchParams.set('realmId', subject);
          const response = await send(url, {
            headers: { Authorization: `Bearer ${token}` },
            cache: 'no-store',
            redirect: 'error',
            signal: AbortSignal.timeout(4500),
          });
          if (
            response.status !== 200 ||
            response.headers.has('content-range') ||
            response.headers.has('link')
          )
            throw Error(
              'Dexie did not return a complete private table for retention review.',
            );
          const items: unknown = await response.json();
          if (!Array.isArray(items))
            throw Error(
              'Dexie did not return a complete private table for retention review.',
            );
          if (
            table === 'libraries' &&
            !items.some((value) => {
              const row = record(value);
              return row?.id === pointer.id && row.epoch === pointer.epoch;
            })
          )
            throw Error(
              'Dexie inventory disagrees with the exact library pointer.',
            );
          for (const value of items) {
            const row = record(value);
            if (
              typeof row?.id !== 'string' ||
              typeof row.epoch !== 'string' ||
              row.owner !== subject ||
              row.realmId !== subject
            )
              throw Error(
                'Dexie returned a row outside the exact private library.',
              );
            rows.push({
              table,
              id: row.id,
              epoch: row.epoch,
              owner: subject,
              realmId: subject,
            });
          }
        }
        const after = await verification.readLibraryPointer(token, identity);
        if (after?.epoch !== pointer.epoch)
          throw Error(
            'Dexie changed the exact library pointer during retention review.',
          );
        // This reviews the current schema in one database. Migration replicas need
        // their own independent read-only inventories before an erasure plan.
        return { complete: true, rows };
      },
    },
  });
}
