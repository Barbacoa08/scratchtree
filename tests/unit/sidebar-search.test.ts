import { parser } from '@lezer/markdown';
import { expect, it, vi } from 'vitest';
import { ScopedNoteSearch } from '../../src/lib/domain/search';
import { SidebarSearchIndex } from '../../src/lib/domain/sidebar-search';
import { item } from '../fixtures/items';

it('matches an unordered set of word prefixes on the same physical line', () => {
  const together = item({
    id: 'together',
    markdown:
      '# Heading\r\n**Recovery** options for _archives_.\rarchive recovery',
  });
  const separate = item({
    id: 'separate',
    markdown: '**Recovery\narchive**',
  });
  const substring = item({ id: 'substring', markdown: 'unrecovered archives' });

  expect(
    new SidebarSearchIndex().search(
      [together, separate, substring],
      'arch rec',
    ),
  ).toEqual({ total: 1, matches: [{ item: together, lineIndex: 1 }] });
});

it('searches visible Markdown text and ignores hidden destinations, labels, and fence info', () => {
  const note = item({
    id: 'formatted',
    markdown:
      '# Dis**cov**ery [caf&eacute;](https://ignored.example "concealed")\n' +
      '[Visible reference][lookup]\n\n[lookup]: https://omitted.example\n\n' +
      '~~~javascript\nconst actual = 42;\n~~~',
  });
  const index = new SidebarSearchIndex();
  const items = [note];

  expect(index.search(items, '[café](elsewhere) **discov**').matches).toEqual([
    { item: note, lineIndex: 0 },
  ]);
  expect(index.search(items, 'visible ref').matches).toEqual([
    { item: note, lineIndex: 1 },
  ]);
  expect(index.search(items, 'actual const').matches).toEqual([
    { item: note, lineIndex: 6 },
  ]);
  for (const query of [
    'ignored',
    'concealed',
    'lookup',
    'omitted',
    'javascript',
    '~~',
  ]) {
    expect(index.search(items, query).total, query).toBe(0);
  }
});

it('allows one Unicode code point edit on complete words for terms of four or more characters', () => {
  const note = item({
    id: 'unicode',
    markdown: 'DÉPÔT 𐐀𐐁𐐂𐐃 spinach',
  });
  const index = new SidebarSearchIndex();
  const items = [note];
  const match = [{ item: note, lineIndex: 0 }];

  expect(index.search(items, 'de\u0301p').matches).toEqual(match);
  expect(index.search(items, '𐐨𐐩𐐪𐐬').matches).toEqual(match);
  expect(index.search(items, 'spnach').matches).toEqual(match);
  expect(index.search(items, 'spinnach').matches).toEqual(match);
  expect(index.search(items, 'déx').matches).toEqual([]);
  expect(index.search(items, 'spniac').matches).toEqual([]);
  expect(index.search(items, 'spinx').matches).toEqual([]);
});

it('returns up to fifty results in modified time order with exact ID ties and a full note count', () => {
  const notes = Array.from({ length: 48 }, (_, i) =>
    item({
      id: String(i + 10),
      markdown: 'Report\nReport',
      createdAt: i,
      updatedAt: 100,
    }),
  );
  const edited = item({ id: 'older', markdown: 'Report', updatedAt: 101 });
  const upper = item({ id: 'A', markdown: 'Report', updatedAt: 102 });
  const lower = item({ id: 'a', markdown: 'Report', updatedAt: 102 });
  const index = new SidebarSearchIndex();

  const result = index.search(
    [lower, ...notes.toReversed(), edited, upper],
    'report',
  );

  expect(result.total).toBe(51);
  expect(result.matches.map(({ item }) => item.id)).toEqual([
    'A',
    'a',
    'older',
    ...notes.slice(0, 47).map((note) => note.id),
  ]);
  expect(result.matches.every(({ lineIndex }) => lineIndex === 0)).toBe(true);
});

