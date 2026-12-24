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
// Embed only the public Paddle.js token for the selected environment.
const liveToken = process.env.SCRATCHTREE_PADDLE_LIVE_CLIENT_TOKEN;
const sandboxToken = process.env.SCRATCHTREE_PADDLE_SANDBOX_CLIENT_TOKEN;
const token = values.live ? liveToken : sandboxToken;
const format = values.live
  ? /^live_[A-Za-z0-9]{27}$/
  : /^test_[A-Za-z0-9]{27}$/;
if (!token || !format.test(token) || (values.live ? sandboxToken : liveToken))
  throw Error(
    'Provide only the selected environment’s public Paddle.js token.',
  );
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
  const link = resolve(output, 'pay/index.html');
  let markup = (await readFile(link, 'utf8')).replace(
    'PADDLE_CLIENT_TOKEN',
    token,
  );
  if (values.live) {
    markup = markup.replace(
      /<p id="billing-notice">[^<]*<\/p>/,
      '<p>Paddle handles payments for Scratchtree Sync.</p>',
    );
    if (/sandbox/i.test(markup)) throw Error('Invalid live payment link.');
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
  await writeFile(link, markup);
  console.log('Built isolated account site.');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
