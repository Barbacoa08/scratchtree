import { defineConfig } from '@playwright/test';
import web from './playwright.public-web.config';

// A separate build and port keep this synthetic local profile away from V8.
const port = process.env.SCRATCHTREE_WEB_TEST_PORT ?? '4614';
const baseURL = `http://127.0.0.1:${port}`;
export default defineConfig({
  ...web,
  testDir: 'tests/catalog-web',
  use: { ...web.use, baseURL },
  webServer: {
    ...web.webServer,
    command: 'node tests/support/public-web-server.mjs',
    url: baseURL,
    env: {
      SCRATCHTREE_WEB_TEST_PORT: port,
      SCRATCHTREE_WEB_TEST_BUILD:
        process.env.SCRATCHTREE_WEB_TEST_BUILD ??
        '.projects/public-web-catalog-dist',
    },
  },
});
