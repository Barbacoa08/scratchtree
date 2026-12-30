import { afterEach, expect, it, vi } from 'vitest';
import type { Item } from '../../src/lib/domain/notes';
import { ScopedNoteSearch } from '../../src/lib/domain/search';
import { item } from '../fixtures/items';
import {
  CatalogDatabase,
  splitItem,
  type SnapshotHeader,
} from '../../src/lib/catalog/database';
import { CatalogSearchIndex } from '../../src/lib/catalog/search-index';
import { CatalogSearch } from '../../src/lib/catalog/search';
import type {
  SearchRequest,
  SearchResponse,
} from '../../src/lib/catalog/search-protocol';

const bound: SnapshotHeader = {
  epoch: 'synthetic',
  profile: { kind: 'local' },
  revision: 0,
  sequence: 0,
};
const id = (offset: number) =>
  `ab000000-0000-4000-8000-${offset.toString(16).padStart(12, '0')}`;
function row(item: Item, markdown?: string) {
  const [header] = splitItem(bound.epoch, item, 1);
  return { header, markdown };
}

it('matches the current Sidebar Search on repeated prose and unique titles in both scopes', () => {
  const notes = Array.from({ length: 620 }, (_, index) =>
    item({
      id: index === 9 ? id(index).toUpperCase() : id(index),
      kind: index < 2 ? 'tree' : 'note',
      parentId: index < 2 ? null : index % 20 === 0 ? id(0) : id(1),
      deletedAt: index === 0 ? 123 : null,
      updatedAt: index % 6,
      markdown:
        `# ${index % 2 ? 'Birch' : 'Cypress'} ${index} 雪🌲\r\n` +
        '[Docs][internal]\r\n\r\n[internal]: /concealed-link\r\n\r\n' +
        (index % 3
          ? '**Review** the keyboard shortcuts and accessibility checks. '.repeat(
              4,
            )
          : 'Archive ~~draft~~ spinach 𐐀𐐁𐐂𐐃 café.') +
        '\r~~~js\nconst checked = 17;\n~~~',
    }),
  );
  const index = new CatalogSearchIndex();
  for (let offset = 0; offset < notes.length; offset += 30) {
    index.load(
      notes.slice(offset, offset + 30).map((note) => row(note, note.markdown)),
    );
  }
  index.finish();
  const reference = new ScopedNoteSearch();
  for (const scope of ['live', 'trash'] as const) {
    for (const query of [
      '',
      'review',
      'r',
      'bir',
      '12',
      'review keyboard',
      'keyboard review',
      'keyboard docs',
      'accessibilty',
      'decomposed cafe\u0301',
      'decomposed',
      'cafe\u0301',
      'spnach',
      '𐐨𐐩𐐪𐐬',
      'checked 17',
      'concealed',
      'internal',
      '[Docs](https://other.test)',
      'snowy absence',
    ]) {
      const expected = reference.search(notes, scope, query);
      expect(index.query(query, scope), `${scope} ${query}`).toEqual({
        total: expected.total,
        matches: expected.matches.map(({ item, lineIndex }) => ({
          id: item.id,
          lineIndex,
        })),
      });
    }
  }
});

it('keeps exact rows and ranking through capture, source replacement, move, and inherited Trash', () => {
  const parent = item({ id: id(1), markdown: 'Document' });
  const owner = item({ id: id(2), kind: 'tree', markdown: 'Owner' });
  const note = item({
    id: id(3),
    parentId: owner.id,
    markdown: 'Beacon signal\nBeacon beacon signal',
  });
  const another = item({
    id: id(4),
    parentId: owner.id,
    markdown: 'Beacon signal',
  });
  const index = new CatalogSearchIndex();
  index.load(
    [parent, owner, note, another].map((item) => row(item, item.markdown)),
  );
  index.finish();
  const created = item({
    id: id(5),
    parentId: parent.id,
    markdown: 'Signal beacon',
    updatedAt: 7,
  });
  index.update([
    row({ ...parent, kind: 'tree', updatedAt: 7 }),
    row(created, created.markdown),
  ]);
  const moved = { ...note, parentId: parent.id, updatedAt: 8 };
  index.update([row(moved)]);
  expect(index.query('beac sig', 'live')).toEqual({
    total: 3,
    matches: [
      { id: note.id, lineIndex: 0 },
      { id: created.id, lineIndex: 0 },
      { id: another.id, lineIndex: 0 },
    ],
  });
  const edited = {
    ...moved,
    markdown: 'Signal by itself\r\n**Beacon** signal\nSignal',
    updatedAt: 9,
  };
  index.update([row(edited, edited.markdown)]);
  expect(index.query('beac sig', 'live').matches[0]).toEqual({
    id: note.id,
    lineIndex: 1,
  });
  index.update([
    row({ ...parent, kind: 'tree', deletedAt: 10, updatedAt: 10 }),
  ]);
  expect(index.query('beac sig', 'live')).toEqual({
    total: 1,
    matches: [{ id: another.id, lineIndex: 0 }],
  });
  expect(index.query('beac sig', 'trash')).toEqual({
    total: 2,
    matches: [
      { id: note.id, lineIndex: 1 },
      { id: created.id, lineIndex: 0 },
    ],
  });
  index.update([row({ ...edited, markdown: 'None', updatedAt: 11 }, 'None')]);
  expect(index.query('beac sig', 'trash')).toEqual({
    total: 1,
    matches: [{ id: created.id, lineIndex: 0 }],
  });
});

