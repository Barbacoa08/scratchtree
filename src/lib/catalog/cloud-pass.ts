import type { Batch, BatchProof } from './cloud-batch';
import type { Head } from './cloud-protocol';
import type { JoinReview, SyncResult } from './cloud-sync';
import type { Manifest, CatalogDatabase } from './database';

import { dexieCatalog, type Slot } from './cloud-dexie';
import { catalogStorage, LegacyLibraryPresent } from './cloud-rest';
import type { CatalogIdentity } from './cloud-identity';
import { catalogCleanupBudget } from './cloud-abandoned';
import {
  CatalogSyncError,
  catalogFailureCategory,
} from './cloud-diagnostic-error';
import type {
  SyncCheckFailure,
  SyncCheckProgress,
  SyncCheckStage,
} from '../diagnostics/sync-check';
import { MaintenanceDraftChanged } from './cloud-journal';

function probeStorage(
  station: CatalogDatabase,
  identity: CatalogIdentity,
  account: string,
  url: string,
  signal: AbortSignal,
) {
  return catalogStorage({
    station,
    url,
    signal,
    account,
    token: (force) => identity.token(account, signal, force),
    add: async () => {
      throw Error('Read-only catalog probe.');
    },
  });
}
export async function verifyCatalogPublication(
  slot: Slot,
  station: CatalogDatabase,
  identity: CatalogIdentity,
  account: string,
  url: string,
  signal: AbortSignal,
) {
  const seed = await probeStorage(
    station,
    identity,
    account,
    url,
    signal,
  ).authority();
  if (seed && (slot.head.library !== seed.head.library || slot.head.base === 0))
    throw new LegacyLibraryPresent();
}
export function readCatalogHead(
  identity: CatalogIdentity,
  account: string,
  url: string,
  signal: AbortSignal,
  floor: import('./cloud-protocol').Head,
  station: CatalogDatabase,
) {
  return dexieCatalog(
    account,
    probeStorage(station, identity, account, url, signal),
    floor,
  ).head();
}
export interface PassRequest {
  expectedEpoch: string;
  name: string;
  account: string;
  url: string;
  consent?: JoinReview;
  sweepAt?: number;
  trace?: true;
  checked?: Head;
  batchBase?: Head;
}
export type WorkerRequest =
  | { kind: 'proof'; proof: BatchProof }
  | { kind: 'start'; request: PassRequest }
  | { kind: 'credential'; token: string }
  | {
      kind:
        'allow' | 'deny' | 'installed' | 'published' | 'maintenance-refused';
    };
export type WorkerReply =
  | { kind: 'batch'; batch: Batch }
  | { kind: 'token'; force?: boolean }
  | { kind: 'ready' | 'conflict' | 'legacy' }
  | { kind: 'stage'; stage: SyncCheckStage }
  | { kind: 'failed'; category?: SyncCheckFailure }
  | { kind: 'publish'; slot: Slot }
  | { kind: 'committed'; manifest: Manifest }
  | { kind: 'reconciled' | 'done'; result: SyncResult };

export class CatalogConflict extends Error {
  constructor() {
    super(
      'Notes changed on both devices. Local changes are preserved. Export a backup before resolving them.',
    );
  }
}
export function runCatalogPass(
  request: PassRequest,
  signal: AbortSignal,
  identity: Pick<CatalogIdentity, 'token' | 'addSlot'>,
  adopt: (activate: () => Promise<Manifest>) => Promise<boolean>,
  progress?: SyncCheckProgress,
  submit?: (batch: Batch) => Promise<BatchProof>,
) {
  signal.throwIfAborted();
  const worker = new Worker(new URL('./cloud.worker.ts', import.meta.url), {
    type: 'module',
  });
  return runCatalogWorker(request, signal, worker, adopt, progress, {
    identity,
    submit,
  });
}

