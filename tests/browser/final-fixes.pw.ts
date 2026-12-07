import { test, expect, type Page, type Locator } from '@playwright/test';
const capture = (page: Page) =>
  page.getByRole('textbox', { name: 'New note Markdown' });
const inline = (page: Page) =>
  page.getByRole('textbox', { name: 'Edit Markdown' });
const cards = (page: Page) => page.getByRole('article', { name: 'Saved note' });
async function write(page: Page, text: string) {
  await capture(page).focus();
  await capture(page).press('ControlOrMeta+a');
  await page.keyboard.insertText(text);
  await capture(page).press('Enter');
  await expect(capture(page)).toHaveText('');
}
test('accepted maximum-safe timestamps remain accessible through restore and normal opening', async ({
  page,
}) => {
  await page.goto('/?fixture');
  await expect(capture(page)).toBeVisible();
  await page.evaluate(() => {
    (window as any).__test.repo.restoreText = JSON.stringify({
      format: 'scratchtree',
      version: 8,
      exportedAt: '2026-11-10T00:00:00.000Z',
      library: {
        items: [
          {
            id: '00000000-0000-4000-8000-000000000001',
            markdown: '**boundary source**  ',
            parentId: null,
            kind: 'note',
            done: false,
            color: null,
            position: 0,
            restoreParentId: null,
            restoreIndex: null,
            createdAt: Number.MAX_SAFE_INTEGER,
            updatedAt: Number.MAX_SAFE_INTEGER,
            deletedAt: null,
          },
        ],
        purgedIds: [],
      },
      device: { drafts: [], undoDeleteIds: [], recovery: [] },
    });
  });
  await page
    .getByRole('button', { name: 'Restore backup', exact: true })
    .click();
  await expect(
    page.getByRole('region', { name: 'Replace library?' }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Replace library', exact: true })
    .click();
  await expect(cards(page)).toHaveCount(1);
  await expect(cards(page)).toContainText('Date unavailable');
  expect(
    await cards(page).locator('time').first().getAttribute('datetime'),
  ).toBeNull();
  await cards(page).locator('.note-body').click();
  await expect(
    page.getByRole('complementary', { name: 'Note details' }),
  ).toContainText('Created Date unavailable');
  await page.evaluate(async () => {
    await (window as any).__test.controller.start();
  });
  await expect(cards(page)).toHaveCount(1);
  await expect(cards(page).locator('strong')).toHaveText('boundary source');
  expect(
    await page.evaluate(
      () =>
        (window as any).__test.repo.snapshot.items.filter(
          (x: any) => x.kind === 'note',
        )[0],
    ),
  ).toMatchObject({
    createdAt: Number.MAX_SAFE_INTEGER,
    updatedAt: Number.MAX_SAFE_INTEGER,
    markdown: '**boundary source**  ',
  });
  await cards(page)
    .getByRole('button', { name: 'Edit note', exact: true })
    .click();
  expect(
    await page.evaluate(() => (window as any).__test.controller.state.source),
  ).toBe('**boundary source**  ');
});
for (const constrained of [false, true])
  test(`selected actions preserve single-line and longer geometry; 150%=${constrained}`, async ({
    page,
    context,
    browserName,
  }) => {
    if (browserName === 'chromium') {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    } else {
      // This controls/geometry test uses a synthetic clipboard in other engines.
      // Actual native clipboard behavior is a separate acceptance check.
      await page.addInitScript(() => {
        let text = '';
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async (value: string) => {
              text = value;
            },
            readText: async () => text,
          },
        });
      });
    }
    await page.setViewportSize(
      constrained ? { width: 800, height: 600 } : { width: 1145, height: 900 },
    );
    await page.goto('/?fixture');
    if (constrained)
      await page.addStyleTag({ content: ':root {font-size:24px !important;}' });
    await write(
      page,
      'A longer **synthetic** note with enough ordinary text to wrap naturally in a constrained stream.\n\nAnother paragraph stays visible.',
    );
    await write(page, 'Single-line note');
    await write(page, 'Following note');
    const geometry = () =>
      cards(page).evaluateAll((nodes) =>
        nodes.map((node) => ({
          height: node.getBoundingClientRect().height,
          bodyWidth: node.querySelector('.note-body')!.getBoundingClientRect()
            .width,
          top: (node as HTMLElement).offsetTop,
        })),
      );
    const baseline = await geometry();
    expect(baseline[1].height).toBe(constrained ? 99 : 38);
    const suffix = constrained ? 'small-150' : 'wide';
    await page.screenshot({
      path: `test-results/captures/final-fixes/visual-residual-${suffix}-normal.png`,
    });
    for (const index of [0, 1]) {
      await cards(page).nth(index).locator('.note-body').click();
      expect(await geometry()).toEqual(baseline);
      const card = cards(page).nth(index);
      await card
        .getByRole('button', { name: 'Select note', exact: true })
        .focus();
      for (const name of [
        'Reorder note',
        'Edit note',
        'Mark done',
        'Copy Markdown',
        'Delete note',
      ]) {
        await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
        const action = card.getByRole('button', { name, exact: true });
        await expect(action).toBeFocused();
        expect(
          await action.evaluate((node) => getComputedStyle(node).outlineStyle),
        ).not.toBe('none');
        const visible = await action.evaluate((el) => {
          const target = el.getBoundingClientRect();
          const viewport = el.closest('.note-stream')!.getBoundingClientRect();
          return (
            target.top >= viewport.top &&
            target.bottom <= viewport.bottom &&
            target.left >= viewport.left &&
            target.right <= viewport.right
          );
        });
        expect(visible).toBe(true);
      }
      const bounds = await card.evaluate((node) => {
        const actions = [...node.querySelectorAll('.card-actions button')].map(
          (el) => el.getBoundingClientRect(),
        );
        const card = node.getBoundingClientRect(),
          body = node.querySelector('.markdown-view')!.getBoundingClientRect();
        return {
          rows: new Set(actions.map((rect) => rect.top)).size,
          columns: new Set(actions.map((rect) => rect.left)).size,
          contained:
            actions.length === 4 &&
            actions.every(
              (r) =>
                r.left >= card.left &&
                r.right <= card.right &&
                r.top >= card.top &&
                r.bottom <= card.bottom,
            ),
          separate: actions.every(
            (r, i) =>
              r.left >= body.right &&
              actions.every(
                (other, j) =>
                  i === j ||
                  r.right <= other.left ||
                  other.right <= r.left ||
                  r.bottom <= other.top ||
                  other.bottom <= r.top,
              ),
          ),
        };
      });
      expect(bounds).toEqual({
        rows: constrained ? 2 : 1,
        columns: constrained ? 2 : 4,
        contained: true,
        separate: true,
      });
    }
    await page.screenshot({
      path: `test-results/captures/final-fixes/visual-residual-${suffix}-selected.png`,
    });
    const selected = cards(page).nth(1);
    await selected
      .getByRole('button', { name: 'Copy Markdown', exact: true })
      .click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      'Single-line note',
    );
    await selected
      .getByRole('button', { name: 'Edit note', exact: true })
      .press('Enter');
    await expect(inline(page)).toBeFocused();
    await expect(selected.locator('time')).toBeVisible();
    expect(await geometry()).toEqual(baseline);
    await expect(
      selected.getByRole('button', { name: 'Save edit' }),
    ).toHaveCount(0);
    await page.screenshot({
      path: `test-results/captures/final-fixes/inline-action-${suffix}.png`,
    });
    await inline(page).press('Enter');
    await selected
      .getByRole('button', { name: 'Edit note', exact: true })
      .click();
    await inline(page).press('Escape');
    await selected
      .getByRole('button', { name: 'Delete note', exact: true })
      .click();
    await expect(cards(page)).toHaveCount(2);
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(cards(page)).toHaveCount(3);
  });

