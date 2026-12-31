import type { Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

export async function installCatalogProbe(page: Page, entry: string) {
  const bundle = await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(new URL(entry, import.meta.url)),
        name: 'probe',
        formats: ['iife'],
      },
    },
  });
  if (!Array.isArray(bundle)) throw Error('Expected standalone probe.');
  await page.route('**/*', (r) =>
    r.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
  );
  await page.goto('/');
  await page.addScriptTag({ content: bundle[0].output[0].code });
}
