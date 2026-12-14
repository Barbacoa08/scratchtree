import { expect, test, type Locator, type Page } from '@playwright/test';

async function seed(
  page: Page,
  items: {
    markdown: string;
    kind?: 'note' | 'tree';
    color?: 'teal';
  }[],
) {
  await page.goto('/?fixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  await page.evaluate(async (items) => {
    const t = (window as any).__test;
    t.seed({
      items: items.map((item) => ({ ...item, id: crypto.randomUUID() })),
      drafts: [],
      undoDeleteIds: [],
    });
    await t.controller.start();
  }, items);
  const cards = page.locator('.note-card');
  await expect(cards).toHaveCount(items.length);
  return cards;
}

async function expectLineBelow(card: Locator, iconSelector: string) {
  await expect
    .poll(() =>
      card.evaluate((node, selector) => {
        const line = node.querySelector('.note-color');
        if (!line) return null;
        const icon = node.querySelector(selector)!;
        const a = line.getBoundingClientRect();
        const b = icon.getBoundingClientRect();
        return {
          // The tiny dot paths add a fractional pixel to the artwork bounds.
          offset:
            Math.round((b.left + b.width / 2 - a.left - a.width / 2) * 10) / 10,
          gap: a.top > b.bottom,
          vertical: a.height > a.width,
        };
      }, iconSelector),
    )
    .toEqual({
      offset: iconSelector === '.grip-drawing' ? 1 : 0,
      gap: true,
      vertical: true,
    });
}

for (const colorScheme of ['dark', 'light'] as const) {
  test(`a colored note distinguishes selection, focus, and editing in ${colorScheme} appearance`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme });
    const card = (
      await seed(page, [{ markdown: 'First row\nSecond row', color: 'teal' }])
    ).first();
    const marker = await card
      .locator('.note-color')
      .evaluate((node) => getComputedStyle(node).backgroundColor);
    const capture = page.getByRole('textbox', { name: 'New note Markdown' });
    const stream = page.getByRole('region', { name: 'Note stream' });
    const editor = page.getByRole('textbox', { name: 'Edit Markdown' });

    await expect(card).toHaveCSS('outline-style', 'none');
    await expect(card).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');

    await card.locator('.note-body').click();
    await expect(stream).toBeFocused();
    await expect(card).toHaveCSS('outline-width', '2px');
    await expect(card).toHaveCSS('outline-color', marker);

    await capture.focus();
    await expect(capture).toBeFocused();
    await expect(card).toHaveCSS('outline-width', '1px');
    await expect(card).toHaveCSS('outline-color', marker);
    await expect(card).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');

    await capture.press('Escape');
    await expect(stream).toBeFocused();
    await expect(card).toHaveCSS('outline-width', '2px');
    await stream.press('e');
    await expect(editor).toBeFocused();
    await expect(card).toHaveCSS('outline-style', 'none');
    await expect(card).toHaveCSS(
      'border-top-color',
      colorScheme === 'dark' ? 'rgb(146, 202, 255)' : 'rgb(0, 91, 181)',
    );
  });
}

test('the assigned color stays visible on a hovered note and in its inline editor', async ({
  page,
}) => {
  const cards = await seed(page, [
    { markdown: 'Two displayed rows\nThe second row', color: 'teal' },
    { markdown: 'No assigned color' },
  ]);
  const card = cards.first();
  const body = card.locator('.note-body');
  const grip = card.getByRole('button', { name: 'Reorder note' });
  const line = card.locator('.note-color');
  const idle = (await line.boundingBox())!;
  expect(idle.height).toBeGreaterThan(idle.width * 4);
  const before = await body.boundingBox();

  await body.hover();
  await expect(grip).toHaveCSS('color', 'rgb(98, 189, 196)');
  await expectLineBelow(card, '.grip-drawing');
  expect(await body.boundingBox()).toEqual(before);

  await body.dblclick();
  await expect(
    page.getByRole('textbox', { name: 'Edit Markdown' }),
  ).toBeFocused();
  await page.getByRole('button', { name: 'Root', exact: true }).hover();
  await expect(grip).toHaveCSS('opacity', '1');
  await expect(grip).toHaveCSS('color', 'rgb(98, 189, 196)');
  await expectLineBelow(card, '.grip-drawing');
  await expect(cards.last().locator('.note-color')).toHaveCount(0);
});

test('shifting the colored dots preserves the existing grip hit area', async ({
  page,
}) => {
  const card = (
    await seed(page, [
      { markdown: 'First displayed row\nSecond displayed row', color: 'teal' },
    ])
  ).first();
  await card.locator('.note-body').hover();
  const grip = card.getByRole('button', { name: 'Reorder note' });
  expect(
    await grip.evaluate((button) => {
      const bounds = button.getBoundingClientRect();
      const svg = button.querySelector('svg')!.getBoundingClientRect();
      const hit = document.elementFromPoint(
        bounds.left - 3.75,
        bounds.top + bounds.height / 2,
      );
      return {
        inset: svg.left - bounds.left,
        gripsAtEdge: hit?.closest('.drag-handle') === button,
      };
    }),
  ).toEqual({ inset: -4, gripsAtEdge: true });
});

test('a tree swaps its icon and grip over the same color line', async ({
  page,
}) => {
  const cards = await seed(page, [
    { kind: 'tree', markdown: 'One row', color: 'teal' },
    {
      kind: 'tree',
      markdown: '## Second tree\nTwo displayed rows',
      color: 'teal',
    },
  ]);
  const tree = cards.last();
  const line = tree.locator('.note-color');
  await expect(cards.first().locator('.note-color')).toBeHidden();
  await expectLineBelow(tree, '.tree-icon');
  const idle = await line.boundingBox();

  await tree.locator('.note-body').hover();
  await expect(tree.locator('.tree-icon')).toBeHidden();
  await expectLineBelow(tree, '.grip-drawing');
  expect(await line.boundingBox()).toEqual(idle);

  await cards.first().locator('.note-body').hover();
  await expect(
    cards.first().getByRole('button', { name: 'Reorder note' }),
  ).toHaveCSS('color', 'rgb(98, 189, 196)');
  await expect(cards.first().locator('.note-color')).toBeHidden();
});

