import {
  seedExpired,
  checkpoint,
  privateDrafts,
  trashState,
} from './cloud-device';
import { CatalogDatabase } from '../../src/lib/catalog/database';
import {
  activeCatalog,
  freeze,
  MaintenanceDraftChanged,
  readLedger,
  saveLedger,
  updateLedger,
} from '../../src/lib/catalog/cloud-journal';
import { readLocal } from '../../src/lib/catalog/cloud-local';
import { guardMaintenance } from '../../src/lib/catalog/records/maintenance';

export async function draftDuringPermission() {
  const name = crypto.randomUUID();
  const id = await seedExpired(name);
  const account = 'synthetic';
  const db = new CatalogDatabase('scratchtree-synthetic-catalog-' + name);
  try {
    await db.open();
    const active = await activeCatalog(db);
    const saved = await readLocal(db, active);
    const library = crypto.randomUUID();
    const baseline = await freeze(account, library, 0, saved.shared);
    const head = { ...baseline.proposal, revision: 1, bytes: active.bytes };
    const link = updateLedger(account, active, head, null);
    const signal = new AbortController().signal;
    await saveLedger(db, active, undefined, link, signal, baseline);
    const deletion = await freeze(account, library, 1, {
      items: [],
      purges: [{ id, purgedAt: Date.now() }],
    });
    const next = {
      ...updateLedger(account, active, head, deletion.proposal),
      maintenanceRevision: active.revision,
    };
    await saveLedger(db, active, link, next, signal, deletion);
    await guardMaintenance(db, deletion.proposal, async () => {});
    let refused = false;
    try {
      await guardMaintenance(db, deletion.proposal, async () => {
        // Worker read before sending permission. The durable draft wins
        // during delivery, before the editor receives the reply.
        const current = await activeCatalog(db);
        const ledger = await readLedger(db, account, current);
        if (current.revision !== ledger?.maintenanceRevision)
          throw Error('Unexpected test precondition.');
        await checkpoint(name, id);
      });
    } catch (error) {
      if (!(error instanceof MaintenanceDraftChanged)) throw error;
      refused = true;
    }
    const state = await trashState(name);
    return {
      refused,
      items: state.shared.items.map((i) => i.markdown),
      pending: state.pending,
      drafts: (await privateDrafts(name)).drafts,
    };
  } finally {
    await db.delete();
  }
}
