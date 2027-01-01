import {
  activeCatalog,
  assemble,
  equal,
  readLedger,
  saveLedger,
  segment,
  stored,
  updateLedger,
} from '../../../../src/lib/catalog/cloud-journal';
import { ordered } from '../../../../src/lib/catalog/cloud-local';
import {
  encodeShared,
  validateHead,
} from '../../../../src/lib/catalog/cloud-protocol';
import type { CatalogDatabase } from '../../../../src/lib/catalog/database';
import { check } from '../../../../src/lib/catalog/transfer-validation';
import type { StagingAuthority } from './authority';
import { readBlocks } from './transfer';

// Exercise only the device half of a verified transition. No library restore,
// profile replacement, or upload. The current notes may include offline edits.
// Changing the common ancestor must never mark those edits as published.
export function rebindDevice(
  db: CatalogDatabase,
  account: string,
  authority: StagingAuthority,
  signal: AbortSignal,
) {
  return navigator.locks.request(db.name + ':catalog-sync', { signal }, () =>
    switchBaseline(db, account, authority, signal),
  );
}

async function switchBaseline(
  db: CatalogDatabase,
  account: string,
  authority: StagingAuthority,
  signal: AbortSignal,
) {
  check(/^scratchtree-synthetic-catalog-[a-z0-9-]+$/.test(db.name));
  signal.throwIfAborted();
  const route = authority.active();
  const transfer = authority.transition();
  const { from, to } = transfer;
  validateHead(from, account);
  validateHead(to, account);
  check(
    from.library === to.library &&
      from.id !== to.id &&
      route.head.library === to.library,
  );
  const active = await activeCatalog(db);
  const ledger = await readLedger(db, account, active);
  check(
    ledger?.baseline && !ledger.pending && !ledger.replacing,
    'Resolve unfinished sync before switching formats.',
  );
  const prior = await stored(db, ledger.baseline);
  if (equal(ledger.baseline, to)) {
    signal.throwIfAborted();
    check(equal(authority.transition(), transfer));
    return 'unchanged';
  }
  check(
    equal(ledger.baseline, from),
    'Device needs the original synced revision.',
  );
  // A new record journal is ordered and may use different chunk boundaries.
  // The old block order is recoverable only from its retained archive.
  const bytes =
    route.layout === 'records'
      ? encodeShared(ordered(prior.data))
      : (await readBlocks(account, authority.rollbackSource())).bytes;
  const verified = await assemble(to, async (index) =>
    segment(bytes, index, to),
  );
  check(
    equal(ordered(verified.data), ordered(prior.data)),
    'The migration changed the saved library.',
  );
  check(
    equal(authority.active(), route) && equal(authority.transition(), transfer),
    'The selected cloud format changed.',
  );
  await saveLedger(
    db,
    active,
    ledger,
    updateLedger(account, active, to, null),
    signal,
    { proposal: to, bytes },
  );
  // The authority and device do not share a transaction. A changed route
  // requires a new admission check before any subsequent publication.
  check(
    equal(authority.transition(), transfer),
    'Recheck the selected cloud format.',
  );
  return 'rebound';
}