it('updates postings incrementally for edits, additions, removals, and clone-only snapshots', () => {
  const parse = vi.spyOn(Object.getPrototypeOf(parser), 'parse');
  try {
    const index = new SidebarSearchIndex();
    const keep = item({ id: 'keep', markdown: '**original**' });
    const edit = item({ id: 'edit', markdown: '**original**', updatedAt: 1 });
    const remove = item({ id: 'remove', markdown: '**original**' });
    const first = [keep, edit, remove];

    expect(index.search(first, '**').total).toBe(0);
    expect(parse).toHaveBeenCalledTimes(1); // Only parse the query.
    parse.mockClear();
    expect(index.search(first, 'original').total).toBe(3);
    expect(parse).toHaveBeenCalledTimes(3);
    expect(index.search(first, 'orig').total).toBe(3);
    expect(parse).toHaveBeenCalledTimes(3);

    const clone = { ...keep, updatedAt: 42, done: true };
    const edited = { ...edit, markdown: '**revised**' };
    const added = item({ id: 'added', markdown: '**original**' });
    const next = [clone, edited, added];
    const matches = index.search(next, 'original').matches;

    expect(matches.map(({ item }) => item)).toEqual([clone, added]);
    expect(matches[0].item).toBe(clone);
    expect(index.search(next, 'revised').matches).toEqual([
      { item: edited, lineIndex: 0 },
    ]);
    expect(parse).toHaveBeenCalledTimes(5);

    expect(index.search([], 'original').total).toBe(0);
    expect(index.search([keep], 'original').total).toBe(1);
    expect(parse).toHaveBeenCalledTimes(6);
  } finally {
    parse.mockRestore();
  }
});

it('keeps literal unresolved link and image labels while excluding resolved references', () => {
  const unresolved = item({
    id: 'unresolved',
    markdown: 'Opening\r\npre[caption][unlisted]\r\n![diagram][unbound]',
  });
  const resolved = item({
    id: 'resolved',
    markdown:
      '> [caption][UNLISTED]\n> ![diagram][unbound]\n>\n' +
      '> [unlisted]: /hidden-target\n> [UNBOUND]: /hidden-image',
  });
  const multiline = item({
    id: 'multiline',
    markdown:
      '> [caption][internal\n> reference]\n>\n> [Internal Reference]: /hidden-multiline',
  });
  const index = new SidebarSearchIndex();
  const items = [unresolved, resolved, multiline];

  expect(index.search(items, 'pre caption unlisted').matches).toEqual([
    { item: unresolved, lineIndex: 1 },
  ]);
  expect(index.search(items, 'diagram unbound').matches).toEqual([
    { item: unresolved, lineIndex: 2 },
  ]);
  expect(index.search(items, 'internal').total).toBe(0);
  expect(index.search(items, 'hidden').total).toBe(0);
});

it('matches the literal destination when Markdown displays an invalid link as text', () => {
  const note = item({
    id: 'literal',
    markdown:
      '[caption](javascript:literalneedle)\n![icon](<javascript:anotherneedle>)',
  });
  const index = new SidebarSearchIndex();
  expect(index.search([note], 'literalneedle').matches).toEqual([
    { item: note, lineIndex: 0 },
  ]);
  expect(index.search([note], 'anotherneedle').matches).toEqual([
    { item: note, lineIndex: 1 },
  ]);
});

it('updates repeated occurrences without removing another note’s shared posting', () => {
  const repeated = item({
    id: 'repeated',
    markdown: 'Beacon beacon signal\nBeacon signal',
  });
  const other = item({ id: 'other', markdown: 'Beacon signal' });
  const index = new SidebarSearchIndex();
  const query = 'beac sig';

  expect(index.search([repeated, other], query)).toEqual({
    total: 2,
    matches: [
      { item: other, lineIndex: 0 },
      { item: repeated, lineIndex: 0 },
    ],
  });

  const edited = {
    ...repeated,
    markdown: 'Signal alone\nBeacon beacon signal\nBeacon signal',
  };
  expect(index.search([edited, other], query)).toEqual({
    total: 2,
    matches: [
      { item: other, lineIndex: 0 },
      { item: edited, lineIndex: 1 },
    ],
  });

  expect(index.search([other], query)).toEqual({
    total: 1,
    matches: [{ item: other, lineIndex: 0 }],
  });
});

