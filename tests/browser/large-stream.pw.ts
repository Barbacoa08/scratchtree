import { expect, test, type Page } from '@playwright/test';

const stream = (page: Page) =>
  page.getByRole('region', { name: 'Note stream' });
const capture = (page: Page) =>
  page.getByRole('textbox', { name: 'New note Markdown' });
const search = (page: Page) => page.getByRole('searchbox');
const selected = (page: Page) => stream(page).locator('article.primary');
const row = (page: Page, index: number) =>
  stream(page).locator(
    `[data-entry-id="90000000-0000-4000-8000-${String(index).padStart(12, '0')}"]`,
  );
const wideCount = 240;

async function seed(page: Page, count = wideCount) {
  await page.goto('/?fixture');
  await capture(page).waitFor();
  await page.evaluate(async (count) => {
    const { repo, controller, seed } = (window as any).__test;
    seed({
      items: Array.from({ length: count }, (_, i) => ({
        id: `90000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        markdown:
          `Wide synthetic note ${i}` +
          (i % 4 === 3 ? '\n\nSecond paragraph with **bold text**.' : '') +
          (i >= count - 54 ? '\n\nUnique result phrase.' : '') +
          (i === 2 || i === 212 || i === count - 2
            ? '\n\nAnother paragraph.'.repeat(8)
            : ''),
        updatedAt: i + 1,
      })),
      drafts: [],
      undoDeleteIds: [],
    });
    await controller.start();
    if (repo.snapshot.items.length !== count) throw Error('Invalid fixture');
  }, count);
}

async function expectVisibleInStream(card: ReturnType<typeof selected>) {
  await expect(card).toBeVisible();
  await expect
    .poll(() =>
      card.evaluate((element) => {
        const viewport = element
          .closest('.note-stream')!
          .getBoundingClientRect();
        const rect = element.getBoundingClientRect();
        return (
          rect.top >= viewport.top - 1 && rect.bottom <= viewport.bottom + 1
        );
      }),
    )
    .toBe(true);
}

async function expectBoundedStream(page: Page) {
  await expect
    .poll(() => stream(page).getByRole('article').count())
    .toBeLessThan(wideCount / 2);
}

test('large streams follow deep keyboard selection and keep an offscreen edit alive', async ({
  page,
}) => {
  await seed(page);
  await expectBoundedStream(page);
  await stream(page).focus();
  for (let i = 0; i <= 68; i++) await page.keyboard.press('ArrowDown');
  await expect(selected(page)).toContainText('Wide synthetic note 68');
  await expectVisibleInStream(selected(page));
  for (let i = 0; i < 17; i++) await page.keyboard.press('ArrowUp');
  await expect(selected(page)).toContainText('Wide synthetic note 51');
  await expectVisibleInStream(selected(page));
  await expectBoundedStream(page);
  await page.keyboard.press('e');
  const editor = page.getByRole('textbox', { name: 'Edit Markdown' });
  await expect(editor).toBeFocused();
  await page.keyboard.insertText(' More text.');
  // Let CodeMirror reveal the new caret before simulating a separate scroll.
  await page.evaluate(
    () =>
      new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      ),
  );
  await stream(page).evaluate(
    (element) => (element.scrollTop = element.scrollHeight),
  );
  await expectVisibleInStream(row(page, 239));
  await expect(editor).toBeFocused();
  await expect(editor).toContainText('More text.');
  await page.keyboard.press('Escape');
  await expect(stream(page)).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(selected(page)).toContainText('Wide synthetic note 52');
  await expectVisibleInStream(selected(page));
});

test('a submission past the mounted range shows visible pending and acknowledged cards', async ({
  page,
}) => {
  await seed(page);
  await expectBoundedStream(page);
  await page.evaluate(() => (window as any).__test.delay());
  await capture(page).fill('Captured beyond the viewport');
  await capture(page).press('Enter');
  const pending = stream(page).locator('.pending-capture');
  await expect(pending).toContainText('Captured beyond the viewport');
  await expectVisibleInStream(pending);
  await expect(capture(page)).toBeFocused();
  await page.evaluate(() => (window as any).__test.release());
  await expect(pending).toHaveCount(0);
  await expect(selected(page)).toContainText('Captured beyond the viewport');
  await expectVisibleInStream(selected(page));
  await expect(capture(page)).toBeFocused();
  await expectBoundedStream(page);
  await page.keyboard.press('ArrowUp');
  await expect(selected(page)).toContainText('Captured beyond the viewport');
  await page.keyboard.press('ArrowUp');
  await expect(selected(page)).toContainText('Wide synthetic note 239');
});

test('search renders the full ordered result set together and reveals a distant saved sibling', async ({
  page,
}) => {
  await seed(page);
  const stages = await stream(page).evaluateHandle((element) => {
    const counts: { cards: number; rendered: number }[] = [];
    const observer = new MutationObserver(() => {
      if (!element.querySelector('.note-location')) return;
      const cards = element.querySelectorAll('article');
      const rendered = [...cards].filter((card) =>
        card
          .querySelector('.match-context, .note-rendered:not(.context-measure)')
          ?.textContent?.includes('Unique result phrase.'),
      );
      counts.push({ cards: cards.length, rendered: rendered.length });
      if (cards.length === 50) observer.disconnect();
    });
    observer.observe(element, { childList: true, subtree: true });
    return counts;
  });
  await stream(page).evaluate(
    (element) => (element.scrollTop = element.scrollHeight),
  );
  await search(page).fill('unique result phrase');
  await expect(page.locator('.stream-header').getByRole('status')).toHaveText(
    '54 results found · 50 shown',
  );
  const results = stream(page).getByRole('article');
  await expectVisibleInStream(results.first());
  await expect(results).toHaveCount(50);
  expect(await stages.jsonValue()).toEqual([{ cards: 50, rendered: 50 }]);
  await stages.dispose();
  await expect(results.first()).toContainText('Wide synthetic note 239');
  await expect(results.last()).toContainText('Wide synthetic note 190');
  await search(page).press('Tab');
  for (let i = 1; i < 50; i++) await page.keyboard.press('ArrowDown');
  await expect(selected(page)).toContainText('Wide synthetic note 190');
  await expectVisibleInStream(selected(page));
  await page.keyboard.press('Enter');
  await expect(search(page)).toHaveValue('');
  await expect(stream(page)).toBeFocused();
  await expect(selected(page)).toContainText('Wide synthetic note 190');
  await expectVisibleInStream(selected(page));
  await expectBoundedStream(page);
});

test('Tab and Shift+Tab cross the mounted boundary in sibling order', async ({
  page,
}) => {
  await seed(page);
  const gap = stream(page)
    .getByRole('button', { name: /^Show notes/ })
    .last();
  const omitted = Number(await gap.getAttribute('data-gap-start'));
  const previous = row(page, omitted - 1).getByRole('button', {
    name: 'Reorder note',
  });
  await previous.focus();
  await page.keyboard.press('Tab');
  await expect(
    row(page, omitted).getByRole('button', { name: 'Select note' }),
  ).toBeFocused();
  await expectVisibleInStream(row(page, omitted));
  await stream(page).evaluate(
    (element) => (element.scrollTop = element.scrollHeight),
  );
  await expectVisibleInStream(row(page, wideCount - 1));
  const earlier = stream(page).getByRole('button', {
    name: /^Show notes 1 through/,
  });
  const lastOmitted = Number(await earlier.getAttribute('data-gap-end'));
  await row(page, lastOmitted + 1)
    .getByRole('button', { name: 'Select note' })
    .evaluate((button) => button.focus({ preventScroll: true }));
  await page.keyboard.press('Shift+Tab');
  await expect(
    row(page, lastOmitted).getByRole('button', { name: 'Reorder note' }),
  ).toBeFocused();
});

test('range selection and expansion use the complete sibling order', async ({
  page,
}) => {
  await seed(page);
  await row(page, 2)
    .locator('.note-body')
    .click({ position: { x: 8, y: 6 } });
  await stream(page).evaluate(
    (element) => (element.scrollTop = element.scrollHeight),
  );
  await expectVisibleInStream(row(page, wideCount - 2));
  await row(page, wideCount - 2)
    .locator('.note-body')
    .click({ modifiers: ['Shift'], position: { x: 8, y: 6 } });
  await expect(row(page, wideCount - 2)).toHaveClass(/selected primary/);
  await page.keyboard.press('v');
  await expect(
    row(page, wideCount - 2).getByRole('button', { name: 'Collapse note' }),
  ).toBeVisible();
  await stream(page).evaluate((element) => (element.scrollTop = 0));
  await expect(
    row(page, 2).getByRole('button', { name: 'Collapse note' }),
  ).toBeVisible();
  await expect(row(page, 1)).not.toHaveClass(/selected/);
  await expect(row(page, 3)).toHaveClass(/selected/);
  await expectBoundedStream(page);
});

test('an owned drag can reorder siblings after the target scrolls into view', async ({
  page,
}) => {
  await seed(page);
  const transfer = await page.evaluateHandle(() => new DataTransfer());
  const source = row(page, 0).getByRole('button', { name: 'Reorder note' });
  await source.dispatchEvent('dragstart', { dataTransfer: transfer });
  await stream(page).evaluate(
    (element) => (element.scrollTop = element.scrollHeight),
  );
  const target = row(page, wideCount - 1);
  await expectVisibleInStream(target);
  await expect(source).toBeAttached();
  const rect = (await target.boundingBox())!;
  const event = {
    dataTransfer: transfer,
    clientX: rect.x + 30,
    clientY: rect.y + rect.height - 2,
  };
  await target.dispatchEvent('dragover', event);
  await expect(target).toHaveClass(/drop-after/);
  await target.dispatchEvent('drop', event);
  await transfer.dispose();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { repo } = (window as any).__test;
        return repo.snapshot.items.find((item: { id: string }) =>
          item.id.endsWith('000000000000'),
        ).position;
      }),
    )
    .toBe(wideCount - 1);
  await expectBoundedStream(page);
});

test('scrolling while a capture is pending retains the newer viewport on acknowledgment', async ({
  page,
}) => {
  await seed(page);
  await page.evaluate(() => (window as any).__test.delay());
  await capture(page).fill('Captured before returning to the start');
  await capture(page).press('Enter');
  await expectVisibleInStream(stream(page).locator('.pending-capture'));
  await stream(page).evaluate((element) => (element.scrollTop = 0));
  await expectVisibleInStream(row(page, 0));
  await page.evaluate(() => (window as any).__test.release());
  await expect(selected(page)).toContainText(
    'Captured before returning to the start',
  );
  await expectVisibleInStream(row(page, 0));
  await expect(capture(page)).toBeFocused();
});

test('a 25,000-sibling stream reaches its exact last note with bounded mounted cards', async ({
  page,
}) => {
  const count = 25_000;
  await seed(page, count);
  await expectVisibleInStream(row(page, 0));
  await expectBoundedStream(page);
  await stream(page).evaluate(
    (element) => (element.scrollTop = element.scrollHeight),
  );
  await expectVisibleInStream(row(page, count - 1));
  await expectBoundedStream(page);
});

test('reverse Tab from the composer reaches the last sibling and its controls', async ({
  page,
  browserName,
}) => {
  await seed(page);
  const last = row(page, wideCount - 1);
  await expect(last).toHaveCount(0);
  await capture(page).focus();
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Alt+Shift+m' : 'Ctrl+m',
  );
  // Option-Tab includes all controls under WebKit's default focus policy.
  const reverse =
    browserName === 'webkit' && process.platform === 'darwin'
      ? 'Alt+Shift+Tab'
      : 'Shift+Tab';
  await page.keyboard.press(reverse);
  await expect(
    last.getByRole('button', { name: 'Reorder note' }),
  ).toBeFocused();
  await expectVisibleInStream(last);
  await page.keyboard.press(reverse);
  await expect(last.getByRole('button', { name: 'Select note' })).toBeFocused();
});

test('a long note mounted while Move is open retains its earlier expansion', async ({
  page,
}) => {
  await seed(page);
  const long = row(page, 212);
  await row(page, 0)
    .locator('.note-body')
    .click({ position: { x: 8, y: 6 } });
  await stream(page).evaluate(
    (element) => (element.scrollTop = element.scrollHeight),
  );
  const last = row(page, wideCount - 1);
  await expectVisibleInStream(last);
  await expect(long).toHaveCount(0);
  await last
    .locator('.note-body')
    .click({ modifiers: ['Shift'], position: { x: 8, y: 6 } });
  await page.keyboard.press('v');
  await page.keyboard.press('m');
  const move = page.getByRole('dialog', { name: 'Move notes' });
  await expect(move).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 2200 });
  await expect(long.locator('.note-expand')).toBeDisabled();
  await move.getByRole('searchbox').press('Escape');
  await expect(move).toHaveCount(0);
  await expect(
    long.getByRole('button', { name: 'Collapse note' }),
  ).toBeVisible();
});

for (const lateHeight of [false, true])
  test(
    lateHeight
      ? 'an independent append keeps the old tail when a late height change precedes measurement'
      : 'an independent append leaves the previous tail in view',
    async ({ page }) => {
      await seed(page);
      const last = row(page, wideCount - 1);
      await stream(page).evaluate(
        (element) => (element.scrollTop = element.scrollHeight),
      );
      await expectVisibleInStream(last);
      await last.evaluate(
        async (last, { count, lateHeight }) => {
          if (lateHeight) {
            // Reproduce a resize recorded by the browser before the observer
            // delivers new heights. Stay pinned to the end until the append.
            const stream = last.closest<HTMLElement>('.note-stream')!;
            const tall = Array.from(
              stream.querySelectorAll<HTMLElement>('.note-card'),
            ).find(
              (el) =>
                el.getBoundingClientRect().bottom <
                stream.getBoundingClientRect().top,
            );
            if (!tall) throw Error('Missing overscan row');
            tall.style.minHeight = stream.clientHeight + 50 + 'px';
            stream.scrollTop = stream.scrollHeight;
            if (
              last.getBoundingClientRect().top <
              stream.getBoundingClientRect().top
            )
              throw Error('old last row missing before refresh');
          }
          const { repo, controller } = (window as any).__test;
          repo.snapshot.items = [
            ...repo.snapshot.items,
            ...Array.from({ length: 50 }, (_, index) => ({
              ...repo.snapshot.items[0],
              id: `90000000-0000-4000-8000-${String(count + index).padStart(12, '0')}`,
              markdown: `Synchronized synthetic note ${count + index}`,
              position: count + index,
            })),
          ];
          if (!(await controller.refreshFromRepository()))
            throw Error('Fixture refresh failed');
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
        },
        { count: wideCount, lateHeight },
      );
      await expectVisibleInStream(last);
      await expect(row(page, wideCount + 49)).toHaveCount(0);
      await expectBoundedStream(page);
    },
  );

test('native text selection excludes the stream spacer labels', async ({
  page,
}) => {
  await seed(page);
  await stream(page).focus();
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+a' : 'Control+a',
  );
  const text = await page.evaluate(() => window.getSelection()?.toString());
  expect(text).toContain('Wide synthetic note 0');
  expect(text).not.toContain('Show notes');
  await expectBoundedStream(page);
});

test('a native range with known note endpoints includes the intervening note text', async ({
  page,
}) => {
  await seed(page);
  const first = row(page, 0);
  const last = row(page, wideCount - 1);
  await first.locator('.note-body').click({ position: { x: 8, y: 6 } });
  await stream(page).evaluate(
    (element) => (element.scrollTop = element.scrollHeight),
  );
  await expectVisibleInStream(last);
  const start = await first
    .locator('.note-rendered p')
    .first()
    .evaluateHandle((node) => node.firstChild!);
  const end = await last
    .locator('.note-rendered p')
    .first()
    .evaluateHandle((node) => node.firstChild!);
  await page.evaluate(
    ([anchor, focus]) => {
      window
        .getSelection()
        ?.setBaseAndExtent(anchor, 0, focus, focus.textContent!.length);
    },
    [start, end],
  );
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString()))
    .toContain('Wide synthetic note 120');
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await expectBoundedStream(page);
  await start.dispose();
  await end.dispose();
});
