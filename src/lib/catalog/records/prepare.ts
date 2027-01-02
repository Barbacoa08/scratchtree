import {
  activeCatalog,
  equal,
  freezeValidated,
  readLedger,
  stored,
} from '../cloud-journal';
import { readLocal } from '../cloud-local';
import { ALLOWANCE, type Head } from '../cloud-protocol';
import { CatalogDatabase } from '../database';

export interface Preparation {
  kind: 'prepare';
  name: string;
  epoch: string;
  base: Head;
}

// While the scheduler coalesces saves, prepare the local snapshot in the
// same worker that will later handle the pass. No token, RPC, ledger write,
// or sync lock. The ordinary pass owns authorization and all mutations.
export async function prepare({ name, epoch, base }: Preparation) {
  const db = new CatalogDatabase(name);
  try {
    await db.open();
    return await prepareSave(db, epoch, base);
  } finally {
    db.close();
  }
}

export async function prepareSave(
  db: CatalogDatabase,
  epoch: string,
  base: Head,
) {
  const manifest = await activeCatalog(db);
  if (manifest.epoch !== epoch || manifest.bytes > ALLOWANCE) return;
  const ledger = await readLedger(db, base.account, manifest);
  if (
    !ledger ||
    ledger.pending ||
    ledger.replacing ||
    !equal(ledger.baseline, base)
  )
    return;
  const [saved, local] = await Promise.all([
    stored(db, base),
    readLocal(db, manifest),
  ]);
  const { generation } = saved.data;
  const data = generation ? { ...local.shared, generation } : local.shared;
  const frozen = await freezeValidated(
    base.account,
    base.library,
    base.revision,
    data,
    manifest.bytes,
  );
  return { manifest, ledger, saved, local, frozen };
}
export type PreparedSave = NonNullable<Awaited<ReturnType<typeof prepareSave>>>;
