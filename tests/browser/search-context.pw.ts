import { expect, test } from '@playwright/test';

test('a hidden match shows its context and can reveal the original note', async ({
  page,
}) => {
  await page.goto('/?fixture');
  const capture = page.getByRole('textbox', { name: 'New note Markdown' });
  await capture.waitFor();
  await page.evaluate(async () => {
    const { repo, controller } = (window as any).__test;
    await repo.captureItem({
      id: '10000000-0000-4000-8000-000000000001',
      location: { scope: 'live', itemId: null },
      markdown:
        'Meeting recap\nFirst\nSecond\nThird\nFourth\n**Before\nneedle in context\nAfter**\nLast',
      draft: { key: 'compose', revision: 0 },
    });
    await controller.start();
  });
  await page.getByRole('searchbox').fill('needle');
  const card = page
    .getByRole('region', { name: 'Note stream' })
    .getByRole('article');
  await expect(card.locator('.match-title')).toHaveText('Meeting recap');
  await expect(card.locator('.match-context')).toContainText('Before');
  await expect(card.locator('.match-context strong')).toContainText('needle');
  await expect(card.locator('.match-context')).toContainText('After');
  await expect(card.locator('.match-context')).not.toContainText('Last');
  await expect(card.locator('.context-measure')).toHaveCount(0);
  const toggle = card.getByRole('button', { name: 'Show original note' });
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(
    card.getByRole('button', { name: 'Hide original note' }),
  ).toHaveAttribute('aria-expanded', 'true');
  await expect(card.locator('.original-note')).toContainText('First');
  await expect(card.locator('.match-context strong')).toContainText('needle');
  await page.keyboard.press('Enter');
  await expect(card.locator('.original-note')).toHaveCount(0);
  await page.getByRole('searchbox').focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('e');
  const editor = page.getByRole('textbox', { name: 'Edit Markdown' });
  await expect(editor).toBeFocused();
  await page.keyboard.insertText('!');
  await expect(editor).toContainText('Last!');
});

test('short matches stay normal and wrapped first-line matches remain available', async ({
  page,
}) => {
  await page.setViewportSize({ width: 700, height: 800 });
  await page.goto('/?fixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  await page.evaluate(async () => {
    const { repo, controller } = (window as any).__test;
    for (const [id, markdown] of [
      ['10000000-0000-4000-8000-000000000002', 'shortneedle note'],
      [
        '10000000-0000-4000-8000-000000000003',
        `${'Wrapped text '.repeat(100)}wrappedneedle`,
      ],
      [
        '10000000-0000-4000-8000-000000000004',
        'Plain title\nOne\nTwo\nThree\nFour\nFive\nplainneedle',
      ],
      [
        '10000000-0000-4000-8000-000000000005',
        'visiblefirst\nOne\nTwo\nThree\nFour\nFive',
      ],
    ])
      await repo.captureItem({
        id,
        markdown,
        location: { scope: 'live', itemId: null },
        draft: { key: 'compose', revision: 0 },
      });
    await controller.start();
  });
  const search = page.getByRole('searchbox');
  const stream = page.getByRole('region', { name: 'Note stream' });
  await search.fill('shortneedle');
  await expect(stream.getByRole('article')).toContainText('shortneedle');
  await expect(
    stream.getByRole('button', { name: 'Show original note' }),
  ).toHaveCount(0);
  await search.fill('visiblefirst');
  await expect(stream.getByRole('article')).toContainText('visiblefirst');
  await expect(
    stream.getByRole('button', { name: 'Show original note' }),
  ).toHaveCount(0);
  await search.fill('wrappedneedle');
  await expect(stream.locator('.match-title')).toContainText('wrappedneedle');
  // Once the measured title is visible, keep one copy of the wrapped text.
  await expect(stream.locator('.title-probe')).toHaveCount(0);
  const trailingMatch = stream
    .locator('.match-title')
    .getByText('wrappedneedle', { exact: false });
  await expect(trailingMatch).toBeVisible();
  const geometry = await stream.locator('.match-title').evaluate((node) => {
    const text = node.querySelector('.markdown-view')!.firstChild!;
    const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
    let current: Node | null;
    while ((current = walker.nextNode())) {
      const index = current.textContent!.indexOf('wrappedneedle');
      if (index < 0) continue;
      const range = document.createRange();
      range.setStart(current, index);
      range.setEnd(current, index + 'wrappedneedle'.length);
      const match = range.getBoundingClientRect();
      const title = node.getBoundingClientRect();
      return {
        matchBottom: match.bottom,
        titleBottom: title.bottom,
        matchHeight: match.height,
      };
    }
    return null;
  });
  expect(geometry).not.toBeNull();
  expect(geometry!.matchHeight).toBeGreaterThan(0);
  expect(geometry!.matchBottom).toBeLessThanOrEqual(geometry!.titleBottom + 1);
  await search.fill('plainneedle');
  await expect(stream.locator('.match-context')).toContainText('plainneedle');
  await expect(stream.locator('.context-measure')).toHaveCount(0);
});

