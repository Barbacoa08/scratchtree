import { describe, expect, it } from 'vitest';
import { createMoveIndex } from '../../src/lib/move-search/minisearch-index';

describe('MiniSearch move destination index', () => {
  function fixture() {
    const index = createMoveIndex();
    index.replace([
      { id: '1', first: 'Meeting recap', body: 'Mentioned Quick Notes today' },
      { id: '2', first: 'Quik Notes', body: '' },
      { id: '6', first: 'Quick Notes archive', body: '' },
      { id: '5', first: 'Quick Notes', body: '' },
      { id: '4', first: 'Quick Notes', body: '' },
      { id: '3', first: 'Unrelated', body: '' },
      { id: '7', first: 'UI', body: '' },
      { id: '8', first: 'Quick review', body: 'notes' },
      { id: '9', first: 'Reading log', body: 'Only a quick mention' },
    ]);
    return index;
  }

  it('puts the exact first line ahead of literal, fuzzy, and body-only matches', () => {
    expect(fixture().search(' QUICK   Notes ')).toEqual([
      '4',
      '5',
      '6',
      '2',
      '1',
    ]);
  });

  it('finds a one-edit first-line match without fuzzy or partial body hits', () => {
    expect(fixture().search('quik notes')).toEqual(['2', '4', '5', '6']);
    expect(fixture().search('quick note')).toEqual(['4', '5', '6', '2']);
    expect(fixture().search('qiuck notes')).toEqual([]);
  });

  it('accepts short exact terms and prefixes without allowing short-query typos', () => {
    const index = fixture();
    expect(index.search('UI')).toEqual(['7']);
    expect(index.search('qu')).toEqual(['2', '4', '5', '6', '8']);
    expect(index.search('qui not')).toEqual(['2', '4', '5', '6']);
    expect(index.search('qik')).toEqual([]);
    expect(index.search('quik')).toEqual(['2', '4', '5', '6', '8']);
    expect(index.search('')).toEqual([]);
  });

  it('keeps exact and prefix matching for very long search words', () => {
    const index = createMoveIndex();
    const word = 'a'.repeat(129);
    index.replace([
      { id: 'exact', first: word, body: '' },
      { id: 'prefix', first: word + 'b', body: '' },
      { id: 'typo', first: word.slice(1) + 'b', body: '' },
    ]);
    expect(index.search(word)).toEqual(['exact', 'prefix']);
  });

  it('keeps prefix search reachable with a deep saved-token ladder', () => {
    const index = createMoveIndex();
    const docs = Array.from({ length: 4100 }, (_, offset) => {
      const length = 4100 - offset;
      return { id: String(length), first: 'a'.repeat(length), body: '' };
    });
    index.replace(docs);

    expect(index.search('a')).toHaveLength(4100);
    expect(index.search('a'.repeat(4098))).toEqual(['4098', '4099', '4100']);
    expect(index.search('a'.repeat(4098) + 'b')).toEqual([]);

    index.update(
      [],
      docs.slice(0, 600).map(({ id }) => id),
    );
    expect(index.search('a')).toHaveLength(3500);
    expect(index.search('a'.repeat(4098))).toEqual([]);
  });

  it('removes body hits from a deep saved-token ladder', () => {
    const index = createMoveIndex();
    const docs = Array.from({ length: 4100 }, (_, offset) => {
      const length = 4100 - offset;
      return { id: String(length), first: 'Note', body: 'a'.repeat(length) };
    });
    const removed = docs.slice(0, 600).map(({ id }) => id);
    index.replace(docs);

    index.update([], removed);
    expect(index.search('a'.repeat(4098))).toEqual([]);
    expect(index.search('a'.repeat(3400))).toEqual(['3400']);
  });

  it('verifies full long body words after narrowing candidates', () => {
    const index = createMoveIndex();
    const prefix = 'a'.repeat(131);
    index.replace([
      { id: 'wrong', first: 'Other', body: prefix + 'b report' },
      { id: 'exact', first: 'Other', body: prefix + 'c report' },
      { id: 'partial', first: 'Other', body: prefix + 'c' },
      { id: 'bounded', first: 'Other', body: prefix + ' report' },
    ]);

    expect(index.search(prefix + 'c report')).toEqual(['exact']);
    expect(index.search(prefix + ' report')).toEqual(['bounded']);
    index.update(
      [{ id: 'exact', first: 'Other', body: prefix + 'd report' }],
      ['bounded'],
    );
    expect(index.search(prefix + 'c report')).toEqual([]);
    expect(index.search(prefix + 'd report')).toEqual(['exact']);
    expect(index.search(prefix + ' report')).toEqual([]);
  });

  it('matches an exact symbol-only first line', () => {
    const index = createMoveIndex();
    index.replace([
      { id: 'exact', first: '🗂️  +', body: '' },
      { id: 'partial', first: '🗂️', body: '' },
      { id: 'body', first: 'Other', body: '🗂️ +' },
    ]);
    expect(index.search(' 🗂️ + ')).toEqual(['exact']);
    expect(index.search('🗂️')).toEqual(['partial']);
    index.update([{ id: 'exact', first: '✅', body: '' }], ['partial']);
    expect(index.search('🗂️ +')).toEqual([]);
    expect(index.search('✅')).toEqual(['exact']);
    index.replace([]);
    expect(index.search('✅')).toEqual([]);
    expect(index.search(' ')).toEqual([]);
  });

  it('allows one supplementary Unicode character edit without widening the tolerance', () => {
    const index = createMoveIndex();
    index.replace([
      { id: '1', first: 'AB𐐀D notes', body: '' },
      { id: '2', first: 'ABCD notes', body: '' },
      { id: '3', first: 'ABXY notes', body: '' },
      { id: '4', first: 'ABDC notes', body: '' },
      { id: '5', first: 'Other', body: 'ABCD notes' },
    ]);

    expect(index.search('abcd notes')).toEqual(['2', '1', '5']);
    expect(index.search('ab𐐀d notes')).toEqual(['1', '2']);
    expect(index.search('ab𐐁d notes')).toEqual(['1', '2']);
    expect(index.search('a𐐀d notes')).toEqual([]);
    index.update([], ['1']);
    expect(index.search('abcd notes')).toEqual(['2', '5']);
    expect(index.search('ab𐐀d notes')).toEqual(['2']);
  });

  it('reflects saved edits, new items, and exact-ID removals', () => {
    const index = fixture();
    index.update(
      [
        { id: '1', first: 'Daily recap', body: '' },
        { id: 'A', first: 'Quick Notes', body: '' },
        { id: 'a', first: 'Quick Notes', body: '' },
      ],
      ['4', 'missing'],
    );
    expect(index.search('quick notes')).toEqual(['5', 'A', 'a', '6', '2']);
    expect(index.search('daily')).toEqual(['1']);
  });

  it('drops previous library documents on replacement', () => {
    const index = fixture();
    index.replace([{ id: '4', first: 'Alternate', body: 'Other text' }]);
    expect(index.search('quick')).toEqual([]);
    expect(index.search('alternate')).toEqual(['4']);
  });
});
