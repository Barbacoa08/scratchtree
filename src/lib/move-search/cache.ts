import { createEngine } from './engine';
import type { Item } from '../domain/notes';
import type { MoveSearchDocument } from './minisearch-index';

function documentFor(id: string, markdown: string): MoveSearchDocument {
  const boundary = /\r\n|[\r\n]/.exec(markdown);
  return boundary
    ? {
        id,
        first: markdown.slice(0, boundary.index),
        body: markdown.slice(boundary.index + boundary[0].length),
      }
    : { id, first: markdown, body: '' };
}

export function createMoveSearch() {
  let engine: ReturnType<typeof createEngine> | undefined;
  let previous = new Map<string, string>();
  let snapshot: Item[] | undefined;
  let indexed = Promise.resolve();

  function clear() {
    engine?.dispose();
    engine = undefined;
    snapshot = undefined;
    previous = new Map();
    indexed = Promise.resolve();
  }

  async function search(
    items: Item[],
    query: string,
    signal: AbortSignal,
  ): Promise<string[] | null> {
    const active = (engine ??= createEngine());
    try {
      if (items !== snapshot) {
        const current = new Map(
          items.map((item) => [item.id, item.markdown] as const),
        );
        current.set('live', 'Root');
        current.set('trash', 'Trash');
        const upserts = [];
        for (const [id, markdown] of current) {
          if (previous.get(id) !== markdown)
            upserts.push(documentFor(id, markdown));
        }
        const removed = [...previous.keys()].filter((id) => !current.has(id));
        if (!snapshot) indexed = active.replace(upserts);
        else if (upserts.length || removed.length)
          indexed = active.update(upserts, removed);
        // Blank browsing can use the captured destinations while the index builds.
        void indexed.catch(() => {
          if (engine === active) clear();
        });
        snapshot = items;
        previous = current;
      }
      if (!query.trim()) return null;
      await indexed;
      signal.throwIfAborted();
      return await active.search(query);
    } catch (error) {
      if (!signal.aborted && engine === active) clear();
      throw error;
    }
  }
  return { search, clear };
}
