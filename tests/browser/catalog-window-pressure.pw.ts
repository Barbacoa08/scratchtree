import { test, expect } from '@playwright/test';
import { catalogShell } from '../fixtures/catalog-shell';
import { uuid } from '../performance/catalog/workload';

const visit = catalogShell();
const texts = ['first 雪', '**second**', 'third 📓'];
const draft = 'new, independent draft';

for (const fail of [true, false]) {
  test(
    'controller burst, fresh draft, and immediate page closure ' +
      (fail ? 'after quota failure and Retry' : 'after acknowledgment'),
    async ({ page, context }) => {
      const url = '/workspace.html?pressure-' + crypto.randomUUID();
      await visit(page, url);
      await page.evaluate(() => window.full.fixture());
      await page.evaluate(() => window.full.open());
      await page
        .getByRole('button', { name: 'Open tree Folder 0', exact: true })
        .click();
      await expect(
        page.getByRole('textbox', { name: 'New note Markdown' }),
      ).toHaveText('First draft');
      const ids = await page.evaluate(
        async ({ texts, draft, fail }) => {
          const probe = await window.full.pressure();
          if (fail) probe.simulateFullDisk();
          return probe.submitNow(texts, draft);
        },
        { texts, draft, fail },
      );
      expect(new Set(ids).size).toBe(3);
      if (fail) {
        await page.waitForFunction(() => !!window.full.state().captureFailure);
        const before = await page.evaluate(
          async (ids) => (await window.full.pressure()).inspectPressure(ids),
          ids,
        );
        expect(before).toMatchObject({
          items: 602,
          pending: 0,
          order: 300,
          receipts: 0,
          holds: 3,
        });
        expect(before.entries.map((e) => e.held)).toEqual(texts);
        for (const entry of before.entries) {
          expect(entry.copies).toBe(0);
          expect(entry.logged).toBe(false);
          expect(entry.parentId).toBeUndefined();
          expect(entry.markdown).toBeUndefined();
        }
        // Let the ordinary debounced checkpoint durably protect the newer
        // composer text before retrying any of the older submissions.
        await expect
          .poll(async () =>
            page.evaluate(
              async () =>
                (await (await window.full.pressure()).inspectPressure([]))
                  .draft,
            ),
          )
          .toBe(draft);
        await page
          .getByRole('button', { name: 'Retry save', exact: true })
          .click();
      }
      await page.waitForFunction(
        () => !window.full.state().pendingCaptures.length,
      );
      expect(await page.evaluate(() => window.full.flush())).toBe(true);
      await page.close();
      const fresh = await context.newPage();
      await visit(fresh, url);
      const reopened = await fresh.evaluate(
        async (ids) => (await window.full.pressure()).inspectPressure(ids),
        ids,
      );
      expect(reopened).toMatchObject({
        items: 605,
        pending: 3,
        order: 303,
        receipts: 3,
        holds: 0,
        draft,
      });
      expect(reopened.entries).toMatchObject(
        ids.map((id, i) => ({
          id,
          markdown: texts[i],
          parentId: uuid(0),
          copies: 1,
          logged: true,
        })),
      );
      await fresh.evaluate(() => window.full.open());
      await fresh
        .getByRole('button', { name: 'Open tree Folder 0', exact: true })
        .click();
      await expect(
        fresh.getByRole('textbox', { name: 'New note Markdown' }),
      ).toHaveText(draft);
    },
  );
}

for (const resubmit of [true, false]) {
  test(
    'returning a failed capture preserves only its corrected ' +
      (resubmit ? 'submission' : 'draft'),
    async ({ page, context }) => {
      const url = '/workspace.html?return-' + crypto.randomUUID();
      await visit(page, url);
      await page.evaluate(() => window.full.fixture());
      await page.evaluate(() => window.full.open());
      await page
        .getByRole('button', { name: 'Open tree Folder 0', exact: true })
        .click();
      const composer = page.getByRole('textbox', { name: 'New note Markdown' });
      await expect(composer).toHaveText('First draft');
      const ids = await page.evaluate(async () => {
        const probe = await window.full.pressure();
        probe.simulateFullDisk();
        return probe.submitNow(['mistaken entry'], '');
      });
      await page.getByRole('button', { name: 'Return to composer' }).click();
      await expect(composer).toHaveText('mistaken entry');
      await expect(composer).toBeFocused();
      await page.keyboard.press('Meta+a');
      await page.keyboard.insertText('correction 雪');
      if (resubmit) {
        await page.keyboard.press('Enter');
        await page.waitForFunction(
          () => !window.full.state().pendingCaptures.length,
        );
      }
      expect(await page.evaluate(() => window.full.flush())).toBe(true);
      await page.close();
      const fresh = await context.newPage();
      await visit(fresh, url);
      const result = await fresh.evaluate(
        async (ids) => (await window.full.pressure()).inspectPressure(ids),
        ids,
      );
      expect(result).toMatchObject({
        holds: 0,
        items: resubmit ? 603 : 602,
        pending: resubmit ? 1 : 0,
        entries: [{ copies: 0, logged: false }],
      });
      if (!resubmit) expect(result.draft).toBe('correction 雪');
      await fresh.evaluate(() => window.full.open());
      await fresh
        .getByRole('button', { name: 'Open tree Folder 0', exact: true })
        .click();
      if (resubmit) {
        await fresh.waitForFunction(
          (owner) =>
            window.full.state().snapshot.window?.location.itemId === owner,
          uuid(0),
        );
        const id = await fresh.evaluate(() =>
          window.full.state().snapshot.window!.order.at(-1)!,
        );
        const saved = await fresh.evaluate(
          async (id) => (await window.full.pressure()).inspectPressure([id]),
          id,
        );
        expect(saved.entries[0]).toMatchObject({
          markdown: 'correction 雪',
          copies: 1,
          logged: true,
        });
      } else
        await expect(
          fresh.getByRole('textbox', { name: 'New note Markdown' }),
        ).toHaveText('correction 雪');
    },
  );
}

test('a failed second submission preserves the first and retries the remaining queue after autosave', async ({
  page,
}) => {
  await visit(page, '/workspace.html?middle-' + crypto.randomUUID());
  await page.evaluate(() => window.full.fixture());
  await page.evaluate(() => window.full.open());
  await page
    .getByRole('button', { name: 'Open tree Folder 0', exact: true })
    .click();
  await expect(
    page.getByRole('textbox', { name: 'New note Markdown' }),
  ).toHaveText('First draft');
  const ids = await page.evaluate(
    async ({ texts, draft }) => {
      const probe = await window.full.pressure();
      probe.simulateFullDisk(2);
      return probe.submitNow(texts, draft);
    },
    { texts, draft },
  );
  const inspect = () =>
    page.evaluate(
      async (ids) => (await window.full.pressure()).inspectPressure(ids),
      ids,
    );
  await expect
    .poll(inspect)
    .toMatchObject({ items: 603, pending: 1, holds: 2, draft });
  await page.getByRole('button', { name: 'Retry save', exact: true }).click();
  await expect
    .poll(inspect)
    .toMatchObject({ items: 605, pending: 3, holds: 0, draft });
  const saved = await inspect();
  expect(saved.entries.map((item) => item.markdown)).toEqual(texts);
  for (const entry of saved.entries)
    expect(entry).toMatchObject({ copies: 1, logged: true });
});
