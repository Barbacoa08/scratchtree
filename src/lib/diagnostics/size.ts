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
