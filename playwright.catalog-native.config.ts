import { defineConfig } from '@playwright/test';

// Exercise the packaged frontend with synthetic IPC on a separate origin.
const port = process.env.SCRATCHTREE_NATIVE_CATALOG_TEST_PORT ?? '4616';
if (!/^\d+$/.test(port)) throw Error('Invalid native catalog test port.');
const baseURL = `http://127.0.0.1:${port}`;
export default defineConfig({
  testDir: 'tests/catalog-native',
  testMatch: '**/*.pw.ts',
  workers: 1,
  reporter: 'list',
  use: { baseURL },
  webServer: {
    command: `python3 -m http.server ${port} --bind 127.0.0.1 --directory .projects/native-catalog-dist`,
    url: baseURL,
    reuseExistingServer: false,
  },
});
