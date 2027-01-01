import { recordSync } from './profile';
import { nativeCatalog, webCatalog, permittedIssuer } from '../build-policy';
import { runCatalogWorker, type PassRequest } from '../cloud-pass';
import type { CatalogIdentity } from '../cloud-identity';
import { CatalogDatabase } from '../database';
import { check } from '../transfer-validation';
import { type Journal, channel, serve } from './control';
import { equal } from '../cloud-journal';
import {
  recordPort,
  resumeBaseline,
  checkRecordSnapshot,
  hasSuccessor,
} from './port';
export { checkRecordSnapshot };

// The cloud add-on observes document visibility. Keep it and its login,
// publication lock, and independent reader in the editor. Run local journal
// processing, comparison, and reconciliation in a dedicated worker.
export async function runRecords(
  grant: () => void,
  request: PassRequest,
  signal: AbortSignal,
  identity: CatalogIdentity,
  adopt: Parameters<typeof runCatalogWorker>[3],
  progress?: Parameters<typeof runCatalogWorker>[4],
) {
  check(
    recordSync &&
      (nativeCatalog || webCatalog) &&
      permittedIssuer(request.url) &&
      identity.withAttempt,
  );
  return identity.withAttempt(request.account, signal, async (attempt) => {
    const lifetime = new AbortController();
    const scope = {
      ...attempt,
      signal: AbortSignal.any([attempt.signal, lifetime.signal]),
      check() {
        lifetime.signal.throwIfAborted();
        attempt.check();
        grant();
      },
    };
    scope.check();
    check(
      scope.issuer.origin === request.url && scope.account === request.account,
    );
    let worker: Worker | undefined;
    const { port1, port2 } = new MessageChannel();
    const station = new CatalogDatabase(request.name);
    try {
      await station.open();
      scope.check();
      const checked =
        request.checked ??
        (!request.batchBase && !request.consent && request.sweepAt !== undefined
          ? await resumeBaseline(station, scope, request.expectedEpoch)
          : undefined);
      scope.check();
      const journal = channel<Journal>(port1, scope.signal);
      serve(
        port1,
        recordPort(station, scope, journal, request.batchBase ?? checked),
        scope.signal,
      );
      worker = new Worker(new URL('./records.worker.ts', import.meta.url), {
        type: 'module',
      });
      worker.postMessage({ port: port2 }, [port2]);
      const result = await runCatalogWorker(
        { ...request, checked },
        scope.signal,
        worker,
        adopt,
        progress,
      );
      scope.check();
      // A peer can advance during local verification. A restart checked
      // the marker earlier. A daily pass deferred its one read.
      if (
        checked &&
        result.status === 'confirmed' &&
        equal(result.head, checked) &&
        (request.checked
          ? !(await checkRecordSnapshot(scope, checked))
          : await hasSuccessor(scope, checked))
      )
        return { status: 'pending' as const, head: checked };
      return result;
    } finally {
      lifetime.abort();
      port1.close();
      worker?.terminate();
      station.close();
    }
  });
}
