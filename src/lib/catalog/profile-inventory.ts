import { releaseLibrary } from './build-policy';
import { TransferHold } from '../platform/transfer-hold';
import {
  catalogIdentityName,
  isPublicationName,
} from './cloud-publication-names';
import type { CatalogDatabase } from './database';
import { disposableV8, verifyTransferCompanion } from './profile-marker';

// A signed-out pilot has a detached source and a closed SDK cache. These
// are disposable names only. Never open the old cache to decide ownership.
export const pilotSource = 'scratchtree-synthetic-v8-source';
export const pilotCache = 'scratchtree-synthetic-cloud-v8';

export async function catalogInventory(
  name: string,
  issuer: string | undefined,
  separate: string,
  list = () => indexedDB.databases(),
) {
  if (!indexedDB.databases) throw Error(separate);
  const names = new Set((await list()).map((db) => db.name));
  const companions: string[] = [];
  const retainedCache = names.has(pilotCache);
  for (const other of names) {
    if (other === name || !other?.startsWith('scratchtree-')) continue;
    if (
      issuer &&
      (other === catalogIdentityName(issuer) ||
        isPublicationName(other, issuer))
    )
      continue;
    // An older or unidentified Scratchtree store must never be shadowed
    // by a fresh, empty library. Leave the original profile untouched.
    if (name === releaseLibrary)
      throw new TransferHold(
        'Scratchtree found an earlier library. Keep your app and browser data intact. Verify your backup and complete the transfer, then use a clean profile for this version.',
      );
    if (issuer && other === pilotCache) {
      if (!names.has(name) || !names.has(pilotSource)) throw new TransferHold();
      continue;
    }
    if (issuer && disposableV8(other) && !names.has(name))
      throw new TransferHold();
    if (!issuer || !disposableV8(other)) throw Error(separate);
    companions.push(other);
  }
  return { companions, retainedCache };
}

// Perform the same inventory before publication and peer confirmation.
// A recognized cache is never evidence that a transfer was authorized.
export async function verifyUpgradeInventory(
  db: CatalogDatabase,
  source: string,
  issuer: string,
  list?: () => Promise<IDBDatabaseInfo[]>,
) {
  const { companions, retainedCache } = await catalogInventory(
    db.name,
    new URL(issuer).hostname,
    'Unexpected database in the transfer profile.',
    list,
  );
  if (
    !companions.includes(source) ||
    retainedCache !== (source === pilotSource)
  )
    throw new TransferHold();
  for (const name of companions) await verifyTransferCompanion(db, name);
}
