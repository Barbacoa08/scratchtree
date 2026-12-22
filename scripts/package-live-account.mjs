import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const {
  values: { output },
} = parseArgs({ options: { output: { type: 'string' } } });
if (!output || !isAbsolute(output))
  throw Error('Provide a new absolute output directory.');
if (
  execFileSync('esbuild', ['--version'], { encoding: 'utf8' }).trim() !==
  '0.28.1'
)
  throw Error('Expected esbuild 0.28.1.');
await mkdir(output);
const functions = 'deploy/account/functions';
await mkdir(join(output, functions), { recursive: true });
await writeFile(
  join(output, 'netlify.toml'),
  `[build]
  publish = "public"
[build.processing.html]
  pretty_urls = false
[functions]
  directory = "deploy/account/functions"
  node_bundler = "esbuild"
`,
);
await writeFile(
  join(output, 'package.json'),
  JSON.stringify({ type: 'module', private: true }),
);
for (const name of [
  'account.ts',
  'billing-hourly.ts',
  'billing-reconcile.ts',
]) {
  const source = await readFile(join(functions, name), 'utf8');
  if (!source.includes("from '../runtime'"))
    throw Error('Unexpected account function imports.');
  await writeFile(
    join(output, functions, name),
    source.replace("from '../runtime'", "from '../runtime.mjs'"),
  );
}
const runtime = join(output, 'deploy/account/runtime.mjs');
execFileSync('esbuild', [
  'deploy/account/runtime.ts',
  '--bundle',
  '--platform=node',
  '--target=node24',
  '--format=esm',
  '--outfile=' + runtime,
]);
const module = await import(pathToFileURL(runtime).href);
if (!module.createAccountRuntime || !module.enabled)
  throw Error('Missing account runtime.');
execFileSync(process.execPath, [
  'scripts/build-account-site.mjs',
  '--live',
  '--output',
  join(output, 'public'),
]);
