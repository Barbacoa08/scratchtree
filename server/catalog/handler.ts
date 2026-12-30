import {
  CATALOG_FRAME_BYTES,
  CATALOG_HTTP_TIMEOUT,
  CATALOG_METADATA_BYTES,
  CatalogBodyTooLarge,
  CHUNK_TYPE,
  JSON_TYPE,
  awaitCatalogSignal,
  catalogChunkLength,
  catalogToken,
  mediaType,
  parseCatalogJson,
  readCatalogBody,
  validateMissingChunks,
  validatePublishResult,
} from '../../src/lib/catalog/cloud-http';
import {
  CHUNK_BYTES,
  validCatalogAccount,
  validateHead,
  validateProposal,
  type CatalogPort,
  type Head,
  type Proposal,
} from '../../src/lib/catalog/cloud-protocol';
import { check, fields } from '../../src/lib/catalog/transfer-validation';

type CatalogCommand =
  | { op: 'head' }
  | { op: 'prepare' | 'publish'; proposal: Proposal }
  | { op: 'put'; proposal: Proposal; index: number; chunk: Uint8Array }
  | { op: 'get'; head: Head; index: number; length: number };

class CatalogAccountMismatch extends Error {}

function verifyAccount(value: unknown, account: string) {
  if (
    typeof value === 'object' &&
    value !== null &&
    'account' in value &&
    typeof value.account === 'string' &&
    value.account !== account
  )
    throw new CatalogAccountMismatch();
}

function decodeCommand(
  body: Uint8Array,
  binary: boolean,
  account: string,
): CatalogCommand {
  let metadata = body;
  let chunk: Uint8Array | undefined;
  if (binary) {
    check(body.byteLength > CATALOG_FRAME_BYTES);
    const length = new DataView(body.buffer, body.byteOffset).getUint32(0);
    const end = CATALOG_FRAME_BYTES + length;
    check(length > 0 && length <= CATALOG_METADATA_BYTES && end < body.length);
    metadata = body.subarray(CATALOG_FRAME_BYTES, end);
    chunk = body.subarray(end);
  }

  const value = parseCatalogJson(metadata);
  check(value && typeof value === 'object' && 'op' in value);
  verifyAccount(value, account);
  const request = value as Record<string, unknown>;
  check(request.account === account && binary === (request.op === 'put'));
  switch (request.op) {
    case 'head':
      check(fields(request, ['op', 'account']));
      return { op: 'head' };
    case 'prepare':
    case 'publish': {
      check(fields(request, ['op', 'account', 'proposal']));
      verifyAccount(request.proposal, account);
      validateProposal(request.proposal, account);
      return { op: request.op, proposal: request.proposal };
    }
    case 'put': {
      check(fields(request, ['op', 'account', 'proposal', 'index']) && chunk);
      verifyAccount(request.proposal, account);
      validateProposal(request.proposal, account);
      check(typeof request.index === 'number');
      check(
        chunk.length === catalogChunkLength(request.proposal, request.index),
      );
      return {
        op: 'put',
        proposal: request.proposal,
        index: request.index,
        chunk,
      };
    }
    case 'get': {
      check(fields(request, ['op', 'account', 'head', 'index']));
      verifyAccount(request.head, account);
      validateHead(request.head, account);
      check(typeof request.index === 'number');
      const length = catalogChunkLength(request.head, request.index);
      return { op: 'get', head: request.head, index: request.index, length };
    }
    default:
      throw new Error('Invalid catalog command.');
  }
}

interface CatalogHandlerOptions {
  origin: string;
  /** The trusted adapter verifies the bearer and current sync access. */
  authenticate: (
    token: string,
    signal: AbortSignal,
  ) => string | null | Promise<string | null>;
  port: (account: string) => CatalogPort;
}

