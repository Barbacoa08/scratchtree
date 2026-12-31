import type { SavedUsage } from '../domain/saved-usage';

// Customer-facing bytes of saved Markdown, including retained Trash. Cloud
// protocol overhead, receipts, drafts, and local recovery use separate budgets.
export const STORAGE_LIMIT = 36_000_000;
export const INCLUDED_STORAGE = 32_000_000;
export type StorageStage =
  | 'normal'
  | 'approaching'
  | 'included'
  | 'near'
  | 'full'
  | 'paused'
  | 'unknown';
export interface StorageDisplay extends SavedUsage {
  stage: StorageStage;
  signedIn: boolean;
  cloudBytes: number | null;
  pendingChanges: boolean;
  remainingBytes: number | null;
  freeUpBytes: number;
}

function valid(bytes: unknown): bytes is number {
  return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0;
}
export function storageStage(bytes: number): StorageStage {
  if (!valid(bytes)) return 'unknown';
  if (bytes > STORAGE_LIMIT) return 'paused';
  if (bytes === STORAGE_LIMIT) return 'full';
  if (bytes >= 35_000_000) return 'near';
  if (bytes >= INCLUDED_STORAGE) return 'included';
  if (bytes >= 28_000_000) return 'approaching';
  return 'normal';
}

export function storageDisplay(
  usage: SavedUsage | undefined,
  signedIn: boolean,
  confirmed: number | null,
  paused: boolean,
  pending = false,
): StorageDisplay {
  const cloudBytes = signedIn && valid(confirmed) ? confirmed : null;
  const known =
    usage &&
    valid(usage.localBytes) &&
    valid(usage.trashBytes) &&
    usage.trashBytes <= usage.localBytes;
  const localBytes = known ? usage.localBytes : 0;
  const peak = Math.max(localBytes, cloudBytes ?? 0);
  const stage =
    signedIn && paused
      ? 'paused'
      : known || cloudBytes !== null
        ? storageStage(peak)
        : 'unknown';
  return {
    localBytes,
    trashBytes: known ? usage.trashBytes : 0,
    cloudBytes,
    stage,
    signedIn,
    pendingChanges:
      signedIn &&
      (pending ||
        paused ||
        !!(known && cloudBytes !== null && cloudBytes !== localBytes)),
    remainingBytes:
      cloudBytes === null ? null : Math.max(0, STORAGE_LIMIT - cloudBytes),
    freeUpBytes: Math.max(0, localBytes - STORAGE_LIMIT),
  };
}

// A blocked queue can still deliver independent reductions. Never silently
// choose a subset of additions to fill the remaining space.
export function storageAdmission(
  current: number,
  next: number,
  projected: number,
): 'allow' | 'pause' {
  if (![current, next, projected].every(valid)) return 'pause';
  return next < current || (next <= STORAGE_LIMIT && projected <= STORAGE_LIMIT)
    ? 'allow'
    : 'pause';
}

export function formatStorage(
  bytes: number,
  direction: 'down' | 'up' = 'down',
) {
  if (!valid(bytes)) return 'Unavailable';
  if (bytes < 1000) return bytes === 1 ? '1 byte' : bytes + ' bytes';
  const divisor = bytes >= 1_000_000 ? 1_000_000 : 1000;
  const rounded =
    (direction === 'up' ? Math.ceil : Math.floor)(bytes / (divisor / 100)) /
    100;
  return String(rounded) + (divisor === 1000 ? ' KB' : ' MB');
}
