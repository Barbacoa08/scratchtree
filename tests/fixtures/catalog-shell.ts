import { test, type Page } from '@playwright/test';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { build } from 'vite';
import { resolve } from 'node:path';

/** Keep the real layout, web shell, editor lock, and commands. Swap only
 * the storage opener inside a loopback-only, in-memory browser build. */
export function catalogShell(probe?: string) {
  const files = new Map<string, string | Uint8Array>();
  test.use({ serviceWorkers: 'block' });
  test.beforeAll(async () => {
    const root = resolve('tests/performance/catalog');
    const output = await build({
      root,
      configFile: false,
      resolve: {
        alias: {
          '../platform/web-workspace': resolve(root, 'workspace-opener.ts'),
        },
      },
      plugins: [
        svelte({ configFile: false }),
        {
          name: 'catalog-probe',
          transform(code, id) {
            if (probe && id === resolve(root, 'workspace-main.ts'))
              return `import ${JSON.stringify(probe)};\n` + code;
          },
        },
      ],
      logLevel: 'error',
      worker: { format: 'es' },
      build: {
        write: false,
        target: 'es2022',
        rollupOptions: { input: resolve(root, 'workspace.html') },
      },
    });
    if (Array.isArray(output) || !('output' in output))
      throw Error('Unexpected outputs');
    for (const file of output.output)
      files.set(
        '/' + file.fileName,
        file.type === 'asset' ? file.source : file.code,
      );
  });

  return async function visit(page: Page, url: string) {
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      const body = files.get(url.pathname);
      if (url.hostname !== '127.0.0.1' || !body) return route.abort();
      return route.fulfill({
        body: typeof body === 'string' ? body : Buffer.from(body),
        contentType: url.pathname.endsWith('.js')
          ? 'application/javascript'
          : url.pathname.endsWith('.css')
            ? 'text/css'
            : 'text/html',
      });
    });
    await page.goto(url);
    await page.waitForFunction(() => !!window.full);
  };
}