// A dedicated journal worker can request local adoption, never credentials
// or direct publication. Only the block worker receives those capabilities.
export function runCatalogWorker(
  request: PassRequest,
  signal: AbortSignal,
  worker: Worker,
  adopt: (activate: () => Promise<Manifest>) => Promise<boolean>,
  progress?: SyncCheckProgress,
  blocks?: {
    identity: Pick<CatalogIdentity, 'token' | 'addSlot'>;
    submit?: (batch: Batch) => Promise<BatchProof>;
  },
) {
  signal.throwIfAborted();
  const { identity, submit } = blocks ?? {};
  const send = (message: WorkerRequest) => worker.postMessage(message);
  let cleanup = () => worker.terminate();
  return new Promise<SyncResult>((resolve, reject) => {
    let stopped = false;
    let activation:
      | { resolve: (m: Manifest) => void; reject: (reason: unknown) => void }
      | undefined;
    let installing = false;
    let interrupted: Error | undefined;
    let refusal: { error: unknown } | undefined;
    let reconciled: SyncResult | undefined;
    function fail(error: unknown) {
      if (stopped) return;
      // A lost response after allowing the transaction can mean that it
      // committed. Stop the writer before the foreground reads its outcome.
      // Keep logout waiting until the editor has rebound or retired.
      if (installing) {
        interrupted ??= new CatalogSyncError(
          catalogFailureCategory(error),
          'Interrupted catalog update. Check the saved generation.',
        );
        worker.terminate();
        activation?.reject(interrupted);
        activation = undefined;
        return;
      }
      if (reconciled && !signal.aborted) return complete(reconciled);
      stopped = true;
      reject(error);
    }
    const interruption = (category: SyncCheckFailure = 'worker') =>
      new CatalogSyncError(
        category,
        'Catalog sync was interrupted. Retry sync.',
      );
    const failure = () => fail(interruption());
    const timeout = () => fail(interruption('timeout'));
    // Once the editor has granted a permit, finish rebinding before letting a
    // sign-out cancel the rest of this pass. No more credentials are granted.
    const abort = () => {
      if (!installing) fail(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    let timer = setTimeout(timeout, 5 * 60 * 1000);
    function dispose() {
      signal.removeEventListener('abort', abort);
      clearTimeout(timer);
      worker.terminate();
    }
    const complete = (result: SyncResult) => {
      stopped = true;
      resolve(result);
    };
    async function install() {
      let permitSent = false;
      try {
        const ok = await adopt(async () => {
          signal.throwIfAborted();
          if (stopped || installing || permitSent)
            throw Error('The catalog changed.');
          permitSent = true;
          installing = true;
          return new Promise<Manifest>((resolve, reject) => {
            activation = { resolve, reject };
            send({ kind: 'allow' });
          });
        });
        installing = false;
        if (interrupted) throw interrupted;
        if (stopped) return;
        if (!ok || !permitSent) throw interruption('local-change');
        if (signal.aborted) return abort();
        send({ kind: 'installed' });
      } catch (error) {
        installing = false;
        if (interrupted || permitSent) throw interrupted ?? error;
        if (stopped) return;
        // Let the worker unwind its own stage before ending this pass.
        // The existing deadline still bounds the wait for its reply.
        refusal = { error };
        send({ kind: 'deny' });
      }
    }
    worker.onerror = failure;
    worker.onmessageerror = failure;
    worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
      if (stopped || interrupted) return;
      if (data.kind === 'stage') return progress?.(data.stage);
      if (reconciled && data.kind !== 'done') return failure();
      switch (data.kind) {
        case 'token':
          if (!identity || signal.aborted) return failure();
          void identity
            .token(request.account, signal, data.force)
            .then((token) => {
              if (!stopped && !signal.aborted)
                send({ kind: 'credential', token });
            })
            .catch(fail);
          break;
        case 'batch':
          if (!submit || signal.aborted || !request.batchBase) return failure();
          void submit(data.batch)
            .then((proof) => {
              if (!stopped && !signal.aborted) send({ kind: 'proof', proof });
            })
            .catch(fail);
          break;
        case 'publish':
          if (!identity || signal.aborted) return failure();
          void identity
            .addSlot(request.account, data.slot, signal)
            .then(() => {
              if (!stopped && !signal.aborted) send({ kind: 'published' });
            })
            .catch((error) => {
              if (error instanceof MaintenanceDraftChanged) {
                if (!stopped && !signal.aborted)
                  send({ kind: 'maintenance-refused' });
              } else fail(error);
            });
          break;
        case 'ready':
          void install().catch(fail);
          break;
        case 'committed':
          activation?.resolve(data.manifest);
          activation = undefined;
          break;
        case 'reconciled':
          // Reconciliation has finished. Give retirement its own short
          // deadline and preserve the result even if the worker stops.
          reconciled = data.result;
          clearTimeout(timer);
          timer = setTimeout(timeout, catalogCleanupBudget + 500);
          break;
        case 'done':
          complete(reconciled ?? data.result);
          break;
        case 'legacy':
          fail(new LegacyLibraryPresent());
          break;
        case 'conflict':
          fail(new CatalogConflict());
          break;
        case 'failed':
          fail(refusal ? refusal.error : interruption(data.category));
          break;
        default:
          failure();
      }
    };
    cleanup = dispose;
    send({
      kind: 'start',
      request: progress ? { ...request, trace: true } : request,
    });
  }).finally(() => cleanup());
}