test('search excerpts discard the previous gutter anchor and hidden body marker', async ({
  page,
}) => {
  await page.setViewportSize({ width: 950, height: 800 });
  await page.goto('/?fixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  await page.evaluate(async () => {
    const fixture = (window as any).__test;
    fixture.seed({
      items: [
        {
          id: crypto.randomUUID(),
          kind: 'tree',
          color: 'blue',
          markdown: '# Overview\n\nOne\nTwo\nThree\nFour\nFive\nLaterneedle',
        },
        {
          id: crypto.randomUUID(),
          kind: 'tree',
          color: 'green',
          markdown: 'Wrappedneedle ' + 'long label '.repeat(100),
        },
        {
          id: crypto.randomUUID(),
          kind: 'note',
          color: 'blue',
          markdown: 'Summary\nOne\nTwo\nThree\nFour\nFive\nNoteneedle',
        },
      ],
      drafts: [],
      undoDeleteIds: [],
    });
    await fixture.controller.start();
  });
  const search = page.getByRole('searchbox');
  const card = page
    .getByRole('region', { name: 'Note stream' })
    .getByRole('article');
  await search.fill('wrappedneedle');
  await expect(card.locator('.match-title')).toContainText('Wrappedneedle');
  await expect(card.locator('.note-color')).toBeHidden();
  await search.fill('overview');
  await expect(card.locator('.note-rendered h1')).toBeVisible();
  const gutterTop = () =>
    card
      .locator('.item-slot')
      .evaluate(
        (slot) =>
          slot.getBoundingClientRect().top -
          slot.closest('article')!.getBoundingClientRect().top,
      );
  await card.getByRole('button', { name: 'Expand note' }).click();
  await expect(
    card.getByRole('button', { name: 'Collapse note' }),
  ).toBeVisible();
  await expect(card.locator('.note-color')).toBeVisible();
  const titleTop = await gutterTop();
  await search.fill('laterneedle');
  await expect(card.locator('.match-context')).toContainText('Laterneedle');
  await expect.poll(gutterTop).toBeLessThan(titleTop - 1);
  await expect(card.locator('.note-color')).toBeHidden();
  const excerptTop = await gutterTop();
  await search.fill('wrappedneedle');
  await expect(card.locator('.match-title')).toContainText('Wrappedneedle');
  await search.fill('laterneedle');
  await expect(card.locator('.match-context')).toContainText('Laterneedle');
  await expect.poll(gutterTop).toBe(excerptTop);

  // A note has no tree icon. Its stripe follows the current excerpt.
  await search.fill('noteneedle');
  await expect(card.locator('.match-context')).toContainText('Noteneedle');
  await expect(card.locator('.note-color')).toBeVisible();
  await expect
    .poll(() =>
      card.evaluate((node) => {
        const bottom = (selector: string) =>
          node.querySelector(selector)!.getBoundingClientRect().bottom;
        return Math.abs(bottom('.note-color') - bottom('.note-body'));
      }),
    )
    .toBeLessThan(1);
});

test('long prose in Search wraps at the current width and preserves the complete match and original', async ({
  page,
}) => {
  const resizeErrors: string[] = [];
  page.on('pageerror', (error) => {
    if (error.message.includes('ResizeObserver'))
      resizeErrors.push(error.message);
  });
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.goto('/?fixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  const prose = 'Check the delivery with the team. '.repeat(38) + 'finalneedle';
  await page.evaluate(async (text) => {
    const fixture = (window as any).__test;
    fixture.seed({
      items: [
        {
          id: crypto.randomUUID(),
          kind: 'note',
          markdown: '**Heading**\n[Guide](https://example.test)\n' + text,
        },
      ],
      drafts: [],
      undoDeleteIds: [],
    });
    await fixture.controller.start();
  }, prose);
  await page.getByRole('searchbox').fill('finalneedle');
  const card = page.getByRole('article');
  const excerpt = card.locator('.match-context');
  await expect(excerpt).toContainText(prose);
  await expect(excerpt.getByRole('link', { name: 'Guide' })).toHaveAttribute(
    'href',
    'https://example.test',
  );
  await expect
    .poll(() =>
      card.evaluate((article) => {
        const center = (selector: string) => {
          const rect = article.querySelector(selector)!.getBoundingClientRect();
          return rect.top + rect.height / 2;
        };
        return Math.abs(center('.item-slot') - center('.match-title'));
      }),
    )
    .toBeLessThan(1.25);
  await expect(card.locator('.context-measure')).toHaveCount(0);
  await page.getByRole('searchbox').press('Tab');
  await page.keyboard.press('v');
  await expect(card.locator('.original-note')).toContainText(prose);
  await expect(card.locator('.original-note strong')).toHaveText('Heading');
  await page.keyboard.press('v');
  await expect(card.locator('.original-note')).toHaveCount(0);
  await page.setViewportSize({ width: 5500, height: 800 });
  await expect(card.locator('.note-rendered')).toContainText(prose);
  await expect(excerpt).toHaveCount(0);
  await expect(
    card.getByRole('button', { name: 'Show original note' }),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 1000, height: 800 });
  await expect(excerpt).toContainText(prose);
  await expect(card.locator('.context-measure')).toHaveCount(0);
  await page.getByRole('searchbox').fill('heading');
  await expect(card.getByRole('button', { name: 'Expand note' })).toBeVisible();
  await expect(card.locator('.note-rendered strong')).toHaveText('Heading');
  await page.getByRole('searchbox').press('Tab');
  await page.keyboard.press('v');
  await expect(
    card.getByRole('button', { name: 'Collapse note' }),
  ).toBeVisible();
  await expect(card.locator('.note-rendered')).toContainText(prose);
  await expect(card.getByRole('link', { name: 'Guide' })).toBeVisible();
  expect(resizeErrors).toEqual([]);
});
