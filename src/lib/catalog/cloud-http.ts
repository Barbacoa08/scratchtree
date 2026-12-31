import {
  CHUNK_BYTES,
  chunkDigest,
  validCatalogAccount,
  validateHead,
  validateProposal,
  type CatalogPort,
  type Proposal,
  type PublishResult,
} from './cloud-protocol';
import { check, fields, integer } from './transfer-validation';

export const CATALOG_METADATA_BYTES = 32 * 1024;
export const CATALOG_FRAME_BYTES = 4;
export const CATALOG_HTTP_TIMEOUT = 30_000;
export const JSON_TYPE = 'application/json';
export const CHUNK_TYPE = 'application/octet-stream';

export class CatalogBodyTooLarge extends Error {}

export function catalogToken(token: unknown): token is string {
  return (
    typeof token === 'string' &&
    token.length <= 8192 &&
    /^[A-Za-z0-9._~+/-]+=*$/.test(token)
  );
}

export function mediaType(headers: Headers) {
  return headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
}

export function catalogChunkLength(proposal: Proposal, index: unknown) {
  check(
    typeof index === 'number' &&
      integer(index) &&
      index < proposal.chunks.length,
  );
  return Math.min(CHUNK_BYTES, proposal.size - index * CHUNK_BYTES);
}

export function validateMissingChunks(
  value: unknown,
  proposal: Proposal,
): asserts value is number[] {
  check(Array.isArray(value) && value.length <= proposal.chunks.length);
  check(new Set(value).size === value.length);
  for (const index of value) catalogChunkLength(proposal, index);
}

export function validatePublishResult(
  value: unknown,
  proposal: Proposal,
): asserts value is PublishResult {
  check(fields(value, ['status', 'head']));
  const result = value as PublishResult;
  if (result.head !== null) validateHead(result.head, proposal.account);
  if (result.status === 'accepted') {
    const { head } = result;
    check(
      head !== null &&
        head.id === proposal.id &&
        head.library === proposal.library &&
        head.base === proposal.base &&
        head.size === proposal.size &&
        head.chunks.every((chunk, index) => chunk === proposal.chunks[index]),
    );
  } else {
    check(result.status === 'stale' || result.status === 'full');
  }
}

