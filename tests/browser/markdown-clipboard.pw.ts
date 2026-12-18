import { test, expect, type Locator, type Page } from '@playwright/test';
const composer = (p: Page) =>
  p.getByRole('textbox', { name: 'New note Markdown' });
const option = (p: Page) =>
  p.getByRole('checkbox', { name: 'Keep formatting on paste' });
const source = (p: Page) =>
  p.evaluate(() => (window as any).__test.controller.sourceFor('compose'));
async function paste(
  editor: Locator,
  html = '<strong>draft</strong>',
  plain = 'draft',
) {
  await editor.evaluate(
    (el, { html, plain }) => {
      const data = new DataTransfer();
      data.setData('text/plain', plain);
      data.setData('text/html', html);
      const event = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: data,
      });
      // Firefox can discard the supplied payload on constructed events.
      if (!event.clipboardData?.types.includes('text/html'))
        Object.defineProperty(event, 'clipboardData', { value: data });
      el.dispatchEvent(event);
    },
    { html, plain },
  );
}
test.beforeEach(async ({ page }) => {
  await page.goto('/?fixture');
  await composer(page).focus();
});
test('only parsed quotes get a continuous bar in capture, saved, and inline views', async ({
  page,
}) => {
  const editor = composer(page);
  const text = '> first\n> **second**\n\n```\n> literal\n```';
  await editor.fill(text);
  await expect(editor.locator('.cm-line.cm-quote')).toHaveCount(2);
  await expect(editor.locator('.cm-quote').first()).toHaveText('> first');
  await page.getByRole('button', { name: 'Save note', exact: true }).click();
  const quote = page.locator('.markdown-view blockquote');
  await expect(quote).toHaveCount(1);
  expect(
    await quote.evaluate((el) => getComputedStyle(el, '::before').width),
  ).toBe('4px');
  await page.locator('.note-card').first().click();
  await page.keyboard.press('e');
  await expect(
    page.getByRole('textbox', { name: 'Edit Markdown' }).locator('.cm-quote'),
  ).toHaveCount(2);
});
test('formatted paste converts semantic HTML to editable Markdown as one undo step', async ({
  page,
}) => {
  const editor = composer(page);
  await editor.fill('replace');
  await editor.press('ControlOrMeta+a');
  await paste(
    editor,
    '<h2>Review</h2><blockquote><p>Keep <b>this</b> <em>draft</em>.</p></blockquote><ul><li><s>Old</s></li><li><a href="https://example.org/guide">Guide</a> and <code>x</code></li></ul><pre><code>  a &lt; b\n</code></pre>',
    'Review\nKeep this draft.\nOld\nGuide and x\n  a < b',
  );
  expect(await source(page)).toBe(
    '## Review\n\n> Keep **this** *draft*.\n\n-   ~~Old~~\n-   [Guide](https://example.org/guide) and `x`\n\n```\n  a < b\n```',
  );
  await editor.press('ControlOrMeta+z');
  expect(await source(page)).toBe('replace');
});
test('preference survives reload and applies to both editors', async ({
  page,
}) => {
  await expect(option(page)).toBeChecked();
  await option(page).uncheck();
  await page.reload();
  await expect(option(page)).not.toBeChecked();
  const editor = composer(page);
  await editor.focus();
  await paste(editor);
  expect(await source(page)).toBe('draft');
  await editor.press('Enter');
  await page.locator('.note-card').first().click();
  await page.keyboard.press('e');
  const inline = page.getByRole('textbox', { name: 'Edit Markdown' });
  await inline.press('ControlOrMeta+a');
  await paste(inline, '<b>second</b>', 'second');
  await expect(inline).toHaveText('second');
  await inline.press('Escape');
  await option(page).check();
  await page.locator('.note-card').first().click();
  await page.keyboard.press('e');
  await inline.press('ControlOrMeta+a');
  await paste(inline);
  await expect(inline).toHaveText('**draft**');
});
test('plain override, code, and plain source bypass conversion', async ({
  page,
}) => {
  const editor = composer(page);
  await editor.dispatchEvent('keydown', {
    key: 'V',
    metaKey: true,
    shiftKey: true,
  });
  await paste(editor);
  expect(await source(page)).toBe('draft');
  await editor.dispatchEvent('keyup', { key: 'V' });
  await paste(editor);
  expect(await source(page)).toBe('draft**draft**');
  await editor.fill('```\n');
  await editor.press('ControlOrMeta+End');
  await paste(editor);
  expect(await source(page)).toBe('```\ndraft');
  await editor.press('ControlOrMeta+a');
  await editor.press('Backspace');
  await paste(editor, '<span>*raw*</span>', '*raw*\r\nnext');
  expect(await source(page)).toBe('*raw*\r\nnext');
});