async function visibleTimestampText(timestamp: Locator) {
  return timestamp.evaluate((node) => {
    const rail = node.parentElement!.getBoundingClientRect();
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const lines = new Set<number>();
    let fits = true,
      text = '';
    while (walker.nextNode()) {
      if (
        getComputedStyle(walker.currentNode.parentElement!).visibility ===
        'hidden'
      )
        continue;
      const range = document.createRange();
      range.selectNodeContents(walker.currentNode);
      for (const rect of range.getClientRects()) {
        if (!rect.width) continue;
        lines.add(Math.round(rect.top));
        fits &&= rect.left >= rail.left - 0.5 && rect.right <= rail.right + 0.5;
        text += walker.currentNode.textContent;
      }
    }
    return { lines: lines.size, fits, text: text.replace(/\s/g, '') };
  });
}

test('the app window controls the timestamp and action column at 800 px', async ({
  page,
}) => {
  await page.goto('/?fixture');
  await write(page, 'Boundary note');
  const card = cards(page).first();
  const meta = card.locator('.note-meta');
  for (const width of [801, 800, 801]) {
    await page.setViewportSize({ width, height: 700 });
    const compact = width === 800;
    await expect(meta).toHaveCSS('width', compact ? '64px' : '112px');
    await card.locator('.note-body').dblclick();
    await expect(inline(page)).toBeFocused();
    const timestamp = card.locator('time');
    expect(await visibleTimestampText(timestamp)).toMatchObject({
      lines: compact ? 2 : 1,
      fits: true,
    });
    await inline(page).press('Escape');
  }
});

test.describe('long localized note timestamps', () => {
  const locale = 'en-US-u-ca-indian';
  test.use({ locale, timezoneId: 'UTC' });
  test('keeps the full date and time within both column sizes', async ({
    page,
  }) => {
    // Some engines strip calendar extensions from the emulated default locale.
    // Exercise the real formatter with the same alternate calendar in each engine.
    await page.addInitScript((locale) => {
      Intl.DateTimeFormat = new Proxy(Intl.DateTimeFormat, {
        construct(target, [locales, options]) {
          return new target(locales ?? locale, options);
        },
      });
    }, locale);
    await page.clock.setFixedTime(new Date('2024-12-02T23:48:00Z'));
    await page.goto('/?fixture');
    await write(page, 'Localized date');
    const card = cards(page).first();
    await card.locator('.note-body').dblclick();
    for (const width of [801, 800, 801]) {
      await page.setViewportSize({ width, height: 700 });
      const timestamp = card.locator('time');
      const expected = await page.evaluate((locale) => {
        const instant = new Date('2024-12-02T23:48:00Z');
        return (
          instant.toLocaleDateString(locale, {
            month: 'numeric',
            day: 'numeric',
          }) +
          instant.toLocaleTimeString(locale, {
            hour: 'numeric',
            minute: '2-digit',
            hourCycle: 'h23',
          })
        ).replace(/\s/g, '');
      }, locale);
      await expect
        .poll(() => visibleTimestampText(timestamp))
        .toEqual({
          lines: width === 800 ? 2 : 1,
          fits: true,
          text: expected,
        });
      await expect(timestamp).toHaveAttribute(
        'datetime',
        '2024-12-02T23:48:00.000Z',
      );
    }
  });
});
