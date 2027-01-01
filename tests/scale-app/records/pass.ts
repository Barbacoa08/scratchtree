import {
  runCatalogPass,
  type PassRequest,
} from '../../../src/lib/catalog/cloud-pass';
import type { CatalogIdentity } from '../../../src/lib/catalog/cloud-identity';
import { CatalogDatabase } from '../../../src/lib/catalog/database';
import { check } from '../../../src/lib/catalog/transfer-validation';
import { type Journal, channel, serve } from './control';
import { equal } from '../../../src/lib/catalog/cloud-journal';
import { recordPort, resumeBaseline, checkRecordSnapshot } from './port';
export { checkRecordSnapshot };

// The cloud add-on observes document visibility. Keep it and its login,
// publication lock, and independent reader in the editor. Run local journal
// processing, comparison, and reconciliation in a dedicated worker.
export async function runRecords(
  grant: () => void,
  request: PassRequest,
  signal: AbortSignal,
  identity: CatalogIdentity,
  adopt: Parameters<typeof runCatalogPass>[3],
  progress?: Parameters<typeof runCatalogPass>[4],
) {
  check(
    location.hostname === '127.0.0.1' &&
      import.meta.env.MODE === 'public-web-catalog' &&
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
      const unavailable = async (): Promise<never> => {
        throw Error('The record worker cannot use the block transport.');
      };
      const result = await runCatalogPass(
        { ...request, checked },
        scope.signal,
        { token: unavailable, addSlot: unavailable },
        adopt,
        progress,
        undefined,
        worker,
      );
      scope.check();
      // A peer can publish while a restarted worker verifies the journal.
      // Never label the earlier revision current after a changed marker.
      if (
        !request.checked &&
        checked &&
        result.status === 'confirmed' &&
        equal(result.head, checked) &&
        !(await checkRecordSnapshot(scope, checked))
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