/** Abort the wait even if a credential provider or platform adapter hangs. */
export function awaitCatalogSignal<T>(
  signal: AbortSignal,
  work: () => T | Promise<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return work();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

export async function readCatalogBody(
  message: Request | Response,
  limit: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const contentLength = message.headers.get('content-length');
  if (contentLength !== null) {
    check(/^\d+$/.test(contentLength));
    if (Number(contentLength) > limit) throw new CatalogBodyTooLarge();
  }
  check(message.body);
  const reader = message.body.getReader();
  let bytes = new Uint8Array(Math.min(limit, 4096));
  let length = 0;
  let complete = false;
  try {
    while (true) {
      const { done, value } = await awaitCatalogSignal(signal, () =>
        reader.read(),
      );
      if (done) {
        complete = true;
        return bytes.subarray(0, length);
      }
      check(value.byteLength > 0);
      const size = length + value.byteLength;
      if (size > limit) throw new CatalogBodyTooLarge();
      if (size > bytes.length) {
        const expanded = new Uint8Array(
          Math.min(limit, Math.max(size, 2 * bytes.length)),
        );
        expanded.set(bytes);
        bytes = expanded;
      }
      bytes.set(value, length);
      length = size;
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function parseCatalogJson(bytes: Uint8Array): unknown {
  // Both ends emit compact JSON. Reject duplicate keys and number tokens
  // that would silently change value during parsing.
  const text = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);
  const parsed: unknown = JSON.parse(text);
  check(JSON.stringify(parsed) === text);
  return parsed;
}

function secureCatalogUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Catalog sync endpoint is invalid.');
  }
  const loopback =
    url.protocol === 'http:' && url.hostname === '127.0.0.1' && !!url.port;
  if (
    (!loopback && url.protocol !== 'https:') ||
    url.href !== value ||
    url.href !== url.origin + url.pathname
  )
    throw new Error('Catalog sync endpoint is invalid.');
  return value;
}

interface CatalogHttpOptions {
  url: string;
  account: string;
  token: () => Promise<string>;
  signal: AbortSignal;
  request?: typeof fetch;
}

export function catalogHttp({
  url,
  account,
  token,
  signal: session,
  request = fetch,
}: CatalogHttpOptions): CatalogPort {
  const endpoint = secureCatalogUrl(url);
  check(validCatalogAccount(account), 'Invalid catalog account.');

  async function post<T>(
    op: string,
    data: object,
    read: (response: Response, signal: AbortSignal) => Promise<T>,
    chunk?: Uint8Array,
  ): Promise<T> {
    const signal = AbortSignal.any([
      session,
      AbortSignal.timeout(CATALOG_HTTP_TIMEOUT),
    ]);
    let response: Response | undefined;
    try {
      signal.throwIfAborted();
      const json = JSON.stringify({ op, account, ...data });
      const metadata = new TextEncoder().encode(json);
      check(metadata.length <= CATALOG_METADATA_BYTES);
      let body: BodyInit = json;
      if (chunk) {
        // A big-endian metadata length frames raw bytes without base64 expansion.
        const frame = new Uint8Array(
          CATALOG_FRAME_BYTES + metadata.length + chunk.length,
        );
        new DataView(frame.buffer).setUint32(0, metadata.length);
        frame.set(metadata, CATALOG_FRAME_BYTES);
        frame.set(chunk, CATALOG_FRAME_BYTES + metadata.length);
        body = frame;
      }
      const credential = await awaitCatalogSignal(signal, token);
      check(catalogToken(credential));
      response = await awaitCatalogSignal(signal, () =>
        request(endpoint, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + credential,
            'Content-Type': chunk ? CHUNK_TYPE : JSON_TYPE,
          },
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          body,
          signal,
        }),
      );
      check(
        response.ok &&
          !response.redirected &&
          (!response.url || response.url === endpoint),
      );
      const result = await read(response, signal);
      signal.throwIfAborted();
      return result;
    } catch {
      signal.throwIfAborted();
      throw new Error('Catalog sync request failed.');
    } finally {
      if (response?.body && !response.bodyUsed)
        void response.body.cancel().catch(() => {});
    }
  }

  function readJson(response: Response, signal: AbortSignal) {
    check(response.status === 200 && mediaType(response.headers) === JSON_TYPE);
    return readCatalogBody(response, CATALOG_METADATA_BYTES, signal).then(
      parseCatalogJson,
    );
  }

  return {
    async head() {
      const value = await post('head', {}, readJson);
      if (value !== null) validateHead(value, account);
      return value;
    },
    async prepare(proposal) {
      validateProposal(proposal, account);
      const captured = { ...proposal, chunks: proposal.chunks.slice() };
      const value = await post('prepare', { proposal: captured }, readJson);
      validateMissingChunks(value, captured);
      return value;
    },
    async put(proposal, index, bytes) {
      validateProposal(proposal, account);
      check(
        bytes instanceof Uint8Array &&
          bytes.byteLength === catalogChunkLength(proposal, index),
      );
      await post(
        'put',
        { proposal, index },
        async (response, signal) => {
          check(response.status === 204);
          if (response.body) await readCatalogBody(response, 0, signal);
        },
        bytes,
      );
    },
    async publish(proposal, _sourceBytes, beforeInsert) {
      validateProposal(proposal, account);
      const captured = { ...proposal, chunks: proposal.chunks.slice() };
      await beforeInsert?.();
      const value = await post('publish', { proposal: captured }, readJson);
      validatePublishResult(value, captured);
      return value;
    },
    async get(head, index) {
      validateHead(head, account);
      const length = catalogChunkLength(head, index);
      const expectedHash = head.chunks[index];
      return post('get', { head, index }, async (response, signal) => {
        check(
          response.status === 200 && mediaType(response.headers) === CHUNK_TYPE,
        );
        const bytes = await readCatalogBody(response, length, signal);
        check(bytes.byteLength === length);
        const hash = await awaitCatalogSignal(signal, () => chunkDigest(bytes));
        check(hash === expectedHash);
        return bytes;
      });
    },
  };
}
