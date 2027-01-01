import type { CatalogDatabase } from './database';
import {
  stationActivation,
  readinessId,
  verifyActivation,
  preparationId,
  activationId,
  resolutionId,
} from './cloud-activation';
import { canonicalJson, digest, libraryIdForUser } from '../sync/intents';
import type { CatalogStorage, Slot } from './cloud-dexie';
import {
  CATALOG_SLOT_BYTES,
  catalogSlotKey,
  catalogSlotId,
  privateCatalogRow,
  validateCatalogSlot,
} from './cloud-head';
import { validateCloudReceipt } from './cloud-release';
import { permittedIssuer } from './build-policy';
import { CHUNK_BYTES, validCatalogAccount } from './cloud-protocol';
import {
  readCatalogBody,
  catalogToken,
  awaitCatalogSignal,
  CATALOG_HTTP_TIMEOUT,
} from './cloud-http';
import { check } from './transfer-validation';
import { CatalogSyncError } from './cloud-diagnostic-error';

export class LegacyLibraryPresent extends Error {
  constructor() {
    super(
      'This account uses the earlier sync format. Sync is paused. To save a copy of the notes on this device, close any open dialog and choose Export backup in the sidebar.',
    );
  }
}

interface Access {
  url: string;
  account: string;
  token: (force?: boolean) => Promise<string>;
  cleanupToken?: () => string | undefined;
  signal: AbortSignal;
  add: (slot: Slot) => Promise<void>;
  request?: typeof fetch;
  snapshot?: (
    table: 'catalogSlots' | 'catalogParts' | 'libraries',
    id: string,
  ) => Promise<unknown>;
  station?: CatalogDatabase;
  // Operator-only readback under both leases, before deciding whether to
  // release the staged profiles. Never used by the editor or its worker.
  allowPendingActivation?: true;
}
export function base64(bytes: Uint8Array) {
  check(bytes.length > 0 && bytes.length <= CHUNK_BYTES);
  let text = '';
  for (let i = 0; i < bytes.length; i += 16384)
    text += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(text);
}
const part = /^p1-[a-f0-9-]{36}-[a-f0-9]{64}$/;
export function catalogStorage(access: Access): CatalogStorage & {
  authority(): Promise<Slot | undefined>;
  readControl(id: string): Promise<unknown>;
} {
  const { account, url, token, request = fetch } = access;
  check(
    validCatalogAccount(account) &&
      /^https:\/\/[a-z0-9-]+\.dexie\.cloud$/.test(url) &&
      permittedIssuer(url),
  );
  const legacyKey = libraryIdForUser(account);
  function controlIds(namespace: string) {
    return [
      preparationId(namespace),
      readinessId(namespace),
      activationId(namespace),
      resolutionId(namespace),
    ];
  }
  async function call(
    table: 'catalogSlots' | 'catalogParts' | 'libraries',
    key: string,
    method: 'GET' | 'POST' | 'DELETE' | 'HEAD',
    bytes?: Uint8Array,
    cleanup?: AbortSignal,
    purpose?: 'transfer' | 'release',
  ) {
    const coordinated = purpose !== undefined;
    if (table === 'libraries')
      check(method === 'GET' && key === (await legacyKey));
    else if (coordinated) {
      const namespace = await legacyKey;
      check(
        table === 'catalogSlots' &&
          method === 'GET' &&
          [...controlIds(namespace), catalogSlotId(namespace, 1)].includes(key),
      );
    } else check((table === 'catalogParts' ? part : catalogSlotKey).test(key));
    const signal = AbortSignal.any([
      access.signal,
      ...(cleanup ? [cleanup] : []),
      AbortSignal.timeout(CATALOG_HTTP_TIMEOUT),
    ]);
    if (access.snapshot) {
      check(method === 'GET' && !cleanup);
      const row = await awaitCatalogSignal(signal, () =>
        access.snapshot!(table, key),
      );
      if (row === undefined) return null;
      if (table !== 'catalogParts')
        check(
          new TextEncoder().encode(JSON.stringify(row)).length <=
            CATALOG_SLOT_BYTES,
        );
      return privateCatalogRow(row, key, account);
    }
    const endpoint =
      url + '/my/' + table + (method === 'POST' ? '' : '/' + key);
    function assertOk(status: number) {
      if (status === 200) return;
      if (status === 401) throw new CatalogSyncError('sign-in');
      if (status === 403) throw new CatalogSyncError('denied');
      if (status === 429 || status >= 500)
        throw new CatalogSyncError('unavailable');
      throw new CatalogSyncError('invalid-response');
    }
    async function send(force: boolean) {
      const credential = await awaitCatalogSignal(signal, () =>
        cleanup ? access.cleanupToken?.() : token(force),
      );
      if (!catalogToken(credential)) throw new CatalogSyncError('sign-in');
      return awaitCatalogSignal(signal, () =>
        request(endpoint, {
          method,
          signal,
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          headers: {
            Authorization: 'Bearer ' + credential,
            ...(bytes && { 'Content-Type': 'application/json' }),
          },
          body: bytes
            ? JSON.stringify([{ id: key, data: base64(bytes) }])
            : undefined,
        }),
      ).catch(() => {
        signal.throwIfAborted();
        throw new CatalogSyncError('network');
      });
    }
    let res = await send(false);
    // One explicit authentication rejection can be retried within the
    // original timeout. Abandoned uploads only reuse the existing token.
    if (
      !cleanup &&
      res.status === 401 &&
      !res.redirected &&
      (!res.url || res.url === endpoint)
    ) {
      void res.body?.cancel().catch(() => {});
      res = await send(true);
    }
    try {
      check(!res.redirected && (!res.url || res.url === endpoint));
      if (
        coordinated ||
        table === 'libraries' ||
        (table === 'catalogSlots' && method === 'GET')
      )
        check(!res.headers.has('content-range') && !res.headers.has('link'));
      if (res.status === 404 && method !== 'POST') return null;
      if (method === 'HEAD') {
        if ([405, 501].includes(res.status)) return null;
        assertOk(res.status);
        return Number(res.headers.get('content-length'));
      }
      assertOk(res.status);
      if (method !== 'GET') return null;
      const raw = await readCatalogBody(
        res,
        table === 'catalogParts'
          ? 4 * Math.ceil(CHUNK_BYTES / 3) + 8192
          : CATALOG_SLOT_BYTES,
        signal,
      );
      try {
        const row = JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(raw),
        );
        return privateCatalogRow(row, key, account);
      } catch (failure) {
        if ((table === 'libraries' && !coordinated) || purpose === 'release')
          throw new LegacyLibraryPresent();
        throw failure;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof CatalogSyncError ||
        error instanceof LegacyLibraryPresent
      )
        throw error;
      throw new CatalogSyncError('invalid-response');
    } finally {
      if (res.body && !res.bodyUsed) void res.body.cancel().catch(() => {});
    }
  }
  function transferRow(
    table: 'catalogSlots' | 'libraries',
    id: string,
  ): Promise<unknown> {
    return call(table, id, 'GET', undefined, undefined, 'transfer');
  }
  async function releasedSeed(namespace: string, pointer: unknown) {
    const prepared = preparationId(namespace);
    const released = resolutionId(namespace);
    // Classify only the response data. An outage or expired credential
    // during discovery must retain the ordinary retry path.
    const read = (id: string): Promise<unknown> =>
      call('catalogSlots', id, 'GET', undefined, undefined, 'release');
    const preparation = await read(prepared);
    try {
      validateCloudReceipt(preparation, url, prepared);
      check(
        canonicalJson(pointer) ===
          canonicalJson({ id: namespace, epoch: preparation.epoch }),
      );
    } catch {
      throw new LegacyLibraryPresent();
    }
    const release = await read(released);
    if (release === null) throw new LegacyLibraryPresent();
    for (const id of [readinessId(namespace), activationId(namespace)])
      if ((await read(id)) !== null) throw new LegacyLibraryPresent();
    const first = catalogSlotId(namespace, 1);
    const seed = await read(first);
    try {
      validateCloudReceipt(release, url, released);
      check(
        canonicalJson(release) ===
          canonicalJson({ ...preparation, id: released }),
      );
      validateCatalogSlot(seed, first, 1, account);
      check(seed.sources.every((source) => source === seed.head.id));
    } catch {
      throw new LegacyLibraryPresent();
    }
    if ((await digest(seed)) !== preparation.seed)
      throw new LegacyLibraryPresent();
    return seed;
  }
  return {
    readControl: (id) => transferRow('catalogSlots', id),
    async authority() {
      const pin =
        access.station &&
        (await stationActivation(access.station, account, url));
      if (!pin) {
        const namespace = await legacyKey;
        const pointer = await call('libraries', namespace, 'GET');
        if (pointer !== null) return releasedSeed(namespace, pointer);
        // A hidden pointer cannot authorize a transfer. Any transfer control
        // also blocks ordinary head discovery while the pointer is hidden.
        for (const id of controlIds(namespace)) {
          if ((await transferRow('catalogSlots', id)) !== null)
            throw new LegacyLibraryPresent();
        }
        return;
      }
      const pointer = await transferRow('libraries', await legacyKey);
      return verifyActivation(
        pin,
        url,
        account,
        pointer,
        (id) => transferRow('catalogSlots', id),
        access.allowPendingActivation,
      );
    },
    async confirmUnprepared() {
      // Preparation is inserted before revision one. Close the interval
      // between an absent pointer check and the discovery of a new seed.
      if (
        (await transferRow('catalogSlots', preparationId(await legacyKey))) !==
        null
      )
        throw new LegacyLibraryPresent();
    },
    slot: (id, signal) => call('catalogSlots', id, 'GET', undefined, signal),
    add: access.add,
    async present(key, size) {
      const length = await call('catalogParts', key, 'HEAD');
      // A header without a usable size is inconclusive. Use GET instead.
      const encoded = 4 * Math.ceil(size / 3);
      return (
        typeof length === 'number' &&
        Number.isSafeInteger(length) &&
        length >= encoded &&
        length <= encoded + 8192
      );
    },
    async read(key) {
      const result = await call('catalogParts', key, 'GET');
      if (result === null) return null;
      let value: string;
      try {
        check(typeof result === 'object');
        check(
          typeof result.data === 'string' &&
            result.data.length <= 4 * Math.ceil(CHUNK_BYTES / 3),
        );
        value = atob(result.data);
        check(
          value.length > 0 &&
            value.length <= CHUNK_BYTES &&
            btoa(value) === result.data,
        );
      } catch {
        throw new CatalogSyncError('invalid-response');
      }
      const bytes = new Uint8Array(value.length);
      for (let i = 0; i < bytes.length; i++) bytes[i] = value.charCodeAt(i);
      return bytes;
    },
    async put(id, data) {
      await call('catalogParts', id, 'POST', data);
    },
    async remove(id, signal) {
      await call('catalogParts', id, 'DELETE', undefined, signal);
    },
  };
}
