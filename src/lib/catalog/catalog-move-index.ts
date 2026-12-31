import {
  createMoveIndex,
  type MoveSearchDocument,
} from '../move-search/minisearch-index';
import type { SearchRow } from './search-index';

function documentFor(id: string, markdown: string): MoveSearchDocument {
  const boundary = /\r\n|[\r\n]/.exec(markdown);
  if (!boundary) return { id, first: markdown, body: '' };
  // MiniSearch stores first lines. Copy the slice so it cannot retain the
  // original Markdown through its backing string.
  const first = markdown.slice(0, boundary.index).split('').join('');
  return {
    id,
    first,
    body: markdown.slice(boundary.index + boundary[0].length),
  };
}

export class CatalogMoveIndex {
  #index = createMoveIndex();

  constructor() {
    this.#index.update(
      [documentFor('live', 'Root'), documentFor('trash', 'Trash')],
      [],
    );
  }

  update(rows: readonly SearchRow[]): void {
    const documents: MoveSearchDocument[] = [];
    for (const { header, markdown } of rows) {
      if (markdown !== undefined)
        documents.push(documentFor(header.id, markdown));
    }
    this.#index.update(documents, []);
  }

  query(text: string, excluded: readonly string[]): string[] {
    const omitted = new Set(excluded);
    return this.#index.search(text).filter((id) => !omitted.has(id));
  }
}
