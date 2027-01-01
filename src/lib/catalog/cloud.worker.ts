import type { BatchProof } from './cloud-batch';
import { CatalogDatabase } from './database';
import { catalogStorage, LegacyLibraryPresent } from './cloud-rest';
import { dexieCatalog } from './cloud-dexie';
import { syncCatalog } from './cloud-sync';
import { catalogFailureCategory } from './cloud-diagnostic-error';
import type { CatalogPort } from './cloud-protocol';
import type { SyncCheckStage } from '../diagnostics/sync-check';
import type { PassRequest, WorkerRequest, WorkerReply } from './cloud-pass';
import { MaintenanceDraftChanged } from './cloud-journal';

const send = (reply: WorkerReply) => self.postMessage(reply);
let verified: ((proof: BatchProof) => void) | undefined;
let published: ((inserted: boolean) => void) | undefined;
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
  trace,
  checked,
  batchBase,
}: PassRequest) {
  const db = new CatalogDatabase(name);
  const signal = new AbortController().signal;
  let lastToken: string | undefined;
  let stage: SyncCheckStage | undefined;
  function progress(next: SyncCheckStage) {
    if (!trace || stage === next) return;
    stage = next;
    send({ kind: 'stage', stage });
  }
  try {
    progress('reconciliation');
    await db.open();
    const port = dexieCatalog(
      account,
      catalogStorage({
        url,
        station: db,
        account,
        signal,
        add: (slot) =>
          new Promise<void>((resolve, reject) => {
            published = (inserted) => {
              if (inserted) resolve();
              else reject(new MaintenanceDraftChanged());
            };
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
    const result = await syncCatalog(
      db,
      account,
      trace ? tracedPort(port, progress) : port,
      {
        signal,
        consent,
        sweepAt,
        expectedEpoch,
        checked,
        batch: batchBase
          ? {
              base: batchBase,
              submit: (batch) =>
                new Promise<BatchProof>((resolve) => {
                  verified = resolve;
                  send({ kind: 'batch', batch });
                }),
            }
          : undefined,
        beforeCleanup: (result) => {
          progress('retirement');
          send({ kind: 'reconciled', result });
        },
        adopt: async (commit) => {
          progress('adoption');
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
          progress('reconciliation');
        },
      },
    );
    send({ kind: 'done', result });
  } catch (error) {
    if (error instanceof LegacyLibraryPresent) return send({ kind: 'legacy' });
    const message = error instanceof Error ? error.message : '';
    if (
      message === 'The saved catalogs contain incompatible changes.' ||
      message === 'Review competing note changes.'
    )
      return send({ kind: 'conflict' });
    send({
      kind: 'failed',
      ...(trace && { category: catalogFailureCategory(error) }),
    });
  } finally {
    db.close();
  }
}
// Time the worker's broad operations without reporting individual reads,
// parts, or request metadata. Repeated work in a phase stays in one interval.
function tracedPort(
  port: CatalogPort,
  progress: (stage: SyncCheckStage) => void,
): CatalogPort {
  let discovered = false;
  let published = false;
  return {
    ...port,
    async head() {
      progress(discovered ? 'confirmation' : 'discovery');
      const head = await port.head();
      if (!discovered) progress('reconciliation');
      discovered = true;
      return head;
    },
    prepare(proposal) {
      progress('transfer');
      return port.prepare(proposal);
    },
    put(proposal, index, bytes) {
      progress('transfer');
      return port.put(proposal, index, bytes);
    },
    publish(proposal, bytes, beforeInsert) {
      progress('publication');
      published = true;
      return port.publish(proposal, bytes, beforeInsert);
    },
    async get(head, index, prior) {
      progress(published ? 'confirmation' : 'transfer');
      const bytes = await port.get(head, index, prior);
      if (!published && index === head.chunks.length - 1)
        progress('reconciliation');
      return bytes;
    },
  };
}

self.onmessage = ({ data }: MessageEvent<WorkerRequest>) => {
  switch (data.kind) {
    case 'start':
      void run(data.request);
      break;
    case 'proof':
      verified?.(data.proof);
      verified = undefined;
      break;
    case 'published':
    case 'maintenance-refused':
      published?.(data.kind === 'published');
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
