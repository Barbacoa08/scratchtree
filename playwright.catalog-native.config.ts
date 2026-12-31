import { defineConfig } from '@playwright/test';

// Exercise the packaged frontend with synthetic IPC on a separate origin.
const port = process.env.SCRATCHTREE_NATIVE_CATALOG_TEST_PORT ?? '4616';
if (!/^\d+$/.test(port)) throw Error('Invalid native catalog test port.');
const baseURL = `http://127.0.0.1:${port}`;
const account = process.env.SCRATCHTREE_NATIVE_CATALOG_SYNC === '1';
export default defineConfig({
  testDir: account ? 'tests/catalog-web' : 'tests/catalog-native',
  testMatch: account ? '**/account.pw.ts' : '**/*.pw.ts',
  // Browser-only replacement tests depend on web download links. The
  // native shell uses a separate IPC dialog and atomic file writer.
  ...(account && { grep: /@native-account/ }),
  workers: 1,
  reporter: 'list',
  use: { baseURL },
  webServer: {
    command: `python3 -m http.server ${port} --bind 127.0.0.1 --directory .projects/native-catalog-dist`,
    url: baseURL,
    reuseExistingServer: false,
  },
});
