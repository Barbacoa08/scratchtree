// Build only the standalone payment-link site, never an editor or app.
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

const [output, mode, ...extra] = process.argv.slice(2);
const live = mode === '--live';
if (
  extra.length ||
  (mode !== undefined && !live) ||
  output?.startsWith('-') ||
  (live && !output?.trim())
)
  throw Error(
    'Usage: node scripts/build-payment-links.mjs [directory [--live]]',
  );

const {
  PADDLE_SANDBOX_CLIENT_TOKEN: sandboxToken,
  PADDLE_LIVE_CLIENT_TOKEN: liveToken,
} = process.env;
const token = live ? liveToken : sandboxToken;
const format = live ? /^live_[A-Za-z0-9]{27}$/ : /^test_[A-Za-z0-9]{27}$/;
if (!token || !format.test(token) || (live ? sandboxToken : liveToken))
  throw Error(
    'Set only the public client token for the selected Paddle environment.',
  );

const root = output || '.projects/payment-links-dist';
const target = join(root, 'pay');
await mkdir(root, { recursive: true });
if ((await readdir(root)).length)
  throw Error('Choose an empty directory for the standalone payment site.');
await mkdir(target);
const source = 'deploy/payment-links';
async function liveProducts() {
  const markup = await readFile(join(source, 'products.html'), 'utf8');
  // Embed local artwork so the standalone page never requests app assets.
  const list = await readFile(join(source, 'our-list-icon.svg'));
  const tree = await readFile('src-tauri/icons/linux-128.png');
  return markup
    .replace(
      'OUR_LIST_ICON',
      'data:image/svg+xml;base64,' + list.toString('base64'),
    )
    .replace(
      'SCRATCHTREE_ICON',
      'data:image/png;base64,' + tree.toString('base64'),
    );
}
const products = live ? await liveProducts() : '';
function withProducts(page) {
  const slot = '<!-- LIVE_PRODUCTS -->';
  if (page.split(slot).length !== 2)
    throw Error('Expected one product information slot.');
  return page.replace(slot, () => products);
}
if (live) {
  const home = await readFile(join(source, 'home.html'), 'utf8');
  await writeFile(join(root, 'index.html'), withProducts(home));
}
const html = await readFile(join(source, 'index.html'), 'utf8');
const headers = await readFile(join(source, '_headers'), 'utf8');
await writeFile(
  join(target, 'index.html'),
  withProducts(html.replace('PADDLE_CLIENT_TOKEN', token)).replace(
    '<!-- SANDBOX_NOTICE -->',
    live ? '' : '<p class="sandbox">Paddle Sandbox · No real charges</p>',
  ),
);
for (const file of ['link.js', 'link.css'])
  await copyFile(join(source, file), join(target, file));
await writeFile(
  join(root, '_headers'),
  headers
    .replace(
      'PADDLE_CONNECT',
      live
        ? 'https://api.paddle.com https://buy.paddle.com https://create-checkout.paddle.com'
        : 'https://sandbox-api.paddle.com https://sandbox-buy.paddle.com https://sandbox-checkout-service.paddle.com',
    )
    .replace(
      'PADDLE_FRAME',
      live ? 'https://buy.paddle.com' : 'https://sandbox-buy.paddle.com',
    ),
);
