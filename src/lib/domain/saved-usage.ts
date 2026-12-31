import { scopeIndex } from './hierarchy';
import {
  savedUsageReader,
  type SavedUsageReader,
  type WorkspaceSnapshot,
} from './notes';
import { utf8Bytes } from './utf8';

export type { SavedUsage } from './notes';

/** Associate a local reader without adding fields to copied pages or backups. */
export function attachSavedUsage<T extends WorkspaceSnapshot>(
  snapshot: T,
  read: SavedUsageReader,
): T {
  Object.defineProperty(snapshot, savedUsageReader, { value: read });
  return snapshot;
}

/** Read saved source only. Omit Trash accounting for callers that use just the total. */
export async function readSavedUsage(
  snapshot: WorkspaceSnapshot,
  includeTrash = true,
) {
  try {
    const read = snapshot[savedUsageReader];
    if (read) {
      const usage = await read(includeTrash);
      return (
        usage && {
          localBytes: usage.localBytes,
          trashBytes: includeTrash ? usage.trashBytes : 0,
        }
      );
    }
    if (snapshot.window) return;
    const scopes = includeTrash ? scopeIndex(snapshot.items) : undefined;
    let localBytes = 0;
    let trashBytes = 0;
    for (const item of snapshot.items) {
      const bytes = utf8Bytes(item.markdown);
      localBytes += bytes;
      if (scopes?.get(item.id) === 'trash') trashBytes += bytes;
    }
    return { localBytes, trashBytes };
  } catch {
    return undefined;
  }
}
