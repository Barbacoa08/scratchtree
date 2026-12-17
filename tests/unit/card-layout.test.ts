import { cardLayout } from '../../src/lib/workspace/card-layout';
import { expect, test } from 'vitest';
import {
  renderMarkdownBlocks,
  singleRowCardSource,
} from '../../src/lib/domain/markdown';

test('the saved render and live source agree on compact Markdown', () => {
  for (const [source, expected] of [
    ['One row', 'paragraph'],
    ['`code`', 'paragraph'],
    ['---', 'rule'],
    ['[Docs](https://example.invalid)', 'link'],
    ['<https://example.invalid>', 'link'],
    ['[Docs](/relative)', undefined],
    ['[Docs](https://example.invalid) more', undefined],
    ['*emphasis*', undefined],
    ['**bold**', undefined],
    ['# Heading', undefined],
    ['---\n\nText', undefined],
    ['One\nTwo', undefined],
  ] as const) {
    expect(renderMarkdownBlocks(source).singleRow, source).toBe(expected);
    expect(singleRowCardSource(source), source).toBe(expected);
  }
});

test('collapse begins after five rows and context takes precedence over clipping', () => {
  const saved = {
    mode: 'saved',
    rows: 5,
    expanded: false,
    context: false,
    compact: true,
    source: undefined,
  } as const;
  expect(cardLayout(saved).overflow).toBe(false);
  const long = { ...saved, rows: 6 };
  expect(cardLayout(long).previewCollapsed).toBe(true);
  expect(cardLayout({ ...long, expanded: true }).previewCollapsed).toBe(false);
  expect(cardLayout({ ...long, context: true })).toMatchObject({
    previewCollapsed: false,
    multilineMarker: false,
  });
  expect(cardLayout({ ...long, expanded: true }).multilineMarker).toBe(true);
  expect(
    cardLayout({ ...long, expanded: true, context: true }).multilineMarker,
  ).toBe(false);
  expect(
    cardLayout({ ...saved, rows: 0, source: 'rule' }).centerSingleRow,
  ).toBe(true);
  expect(
    cardLayout({ ...saved, rows: 1, source: 'paragraph', compact: false })
      .centerSingleRow,
  ).toBe(false);
});

test('a wrapped source can use the saved link footprint only on entry', () => {
  const edit = {
    mode: 'edit',
    source: 'link',
    compact: true,
    singleRow: false,
    unchanged: true,
    entryRows: 1,
    overflow: false,
  } as const;
  expect(cardLayout(edit).centerSingleRow).toBe(true);
  expect(cardLayout({ ...edit, unchanged: false }).centerSingleRow).toBe(false);
  expect(cardLayout({ ...edit, entryRows: 2 }).centerSingleRow).toBe(false);
  expect(
    cardLayout({ ...edit, singleRow: true, unchanged: false }).centerSingleRow,
  ).toBe(true);
});