test('a tree line follows wrapping', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  const tree = (
    await seed(page, [
      {
        kind: 'tree',
        markdown:
          'A one-line summary becomes two rows when the note stream is narrow enough.',
        color: 'teal',
      },
    ])
  ).first();
  await expect(tree.locator('.note-color')).toBeHidden();
  await page.setViewportSize({ width: 640, height: 700 });
  await expectLineBelow(tree, '.tree-icon');
});

for (const kind of ['note', 'tree'] as const) {
  test(`a colored ${kind} line runs beside both disclosure controls to the card inset`, async ({
    page,
  }) => {
    const markdown = 'First\nSecond\nThird\nFourth\nFifth\nSixth';
    const cards = await seed(page, [
      { kind, markdown, color: 'teal' },
      { kind, markdown },
    ]);
    const card = cards.first();
    await expect(cards.last().locator('.note-color')).toHaveCount(0);

    const actions = ['Expand note', 'Collapse note', 'Expand note'];
    for (const [index, action] of actions.entries()) {
      await page.mouse.move(0, 0);
      const disclosure = card.getByRole('button', {
        name: action,
        exact: true,
      });
      await expect(disclosure).toBeVisible();
      await expect(card.locator('.note-color')).toBeVisible();
      await expect
        .poll(() =>
          card.evaluate((node) => {
            const line = node
              .querySelector('.note-color')!
              .getBoundingClientRect();
            const button = node
              .querySelector('.note-expand')!
              .getBoundingClientRect();
            const cardBottom = node.getBoundingClientRect().bottom;
            const inset = cardBottom - line.bottom;
            return (
              line.right < button.left &&
              line.bottom >= button.bottom &&
              inset >= 6 &&
              inset <= 9
            );
          }),
        )
        .toBe(true);
      if (kind === 'tree') await expectLineBelow(card, '.tree-icon');
      if (index < actions.length - 1) await disclosure.click();
    }
  });
}

test('an inline editor only adds the tail when a second row can be seen', async ({
  page,
}) => {
  const card = (
    await seed(page, [{ markdown: 'One row', color: 'teal' }])
  ).first();
  await card.locator('.note-body').dblclick();
  const editor = page.getByRole('textbox', { name: 'Edit Markdown' });
  await expect(editor).toBeFocused();
  await expect(card.locator('.note-color')).toBeHidden();
  await editor.press('End');
  await editor.press('Shift+Enter');
  await expectLineBelow(card, '.grip-drawing');
  await editor.press('Backspace');
  await expect(card.locator('.note-color')).toBeHidden();
  await expect(editor).toBeFocused();
});

test('a wrapped whitespace-only edit still displays two rows', async ({
  page,
}) => {
  await page.setViewportSize({ width: 640, height: 700 });
  const card = (
    await seed(page, [{ markdown: 'One row', color: 'teal' }])
  ).first();
  await card.locator('.note-body').dblclick();
  const editor = page.getByRole('textbox', { name: 'Edit Markdown' });
  await editor.press('ControlOrMeta+a');
  await page.keyboard.insertText(' '.repeat(175));
  await expectLineBelow(card, '.grip-drawing');
});

test('a one-row editor hides wrapped source above the viewport', async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 850 });
  const card = (
    await seed(page, [
      {
        markdown: `[Short link](#${'very-long-path-'.repeat(17)})`,
        color: 'teal',
      },
    ])
  ).first();
  await card.click({ position: { x: 3, y: 3 } });
  await page.keyboard.press('e');
  await expect(
    page.getByRole('textbox', { name: 'Edit Markdown' }),
  ).toBeFocused();
  await card.locator('.cm-scroller').evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await expect
    .poll(() => card.locator('.cm-scroller').evaluate((node) => node.scrollTop))
    .toBeGreaterThan(0);
  await expect(card.locator('.note-expand')).toHaveCount(0);
  await page.setViewportSize({ width: 761, height: 850 });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
  await expect(card.locator('.note-color')).toHaveCSS('display', 'none');
});

test('the tree icon, line, and handle use the same light-theme accent', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'light' });
  const tree = (
    await seed(page, [
      { kind: 'tree', markdown: 'A tree\nTwo displayed rows', color: 'teal' },
    ])
  ).first();
  const ink = await tree
    .locator('.note-color')
    .evaluate((node) => getComputedStyle(node).backgroundColor);
  await expect(tree.locator('.tree-icon')).toHaveCSS('color', ink);
  await tree.locator('.note-body').hover();
  await expect(tree.getByRole('button', { name: 'Reorder note' })).toHaveCSS(
    'color',
    ink,
  );
});

test('the idle color bar on a one-row note has equal space above and below', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1270, height: 840 });
  const card = (
    await seed(page, [{ markdown: 'One row', color: 'teal' }])
  ).first();
  const marker = card.locator('.note-color');
  await expect(marker).toBeVisible();
  await expect
    .poll(() =>
      card.evaluate((node) => {
        const card = node.getBoundingClientRect();
        const line = node.querySelector('.note-color')!.getBoundingClientRect();
        return Math.abs(line.top - card.top - (card.bottom - line.bottom));
      }),
    )
    .toBeLessThan(0.1);
  await card.locator('.note-body').hover();
  await expect(marker).toBeHidden();
});
