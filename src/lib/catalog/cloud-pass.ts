import type { JoinReview, SyncResult } from './cloud-sync';
import type { Manifest, CatalogDatabase } from './database';

import { dexieCatalog, type Slot } from './cloud-dexie';
import { catalogStorage, LegacyLibraryPresent } from './cloud-rest';
import type { CatalogIdentity } from './cloud-identity';
import { catalogCleanupBudget } from './cloud-abandoned';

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
}
export type WorkerRequest =
  | { kind: 'start'; request: PassRequest }
  | { kind: 'credential'; token: string }
  | { kind: 'allow' | 'deny' | 'installed' | 'published' };
export type WorkerReply =
  | { kind: 'token'; force?: boolean }
  | { kind: 'ready' | 'failed' | 'conflict' | 'legacy' }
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
) {
  signal.throwIfAborted();
  const worker = new Worker(new URL('./cloud.worker.ts', import.meta.url), {
    type: 'module',
  });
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
        interrupted ??= Error(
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
    const interruption = () =>
      Error('Catalog sync was interrupted. Retry sync.');
    const failure = () => fail(interruption());
    // Once the editor has granted a permit, finish rebinding before letting a
    // sign-out cancel the rest of this pass. No more credentials are granted.
    const abort = () => {
      if (!installing) fail(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    let timer = setTimeout(failure, 5 * 60 * 1000);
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
        if (!ok || !permitSent) throw interruption();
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
      if (reconciled && data.kind !== 'done') return failure();
      switch (data.kind) {
        case 'token':
          void identity
            .token(request.account, signal, data.force)
            .then((token) => {
              if (!stopped && !signal.aborted)
                send({ kind: 'credential', token });
            })
            .catch(fail);
          break;
        case 'publish':
          void identity
            .addSlot(request.account, data.slot, signal)
            .then(() => {
              if (!stopped && !signal.aborted) send({ kind: 'published' });
            })
            .catch(fail);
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
          timer = setTimeout(failure, catalogCleanupBudget + 500);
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
          fail(refusal ? refusal.error : interruption());
          break;
        default:
          failure();
      }
    };
    cleanup = dispose;
    send({ kind: 'start', request });
  }).finally(() => cleanup());
}