it('keeps full counts, tie order, and inherited scope after broad metadata updates', () => {
  const notes = Array.from({ length: 1024 }, (_, i) =>
    item({
      id: id(i),
      kind: i < 2 ? 'tree' : 'note',
      parentId: i < 2 ? null : id(0),
      deletedAt: i === 1 ? 1 : null,
      markdown: 'Beacon',
      updatedAt: i + 1,
    }),
  );
  const index = new CatalogSearchIndex();
  index.load(notes.map((note) => row(note, note.markdown)));
  index.finish();
  const compare = () => {
    const rebuilt = new CatalogSearchIndex();
    rebuilt.load(notes.map((note) => row(note, note.markdown)));
    rebuilt.finish();
    for (const scope of ['live', 'trash'] as const)
      expect(index.query('beacon', scope)).toEqual(
        rebuilt.query('beacon', scope),
      );
  };
  for (const note of notes.slice(2)) {
    note.done = true;
    note.updatedAt = 2000;
  }
  index.update(notes.slice(2).map((note) => row(note)));
  compare();
  for (const note of notes.slice(2, 514)) {
    note.parentId = id(1);
    note.updatedAt = 3000;
  }
  index.update(notes.slice(2, 514).map((note) => row(note)));
  compare();
  notes[800].updatedAt = 4000;
  index.update([row(notes[800])]);
  compare();
});

class TestWorker {
  static all: TestWorker[] = [];
  onmessage?: (event: MessageEvent<SearchResponse>) => void;
  onerror?: (event: Pick<ErrorEvent, 'message'>) => void;
  onmessageerror?: () => void;
  requests: SearchRequest[] = [];
  terminate = vi.fn();

  constructor() {
    TestWorker.all.push(this);
  }

  postMessage(data: SearchRequest) {
    this.requests.push(data);
  }

  respond(response: SearchResponse) {
    this.onmessage?.({ data: response } as MessageEvent<SearchResponse>);
  }
}

afterEach(() => {
  TestWorker.all.length = 0;
  vi.unstubAllGlobals();
});

it('rejects superseded builds and discards responses from the old worker', async () => {
  vi.stubGlobal('Worker', TestWorker);
  const search = new CatalogSearch(
    new CatalogDatabase('scratchtree-synthetic-catalog-search-test'),
  );
  const first = search.build(bound);
  const obsolete = TestWorker.all[0];
  const firstError = expect(first).rejects.toThrow('superseded');
  const latest = search.build({ ...bound, revision: 1 });
  const current = TestWorker.all[1];
  expect(search.ready).toBe(false);
  await firstError;
  expect(obsolete.terminate).toHaveBeenCalledOnce();
  const ready = current.requests[0];
  obsolete.respond({ id: ready.id });
  obsolete.onerror?.({ message: 'Old worker error' });
  obsolete.onmessageerror?.();
  current.respond({ id: ready.id });
  await latest;
  expect(search.ready).toBe(true);
  const query = search.query('beacon', 'trash');
  const request = current.requests[1];
  expect(request).toMatchObject({
    kind: 'query',
    text: 'beacon',
    scope: 'trash',
  });
  current.respond({ id: request.id, result: { total: 0, matches: [] } });
  await expect(query).resolves.toEqual({ total: 0, matches: [] });
  const failedQuery = expect(search.query('beacon', 'live')).rejects.toThrow(
    'Catalog search needs committed updates',
  );
  current.respond({
    id: current.requests[2].id,
    error: 'Catalog search needs committed updates.',
  });
  await failedQuery;
  expect(search.ready).toBe(true);
  const pending = search.query('beacon', 'live');
  const closed = expect(pending).rejects.toThrow('closed');
  search.close();
  await closed;
  expect(search.ready).toBe(false);
  await expect(search.build(bound)).rejects.toThrow('closed');
});

it('leaves a failed build unavailable until a replacement succeeds', async () => {
  vi.stubGlobal('Worker', TestWorker);
  const search = new CatalogSearch(
    new CatalogDatabase('scratchtree-synthetic-catalog-build-retry'),
  );
  try {
    const failed = expect(search.build(bound)).rejects.toThrow('Build error');
    const initial = TestWorker.all[0];
    initial.respond({ id: initial.requests[0].id, error: 'Build error' });
    await failed;
    expect(initial.terminate).toHaveBeenCalledOnce();
    expect(search.ready).toBe(false);

    const retry = search.build(bound);
    const replacement = TestWorker.all[1];
    replacement.respond({ id: replacement.requests[0].id });
    await retry;
    expect(search.ready).toBe(true);
  } finally {
    search.close();
  }
});

it('rejects pending requests on a fatal error and keeps an aborted Move local to its request', async () => {
  vi.stubGlobal('Worker', TestWorker);
  const search = new CatalogSearch(
    new CatalogDatabase('scratchtree-synthetic-catalog-cancellation'),
  );
  try {
    const build = search.build(bound);
    const worker = TestWorker.all[0];
    worker.respond({ id: worker.requests[0].id });
    await build;
    const cancelled = new AbortController();
    const rejected = expect(
      search.moveQuery('owner', bound, [], cancelled.signal),
    ).rejects.toThrow('Newer Move search');
    cancelled.abort(Error('Newer Move search'));
    await rejected;
    expect(search.ready).toBe(true);
    expect(worker.requests[2]).toEqual({
      kind: 'cancel-move',
      id: worker.requests[1].id,
    });

    const active = new AbortController();
    const query = expect(search.query('beacon', 'live')).rejects.toThrow(
      'could not be read',
    );
    const move = expect(
      search.moveQuery('owner', bound, [], active.signal),
    ).rejects.toThrow('could not be read');
    worker.onmessageerror?.();
    await Promise.all([query, move]);
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(search.ready).toBe(false);
    active.abort();
    expect(worker.requests).toHaveLength(5);
  } finally {
    search.close();
  }
});
