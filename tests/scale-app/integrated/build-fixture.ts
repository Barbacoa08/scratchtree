import { writeFileSync } from 'node:fs';
import { build } from 'vite';

const bundle = await build({
  configFile: false,
  cacheDir: '.probe-cache',
  logLevel: 'error',
  build: {
    write: false,
    target: 'es2022',
    lib: {
      entry: 'tests/scale-app/integrated/fixture.ts',
      name: 'scaleFixture',
      formats: ['iife'],
    },
  },
});
const result =
  Array.isArray(bundle) && bundle.length === 1 ? bundle[0] : bundle;
if (!('output' in result) || result.output.length !== 1)
  throw Error('Expected an isolated fixture script.');
const script = result.output[0];
if (script.type !== 'chunk') throw Error('Expected fixture JavaScript.');
writeFileSync('scale-fixture.js', script.code);
