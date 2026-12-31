import { uuid } from '../domain/validation';
import { canonicalJson, digest, libraryIdForUser } from '../sync/intents';
import type { CatalogDatabase } from './database';
import { catalogSlotId, validateCatalogSlot } from './cloud-head';
import { validateCloudReceipt, type CloudReceipt } from './cloud-release';
import { check, fields } from './transfer-validation';

// Only the two explicitly prepared stations have this pin. The first slot
// outlives its retired content blocks. Neither this nor a later slot can
// lock an old client, so the old writers must remain stopped.
export interface StationPair {
  lead: string;
  peer: string;
}
export interface Activation extends StationPair {
  id: string;
  issuer: string;
  epoch: string;
  shared: string;
  library: string;
  publication: string;
  seed: string;
}
export const activationPin = 'catalog-upgrade-v1';
const key = activationPin;
export const stationKey = 'catalog-upgrade-station-v1';
export const readinessId = (namespace: string) => 'c1-' + namespace;
export const readinessFor = (receipt: Activation, namespace: string) => ({
  ...receipt,
  id: readinessId(namespace),
});
export class CatalogWithdrawn extends Error {}
export const preparationId = (namespace: string) => 'b1-' + namespace;
export function preparationFor(
  {
    issuer,
    epoch,
    shared,
    lead,
    peer,
  }: Pick<Activation, 'issuer' | 'epoch' | 'shared' | 'lead' | 'peer'>,
  namespace: string,
) {
  return { id: preparationId(namespace), issuer, epoch, shared, lead, peer };
}
export const activationId = (namespace: string) => 'a1-' + namespace;
export const resolutionId = (namespace: string) => 'r1-' + namespace;
const hash = (value: unknown) =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function validateActivation(
  value: unknown,
  issuer: string,
  namespace: string,
): asserts value is Activation {
  check(
    fields(value, [
      'id',
      'issuer',
      'epoch',
      'shared',
      'library',
      'publication',
      'seed',
      'lead',
      'peer',
    ]),
  );
  const row = value as Activation;
  check(
    hash(namespace) &&
      row.id === activationId(namespace) &&
      row.issuer === issuer &&
      typeof row.epoch === 'string' &&
      row.epoch.length > 0 &&
      row.epoch.isWellFormed() &&
      new TextEncoder().encode(row.epoch).length <= 128 &&
      hash(row.shared) &&
      hash(row.seed) &&
      uuid(row.lead) &&
      uuid(row.peer) &&
      row.lead !== row.peer &&
      uuid(row.library) &&
      uuid(row.publication),
  );
}

export type UpgradeControl =
  | Activation
  | CloudReceipt
  | ReturnType<typeof preparationFor>
  | {
      id: string;
      issuer: string;
      shared: string;
      epoch: string;
      activation: string;
      decision: 'open' | 'withdraw';
    };
export function resolutionFor(
  receipt: Activation,
  namespace: string,
  decision: 'open' | 'withdraw',
) {
  const { issuer, shared, epoch, publication } = receipt;
  return {
    id: resolutionId(namespace),
    issuer,
    shared,
    epoch,
    activation: publication,
    decision,
  };
}
export function validateUpgradeControl(
  row: UpgradeControl,
  issuer: string,
  namespace: string,
) {
  if ('mode' in row) {
    check(
      row.id === preparationId(namespace) || row.id === resolutionId(namespace),
    );
    return validateCloudReceipt(row, issuer, row.id);
  }
  if (row.id === activationId(namespace))
    return validateActivation(row, issuer, namespace);
  if (row.id === readinessId(namespace))
    return validateActivation(
      { ...row, id: activationId(namespace) },
      issuer,
      namespace,
    );
  const resolving = row.id === resolutionId(namespace);
  check(
    fields(row, [
      'id',
      'issuer',
      'shared',
      'epoch',
      ...(resolving ? ['activation', 'decision'] : ['lead', 'peer']),
    ]),
  );
  check(
    hash(namespace) &&
      row.issuer === issuer &&
      hash(row.shared) &&
      typeof row.epoch === 'string' &&
      row.epoch.length > 0 &&
      row.epoch.isWellFormed() &&
      new TextEncoder().encode(row.epoch).length <= 128,
  );
  check(
    resolving
      ? 'activation' in row &&
          uuid(row.activation) &&
          (row.decision === 'open' || row.decision === 'withdraw')
      : row.id === preparationId(namespace) &&
          'lead' in row &&
          'peer' in row &&
          uuid(row.lead) &&
          uuid(row.peer) &&
          row.lead !== row.peer,
  );
}

async function checkStation(db: CatalogDatabase, receipt: Activation) {
  const own = await db
    .table<{ key: string; id: string }, string>('manifest')
    .get(stationKey);
  check(
    own &&
      fields(own, ['key', 'id']) &&
      own.key === stationKey &&
      (own.id === receipt.lead || own.id === receipt.peer),
  );
  return own.id;
}
interface Pin {
  station: string;
  key: typeof key;
  receipt: Activation;
}

export async function stationActivation(
  db: CatalogDatabase,
  account: string,
  issuer: string,
) {
  const row = await db.table<Pin, string>('manifest').get(key);
  if (row === undefined) return;
  check(fields(row, ['key', 'station', 'receipt']) && row.key === key);
  validateActivation(row.receipt, issuer, await libraryIdForUser(account));
  check(row.station === (await checkStation(db, row.receipt)));
  return row.receipt;
}

export async function pinActivation(
  db: CatalogDatabase,
  account: string,
  issuer: string,
  activation: Activation,
) {
  const receipt = structuredClone(activation);
  validateActivation(receipt, issuer, await libraryIdForUser(account));
  const table = db.table<Pin, string>('manifest');
  await db.transaction('rw', table, async () => {
    const station = await checkStation(db, receipt);
    const prior = await table.get(key);
    if (prior === undefined) await table.add({ key, station, receipt });
    else
      check(canonicalJson(prior) === canonicalJson({ key, station, receipt }));
  });
}

export async function verifyActivation(
  expected: Activation,
  issuer: string,
  account: string,
  pointer: unknown,
  read: (id: string) => Promise<unknown>,
  allowPending = false,
) {
  const namespace = await libraryIdForUser(account);
  validateActivation(expected, issuer, namespace);
  check(
    canonicalJson(pointer) ===
      canonicalJson({ id: namespace, epoch: expected.epoch }),
  );
  const prepared = preparationFor(expected, namespace);
  check(canonicalJson(await read(prepared.id)) === canonicalJson(prepared));
  const ready = readinessFor(expected, namespace);
  check(canonicalJson(await read(ready.id)) === canonicalJson(ready));
  const receipt = await read(expected.id);
  check(canonicalJson(receipt) === canonicalJson(expected));
  const first = catalogSlotId(namespace, 1);
  const seed = await read(first);
  validateCatalogSlot(seed, first, 1, account);
  check(
    seed.head.library === expected.library &&
      seed.head.id === expected.publication &&
      (await digest(seed)) === expected.seed,
  );
  // Preparation can be read back before a final choice. Ordinary sync
  // needs a positive release, even if the activation itself is visible.
  const terminal = await read(resolutionId(namespace));
  if (terminal === null && allowPending) return seed;
  if (
    canonicalJson(terminal) ===
    canonicalJson(resolutionFor(expected, namespace, 'withdraw'))
  )
    throw new CatalogWithdrawn(
      'Catalog sync for this transfer has been withdrawn.',
    );
  check(
    canonicalJson(terminal) ===
      canonicalJson(resolutionFor(expected, namespace, 'open')),
  );
  return seed;
}
