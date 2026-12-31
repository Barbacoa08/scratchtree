import { expect, test } from '@playwright/test';
import type { Item, WorkspaceSnapshot } from '../../src/lib/domain/notes';
import type { WorkspaceController } from '../../src/lib/workspace/controller';

declare global {
  interface Window {
    __moveLabelReads?: number;
  }
}

test('warm Move opens read only displayed titles and keyboard movement reaches the last ranked result', async ({
  page,
}) => {
  const count = 1_500;
  await page.goto('/?fixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  const { source, last } = await page.evaluate(async (size) => {
    const { controller, seed } = (
      window as unknown as {
        __test: {
          controller: WorkspaceController;
          seed(
            snapshot: Omit<WorkspaceSnapshot, 'items'> & {
              items: (Partial<Item> & Pick<Item, 'id'>)[];
            },
          ): void;
        };
      }
    ).__test;
    const id = (i: number) =>
      `90000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const source = id(0);
    const parent = id(1);
    seed({
      items: [
        { id: source, markdown: 'Move source' },
        { id: parent, kind: 'tree', markdown: 'Dozens of folders' },
        ...Array.from({ length: size }, (_, i) => ({
          id: id(i + 2),
          parentId: parent,
          markdown: `Portfolio ${i}`,
        })),
      ],
      drafts: [],
      undoDeleteIds: [],
    });
    await controller.start();
    return { source, last: id(size + 1) };
  }, count);

  await page.locator(`[data-entry-id="${source}"]`).click();
  await page.keyboard.press('m');
  const dialog = page.getByRole('dialog', { name: 'Move notes' });
  const search = dialog.getByRole('searchbox');
  const list = dialog.getByRole('listbox');
  await expect(search).toBeFocused();
  await search.press('Escape');
  await expect(dialog).toHaveCount(0);

  await page.evaluate(() => {
    const { controller } = (
      window as unknown as {
        __test: { controller: WorkspaceController };
      }
    ).__test;
    window.__moveLabelReads = 0;
    for (const item of controller.state.snapshot.items) {
      const markdown = item.markdown;
      if (!item.parentId) continue;
      Object.defineProperty(item, 'markdown', {
        enumerable: true,
        get() {
          window.__moveLabelReads = (window.__moveLabelReads ?? 0) + 1;
          return markdown;
        },
      });
    }
  });

  await page.keyboard.press('m');
  await expect(search).toBeFocused();
  await expect(list.getByRole('option', { selected: true })).toHaveText('Root');
  await expect(list.getByRole('option').first()).toHaveAttribute(
    'aria-setsize',
    String(count + 3),
  );
  expect(await page.evaluate(() => window.__moveLabelReads)).toBeLessThan(90);

  await search.fill('portfolio');
  await expect(list.getByRole('option', { selected: true })).toHaveAttribute(
    'aria-setsize',
    String(count),
  );
  await search.press('ArrowDown');
  await list.press('End');
  const selected = list.getByRole('option', { selected: true });
  await expect(selected).toHaveAttribute('data-destination', last);
  await expect(selected).toHaveAccessibleName(
    `Portfolio ${count - 1}, Root / Dozens of folders`,
  );
  await expect(list).toHaveAttribute(
    'aria-activedescendant',
    (await selected.getAttribute('id'))!,
  );
  expect(await list.getByRole('option').count()).toBeLessThanOrEqual(81);
  await list.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByRole('region', { name: 'Move confirmation' }),
  ).toContainText(`Dozens of folders / Portfolio ${count - 1}`);
});
