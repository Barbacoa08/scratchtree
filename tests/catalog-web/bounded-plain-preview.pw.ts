import { expect, test } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';
import {
  formattedSource,
  plainSource,
  sparseSource,
} from '../fixtures/bounded-plain-preview';

test('collapsed plain preview keeps first-row geometry, exact Copy Markdown, and full contents on demand', async ({
  page,
}) => {
  test.skip(
    process.env.SCRATCHTREE_CATALOG_SYNC === '1',
    'Uses the local Catalog profile',
  );
  await page.setViewportSize({ width: 800, height: 600 });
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
  await installCatalogProbe(page, './bounded-plain-preview.ts');
  const [plainId, sparseId, formattedId] = await page.evaluate(() =>
    (
      window as unknown as {
        probe: typeof import('../fixtures/bounded-plain-preview');
      }
    ).probe.seed(),
  );
  await page.unrouteAll();
  await page.goto('/');

  const card = (id: string) => page.locator(`[data-entry-id="${id}"]`);
  const plain = card(plainId);
  const preview = plain.locator('.note-rendered');
  const paragraph = preview.locator('p');
  const disclosure = (name: string) =>
    plain.getByRole('button', { name, exact: true });
  const firstRow = () =>
    paragraph.evaluate((node) => {
      const text = node.firstChild!;
      const range = document.createRange();
      range.selectNodeContents(text);
      const viewport = node.closest('.note-body')!.getBoundingClientRect();
      const { top, left, width, height } = range.getBoundingClientRect();
      return {
        top: top - viewport.top,
        left: left - viewport.left,
        width,
        height,
      };
    });

  await expect(disclosure('Expand note')).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await expect(preview).toHaveAttribute('data-bounded-preview', '');
  expect((await paragraph.textContent())!.length).toBeLessThan(4_200);
  expect(
    await paragraph.evaluate((node) => {
      const text = node.firstChild!;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, text.textContent!.length);
      const selection = getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      const selected = selection.toString();
      selection.removeAllRanges();
      return selected;
    }),
  ).toBe('Plain preview first row');
  const collapsedRow = await firstRow();

  await plain
    .getByRole('button', { name: 'Select note', exact: true })
    .press('Enter');
  await plain
    .getByRole('button', { name: 'Copy Markdown', exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(plainSource);

  await disclosure('Expand note').focus();
  await page.keyboard.press('Enter');
  await expect(disclosure('Collapse note')).toBeFocused();
  await expect(disclosure('Collapse note')).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  expect(await paragraph.textContent()).toBe(plainSource);
  const expandedRow = await firstRow();
  for (const axis of ['top', 'left', 'width', 'height'] as const)
    expect(expandedRow[axis]).toBeCloseTo(collapsedRow[axis], 0);
  await disclosure('Collapse note').press('Enter');
  await expect(disclosure('Expand note')).toBeFocused();
  await expect(preview).toHaveAttribute('data-bounded-preview', '');

  const sparse = card(sparseId).locator('.note-rendered p');
  await expect(sparse).toHaveCount(1);
  expect(await sparse.textContent()).toBe(sparseSource);
  const formatted = card(formattedId).locator('.note-rendered p');
  await expect(formatted.locator('strong')).toHaveText('Formatted preview');
  expect(await formatted.textContent()).toBe(
    formattedSource.replaceAll('**', ''),
  );

  await plain.getByRole('button', { name: 'Edit note', exact: true }).click();
  const editor = page.getByRole('textbox', { name: 'Edit Markdown' });
  await expect(editor).toBeFocused();
  await editor.press('ControlOrMeta+End');
  await expect(editor).toContainText('Unique suffix');
  await editor.press('Escape');
  await expect(preview).toHaveAttribute('data-bounded-preview', '');
  await page
    .getByRole('searchbox', { name: 'Search saved notes' })
    .fill('Unique suffix');
  await expect(plain.locator('.match-context')).toContainText('Unique suffix');
  await expect(plain.locator('[data-bounded-preview]')).toHaveCount(0);
  await plain
    .getByRole('button', { name: 'Show original note', exact: true })
    .click();
  expect(await plain.locator('.original-note p').textContent()).toBe(
    plainSource,
  );
});