/** Mount at the configured catalog endpoint. The browser Origin is a CORS check. */
export function createCatalogHandler({
  origin,
  authenticate,
  port,
}: CatalogHandlerOptions) {
  const originUrl = new URL(origin);
  check(
    origin === 'tauri://localhost' ||
      (origin === originUrl.origin &&
        (originUrl.protocol === 'https:' ||
          (originUrl.protocol === 'http:' &&
            originUrl.hostname === '127.0.0.1'))),
    'Invalid catalog editor origin.',
  );

  return async (request: Request): Promise<Response> => {
    const headers = new Headers({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      Vary: 'Origin',
    });
    const json = (value: unknown, status = 200) =>
      Response.json(value, { status, headers });
    const fail = (status: number) => {
      if (request.body && !request.bodyUsed)
        void request.body.cancel().catch(() => {});
      return json({ error: 'Catalog request failed.' }, status);
    };
    if (request.headers.get('origin') !== origin) return fail(403);
    headers.set('Access-Control-Allow-Origin', origin);
    if (request.method === 'OPTIONS') {
      if (request.headers.get('access-control-request-method') !== 'POST')
        return fail(405);
      const requested = request.headers
        .get('access-control-request-headers')
        ?.split(',');
      if (
        requested?.some(
          (header) =>
            !['authorization', 'content-type'].includes(
              header.trim().toLowerCase(),
            ),
        )
      )
        return fail(403);
      headers.set('Access-Control-Allow-Methods', 'POST');
      headers.set(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type',
      );
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== 'POST') {
      headers.set('Allow', 'POST, OPTIONS');
      return fail(405);
    }

    const type = mediaType(request.headers);
    const binary = type === CHUNK_TYPE;
    const encoding = request.headers.get('content-encoding');
    if (
      (!binary && type !== JSON_TYPE) ||
      (encoding && encoding !== 'identity')
    )
      return fail(415);
    const authorization = request.headers.get('authorization');
    const token =
      authorization?.startsWith('Bearer ') && authorization.slice(7);
    if (!catalogToken(token)) return fail(401);

    const signal = AbortSignal.any([
      request.signal,
      AbortSignal.timeout(CATALOG_HTTP_TIMEOUT),
    ]);
    let account: string | null;
    try {
      account = await awaitCatalogSignal(signal, () =>
        authenticate(token, signal),
      );
    } catch {
      return fail(signal.aborted ? 408 : 503);
    }
    if (account === null) return fail(401);
    if (!validCatalogAccount(account)) return fail(503);

    let command: CatalogCommand;
    try {
      const limit =
        CATALOG_METADATA_BYTES +
        (binary ? CHUNK_BYTES + CATALOG_FRAME_BYTES : 0);
      const body = await readCatalogBody(request, limit, signal);
      command = decodeCommand(body, binary, account);
    } catch (error) {
      if (signal.aborted) return fail(408);
      if (error instanceof CatalogBodyTooLarge) return fail(413);
      if (error instanceof CatalogAccountMismatch) return fail(403);
      return fail(400);
    }

    try {
      return await awaitCatalogSignal(signal, async () => {
        const accountPort = port(account);
        switch (command.op) {
          case 'head': {
            const head = await accountPort.head();
            if (head !== null) validateHead(head, account);
            return json(head);
          }
          case 'prepare': {
            const missing = await accountPort.prepare(command.proposal);
            validateMissingChunks(missing, command.proposal);
            return json(missing);
          }
          case 'put':
            await accountPort.put(
              command.proposal,
              command.index,
              command.chunk,
            );
            return new Response(null, { status: 204, headers });
          case 'publish': {
            const result = await accountPort.publish(command.proposal);
            validatePublishResult(result, command.proposal);
            return json(result);
          }
          case 'get': {
            const bytes = await accountPort.get(command.head, command.index);
            check(
              bytes instanceof Uint8Array &&
                bytes.byteLength === command.length,
            );
            headers.set('Content-Type', CHUNK_TYPE);
            return new Response(new Uint8Array(bytes), { headers });
          }
        }
      });
    } catch {
      return fail(signal.aborted ? 408 : 500);
    }
  };
}
