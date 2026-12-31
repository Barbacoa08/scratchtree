import { uuid } from '../domain/validation';
import { canonicalJson, digest, libraryIdForUser } from '../sync/intents';
import type { CatalogDatabase } from './database';
import { catalogSlotId, validateCatalogSlot } from './cloud-head';
import { check, fields } from './transfer-validation';

// Only the two explicitly prepared stations have this pin. The first slot
// outlives its retired content blocks. Neither this nor a later slot can
// lock an old client, so the old writers must remain stopped.
export interface Activation {
  id: string;
  issuer: string;
  epoch: string;
  shared: string;
  library: string;
  publication: string;
  seed: string;
}
const key = 'catalog-upgrade-v1';
export const preparationId = (namespace: string) => 'b1-' + namespace;
export function preparationFor(
  { issuer, epoch, shared }: Pick<Activation, 'issuer' | 'epoch' | 'shared'>,
  namespace: string,
) {
  return { id: preparationId(namespace), issuer, epoch, shared };
}
export const activationId = (namespace: string) => 'a1-' + namespace;
export const withdrawalId = (namespace: string) => 'r1-' + namespace;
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
      uuid(row.library) &&
      uuid(row.publication),
  );
}

interface Pin {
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
  check(fields(row, ['key', 'receipt']) && row.key === key);
  validateActivation(row.receipt, issuer, await libraryIdForUser(account));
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
    const prior = await table.get(key);
    if (prior === undefined) await table.add({ key, receipt });
    else check(canonicalJson(prior) === canonicalJson({ key, receipt }));
  });
}

export async function verifyActivation(
  expected: Activation,
  issuer: string,
  account: string,
  pointer: unknown,
  read: (id: string) => Promise<unknown>,
) {
  const namespace = await libraryIdForUser(account);
  validateActivation(expected, issuer, namespace);
  check(
    canonicalJson(pointer) ===
      canonicalJson({ id: namespace, epoch: expected.epoch }),
  );
  const prepared = preparationFor(expected, namespace);
  check(canonicalJson(await read(prepared.id)) === canonicalJson(prepared));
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
  // A withdrawal is terminal, even if an activation reply was delayed.
  check((await read(withdrawalId(namespace))) === null);
  return seed;
}
