import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import type { WorkspaceController } from '../../src/lib/workspace/controller';
import type { MemoryRepository } from '../fixtures/memory';
type Scenario = Window & {
  __test: { controller: WorkspaceController; repo: MemoryRepository };
  finish: () => void;
};
for (const width of [860, 1300])
  test(
    'held input remains exportable while retrying at width ' + width,
    async ({ page }) => {
      await page.setViewportSize({ width, height: 850 });
      await page.goto('/?fixture');
      const editor = page.getByRole('textbox', { name: 'New note Markdown' });
      await expect(editor).toBeVisible();
      const source = 'Unacknowledged 雪 🪴**bold**  ';
      await page.evaluate(async (text) => {
        const fixture = window as unknown as Scenario;
        const { controller, repo } = fixture.__test;
        let first = true;
        await controller.adoptCatalog(
          async () => {
            controller.editSource(text);
            return repo.snapshot;
          },
          {
            archive: async () => {
              if (first) {
                first = false;
                throw Error('Busy');
              }
              await new Promise<void>((resolve) => (fixture.finish = resolve));
              return repo.snapshot;
            },
          },
        );
        controller.feedback('Markdown copied');
      }, source);
      const save = page.getByRole('button', {
        name: 'Save unsaved text as Markdown…',
      });
      const retry = page.getByRole('button', { name: 'Retry saving changes' });
      await expect(save).toBeVisible();
      await expect(
        page.getByText(/Could not protect unsaved text/),
      ).toBeVisible();
      await expect(editor).toHaveAttribute('aria-readonly', 'true');
      await retry.click();
      await expect(retry).toBeDisabled();
      const response = page.waitForEvent('download');
      await save.focus();
      await save.press('Enter');
      const file = await response;
      expect(file.suggestedFilename()).toBe('scratchtree-recovery.md');
      expect(await readFile(await file.path(), 'utf8')).toBe(source);
      await expect(page.getByText(/Markdown export started/)).toBeVisible();
      await page.evaluate(() => (window as unknown as Scenario).finish());
      await expect(save).toHaveCount(0);
      await expect(
        page.getByRole('region', { name: 'Note stream' }),
      ).toBeFocused();
      await expect(editor).toHaveAttribute('aria-readonly', 'false');
    },
  );
