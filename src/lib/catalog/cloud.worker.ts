import { CatalogDatabase } from './database';
import { catalogStorage, LegacyLibraryPresent } from './cloud-rest';
import { dexieCatalog } from './cloud-dexie';
import { syncCatalog } from './cloud-sync';
import type { PassRequest, WorkerRequest, WorkerReply } from './cloud-pass';

const send = (reply: WorkerReply) => self.postMessage(reply);
let published: (() => void) | undefined;
let permit: ((allowed: boolean) => void) | undefined;
let installed: (() => void) | undefined;
let credential: ((token: string) => void) | undefined;
async function run({
  name,
  account,
  url,
  consent,
  sweepAt,
  expectedEpoch,
}: PassRequest) {
  const db = new CatalogDatabase(name);
  const signal = new AbortController().signal;
  let lastToken: string | undefined;
  try {
    await db.open();
    const port = dexieCatalog(
      account,
      catalogStorage({
        url,
        station: db,
        account,
        signal,
        add: (slot) =>
          new Promise<void>((resolve) => {
            published = resolve;
            send({ kind: 'publish', slot });
          }),
        token: async (force) => {
          lastToken = await new Promise<string>((resolve) => {
            credential = resolve;
            send({ kind: 'token', force });
          });
          return lastToken;
        },
        cleanupToken: () => lastToken,
      }),
    );
    const result = await syncCatalog(db, account, port, {
      signal,
      consent,
      sweepAt,
      expectedEpoch,
      beforeCleanup: (result) => send({ kind: 'reconciled', result }),
      adopt: async (commit) => {
        const allowed = await new Promise<boolean>((resolve) => {
          permit = resolve;
          send({ kind: 'ready' });
        });
        if (!allowed) throw Error('The editor refused the catalog update.');
        const manifest = await commit();
        await new Promise<void>((resolve) => {
          installed = resolve;
          send({ kind: 'committed', manifest });
        });
      },
    });
    send({ kind: 'done', result });
  } catch (error) {
    if (error instanceof LegacyLibraryPresent) return send({ kind: 'legacy' });
    const message = error instanceof Error ? error.message : '';
    send({
      kind:
        message === 'The saved catalogs contain incompatible changes.' ||
        message === 'Review competing note changes.'
          ? 'conflict'
          : 'failed',
    });
  } finally {
    db.close();
  }
}
self.onmessage = ({ data }: MessageEvent<WorkerRequest>) => {
  switch (data.kind) {
    case 'start':
      void run(data.request);
      break;
    case 'published':
      published?.();
      published = undefined;
      break;
    case 'allow':
    case 'deny':
      permit?.(data.kind === 'allow');
      permit = undefined;
      break;
    case 'installed':
      installed?.();
      installed = undefined;
      break;
    case 'credential':
      credential?.(data.token);
      credential = undefined;
      break;
  }
};
