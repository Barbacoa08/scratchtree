import { recordWorker } from './warmup';
import { recordSync } from './profile';
import { nativeCatalog, webCatalog, permittedIssuer } from '../build-policy';
import { runCatalogWorker, type PassRequest } from '../cloud-pass';
import type { CatalogIdentity } from '../cloud-identity';
import type { Head } from '../cloud-protocol';
import { CatalogDatabase, type Manifest } from '../database';
import { check } from '../transfer-validation';
import { type Journal, channel, serve } from './control';
import {
  equal,
  sameSavedCatalog,
  availableCatalog,
  readLedger,
} from '../cloud-journal';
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
  progress: Parameters<typeof runCatalogWorker>[4],
  peer: {
    stale?: Head;
    takePrepared?: () => Worker | undefined;
    expected: Manifest;
    transferring(reason: 'peer'): void;
  },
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
    const station = new CatalogDatabase(request.name);
    async function run(checked?: Head, stale?: Head) {
      check(!stale || (!checked && !request.batchBase && !request.consent));
      const { port1, port2 } = new MessageChannel();
      let worker: Worker | undefined;
      try {
        const journal = channel<Journal>(port1, scope.signal);
        serve(
          port1,
          recordPort(
            station,
            scope,
            journal,
            stale ? { prior: stale } : { base: request.batchBase ?? checked },
          ),
          scope.signal,
        );
        worker = (request.batchBase && peer.takePrepared?.()) ?? recordWorker();
        worker.postMessage({ port: port2 }, [port2]);
        return await runCatalogWorker(
          { ...request, checked },
          scope.signal,
          worker,
          adopt,
          progress,
        );
      } finally {
        port1.close();
        worker?.terminate();
      }
    }
    async function discover(prior: Head) {
      // A local reservation can land while the marker is in flight.
      // Defer to the normal scheduler without reporting a sync failure.
      const eligible = await station.transaction(
        'r',
        station.manifest,
        station.holds,
        async () => {
          const active = await availableCatalog(station);
          if (!active || !sameSavedCatalog(peer.expected, active)) return false;
          const ledger = await readLedger(station, scope.account, active);
          return (
            !ledger?.pending &&
            !ledger?.replacing &&
            equal(ledger?.baseline, prior)
          );
        },
      );
      scope.check();
      if (!eligible) return { status: 'pending' as const, head: prior };
      return run(undefined, prior);
    }
    try {
      await station.open();
      scope.check();
      if (peer.stale) return await discover(peer.stale);
      const checked =
        request.checked ??
        (!request.batchBase && !request.consent && request.sweepAt !== undefined
          ? await resumeBaseline(station, scope, request.expectedEpoch)
          : undefined);
      scope.check();
      const result = await run(checked);
      scope.check();
      if (
        checked &&
        result.status === 'confirmed' &&
        equal(result.head, checked)
      ) {
        // A daily check defers its first live read until after maintenance.
        // A peer advance can continue once under this same bounded grant.
        if (request.checked) {
          if (!(await checkRecordSnapshot(scope, checked))) {
            peer.transferring('peer');
            return await discover(checked);
          }
        } else if (await hasSuccessor(scope, checked)) {
          return { status: 'pending' as const, head: checked };
        }
      }
      return result;
    } finally {
      lifetime.abort();
      station.close();
    }
  });
}
