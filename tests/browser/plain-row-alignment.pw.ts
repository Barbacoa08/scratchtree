import { expect, test, type Locator } from '@playwright/test';

async function geometry(
  card: Locator,
  selector = '.cm-content .cm-line, .note-rendered p',
) {
  return card.evaluate((node, selector) => {
    const cardBox = node.getBoundingClientRect();
    const line = node.querySelector(selector)!;
    const text = document
      .createTreeWalker(line, NodeFilter.SHOW_TEXT)
      .nextNode();
    let glyph = line.getBoundingClientRect();
    if (text) {
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 1);
      glyph = range.getBoundingClientRect();
    }
    const center = (rect: DOMRect) => (rect.top + rect.bottom) / 2;
    const slot = node.querySelector('.item-slot')!.getBoundingClientRect();
    const metadata = node.querySelector('.note-meta')!.getBoundingClientRect();
    return {
      left: glyph.left - cardBox.left,
      line: center(glyph) - cardBox.top,
      slot: center(slot) - cardBox.top,
      metadata: center(metadata) - cardBox.top,
      height: cardBox.height,
    };
  }, selector);
}

for (const kind of ['note', 'tree'] as const) {
  test(
    'plain one-line ' +
      kind +
      ' matches saved alignment through wrapping and editing',
    async ({ page }) => {
      const id = '00000000-0000-4000-8000-000000000001';
      const text = 'Planning review';
      const tail =
        ' with enough words for this otherwise plain paragraph to wrap onto another rendered row at our current window width.';
      await page.setViewportSize({ width: 1100, height: 840 });
      await page.goto('/?fixture');
      await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
      await page.evaluate(
        async ({ id, kind, text, tail }) => {
          const fixture = (window as any).__test;
          fixture.seed({
            items: [
              { id, kind, markdown: text },
              {
                id: '00000000-0000-4000-8000-000000000002',
                markdown: text + tail,
              },
            ],
            drafts: [],
            undoDeleteIds: [],
          });
          await fixture.controller.start();
        },
        { id, kind, text, tail },
      );
      const card = page.locator('[data-note-id="' + id + '"]');
      const wrappedNeighbor = page
        .getByRole('article', { name: 'Saved note', exact: true })
        .last();
      await expect(card).toBeVisible();
      const centered = async () => {
        const g = await geometry(card);
        return Math.max(
          Math.abs(g.line - g.height / 2),
          Math.abs(g.line - g.metadata),
          Math.abs(g.line - g.slot),
        );
      };
      await expect.poll(centered).toBeLessThan(1);
      const oneRow = await geometry(card);
      if (kind === 'tree') {
        const center = async (selector: string) =>
          card.locator(selector).evaluate((element) => {
            const rect = element.getBoundingClientRect();
            return rect.top + rect.height / 2;
          });
        const slotCenter = await center('.item-slot');
        const tree = card.locator('.tree-icon');
        await expect(tree).toBeVisible();
        expect(slotCenter - (await center('.tree-icon'))).toBeCloseTo(1, 1);
        await card.locator('.note-body').hover();
        await expect(tree).toBeHidden();
        expect(await center('.drag-icon')).toBeCloseTo(slotCenter, 1);
        expect(await geometry(card)).toEqual(oneRow);
        await page.mouse.move(0, 0);
      }
      const wrapped = await geometry(wrappedNeighbor);
      expect(wrapped.height).toBeGreaterThan(oneRow.height);
      expect(wrapped.line).toBeLessThan(oneRow.line - 1);

      await card.locator('.note-body').click();
      await page.keyboard.press('e');
      const editor = card.getByRole('textbox', { name: 'Edit Markdown' });
      await expect(editor).toBeFocused();
      await expect.poll(centered).toBeLessThan(1);
      expect(await geometry(card)).toEqual(oneRow);
      await page.keyboard.insertText(' ');
      await expect.poll(centered).toBeLessThan(1);
      await page.keyboard.insertText(' '.repeat(800));
      await expect
        .poll(async () => (await geometry(card)).height)
        .toBeGreaterThan(oneRow.height + 20);
      await expect
        .poll(async () => (await geometry(card)).slot)
        .toBeLessThan(oneRow.slot - 1);
      await editor.fill(text);
      await expect.poll(centered).toBeLessThan(1);
      await page.keyboard.insertText(tail);
      await expect
        .poll(async () => (await geometry(card)).height)
        .toBeGreaterThan(oneRow.height);
      await expect
        .poll(async () => Math.abs((await geometry(card)).line - wrapped.line))
        .toBeLessThan(1);
      await expect
        .poll(async () => Math.abs((await geometry(card)).slot - wrapped.slot))
        .toBeLessThan(1);

      await editor.press('Escape');
      await expect(editor).toHaveCount(0);
      await expect(card.locator('.markdown-view')).toHaveText(text + tail);
      await expect
        .poll(async () => Math.abs((await geometry(card)).line - wrapped.line))
        .toBeLessThan(1);
      expect(await geometry(wrappedNeighbor)).toEqual(wrapped);

      await card.locator('.note-body').click();
      await page.keyboard.press('e');
      await expect(editor).toBeFocused();
      await expect
        .poll(async () => Math.abs((await geometry(card)).line - wrapped.line))
        .toBeLessThan(1);
      await editor.fill(text);
      await expect.poll(centered).toBeLessThan(1);
      await editor.press('Escape');
      await expect(editor).toHaveCount(0);
      await expect(card.locator('.markdown-view')).toHaveText(text);
      await expect.poll(centered).toBeLessThan(1);
    },
  );
}

