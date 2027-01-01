import type { SyncCheckFailure } from '../diagnostics/sync-check';

export class CatalogSyncError extends Error {
  constructor(
    readonly category: SyncCheckFailure,
    message = 'Catalog request failed.',
  ) {
    super(message);
  }
}

export function catalogFailureCategory(error: unknown): SyncCheckFailure {
  if (error instanceof CatalogSyncError) return error.category;
  if (error instanceof DOMException && error.name === 'TimeoutError')
    return 'timeout';
  return 'unknown';
}
