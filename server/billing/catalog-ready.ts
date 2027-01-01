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
import { recordSlot, recordTipId } from '../../src/lib/catalog/records/receipt';
import { check, fields } from '../../src/lib/catalog/transfer-validation';
import { uuid } from '../../src/lib/domain/validation';
import type { Identity } from './service';

interface CatalogProof {
  version: 1 | 2;
  library: string;
  revision: number;
}

export function readCatalogProof(
  body: Record<string, unknown>,
  version: CatalogProof['version'],
) {
  const value = body.catalog as CatalogProof;
  if (
    fields(body, ['libraryId', 'epoch', 'catalog']) &&
    uuid(body.epoch) &&
    body.epoch === body.epoch.toLowerCase() &&
    fields(value, ['version', 'library', 'revision']) &&
    value.version === version &&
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

    async function readPrivateRow(response: Response, key: string) {
      check(
        response.status === 200 && mediaType(response.headers) === JSON_TYPE,
      );
      const bytes = await readCatalogBody(response, CATALOG_SLOT_BYTES, signal);
      const length = response.headers.get('content-length');
      const encoding = response.headers.get('content-encoding');
      if (length !== null && (!encoding || encoding === 'identity'))
        check(bytes.length === Number(length));
      const json: unknown = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      );
      return privateCatalogRow(json, key, identity.subject);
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
        const slot = await readPrivateRow(response, key);
        // A present successor invalidates the submitted proof.
        check(revision <= proof.revision);
        if (proof.version === 2 && slot.format === 4) {
          return recordSlot(slot, identity.subject, revision);
        }
        validateCatalogSlot(slot, key, revision, identity.subject);
        return slot;
      });
    }

    async function verifyMarker() {
      const key = recordTipId(proof.library);
      return readExact('/my/catalogParts/' + key, async (response) => {
        const marker = await readPrivateRow(response, key);
        return (
          fields(marker, ['id', 'publication']) && marker.publication === epoch
        );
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

      if (
        proof.version === 2 &&
        (!('format' in slot) || slot.format !== 4 || !(await verifyMarker()))
      )
        return false;

      // Finish on an exact successor check after a record marker read, or
      // when binary discovery finished on a present block slot.
      const next = slot.head.revision + 1;
      if (proof.version === 2 || lastMissing !== next) await readSlot(next);
      signal.throwIfAborted();
      return lastMissing === next;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CatalogVerificationUnavailable) throw error;
      return false;
    }
  };
}
