import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { output: { type: 'string' } } });
const output = resolve(values.output ?? '.projects/account-staging-dist');
const temporary = await mkdtemp(resolve(tmpdir(), 'scratchtree-policy-site-'));
try {
  const site = resolve(temporary, 'site');
  execFileSync(
    process.execPath,
    ['website/build.mjs', '--output', site, '--include-policy-pages'],
    {
      stdio: 'pipe',
      env: {
        ...process.env,
        CONTEXT: 'deploy-preview',
        SCRATCHTREE_LANDING_CRONITOR_CLIENT_KEY: '',
      },
    },
  );
  if (values.output === undefined)
    await rm(output, { recursive: true, force: true });
  await mkdir(output);
  await cp(site, output, { recursive: true });
  await cp('deploy/account/public', output, { recursive: true });
  console.log('Built isolated account staging site.');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
