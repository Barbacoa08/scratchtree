import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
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
const dir = 'deploy/seats/functions';
await mkdir(join(output, dir), { recursive: true });
await mkdir(join(output, 'public'));
await writeFile(join(output, 'public/404.html'), 'Not found.');
await writeFile(
  join(output, 'package.json'),
  JSON.stringify({ type: 'module', private: true }),
);
const source = await readFile(join(dir, 'seat.ts'), 'utf8');
if (!source.includes("from '../runtime'"))
  throw Error('Missing seat runtime import.');
await writeFile(
  join(output, dir, 'seat.ts'),
  source.replace("from '../runtime'", "from '../runtime.mjs'"),
);
execFileSync('esbuild', [
  'deploy/seats/runtime.ts',
  '--bundle',
  '--platform=node',
  '--target=node24',
  '--format=esm',
  '--outfile=' + join(output, 'deploy/seats/runtime.mjs'),
]);
