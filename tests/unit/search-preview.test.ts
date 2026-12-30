import { it, expect } from 'vitest';
import { SearchPreviews } from '../../src/lib/workspace/search-preview';
import { prepareMarkdownContext } from '../../src/lib/domain/markdown';

it('shares only exact-source Search excerpts and leaves the full note intact', () => {
  const source =
    '# not part of the code\n\n~~~js\nfirst line\nsecond line\n~~~\n\n雪';
  const cache = new SearchPreviews();
  const reference = prepareMarkdownContext(source);
  const first = cache.prepare('a', source);
  const code = first.render(3, 5);
  const again = cache.prepare('a', source);
  expect(again.render(3, 5)).toBe(code);
  expect(code).toEqual(reference.render(3, 5));
  expect(again.render(0, 1)).toEqual(reference.render(0, 1));
  expect(again.full()).toEqual(reference.full());
  const replaced = source.replace('first', 'third');
  const newer = cache.prepare('a', replaced).render(3, 5);
  expect(newer).toEqual(prepareMarkdownContext(replaced).render(3, 5));
  expect(newer).not.toEqual(code);
  expect(first.render(3, 5)).toEqual(code);
  expect(cache.prepare('a', replaced).render(3, 5)).toBe(newer);
  cache.clear();
  expect(cache.prepare('a', replaced).render(3, 5)).not.toBe(newer);
});
it('bounds the recent results by entry count and rendered text', () => {
  for (const cache of [new SearchPreviews(1), new SearchPreviews(10, 8)]) {
    const a = cache.prepare('one', 'test').render(0, 1);
    cache.prepare('two', 'text').render(0, 1);
    expect(cache.prepare('one', 'test').render(0, 1)).not.toBe(a);
  }
});
