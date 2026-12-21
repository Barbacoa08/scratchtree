import { isTauri, invoke } from '@tauri-apps/api/core';
import type { WorkspaceSnapshot } from '../domain/notes';
// Reuse the exact envelope size already computed during validation.
// A weak key keeps the estimate bound to the immutable snapshot it describes.
const estimates = new WeakMap<WorkspaceSnapshot, number>();
export function rememberBackupSize(snapshot: WorkspaceSnapshot, size: number) {
  estimates.set(snapshot, size);
}
export function backupSize(snapshot: WorkspaceSnapshot) {
  return estimates.get(snapshot) ?? null;
}

export async function diskUsage(): Promise<number | undefined> {
  try {
    const size = isTauri()
      ? await invoke<number | null>('diagnostic_disk_bytes')
      : (await navigator.storage?.estimate?.())?.usage;
    if (typeof size === 'number' && Number.isSafeInteger(size) && size >= 0)
      return size;
  } catch {
    /* Missing or inaccessible storage has no reliable estimate. */
  }
  return undefined;
}