test('standalone one-line inline code centers in notes, trees, and the editor', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 840 });
  await page.goto('/?fixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  const markdown = '\x60asdf fdsa\x60';
  const inlineCode = '.cm-content .cm-code, .note-rendered code';
  await page.evaluate(async (markdown) => {
    const fixture = (window as any).__test;
    fixture.seed({
      items: [
        { id: crypto.randomUUID(), markdown },
        { id: crypto.randomUUID(), kind: 'tree', markdown },
        { id: crypto.randomUUID(), markdown: 'Mixed ' + markdown },
      ],
      drafts: [],
      undoDeleteIds: [],
    });
    await fixture.controller.start();
  }, markdown);
  const cards = page.locator('.note-card');
  const mixed = await geometry(cards.nth(2));
  expect(mixed.metadata - mixed.line).toBeGreaterThan(1);
  for (const card of [cards.nth(0), cards.nth(1)]) {
    const offset = async () => {
      const g = await geometry(card, inlineCode);
      return Math.abs(g.line - g.metadata);
    };
    await expect.poll(offset).toBeLessThan(1);
    const saved = await geometry(card, inlineCode);
    await card.locator('.note-body').click();
    await page.keyboard.press('e');
    const editor = card.getByRole('textbox', { name: 'Edit Markdown' });
    await expect(editor).toBeFocused();
    await expect(editor.locator('.cm-code')).toBeVisible();
    await expect.poll(offset).toBeLessThan(1);
    expect(
      Math.abs((await geometry(card, inlineCode)).line - saved.line),
    ).toBeLessThan(0.75);
    expect((await geometry(card, inlineCode)).height).toEqual(saved.height);
    await page.keyboard.insertText(' '.repeat(350));
    await expect
      .poll(async () => (await geometry(card, inlineCode)).height)
      .toBeGreaterThan(saved.height + 20);
    await editor.fill(markdown);
    await expect.poll(offset).toBeLessThan(1);
    await editor.press('Escape');
    await expect(editor).toHaveCount(0);
    await expect.poll(offset).toBeLessThan(1);
  }
  expect(await geometry(cards.nth(2))).toEqual(mixed);
});

test('a standalone one-row code block aligns its timestamp with the code while multiline blocks keep their first-line layout', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1270, height: 840 });
  await page.goto('/?fixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  const fence = '\x60\x60\x60';
  await page.evaluate(async (fence) => {
    const fixture = (window as any).__test;
    const block = (code: string) => fence + '\n' + code + '\n' + fence;
    fixture.seed({
      items: [
        { id: crypto.randomUUID(), markdown: block('first line') },
        {
          id: crypto.randomUUID(),
          kind: 'tree',
          markdown: block('first line'),
        },
        {
          id: crypto.randomUUID(),
          kind: 'tree',
          markdown: block('first line\nsecond line'),
        },
        { id: crypto.randomUUID(), markdown: block('first line\n  ') },
        { id: crypto.randomUUID(), markdown: block('  ') },
      ],
      drafts: [],
      undoDeleteIds: [],
    });
    await fixture.controller.start();
  }, fence);
  const cards = page.locator('.note-card');
  const positions = (card: Locator) =>
    card.evaluate((node) => {
      const center = (selector: string) => {
        const r = node.querySelector(selector)!.getBoundingClientRect();
        return r.top + r.height / 2;
      };
      const row = center('.code-line');
      return {
        time: center('.note-meta time') - row,
        slot: center('.item-slot') - row,
      };
    });

  for (const card of [cards.nth(0), cards.nth(1), cards.nth(4)]) {
    await expect
      .poll(async () => Math.abs((await positions(card)).time))
      .toBeLessThan(0.6);
    await expect
      .poll(async () => Math.abs((await positions(card)).slot))
      .toBeLessThan(0.6);
    await expect(card.getByRole('button', { name: 'Copy code' })).toBeVisible();
  }
  for (const card of [cards.nth(2), cards.nth(3)]) {
    expect((await positions(card)).time).toBeLessThan(-5);
  }
});

