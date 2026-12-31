import { libraryIdForUser } from '../../src/lib/sync/intents';
import { record, type Identity } from './service';
import { cloudConfiguration } from '../../src/lib/sync/configuration';
import { catalogReadyVerification } from './catalog-ready';
import type { BillingEnvironment } from './environment';

interface DexieOptions {
  databaseUrl: string;
  now?: () => number;
  fetch?: typeof fetch;
  catalogReady?: BillingEnvironment;
}

export function createDexieVerification(options: DexieOptions) {
  const send = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const database = new URL(options.databaseUrl);
  const databaseId = database.hostname.split('.')[0];
  const environment =
    database.origin === cloudConfiguration.databaseUrl ? 'live' : 'sandbox';
  const request = (url: URL, token: string, signal: AbortSignal) =>
    send(url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
      redirect: 'error',
      signal,
    });
  async function read(url: URL, token: string, exactRow = false) {
    const response = await request(url, token, AbortSignal.timeout(4500));
    if (
      response.status === 401 ||
      response.status === 403 ||
      (exactRow && response.status === 404)
    )
      return null;
    if (
      exactRow &&
      (response.headers.has('content-range') || response.headers.has('link'))
    )
      return null;
    if (response.status !== 200)
      throw Error('Dexie verification is unavailable.');
    return response.json() as Promise<unknown>;
  }
  async function readLibraryPointer(token: string, identity: Identity) {
    const url = new URL(
      `/my/libraries/${encodeURIComponent(identity.libraryId)}`,
      database,
    );
    const pointer = record(await read(url, token, true));
    if (
      pointer?.id !== identity.libraryId ||
      typeof pointer.epoch !== 'string' ||
      !pointer.epoch ||
      Buffer.byteLength(pointer.epoch) > 128 ||
      pointer.owner !== identity.subject ||
      pointer.realmId !== identity.subject
    )
      return null;
    return { id: identity.libraryId, epoch: pointer.epoch };
  }
  return {
    async authenticate(token: string): Promise<Identity | null> {
      const verified = record(
        await read(new URL('/token/validate', database), token),
      );
      const { sub, email, exp, scopes, iss, aud, email_verified } =
        record(verified?.claims) ?? {};
      if (
        verified?.valid !== true ||
        iss !== 'https://dexie.cloud' ||
        !Array.isArray(aud) ||
        aud.length !== 2 ||
        !aud.includes(databaseId) ||
        !aud.includes(database.origin) ||
        !Array.isArray(scopes) ||
        scopes.length !== 1 ||
        scopes[0] !== 'ACCESS_DB'
      )
        return null;
      // Only the configured database's verified auth issuer can assert this email.
      // The stable subject stays independent of the buyer's current address.
      if (
        typeof sub !== 'string' ||
        sub.length === 0 ||
        sub.length > 512 ||
        typeof email !== 'string' ||
        email.length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        email_verified === false ||
        typeof exp !== 'number' ||
        !Number.isFinite(exp) ||
        exp * 1000 <= now()
      )
        return null;
      return { subject: sub, email, libraryId: await libraryIdForUser(sub) };
    },

    readLibraryPointer,
    verifyCatalogReady:
      options.catalogReady === environment &&
      /^https:\/\/[a-z0-9-]+\.dexie\.cloud$/.test(database.origin) &&
      database.href === database.origin + '/'
        ? catalogReadyVerification(database, request)
        : undefined,
    async verifyReady(
      token: string,
      identity: Identity,
      libraryId: string,
      epoch: string,
    ) {
      return (
        libraryId === identity.libraryId &&
        (await readLibraryPointer(token, identity))?.epoch === epoch
      );
    },
  };
}
