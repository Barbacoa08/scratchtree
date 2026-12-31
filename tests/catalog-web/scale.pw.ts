import { test, expect, type Page } from '@playwright/test';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { installCatalogProbe } from '../fixtures/catalog-probe';

const button = (page: Page, name: string) =>
  page.getByRole('button', { name, exact: true });
const limit = 12 * 60 * 1000;
const options = { timeout: limit };
async function digest(file: string) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const part of createReadStream(file)) {
    hash.update(part);
    bytes += part.length;
  }
  return { bytes, hash: hash.digest('hex') };
}
async function exportFile(p: Page, previous = false) {
  if (previous) await button(p, 'Restore backup').click();
  await button(
    p,
    previous ? 'Prepare previous notes' : 'Export backup',
  ).click();
  const link = p.getByRole('link', {
    name: previous ? 'Download previous notes' : 'Download backup',
    exact: true,
  });
  await expect(link).toBeVisible(options);
  const [download] = await Promise.all([
    p.waitForEvent('download', options),
    link.click(),
  ]);
  return download.path();
}
// Explicit opt-in. Requires space for databases and multiple on-disk copies.
for (const scale of [100, 1024])
  test(
    'local editor download and replacement at ' + scale + ' MiB',
    async ({ browser, baseURL }) => {
      test.skip(
        process.env.SCRATCHTREE_CATALOG_MIB !== String(scale),
        'manual scale trial',
      );
      test.setTimeout(5 * limit);
      const start = Date.now();
      const log = (stage: string, data?: unknown) =>
        console.log(
          JSON.stringify({ scale, stage, elapsed: Date.now() - start, data }),
        );
      const source = await browser.newPage({ baseURL });
      try {
        await installCatalogProbe(source, './catalog-local.ts');
        const initial = await source.evaluate(
          (n) =>
            (
              window as unknown as {
                probe: typeof import('../fixtures/catalog-local');
              }
            ).probe.seedLocal(n),
          scale,
        );
        expect(initial.pending).toBe(0);
        log('seeded', initial);
        await source.unrouteAll();
        await source.goto('/');
        const stream = (page: Page) =>
          page.getByRole('region', { name: 'Note stream' });
        await expect(stream(source)).toContainText('Notebook 00', options);
        const original = await exportFile(source);
        const expected = await digest(original);
        expect(expected.bytes).toBeGreaterThan(scale * 1048576);
        log('exported', expected);
        const destination = await browser.newPage({ baseURL });
        try {
          await destination.goto('/');
          await destination
            .getByRole('textbox', { name: 'New note Markdown' })
            .fill('Original destination 雪');
          await button(destination, 'Save note').click();
          await expect(stream(destination)).toContainText(
            'Original destination 雪',
          );
          const prior = await digest(await exportFile(destination));
          const [chooser] = await Promise.all([
            destination.waitForEvent('filechooser'),
            button(destination, 'Restore backup').click(),
          ]);
          await chooser.setFiles(original, options);
          await expect(button(destination, 'Replace library')).toBeVisible(
            options,
          );
          log('previewed');
          await button(destination, 'Replace library').click();
          await expect(stream(destination)).toContainText(
            'Notebook 00',
            options,
          );
          log('replaced');
          await destination.reload();
          await expect(stream(destination)).toContainText(
            'Notebook 00',
            options,
          );
          expect(await digest(await exportFile(destination, true))).toEqual(
            prior,
          );
          log('original destination recovered', prior);
          const actual = await digest(await exportFile(destination));
          expect(actual).toEqual(expected);
          log('re-export matched', actual);
        } finally {
          await destination.close();
        }
      } finally {
        await source.close();
      }
    },
  );
