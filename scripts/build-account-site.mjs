import { execFileSync } from 'node:child_process';
import { cp, readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: { live: { type: 'boolean' }, output: { type: 'string' } },
});
if (values.live && !values.output)
  throw Error('Provide a new live output directory.');
const output = resolve(values.output ?? '.projects/account-staging-dist');
const temporary = await mkdtemp(resolve(tmpdir(), 'scratchtree-policy-site-'));
try {
  const site = resolve(temporary, 'site');
  execFileSync(process.execPath, ['website/build.mjs', '--output', site], {
    // Netlify calls the staging site's default deployment production, too.
    env: { ...process.env, SCRATCHTREE_LANDING_HEALTH_DSN: '' },
  });
  if (values.output === undefined)
    await rm(output, { recursive: true, force: true });
  await mkdir(output);
  await cp(site, output, { recursive: true });
  await cp('deploy/account/public', output, { recursive: true });
  if (values.live) {
    const html = resolve(output, 'payments/index.html');
    const headers = resolve(output, '_headers');
    const page = (await readFile(html, 'utf8'))
      .replace('<html ', '<html data-billing="live" ')
      .replace(
        /<p id="billing-notice">[^<]*<\/p>/,
        '<p>Paddle handles payments for Scratchtree Sync.</p>',
      );
    if (
      !page.includes('data-billing="live"') ||
      !page.includes('Paddle handles payments') ||
      /sandbox/i.test(page)
    )
      throw Error('Invalid live checkout assets.');
    await writeFile(html, page);
    await cp('deploy/account/live-headers', headers);
  }
  console.log('Built isolated account site.');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
