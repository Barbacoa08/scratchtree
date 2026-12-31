import { TransferHold } from '../platform/transfer-hold';
// An operator claims the destination before staging any notes. A pin proves
// only the local comparison. It can exist before cloud activation and survives
// withdrawal, so opening the editor requires a separate durable decision.
import { uuid } from '../domain/validation';
import {
  stationActivation,
  stationKey,
  activationPin,
  type Activation,
} from './cloud-activation';
import { verifyTransferCompanion } from './profile-marker';
import { equal } from './cloud-journal';
import { validCatalogAccount } from './cloud-protocol';
import type { CatalogDatabase } from './database';
import { check, fields } from './transfer-validation';

const key = 'catalog-upgrade-decision-v1';
type Choice = 'opening' | 'open' | 'withdraw';
interface Decision {
  key: typeof key;
  station: string;
  destination: string;
  sourceName: string;
  source: string;
  account: string;
  receipt: Activation;
  choice: Choice;
}
const table = (db: CatalogDatabase) => db.table<Decision, string>('manifest');
function requireRelease(ok: unknown): asserts ok {
  if (!ok) throw new TransferHold();
}

export async function checkEditorAdmission(
  db: CatalogDatabase,
  issuer?: string,
) {
  const [station, pin, decision] = await db
    .table('manifest')
    .bulkGet([stationKey, activationPin, key]);
  if (station === undefined && pin === undefined && decision === undefined)
    return;
  requireRelease(
    issuer &&
      station &&
      pin &&
      fields(decision, [
        'key',
        'station',
        'destination',
        'sourceName',
        'source',
        'account',
        'receipt',
        'choice',
      ]),
  );
  requireRelease(
    decision.key === key &&
      decision.choice === 'open' &&
      decision.destination === db.name &&
      decision.station === station.id &&
      validCatalogAccount(decision.account) &&
      typeof decision.sourceName === 'string',
  );
  const receipt = await stationActivation(db, decision.account, issuer);
  requireRelease(receipt && equal(receipt, decision.receipt));
  await verifyTransferCompanion(db, decision.sourceName, {
    source: decision.source,
    account: decision.account,
  });
  return decision.sourceName;
}

// The lead records its decision before sending an irreversible request.
// A lost reply can repeat only the same decision with the same evidence.
export async function chooseTransfer(
  db: CatalogDatabase,
  evidence: Omit<Decision, 'key' | 'destination' | 'choice'>,
  choice: Choice,
  signal: AbortSignal,
) {
  const row: Decision = {
    ...structuredClone(evidence),
    key,
    destination: db.name,
    choice,
  };
  const decisions = table(db);
  await db.transaction('rw', decisions, async () => {
    const prior = await decisions.get(key);
    signal.throwIfAborted();
    if (prior === undefined) {
      check(
        choice === 'open'
          ? evidence.station === evidence.receipt.peer
          : evidence.station === evidence.receipt.lead,
      );
      await decisions.add(row);
      return;
    }
    if (equal(prior, row)) return;
    if (choice === 'opening' && equal(prior, { ...row, choice: 'open' }))
      return;
    check(
      choice === 'open' && equal(prior, { ...row, choice: 'opening' }),
      'This transfer already has a different decision.',
    );
    await decisions.put(row);
  });
  signal.throwIfAborted();
}

export async function checkWithdrawalAllowed(db: CatalogDatabase) {
  const decision = await table(db).get(key);
  check(
    decision === undefined || decision?.choice === 'withdraw',
    'This transfer was released for editing. Preserve both copies before reversing it.',
  );
}
// Use a disposable exchange ID, never the local draft digest or profile name.
// Repeating verification on one machine cannot supply a second proof.
export async function stationId(db: CatalogDatabase, create = true) {
  const key = stationKey;
  const table = db.table<{ key: string; id: string }, string>('manifest');
  return db.transaction(create ? 'rw' : 'r', table, async () => {
    const prior = await table.get(key);
    if (prior !== undefined) {
      check(
        fields(prior, ['key', 'id']) && prior.key === key && uuid(prior.id),
      );
      return prior.id;
    }
    check(
      create && (await table.count()) === 0,
      'Choose an unused Catalog for the transfer.',
    );
    const id = crypto.randomUUID();
    await table.add({ key, id });
    return id;
  });
}
