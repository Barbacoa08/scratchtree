import {
  awaitCatalogSignal,
  JSON_TYPE,
  mediaType,
  readCatalogBody,
} from '../../src/lib/catalog/cloud-http';
import {
  CATALOG_SLOT_BYTES,
  catalogSlotId,
  discoverCatalogHead,
  privateCatalogRow,
  validateCatalogSlot,
} from '../../src/lib/catalog/cloud-head';
import { check, fields } from '../../src/lib/catalog/transfer-validation';
import { uuid } from '../../src/lib/domain/validation';
import type { Identity } from './service';

interface CatalogProof {
  version: 1;
  library: string;
  revision: number;
}

export function readCatalogProof(body: Record<string, unknown>) {
  const value = body.catalog as CatalogProof;
  if (
    fields(body, ['libraryId', 'epoch', 'catalog']) &&
    uuid(body.epoch) &&
    body.epoch === body.epoch.toLowerCase() &&
    fields(value, ['version', 'library', 'revision']) &&
    value.version === 1 &&
    uuid(value.library) &&
    value.library === value.library.toLowerCase() &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 1 &&
    value.revision < Number.MAX_SAFE_INTEGER
  )
    return value;
}

export type VerifyCatalogReady = (
  token: string,
  identity: Identity,
  epoch: string,
  proof: CatalogProof,
) => Promise<boolean>;

class CatalogVerificationUnavailable extends Error {}

export function catalogReadyVerification(
  database: URL,
  request: (url: URL, token: string, signal: AbortSignal) => Promise<Response>,
): VerifyCatalogReady {
  return async (token, identity, epoch, proof) => {
    const signal = AbortSignal.timeout(4500);

    async function readExact<T>(
      path: string,
      inspect: (response: Response) => T | Promise<T>,
    ) {
      const url = new URL(path, database);
      const response = await awaitCatalogSignal(signal, () =>
        request(url, token, signal),
      ).catch(() => {
        throw new CatalogVerificationUnavailable();
      });
      try {
        check(
          !response.redirected &&
            (!response.url || response.url === url.href) &&
            !response.headers.has('content-range') &&
            !response.headers.has('link'),
        );
        if (response.status === 429 || response.status >= 500)
          throw new CatalogVerificationUnavailable();
        return await inspect(response);
      } finally {
        if (response.body && !response.bodyUsed)
          void response.body.cancel().catch(() => {});
      }
    }

    let lastMissing: number | undefined;
    async function readSlot(revision: number) {
      const key = catalogSlotId(identity.libraryId, revision);
      return readExact('/my/catalogSlots/' + key, async (response) => {
        lastMissing = undefined;
        if (response.status === 404) {
          lastMissing = revision;
          return null;
        }
        check(
          response.status === 200 && mediaType(response.headers) === JSON_TYPE,
        );
        const bytes = await readCatalogBody(
          response,
          CATALOG_SLOT_BYTES,
          signal,
        );
        const length = response.headers.get('content-length');
        const encoding = response.headers.get('content-encoding');
        if (length !== null && (!encoding || encoding === 'identity'))
          check(bytes.length === Number(length));
        const json: unknown = JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(bytes),
        );
        const slot = privateCatalogRow(json, key, identity.subject);
        validateCatalogSlot(slot, key, revision, identity.subject);
        // A valid newer revision is enough to reject the submitted proof.
        check(revision <= proof.revision);
        return slot;
      });
    }

    try {
      const legacyAbsent = await readExact(
        '/my/libraries/' + identity.libraryId,
        (response) => response.status === 404,
      );
      if (!legacyAbsent) return false;
      const slot = await discoverCatalogHead(readSlot);
      if (
        !slot ||
        slot.head.id !== epoch ||
        slot.head.library !== proof.library ||
        slot.head.revision !== proof.revision
      )
        return false;

      // Binary discovery can finish on a present slot. In that case, check
      // its immediate successor again so the final observation is exact.
      const next = slot.head.revision + 1;
      if (lastMissing !== next) await readSlot(next);
      signal.throwIfAborted();
      return lastMissing === next;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CatalogVerificationUnavailable) throw error;
      return false;
    }
  };
}
