import { parser } from '@lezer/markdown';
import { expect, it, vi } from 'vitest';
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

it('returns up to twenty results in modified time order with exact ID ties and a full note count', () => {
  const notes = Array.from({ length: 23 }, (_, i) =>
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

  expect(result.total).toBe(26);
  expect(result.matches.map(({ item }) => item.id)).toEqual([
    'A',
    'a',
    'older',
    '10',
    '11',
    '12',
    '13',
    '14',
    '15',
    '16',
    '17',
    '18',
    '19',
    '20',
    '21',
    '22',
    '23',
    '24',
    '25',
    '26',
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