test('six numbered whitespace rows collapse to one fully visible code row', async ({
  page,
}) => {
  await page.goto('/?fixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  const fence = '\x60\x60\x60';
  await page.evaluate((fence) => {
    const fixture = (window as any).__test;
    fixture.seed({
      items: [
        Array.from({ length: 5 }, () => '  '),
        Array.from({ length: 6 }, () => '  '),
        ['First line', '\u200b', '\ufeff', '\u200b', '\ufeff', '\u200b'],
        ['A' + '\u2028B'.repeat(5)],
      ].map((lines) => ({
        id: crypto.randomUUID(),
        markdown: [fence, ...lines, fence].join('\n'),
      })),
      drafts: [],
      undoDeleteIds: [],
    });
    return fixture.controller.start();
  }, fence);
  const cards = page.locator('.note-card');
  await expect(cards).toHaveCount(4);
  await expect(
    cards.first().getByRole('button', { name: 'Expand note' }),
  ).toHaveCount(0);
  await expect(
    cards.nth(2).getByRole('button', { name: 'Expand note' }),
  ).toBeVisible();
  const unicodeSeparator = cards.last();
  const tallerThanFiveRows = await unicodeSeparator
    .locator('.code-line')
    .evaluate(
      (row) =>
        row.getBoundingClientRect().height >
        5 * parseFloat(getComputedStyle(row).lineHeight),
    );
  await expect(
    unicodeSeparator.getByRole('button', { name: 'Expand note' }),
  ).toHaveCount(tallerThanFiveRows ? 1 : 0);
  const collapsed = cards.nth(1);
  const expand = collapsed.getByRole('button', { name: 'Expand note' });
  await expect(expand).toBeVisible();
  await expect
    .poll(() =>
      collapsed.locator('.note-body').evaluate((body) => {
        const viewport = body.getBoundingClientRect();
        const first = body.querySelector('.code-line')!.getBoundingClientRect();
        return Math.max(
          viewport.top - first.top,
          first.bottom - viewport.bottom,
        );
      }),
    )
    .toBeLessThan(1);
  await expand.click();
  await expect(
    collapsed.getByRole('button', { name: 'Collapse note' }),
  ).toBeVisible();
  await expect(collapsed.locator('.code-line')).toHaveCount(6);
});

for (const [label, markdown, selector] of [
  ['Markdown rule', '---', 'hr'],
  ['standalone link', '[Reference](https://example.invalid/reference)', 'a'],
] as const) {
  test(
    label + ' centers in notes and trees through editing',
    async ({ page }) => {
      await page.setViewportSize({ width: 1100, height: 840 });
      await page.goto('/?fixture');
      await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
      await page.evaluate(async (markdown) => {
        const fixture = (window as any).__test;
        fixture.seed({
          items: [
            { id: crypto.randomUUID(), markdown },
            { id: crypto.randomUUID(), kind: 'tree', markdown },
            {
              id: crypto.randomUUID(),
              markdown: markdown + '\n\nAnother paragraph',
            },
            ...(markdown.startsWith('[')
              ? [
                  { id: crypto.randomUUID(), markdown: 'Read ' + markdown },
                  {
                    id: crypto.randomUUID(),
                    markdown: markdown.replace(
                      'Reference',
                      'Long label '.repeat(20).trimEnd(),
                    ),
                  },
                ]
              : []),
          ],
          drafts: [],
          undoDeleteIds: [],
        });
        await fixture.controller.start();
      }, markdown);

      const cards = page.locator('.note-card');
      const savedPosition = (card: Locator) =>
        geometry(card, '.note-rendered ' + selector);
      const mixed = cards.nth(2);
      await expect(mixed.locator('.note-rendered ' + selector)).toBeVisible();
      const before = await savedPosition(mixed);
      expect(before.line).toBeLessThan(before.height / 2 - 2);
      for (const card of [cards.nth(0), cards.nth(1)]) {
        await expect(card.locator('.note-rendered ' + selector)).toBeVisible();
        const centered = async () => {
          const g = await savedPosition(card);
          return Math.max(
            Math.abs(g.line - g.height / 2),
            Math.abs(g.line - g.metadata),
            Math.abs(g.line - g.slot),
          );
        };
        await expect.poll(centered).toBeLessThan(1);
        const saved = await savedPosition(card);
        if (selector === 'a')
          await expect(
            card.getByRole('link', { name: 'Reference' }),
          ).toHaveAttribute('href', 'https://example.invalid/reference');
        await card.locator('.note-body').click({ position: { x: 150, y: 7 } });
        await page.keyboard.press('e');
        const editor = card.getByRole('textbox', { name: 'Edit Markdown' });
        await expect(editor).toBeFocused();
        await expect(editor).toHaveText(markdown);
        await expect
          .poll(async () => Math.abs((await geometry(card)).line - saved.line))
          .toBeLessThan(1);
        expect((await geometry(card)).height).toBe(saved.height);
        if (selector === 'a') {
          const longLink = markdown.replace(
            '/reference',
            '/' + 'a'.repeat(240),
          );
          await editor.fill(longLink);
          await expect
            .poll(async () => (await geometry(card)).height)
            .toBeGreaterThan(saved.height + 20);
          await expect
            .poll(async () => (await geometry(card)).line)
            .toBeLessThan(saved.line - 1);
          await editor.fill(markdown);
          await expect
            .poll(async () =>
              Math.abs((await geometry(card)).line - saved.line),
            )
            .toBeLessThan(1);
        }
        await editor.press('Escape');
        await expect(editor).toHaveCount(0);
        await expect.poll(centered).toBeLessThan(1);
        expect(await savedPosition(card)).toEqual(saved);
      }
      expect(await savedPosition(mixed)).toEqual(before);
      if (selector === 'a') {
        const sameLine = await geometry(cards.nth(3));
        expect(sameLine.metadata - sameLine.line).toBeGreaterThan(1);
        const wrapped = await savedPosition(cards.nth(4));
        expect(wrapped.height).toBeGreaterThan(sameLine.height + 20);
        expect(wrapped.line).toBeLessThan(wrapped.height / 2 - 2);
        expect(Math.abs(wrapped.slot - wrapped.line)).toBeLessThan(1);
      }
    },
  );
}

test('a short label keeps its saved height until the wrapping URL changes', async ({
  page,
}) => {
  const source = '[Read](https://example.invalid/' + 'a'.repeat(300) + ')';
  await page.setViewportSize({ width: 801, height: 900 });
  await page.goto('/?fixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  await page.evaluate(async (markdown) => {
    const fixture = (window as any).__test;
    fixture.seed({
      items: [{ id: crypto.randomUUID(), kind: 'tree', markdown }],
      drafts: [],
      undoDeleteIds: [],
    });
    await fixture.controller.start();
  }, source);
  const card = page.locator('.note-card');
  const link = card.getByRole('link', { name: 'Read' });
  await link.focus();
  await expect(link).toBeFocused();
  const saved = await geometry(card, '.note-rendered a');
  expect(Math.abs(saved.line - saved.metadata)).toBeLessThan(1);
  await page.setViewportSize({ width: 800, height: 900 });
  await expect(card.locator('.timestamp-stacked')).toBeVisible();
  await expect
    .poll(async () => (await geometry(card, '.note-rendered a')).height)
    .toBeGreaterThan(saved.height);
  await page.setViewportSize({ width: 801, height: 900 });
  await expect.poll(() => geometry(card, '.note-rendered a')).toEqual(saved);
  await card.locator('.note-body').click({ position: { x: 100, y: 5 } });
  await page.keyboard.press('e');
  const editor = card.getByRole('textbox', { name: 'Edit Markdown' });
  await expect(editor).toBeFocused();
  await expect
    .poll(async () => (await geometry(card)).height)
    .toBe(saved.height);
  await editor.fill(source.replace('Read', 'Changed'));
  await expect
    .poll(async () => (await geometry(card)).height)
    .toBeGreaterThan(saved.height + 20);
  await editor.fill(source);
  await expect
    .poll(async () => (await geometry(card)).height)
    .toBeGreaterThan(saved.height + 20);
  await expect
    .poll(async () => {
      const { slot, line } = await geometry(card);
      return Math.abs(slot - line);
    })
    .toBeLessThan(1);
  await editor.press('Escape');
  await expect.poll(() => geometry(card, '.note-rendered a')).toEqual(saved);
});
