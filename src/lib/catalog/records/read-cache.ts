import type Dexie from 'dexie';
import type { Head } from '../cloud-protocol';
import type { RecordRows } from '../record-layout';

export const recordChangeLimit = 2048;

export interface CachedRecords {
  head: Head;
  rows: RecordRows;
  blocks: ReadonlySet<string>;
  invalid?: true;
}

export interface RecordReadCache {
  generation?: number;
  before?: CachedRecords;
  changes?: () => ReadonlySet<string> | undefined;
  after?: CachedRecords;
}

// Track the local keys written while the disposable replica is open and
// pulling. Values and removals are read separately from the resulting
// IndexedDB snapshot. The final receipt verifies the assembled catalog.
export function observeRecordChanges(db: Dexie, cache: RecordReadCache) {
  let changed: Set<string> | undefined = new Set();
  db.use({
    stack: 'dbcore',
    name: 'scratchtree-record-read-cache',
    create(core) {
      return {
        ...core,
        table(name) {
          const table = core.table(name);
          if (name !== 'catalogParts') return table;
          return {
            ...table,
            mutate(request) {
              cache.generation = (cache.generation ?? 0) + 1;
              // Even an aborted write can invalidate reuse. A later write
              // must also retire a snapshot already handed to the cursor.
              if (cache.after) cache.after.invalid = true;
              if (request.type === 'deleteRange') changed = undefined;
              else if (changed) {
                const extract = table.schema.primaryKey.extractKey;
                const keys =
                  request.type === 'delete'
                    ? request.keys
                    : extract && request.values.map(extract);
                if (!keys || keys.length > recordChangeLimit)
                  changed = undefined;
                else {
                  for (const key of keys) {
                    if (
                      typeof key !== 'string' ||
                      changed.size >= recordChangeLimit
                    ) {
                      changed = undefined;
                      break;
                    }
                    changed.add(key);
                  }
                }
              }
              return table.mutate(request);
            },
          };
        },
      };
    },
  });
  return () => changed;
}