test('pasted styles become Markdown without scripts, unsafe destinations, or image loads', async ({
  page,
}) => {
  const editor = composer(page);
  const requests: string[] = [];
  await page.route('https://example.invalid/**', (route) => {
    requests.push(route.request().url());
    return route.abort();
  });
  await paste(
    editor,
    '<style>bad</style><span style="font-weight: 700">Keep</span> <span style="font-style:italic">this</span> <a href="javascript:alert(1)">label</a><script>bad</script><img src="https://example.invalid/probe" alt="!" />',
    'Keep this label!',
  );
  expect(await source(page)).toBe('**Keep** *this* label!');
  await editor.press('Enter');
  await expect(page.locator('.markdown-view strong')).toHaveText('Keep');
  await expect(
    page.locator('.markdown-view a, .markdown-view img'),
  ).toHaveCount(0);
  expect(requests).toEqual([]);
});
test('checkbox is keyboard operable, and disabled conversion keeps mixed separators', async ({
  page,
}) => {
  const editor = composer(page);
  await option(page).focus();
  await page.keyboard.press('Space');
  await expect(option(page)).not.toBeChecked();
  await editor.focus();
  await paste(editor, '<em>one<br>two<br>three</em>', 'one\r\ntwo\nthree');
  expect(await source(page)).toBe('one\r\ntwo\nthree');
});
test('nested and lazy quote lines retain literal Markdown and comparisons stay plain', async ({
  page,
}) => {
  const editor = composer(page);
  const text = '> line\ncontinued\n> > nested\n\n2 > 1\n\\> literal';
  await editor.fill(text);
  await expect(editor.locator('.cm-quote')).toHaveCount(3);
  expect(await source(page)).toBe(text);
  await editor.press('Enter');
  const nested = page.locator('.markdown-view blockquote blockquote');
  await expect(nested).toHaveText('nested');
  expect(
    await nested.evaluate((el) => getComputedStyle(el, '::before').content),
  ).toBe('none');
});

