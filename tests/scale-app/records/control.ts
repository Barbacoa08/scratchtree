import type {
  Head,
  Proposal,
  PublishResult,
  SharedCatalog,
} from '../../../src/lib/catalog/cloud-protocol';
import type {
  RecordChanges,
  RecordRows,
} from '../../../src/lib/catalog/record-layout';
import type { SyncCheckFailure } from '../../../src/lib/diagnostics/sync-check';
import {
  CatalogSyncError,
  catalogFailureCategory,
} from '../../../src/lib/catalog/cloud-diagnostic-error';
import { MaintenanceDraftChanged } from '../../../src/lib/catalog/cloud-journal';
import { awaitCatalogSignal } from '../../../src/lib/catalog/cloud-http';

// The worker owns the frozen journal and never receives an account token.
// A fresh reply port pairs every request, including reentrant page lookups.
export interface Editor {
  head(): Promise<Head | null>;
  get(head: Head, index: number): Promise<Uint8Array>;
  publish(
    proposal: Proposal,
    bytes: number,
    guarded: boolean,
    incremental: boolean,
  ): Promise<{ result: PublishResult; reused?: true }>;
}
export interface Journal {
  guard(): Promise<void>;
  full(): Promise<SharedCatalog>;
  delta(port: MessagePort): Promise<RecordChanges>;
}
export interface Pages {
  load(prefix: string): Promise<RecordRows>;
}

type Reply =
  | { ok: true; value: unknown }
  | { ok: false; category: SyncCheckFailure; draft: boolean };
type Methods<T> = { [K in keyof T]: (...args: never[]) => Promise<unknown> };
export function channel<T extends Methods<T>>(
  port: MessagePort,
  signal: AbortSignal,
) {
  return async <K extends keyof T>(
    method: K,
    ...args: Parameters<T[K]>
  ): Promise<Awaited<ReturnType<T[K]>>> => {
    const { port1, port2 } = new MessageChannel();
    try {
      const reply = await awaitCatalogSignal(
        signal,
        () =>
          new Promise<Reply>((resolve, reject) => {
            port1.onmessage = (e) => resolve(e.data);
            port1.onmessageerror = () => reject(new CatalogSyncError('worker'));
            const ports = (args as unknown[]).filter(
              (arg): arg is MessagePort => arg instanceof MessagePort,
            );
            port.postMessage({ method, args, reply: port2 }, [port2, ...ports]);
          }),
      );
      if (reply.ok) return reply.value as Awaited<ReturnType<T[K]>>;
      if (reply.draft) throw new MaintenanceDraftChanged();
      throw new CatalogSyncError(reply.category);
    } finally {
      port1.close();
    }
  };
}
export function serve<T extends Methods<T>>(
  port: MessagePort,
  api: T,
  signal: AbortSignal,
) {
  port.onmessage = async ({
    data,
  }: {
    data: { method: keyof T; args: never[]; reply: MessagePort };
  }) => {
    const { method, args, reply } = data;
    try {
      signal.throwIfAborted();
      if (!Object.hasOwn(api, method)) throw new CatalogSyncError('worker');
      const value = await api[method](...args);
      signal.throwIfAborted();
      // A journal segment is a view into a potentially much larger snapshot.
      // Send just that segment without detaching the retained snapshot.
      if (value instanceof Uint8Array) {
        const chunk = new Uint8Array(value);
        reply.postMessage({ ok: true, value: chunk } satisfies Reply, [
          chunk.buffer,
        ]);
      } else reply.postMessage({ ok: true, value } satisfies Reply);
    } catch (error) {
      reply.postMessage({
        ok: false,
        draft: error instanceof MaintenanceDraftChanged,
        category: catalogFailureCategory(error),
      } satisfies Reply);
    } finally {
      reply.close();
    }
  };
}