it('matches a brute-force prefix and Unicode edit oracle across changing snapshots', () => {
  // Every spelling shares paths with other spellings, including supplementary
  // characters that share one UTF-16 surrogate and edits on a branch boundary.
  const alphabet = ['a', 'b', 'é', '𐐨', '𐐩'];
  const vocabulary = alphabet.flatMap((a) =>
    alphabet.flatMap((b) => [
      `ab${a}${b}`,
      `a${a}${b}`,
      `ab${a}${b}𐐨`,
      `${a}𐐩a${b}b`,
    ]),
  );
  const corpus = Array.from({ length: 78 }, (_, i) =>
    item({
      id: `${i % 5 ? 'a' : 'A'}${i}`,
      updatedAt: i % 6,
      markdown: [
        `${vocabulary[i]} ${vocabulary[(i * 17) % vocabulary.length]}`,
        `${vocabulary[(i * 23) % vocabulary.length]} ${vocabulary[(i + 2) % vocabulary.length]}`,
        vocabulary[vocabulary.length - i - 1],
      ].join(i % 2 ? '\r\n' : '\r'),
    }),
  );
  const queries = new Set(['a', 'ba', '𐐨', 'é𐐩', 'zzzz', 'ab a', 'a 𐐩aab']);
  for (const word of ['ab𐐨𐐩', 'abé𐐩𐐨', '𐐨𐐩aab', 'a𐐩𐐨']) {
    const points = Array.from(word);
    queries.add(word);
    for (let offset = 0; offset <= points.length; offset++) {
      const prefix = points.slice(0, offset).join('');
      const suffix = points.slice(offset).join('');
      const after = points.slice(offset + 1).join('');
      queries.add(prefix + '𐐩' + suffix);
      queries.add(prefix + '𐐩' + after);
      queries.add(prefix + 'z' + after);
      queries.add(prefix + after);
      queries.add(`${prefix} ${word}`.trim());
    }
  }

  function matches(query: string, word: string): boolean {
    if (word.startsWith(query)) return true;
    const a = Array.from(query);
    const b = Array.from(word);
    if (a.length < 4) return false;
    if (a.length === b.length)
      return a.filter((point, i) => point !== b[i]).length <= 1;
    const [shorter, longer] = a.length < b.length ? [a, b] : [b, a];
    if (longer.length !== shorter.length + 1) return false;
    return longer.some(
      (_, i) => longer.toSpliced(i, 1).join('') === shorter.join(''),
    );
  }

  const index = new SidebarSearchIndex();
  const selected = corpus[0];
  for (const items of [
    corpus,
    [
      { ...selected, updatedAt: 20, markdown: 'zzzz\nab𐐨𐐩 𐐩aab' },
      ...corpus.slice(1, 68),
    ],
    [item({ id: 'new', markdown: 'é𐐩a𐐨b', updatedAt: 20 }), ...corpus.slice(4)],
    [],
    corpus.toReversed(),
  ]) {
    for (const query of queries) {
      const expected = items
        .map((item) => ({
          item,
          lineIndex: item.markdown
            .split(/\r\n|\r|\n/)
            .findIndex((line) =>
              query
                .split(' ')
                .every((term) =>
                  line.split(' ').some((word) => matches(term, word)),
                ),
            ),
        }))
        .filter(({ lineIndex }) => lineIndex !== -1)
        .sort(
          ({ item: a }, { item: b }) =>
            b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1),
        );
      expect(index.search(items, query), query).toEqual({
        total: expected.length,
        matches: expected.slice(0, 50),
      });
    }
  }
});

it('maintains broad-query lines and totals through saved edits and inherited Trash changes', () => {
  const parent = item({ id: 'parent', kind: 'tree', markdown: 'Workspace' });
  const notes = Array.from({ length: 610 }, (_, i) =>
    item({
      id: `note-${i.toString().padStart(3, '0')}`,
      parentId: parent.id,
      markdown:
        i % 2
          ? '**Reference**\n## Signals rewrites'
          : '**Reference** signals\n## Rewrite signals',
      updatedAt: i,
    }),
  );
  const items = [parent, ...notes];
  const search = new ScopedNoteSearch();
  expect(
    search
      .search(items, 'live', 're')
      .matches.every(({ lineIndex }) => lineIndex === 0),
  ).toBe(true);
  const expected = notes
    .toReversed()
    .slice(0, 50)
    .map((item) => ({ item, lineIndex: item.updatedAt % 2 }));
  expect(search.search(items, 'live', 're sig')).toEqual({
    total: 610,
    matches: expected,
  });

  const latest = notes.at(-1)!;
  const edited = {
    ...latest,
    markdown: 'Nothing\nrewrites\nsignal',
    updatedAt: 700,
  };
  const saved = [parent, ...notes.slice(0, -1), edited];
  expect(search.search(saved, 'live', 're').matches[0]).toEqual({
    item: edited,
    lineIndex: 1,
  });
  const updated = notes
    .slice(0, -1)
    .toReversed()
    .slice(0, 50)
    .map((item) => ({ item, lineIndex: item.updatedAt % 2 }));
  expect(search.search(saved, 'live', 're sig')).toEqual({
    total: 609,
    matches: updated,
  });

  const trashed = [{ ...parent, deletedAt: 701 }, ...saved.slice(1)];
  expect(search.search(trashed, 'live', 're sig')).toEqual({
    total: 0,
    matches: [],
  });
  expect(search.search(trashed, 'trash', 're sig')).toEqual({
    total: 609,
    matches: updated,
  });
  expect(search.search(saved, 'live', 're sig')).toEqual({
    total: 609,
    matches: updated,
  });
});
