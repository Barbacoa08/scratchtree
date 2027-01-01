import { equal } from '../cloud-journal';
import { privateCatalogRow } from '../cloud-head';
import type { Attempt } from '../cloud-publication';
import {
  readCatalogBody,
  mediaType,
  JSON_TYPE,
  parseCatalogJson,
} from '../cloud-http';
import { check } from '../transfer-validation';

export async function readProof(
  scope: Attempt,
  path: string,
  signal: AbortSignal,
  allowMissing = false,
) {
  scope.check();
  const url = scope.issuer.origin + '/my/' + path;
  const response = await fetch(url, {
    signal,
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    headers: { authorization: 'Bearer ' + scope.credential.token },
  });
  try {
    check(
      response.url === url &&
        !response.redirected &&
        !response.headers.has('link') &&
        !response.headers.has('content-range'),
    );
    if (allowMissing && response.status === 404) {
      scope.check();
      return undefined;
    }
    check(response.status === 200 && mediaType(response.headers) === JSON_TYPE);
    const data = parseCatalogJson(
      await readCatalogBody(response, 128 * 1024, signal),
    );
    scope.check();
    return data;
  } finally {
    if (response.body && !response.bodyUsed)
      void response.body.cancel().catch(() => {});
  }
}

export function exactRows<T extends { id: string }>(
  rows: unknown,
  expected: readonly T[],
  account: string,
) {
  check(Array.isArray(rows) && rows.length === expected.length);
  const keys = new Map(expected.map((row) => [row.id, row]));
  for (const row of rows) {
    const payload = privateCatalogRow(row, row?.id, account);
    check(keys.has(row.id) && equal(keys.get(row.id), payload));
    keys.delete(row.id);
  }
  check(keys.size === 0);
}
