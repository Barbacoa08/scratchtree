import {
  exactKey,
  type CatalogDatabase,
  type Header,
  type Receipt,
} from './database';

function indexTargets(receipt: Receipt): {
  metadata: Array<string | null>;
  source?: string;
} {
  const change = receipt.command.change;
  switch (change.kind) {
    case 'groups':
      return { metadata: [] };
    case 'metadata':
      return {
        metadata: receipt.touched ?? change.targets.map(({ id }) => id),
      };
    case 'retention':
      throw Error('The catalog indexes must be rebuilt.');
    case 'structure-proof':
      if (!receipt.touched || receipt.command.bound.profile.kind !== 'local')
        throw Error('Invalid local structural receipt.');
      return { metadata: receipt.touched };
    case 'structure':
      if (!receipt.touched || change.intent.kind === 'purgeItem')
        throw Error('The catalog indexes must be rebuilt.');
      return {
        metadata: receipt.touched,
        source:
          change.intent.kind === 'createChildTree'
            ? change.intent.request.id
            : undefined,
      };
    case 'capture':
      return {
        metadata: [change.request.location.itemId],
        source: change.request.id,
      };
    case 'edit':
      return { metadata: [], source: change.id };
    case 'trash':
      return { metadata: [change.id, change.location.itemId] };
    case 'move':
      return {
        metadata: [
          change.id,
          change.location.itemId,
          change.destination.itemId,
        ],
      };
    case 'done':
      return { metadata: [change.id] };
  }
}

// Both indexes consume the same exact receipt sequence inside the caller's
// pinned transaction. A range operation can touch every header. Bound each
// IndexedDB request and read source only for captures, edits, and new trees.
export async function visitIndexHeaders(
  db: CatalogDatabase,
  epoch: string,
  receipts: readonly Receipt[],
  visit: (header: Header, needsSource: boolean) => void,
) {
  const ids = new Set<string>();
  const sources = new Set<string>();
  for (const receipt of receipts) {
    const { metadata, source } = indexTargets(receipt);
    for (const id of metadata) if (id !== null) ids.add(id);
    if (source !== undefined) {
      ids.add(source);
      sources.add(source);
    }
  }
  const requested = [...ids];
  for (let offset = 0; offset < requested.length; offset += 512) {
    const page = requested.slice(offset, offset + 512);
    const headers = await db.headers.bulkGet(
      page.map((id) => [epoch, exactKey(id)]),
    );
    for (const [i, id] of page.entries()) {
      const header = headers[i];
      if (!header || header.id !== id)
        throw Error('Missing exact index header.');
      visit(header, sources.has(id));
    }
  }
}
