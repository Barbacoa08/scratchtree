import { expect, it } from 'vitest';
import { prepareMarkdownContext } from '../../src/lib/domain/markdown';

it('renders only the requested lines while retaining multiline emphasis and list structure', () => {
  const html = prepareMarkdownContext(
    'Title\n\n- **before\n  matched\n  after**\n- excluded',
  ).render(3, 4).html;
  expect(html).toContain('<strong>matched</strong>');
  expect(html).toContain('<ul>');
  expect(html).not.toContain('before');
  expect(html).not.toContain('after');
  expect(html).not.toContain('excluded');
});

it('renders a fenced-code slice as code', () => {
  const html = prepareMarkdownContext(
    'Title\n```js\nfirst\nmatched\nlast\n```',
  ).render(3, 4).html;
  expect(html).toContain('code-line');
  expect(html).toContain('matched');
  expect(html).not.toContain('first');
  expect(html).not.toContain('last');
});

it('recognizes guaranteed long text without measuring rendered layout', async () => {
  const hasGuaranteedLongPreview = (source: string) =>
    prepareMarkdownContext(source).long;
  expect(hasGuaranteedLongPreview('one\ntwo\nthree\nfour\nfive\nsix')).toBe(
    true,
  );
  expect(hasGuaranteedLongPreview('one\ntwo\nthree\nfour\nfive')).toBe(false);
  expect(
    hasGuaranteedLongPreview('```\none\ntwo\nthree\nfour\nfive\nsix\n```'),
  ).toBe(true);
});

it('recognizes rich long Markdown while preserving ambiguous cases for measurement', async () => {
  const hasGuaranteedLongPreview = (source: string) =>
    prepareMarkdownContext(source).long;
  expect(
    hasGuaranteedLongPreview(
      'Title\n\n## Heading\n\n- One\n- Two\n- Three\n- Four',
    ),
  ).toBe(true);
  expect(
    hasGuaranteedLongPreview('```\none\ntwo\nthree\nfour\nfive\nsix\n```'),
  ).toBe(true);
  expect(hasGuaranteedLongPreview('A single long line')).toBe(false);
});

it('projects multiline inline code without leaking adjacent lines or shifting following text', () => {
  const source =
    'Title\nBefore `code first\ncode matched` tail matched\nnext matched\nAfter';
  const middle = prepareMarkdownContext(source).render(2, 3).html;
  expect(middle).toContain('<code>code matched</code>');
  expect(middle).toContain('tail matched');
  expect(middle).not.toContain('code first');
  expect(middle).not.toContain('next matched');
  const next = prepareMarkdownContext(source).render(3, 4).html;
  expect(next).toContain('next matched');
  expect(next).not.toContain('tail matched');
});

it('retains link formatting when its label crosses a line boundary', () => {
  const html = prepareMarkdownContext(
    'Title\n[before\nmatched](https://example.com) tail\nafter',
  ).render(2, 3).html;
  expect(html).toContain('data-external-url="https://example.com"');
  expect(html).toContain('matched');
  expect(html).toContain('tail');
  expect(html).not.toContain('before');
  expect(html).not.toContain('after');
});

it.each(['[Text]', '![Text]'])(
  'preserves source lines following a multiline %s destination',
  (label) => {
    const source = `Title\nOne\nTwo\nThree\nFour\nFive\n${label}(\nhttps://example.com\n)\nneedle\nafter\nunrelated final`;
    const html = prepareMarkdownContext(source).render(8, 11).html;
    expect(html).toContain('needle');
    expect(html).toContain('after');
    expect(html).not.toContain('unrelated final');
  },
);

it('limits copied indented code to the requested excerpt', () => {
  const source = 'Title\n\n    first\n    needle\n    after\n    \n    \nnext';
  const result = prepareMarkdownContext(source).render(4, 5);
  expect(result.code).toEqual(['after\n']);
});

it('omits a code block when only an opening fence is in the excerpt', () => {
  const result = prepareMarkdownContext('```js\nconst x = 1;\n```').render(
    0,
    1,
  );
  expect(result.code).toEqual([]);
  expect(result.html).not.toContain('code-copy');
});

it('retains formatted link labels and hides multiline destinations in excerpts', () => {
  const source =
    'Title\n[**Label**](\nhttps://example.com\n) tail\nneedle\nafter';
  const result = prepareMarkdownContext(source).render(1, 5).html;
  expect(result).toContain('<strong>Label</strong>');
  expect(result).toContain('data-external-url="https://example.com"');
  expect(result).toContain('tail');
  expect(result).toContain('needle');
  expect(result).not.toContain('https://example.com</');
  expect(result).not.toContain('](');
});

it('renders image labels normally and keeps destinations hidden', () => {
  const source = 'Title\n![Alt](\nhttps://example.com\n) tail\nneedle\nafter';
  const result = prepareMarkdownContext(source).render(1, 5).html;
  expect(result).toContain('[Image: Alt]');
  expect(result).toContain('tail');
  expect(result).toContain('needle');
  expect(result).not.toContain('https://example.com');
});

