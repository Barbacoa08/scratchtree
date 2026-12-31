import type { Middleware, DBCore, Transaction } from 'dexie';
import type { Header } from './database';

export const rootIndex = '[epoch+rootKey]';

// The secondary key is storage metadata. Header readers, command receipts,
// remote rows, and backup formats continue to use the logical parentId.
interface StoredHeader extends Header {
  rootKey?: string;
}

function indexedHeader(header: StoredHeader): StoredHeader {
  if (header.parentId === null) return { ...header, rootKey: header.key };
  if (!Object.hasOwn(header, 'rootKey')) return header;
  const { rootKey: _, ...logical } = header;
  return logical;
}

export function logicalHeader(header: StoredHeader | undefined) {
  if (!header) return header;
  if (header.rootKey !== (header.parentId === null ? header.key : undefined))
    throw Error('Invalid catalog root index.');
  if (!Object.hasOwn(header, 'rootKey')) return header;
  const { rootKey: _, ...logical } = header;
  return logical;
}

// Recompute the sparse index on every header add or put, including metadata
// writes and moves. Index membership changes in the same transaction.
export const catalogRootIndex: Middleware<DBCore> = {
  stack: 'dbcore',
  name: 'scratchtree-root-index',
  create(core) {
    return {
      ...core,
      table(name) {
        const table = core.table(name);
        if (name !== 'headers') return table;
        return {
          ...table,
          mutate(request) {
            if (request.type !== 'add' && request.type !== 'put')
              return table.mutate(request);
            return table.mutate({
              ...request,
              values: request.values.map(indexedHeader),
            });
          },
        };
      },
    };
  },
};

// Earlier schemas omit the physical index field. Rewrite only direct roots;
// scan bounded primary-key pages so inactive epochs are covered too.
export async function upgradeCatalogRootIndex(transaction: Transaction) {
  const table = transaction.table<StoredHeader, [string, string]>('headers');
  const size = 1024;
  let after: [string, string] | undefined;
  for (;;) {
    const collection = after
      ? table.where(':id').above(after)
      : table.toCollection();
    const rows = await collection.raw().limit(size).toArray();
    const roots = rows.filter((header) => header.parentId === null);
    if (roots.length) await table.bulkPut(roots.map(indexedHeader));
    if (rows.length < size) return;
    const last = rows[rows.length - 1];
    after = [last.epoch, last.key];
  }
}
