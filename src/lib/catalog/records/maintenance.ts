import type { CatalogDatabase } from '../database';
import type { Proposal } from '../cloud-protocol';
import {
  activeCatalog,
  equal,
  MaintenanceDraftChanged,
  readLedger,
} from '../cloud-journal';
import { check } from '../transfer-validation';

// A draft can commit while the worker's permission message is in flight.
// Recheck both the exact proposal and the generation on the editor side.
export async function guardMaintenance(
  station: CatalogDatabase,
  proposal: Proposal,
  worker: () => Promise<void>,
) {
  await worker();
  await station.transaction('r', station.manifest, station.holds, async () => {
    const current = await activeCatalog(station);
    const ledger = await readLedger(station, proposal.account, current);
    check(
      ledger &&
        equal(ledger.pending, proposal) &&
        ledger.maintenanceRevision !== undefined,
    );
    if (ledger.maintenanceRevision !== current.revision)
      throw new MaintenanceDraftChanged();
  });
}