it('keeps prepared source unchanged across repeated and differently ordered projections', () => {
  const prepared = prepareMarkdownContext(
    'Title\nBefore **bold\nneedle** after\n\n```js\nfirst\nsecond\n```',
  );
  const first = prepared.render(1, 3);
  const code = prepared.render(5, 6);
  expect(prepared.render(1, 3)).toEqual(first);
  expect(prepared.render(5, 6)).toEqual(code);
  expect(prepared.render(0, 1).html).toContain('Title');
});

it('does not let unresolved links shift positions of later rendered links', () => {
  const source =
    'Title\n[unresolved][missing]\n[before\nmatched](https://example.com) tail\nafter';
  const html = prepareMarkdownContext(source).render(3, 4).html;
  expect(html).toContain('data-external-url="https://example.com"');
  expect(html).toContain('matched');
  expect(html).toContain('tail');
  expect(html).not.toContain('before');
  expect(html).not.toContain('after');
});

it('aligns rendered autolinks and resolved references with their source lines', () => {
  const source =
    'Title\n<https://example.org>\n[before\nmatched][target] tail\nafter\n\n[target]: https://example.com';
  const html = prepareMarkdownContext(source).render(3, 4).html;
  expect(html).toContain('data-external-url="https://example.com"');
  expect(html).toContain('matched');
  expect(html).toContain('tail');
  expect(html).not.toContain('before');
  expect(html).not.toContain('after');
});

it('keeps unrelated table rows out of a source-line projection', () => {
  const source =
    'Title\n\n| H1 | H2 |\n| --- | --- |\n| hidden | other |\n| needle | match |';
  const html = prepareMarkdownContext(source).render(5, 6).html;
  expect(html).toContain('needle');
  expect(html).toContain('match');
  expect(html).not.toContain('hidden');
  expect(html).not.toContain('H1');
});

it('does not count separate cells of one table row as separate visual rows', () => {
  const source =
    '| a | b | c | d | e | f |\n| --- | --- | --- | --- | --- | --- |';
  expect(prepareMarkdownContext(source).long).toBe(false);
});

it('limits multiline image labels to the selected source lines', () => {
  const source =
    '![first\nsecond\nneedle\nfourth\nfifth](https://example.com/a)';
  const html = prepareMarkdownContext(source).render(1, 4).html;
  expect(html).toContain('second');
  expect(html).toContain('needle');
  expect(html).toContain('fourth');
  expect(html).not.toContain('first');
  expect(html).not.toContain('fifth');
  expect(html).not.toContain('https://example.com/a');
});

it('tracks inline code inside an unresolved link as visible Markdown', () => {
  const source = 'Title\n[unresolved `first\nsecond`][missing] tail\nnext';
  const html = prepareMarkdownContext(source).render(2, 3).html;
  expect(html).toContain('<code>second</code>');
  expect(html).toContain('tail');
  expect(html).not.toContain('first');
  expect(html).not.toContain('next');
});

it('returns the original saved Markdown after several excerpt renders without sharing mutable code state', async () => {
  const { renderMarkdownBlocks } =
    await import('../../src/lib/domain/markdown');
  for (const source of [
    '**Title** [site](https://example.test)',
    '~~~js\r\nlet id = 17;\r\n~~~\r\n\r\n> Hello\r\n> **there**',
    '- one\n- [two](https://example.test)\n\n~~~ts\nconst a = 1\n~~~',
  ]) {
    const context = prepareMarkdownContext(source);
    const expected = renderMarkdownBlocks(source);
    const first = context.render(0, 2);
    expect(context.full()).toEqual(expected);
    context.render(1, 3);
    expect(context.full()).toEqual(expected);
    expect(context.render(0, 2)).toEqual(first);
  }
});

it('retains emphasis, labels, and exact inline code when ordinary breaks delimit the slice', () => {
  const prepared = prepareMarkdownContext(
    'outside **bold\n[inside](https://example.test) `  sample  ` ![icon](image.png)\noutside**',
  );
  const line = prepared.render(1, 2).html;
  expect(line).toContain('<strong><a href="https://example.test"');
  expect(line).toContain(
    '>inside</a> <code> sample </code> [Image: icon]</strong>',
  );
  expect(line).not.toContain('outside');
  expect(line).not.toContain('image.png');
});

it('restricts the wrap probe to ordinary paragraph text and leaves complete source projections intact', () => {
  const prose = 'A plain paragraph with spaces. '.repeat(100) + 'end';
  const prepared = prepareMarkdownContext('Title\n' + prose);
  expect(prepared.long).toBe(false);
  expect(prose.startsWith(prepared.wrapSample!)).toBe(true);
  expect(prepared.wrapSample!.length).toBeLessThan(prose.length);
  expect(prepared.render(1, 2).html).toContain(prose);
  expect(prepared.full().html).toContain(prose);
  for (const source of [
    '~~~\n' + prose + '\n~~~',
    '**' + prose + '**',
    '# ' + prose,
    'א ' + prose,
  ])
    expect(prepareMarkdownContext(source).wrapSample).toBeUndefined();
});
