import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { build } from 'vite';
import type { Edit, Request } from './authority';
import type { Manifest } from './publication';

async function workerReply(worker: Worker) {
  const controller = new AbortController();
  const { signal } = controller;
  try {
    return await Promise.race([
      once(worker, 'message', { signal }),
      once(worker, 'exit', { signal }).then(() => {
        throw Error('Quota worker exited before replying.');
      }),
    ]);
  } finally {
    controller.abort();
  }
}

export async function race(
  file: string,
  account: string,
  requests: (Request | Manifest | { epoch: string; edits: Edit[] })[],
) {
  const bundle = await build({
    configFile: false,
    envFile: false,
    publicDir: false,
    logLevel: 'error',
    build: {
      write: false,
      ssr: fileURLToPath(new URL('./race.ts', import.meta.url)),
    },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  if (!('output' in output)) throw Error('Expected a worker bundle.');
  const entry = output.output.find(
    (item) => item.type === 'chunk' && item.isEntry,
  );
  if (entry?.type !== 'chunk') throw Error('Expected a quota worker entry.');
  const url = new URL(
    'data:text/javascript;base64,' + Buffer.from(entry.code).toString('base64'),
  );
  const workers: Worker[] = [];
  try {
    for (const request of requests)
      workers.push(new Worker(url, { workerData: { file, account, request } }));
    await Promise.all(workers.map(workerReply));
    const replies = workers.map(workerReply);
    for (const worker of workers) worker.postMessage('commit');
    return (await Promise.all(replies)).map(([result]) => result);
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
}
