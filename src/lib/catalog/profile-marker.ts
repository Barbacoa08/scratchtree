import { uuid } from '../domain/validation';
import { equal, type Ledger } from './cloud-journal';
import { validCatalogAccount } from './cloud-protocol';
import type { CatalogDatabase } from './database';
import { check, fields } from './transfer-validation';

const transferKey = (name: string) => 'profile-companion-v1:' + name;
interface Origin {
  key: string;
  source: string;
  epoch: string;
  sourceName: string;
  account: string;
}

export function disposableV8(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    /^scratchtree-synthetic-v8-[a-z0-9-]+$/.test(name)
  );
}

export async function storeTransferCompanion(
  db: CatalogDatabase,
  sourceName: string,
  account: string,
  source: string,
  epoch: string,
  name = sourceName,
) {
  const table = db.table<Origin, string>('manifest');
  const row = { key: transferKey(name), sourceName, account, source, epoch };
  const prior = await table.get(row.key);
  if (prior) check(equal(prior, row), 'A transfer record changed.');
  else await table.add(row);
}

async function readTransferOrigin(db: CatalogDatabase, name: string) {
  const row = await db.table<Origin, string>('manifest').get(transferKey(name));
  check(
    row &&
      fields(row, ['key', 'epoch', 'source', 'account', 'sourceName']) &&
      row.key === transferKey(name) &&
      uuid(row.epoch) &&
      disposableV8(name) &&
      disposableV8(row.sourceName) &&
      validCatalogAccount(row.account) &&
      typeof row.source === 'string' &&
      /^[a-f0-9]{64}$/.test(row.source),
    'Missing or invalid transfer record.',
  );
  return row;
}

// Keep the source and each reserved rollback destination on disk. Opening
// checks only the catalog receipts and never opens another database.
export async function verifyTransferCompanion(
  db: CatalogDatabase,
  name: string,
  reviewed?: { source: string; account: string },
) {
  await db.transaction('r', db.manifest, async () => {
    const row = await readTransferOrigin(db, name);
    if (reviewed)
      check(
        row.sourceName === name &&
          row.source === reviewed.source &&
          row.account === reviewed.account,
        'The reviewed V8 transfer does not match this catalog.',
      );
    if (row.sourceName !== name) {
      const source = await readTransferOrigin(db, row.sourceName);
      check(
        source.sourceName === row.sourceName &&
          source.account === row.account &&
          source.source === row.source &&
          source.epoch === row.epoch,
        'Rollback record does not match the transfer.',
      );
    }
    const origin = await db
      .table<Pick<Origin, 'epoch' | 'source'>, string>('manifest')
      .get('profile-transfer-v8-v1');
    check(
      origin &&
        fields(origin, ['key', 'epoch', 'source']) &&
        origin.epoch === row.epoch &&
        origin.source === row.source,
      'Transfer records disagree.',
    );
    const current = await db.manifest.get('active');
    // This check admits the local editor only. A damaged upload must not
    // prevent local export. Sync and rollback still validate the full ledger.
    const ledger = await db
      .table<Ledger, string>('manifest')
      .get('catalog-account-v1');
    check(
      current &&
        ledger &&
        ledger.account === row.account &&
        ledger.epoch === current.epoch,
      'Missing catalog account.',
    );
  });
}