test('block paste keeps existing text outside fenced code and one Undo restores it', async ({
  page,
}) => {
  const editor = composer(page);
  await editor.fill('beforeafter');
  await editor.press('ControlOrMeta+End');
  for (let i = 0; i < 5; i++) await editor.press('ArrowLeft');
  await paste(
    editor,
    '<pre><code>first()<br>second()</code></pre>',
    'first()\nsecond()',
  );
  expect(await source(page)).toBe(
    'before\n\n```\nfirst()\nsecond()\n```\n\nafter',
  );
  await editor.press('x');
  await editor.press('ControlOrMeta+z');
  expect(await source(page)).toBe(
    'before\n\n```\nfirst()\nsecond()\n```\n\nafter',
  );
  await editor.press('ControlOrMeta+z');
  expect(await source(page)).toBe('beforeafter');
});
test('paste keeps literal inline symbols, spacing, and explicit normal weight', async ({
  page,
}) => {
  const editor = composer(page);
  await paste(
    editor,
    '<b style="font-weight:normal"><p>Keep <span style="font-weight:700">this</span> <code>echo  value</code></p><p>~~literal~~ &lt;https://example.org/&gt; &amp;copy;</p></b>',
    'Keep this echo  value\n~~literal~~ <https://example.org/> &copy;',
  );
  expect((await source(page)).split('\n')[0]).toBe(
    'Keep **this** `echo  value`',
  );
  await editor.press('Enter');
  await expect(page.locator('.markdown-view p').last()).toHaveText(
    '~~literal~~ <https://example.org/> &copy;',
  );
  await expect(page.locator('.markdown-view a, .markdown-view s')).toHaveCount(
    0,
  );
});
test('pasted code preserves block lines and indented backticks', async ({
  page,
}) => {
  await paste(
    composer(page),
    '<pre><code><div>one</div><div>  ```</div><div>three</div></code></pre>',
    'one\n  ```\nthree',
  );
  expect(await source(page)).toBe('````\none\n  ```\nthree\n````');
});
test('indentation before a code fence stays literal and Undo separates later typing', async ({
  page,
}) => {
  const editor = composer(page);
  await editor.fill('  ```\nabc\n```');
  await editor.press('ControlOrMeta+Home');
  await editor.press('ArrowRight');
  await paste(editor);
  expect(await source(page)).toBe(' draft ```\nabc\n```');
  await editor.press('x');
  await editor.press('ControlOrMeta+z');
  expect(await source(page)).toBe(' draft ```\nabc\n```');
});
test('copying rich text after a closed inline code span allows formatting', async ({
  page,
}) => {
  const editor = composer(page);
  await editor.fill('`code`');
  await editor.press('ControlOrMeta+End');
  await paste(editor);
  expect(await source(page)).toBe('`code`**draft**');
});

test('neighboring emphasis runs merge and literal entities keep their destination', async ({
  page,
}) => {
  const editor = composer(page);
  await paste(
    editor,
    '<b>left</b><!--marker--><strong>ri<b>ght</b></strong> <em>a</em><!--marker--><i>b</i> <a href="https://example.org/?q=&amp;copy;">link</a>',
    'leftright ab link',
  );
  await editor.press('Enter');
  await expect(page.locator('.markdown-view strong')).toHaveText('leftright');
  await expect(page.locator('.markdown-view em')).toHaveText('ab');
  await expect(page.locator('.markdown-view a')).toHaveAttribute(
    'href',
    'https://example.org/?q=&copy;',
  );
});

test('a pointer toggle preserves the active editor and the selected paste target', async ({
  page,
}) => {
  const editor = composer(page);
  await editor.fill('draft');
  await editor.press('ControlOrMeta+a');
  await option(page).click();
  await expect(editor).toBeFocused();
  await paste(editor, '<strong>second</strong>', 'second');
  expect(await source(page)).toBe('second');
  await editor.press('Enter');
  await page.locator('.note-card').first().click();
  await page.keyboard.press('e');
  const inline = page.getByRole('textbox', { name: 'Edit Markdown' });
  await inline.press('ControlOrMeta+a');
  await page.getByText('Keep formatting on paste', { exact: true }).click();
  await expect(inline).toBeFocused();
  await expect(option(page)).toBeChecked();
  await paste(inline);
  await expect(inline).toHaveText('**draft**');
});

test('repeated strike styles never open a code fence around following prose', async ({
  page,
}) => {
  const editor = composer(page);
  await editor.fill('Following text');
  await editor.press('ControlOrMeta+Home');
  await paste(
    editor,
    '<del><span style="text-decoration-line:line-through">double</span></del>',
    'double',
  );
  expect(await source(page)).toBe('~~double~~Following text');
  await editor.press('Enter');
  await expect(page.locator('.markdown-view s')).toHaveText('double');
  await expect(page.locator('.markdown-view pre')).toHaveCount(0);
  await expect(page.locator('.markdown-view')).toContainText('Following text');
});

test('copied div paragraphs remain separate from the current paragraph', async ({
  page,
}) => {
  const editor = composer(page);
  await editor.fill('Before');
  await editor.press('ControlOrMeta+End');
  await paste(editor, '<div><b>One</b></div><div>Two</div>', 'One\nTwo');
  expect(await source(page)).toBe('Before\n\n**One**\n\nTwo');
});
