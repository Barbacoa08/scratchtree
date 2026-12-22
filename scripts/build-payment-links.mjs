// Build only the standalone Sandbox payment-link site, never an editor or app.
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
const token = process.env.PADDLE_SANDBOX_CLIENT_TOKEN;
if (!token || !/^test_[A-Za-z0-9]+$/.test(token))
  throw Error('A public Paddle Sandbox client token is required.');
const root = process.argv[2] || '.projects/payment-links-dist';
const target = join(root, 'pay');
await mkdir(root, { recursive: true });
if ((await readdir(root)).length)
  throw Error('Choose an empty directory for the standalone payment site.');
await mkdir(target);
const source = 'deploy/payment-links';
const html = await readFile(join(source, 'index.html'), 'utf8');
await writeFile(
  join(target, 'index.html'),
  html.replace('SANDBOX_CLIENT_TOKEN', token),
);
for (const file of ['link.js', 'link.css'])
  await copyFile(join(source, file), join(target, file));
await copyFile(join(source, '_headers'), join(root, '_headers'));
