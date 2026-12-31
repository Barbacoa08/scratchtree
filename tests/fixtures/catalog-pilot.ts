// Disposable operator pages run in separate browser contexts. Playwright
// relays only the public preparation and challenge responses. All network
// requests are intercepted by the same synthetic account as the editors.
import { acquireEditor } from '../../src/lib/platform/editor-lock';
import { CatalogDatabase } from '../../src/lib/catalog/database';
import { catalogGrantService } from '../../src/lib/catalog/cloud-account-grant';
import { openCatalogIdentity } from '../../src/lib/catalog/cloud-identity';
import {
  stationId,
  upgradeStation,
} from '../../src/lib/catalog/upgrade-station';
import {
  reviewStation,
  stageStation,
} from '../../src/lib/catalog/coordinated-transfer';
import type { StationPair } from '../../src/lib/catalog/cloud-activation';
import type { Head } from '../../src/lib/catalog/cloud-protocol';
import { check } from '../../src/lib/catalog/transfer-validation';
import { signOutPilot } from './catalog-v8-signout';
import type { Transfer } from '../../src/lib/sync/detached';
import { libraryIdForUser } from '../../src/lib/sync/intents';
import { initialGroupRow } from '../../src/lib/sync/group-metadata';
import { orderRows, toSharedItem } from '../../src/lib/sync/representation';
import { fillV8Library } from './catalog-volume';
import { item } from './items';
import { ScratchtreeDatabase, readV8, sourceName } from './profile-transfer';

const account = 'fixture-user';
const databaseUrl =
  'https://invalid-synthetic-scratchtree-database-with-a-label-longer-than-63-characters.dexie.cloud';
type Operator = Awaited<ReturnType<typeof upgradeStation>>;
type Phase = Parameters<Operator['confirm']>[0];
type Answer = Awaited<ReturnType<Operator['confirm']>>;
declare function askPeer(phase: Phase, challenge: string): Promise<Answer>;

export async function original(nearCapacity = false) {
  const epoch = crypto.randomUUID();
  const tree = crypto.randomUUID(),
    child = crypto.randomUUID(),
    deleted = crypto.randomUUID(),
    purged = crypto.randomUUID();
  const library = {
    items: [
      item({ id: tree, kind: 'tree', markdown: 'Shared before transfer' }),
      item({ id: child, parentId: tree, markdown: '雪\r\n**child**' }),
      item({
        id: deleted,
        deletedAt: Date.now(),
        markdown: 'Recently deleted',
        restoreIndex: 1,
      }),
    ],
    groups: [{ id: 'favorites', name: 'Favorites', itemIds: [child, deleted] }],
    purgedIds: [purged],
  };
  // Leave one V8 slot for the capture made through the compiled editor.
  if (nearCapacity) fillV8Library(library, tree, 19_999);
  const purges = [{ epoch, id: purged, purgedAt: 191 }];
  const remote = {
    pointer: { id: await libraryIdForUser(account), epoch },
    favorites: initialGroupRow(epoch, library)!,
    notes: library.items.map((row) => toSharedItem(row, epoch)),
    orders: orderRows(
      { ...library, drafts: [], undoDeleteIds: [deleted] },
      epoch,
    ),
    purges,
  };
  return { library, remote };
}
export type Original = Awaited<ReturnType<typeof original>>;
let operator: Operator;
let open: Awaited<ReturnType<typeof begin>>;
function fixture({ library, remote }: Original, label: string) {
  const { epoch } = remote.pointer;
  const [tree, child, deleted] = library.items;
  const source: Transfer = {
    epoch,
    pending: [],
    archived: [],
    journal: { sequence: 0, sources: [] },
    purges: remote.purges,
    backup: {
      format: 'scratchtree',
      version: 8,
      exportedAt: new Date(0).toISOString(),
      library,
      device: {
        drafts: [
          {
            key: 'compose:' + tree.id,
            markdown: 'Private draft ' + label,
            revision: 1,
            updatedAt: 17,
          },
        ],
        undoDeleteIds: [deleted.id],
        recovery: [
          {
            id: crypto.randomUUID(),
            originEpoch: epoch,
            kind: 'source',
            reason: 'unknown',
            recordedAt: 12,
            itemId: child.id,
            markdown: 'Recovery ' + label,
          },
        ],
      },
    },
  };
  return source;
}

export async function freeze(source: Original, label: string) {
  const lifetime = new AbortController();
  const release = await acquireEditor(lifetime.signal);
  check(release);
  try {
    await signOutPilot(sourceName, account, fixture(source, label));
  } finally {
    lifetime.abort();
    await release();
  }
}

async function begin(name: string, first = false) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const lease = await acquireEditor(signal);
  check(lease);
  const release = lease;
  const db = new CatalogDatabase(name);
  let auth: Awaited<ReturnType<typeof openCatalogIdentity>> | undefined;
  let dispose: (() => void) | undefined;
  async function close() {
    try {
      dispose?.();
      await auth?.logout();
    } finally {
      auth?.close();
      db.close();
      lifetime.abort();
      await release();
    }
  }
  try {
    const before = await readV8(sourceName);
    const identity = (auth = await openCatalogIdentity(databaseUrl, signal));
    const prompts = identity.login.userInteraction.subscribe((prompt) => {
      if (prompt?.type === 'otp') prompt.onSubmit({ otp: '000000' });
    });
    try {
      if (!identity.subject())
        await identity.login.login({
          email: 'fixture@example.test',
          grant_type: 'otp',
          intent: 'login',
        });
    } finally {
      prompts.unsubscribe();
    }
    const current = () => {
      signal.throwIfAborted();
      check(identity.subject() === account);
    };
    current();
    const grant = await catalogGrantService('https://catalog.invalid')(
      identity,
      account,
      signal,
      current,
    );
    dispose = () => grant.dispose();
    const station = {
      sourceName,
      account,
      signal: grant.signal,
      remote: {
        databaseUrl,
        token: await identity.token(account, grant.signal),
      },
    };
    const checkpoint = await reviewStation(station);
    const id = await stationId(db, first);

    return { id, checkpoint, station, identity, grant, db, before, close };
  } catch (error) {
    await close();
    throw error;
  }
}
export async function prepare(name: string) {
  open = await begin(name, true);
  return { id: open.id, shared: open.checkpoint.shared };
}
// The trusted relay retains only the public pair and shared fingerprint.
// The private stamp is verified against the staged companion by upgradeStation.
export async function resume(name: string, pair: StationPair, shared: string) {
  const next = await begin(name);
  try {
    check(next.checkpoint.shared === shared, 'The reviewed library changed.');
    const { db, station, checkpoint, identity, grant } = next;
    operator = await upgradeStation(db, station, checkpoint, pair, {
      identity,
      grant,
    });
    open = next;
  } catch (error) {
    await next.close();
    throw error;
  }
}
// A private-only change must not be lost even when the relay still agrees.
// Restore the test input only after checking that the rejection preserved it.
export async function challengePrivate(
  name: string,
  pair: StationPair,
  shared: string,
) {
  const db = new ScratchtreeDatabase({ name: sourceName });
  try {
    const [original] = await db.drafts.toArray();
    check(original);
    const changed = { ...original, markdown: 'Changed during shutdown' };
    await db.drafts.put(changed);
    let failure: unknown;
    try {
      await resume(name, pair, shared);
    } catch (error) {
      failure = error;
    }
    check(failure instanceof Error, 'Unexpected resume with a changed draft.');
    const drafts = await db.drafts.toArray();
    check(
      drafts.length === 1 && drafts[0].markdown === changed.markdown,
      'The changed draft was overwritten.',
    );
    await db.drafts.put(original);
    return failure.message;
  } finally {
    db.close();
  }
}
export async function stage(pair: StationPair, shared: string) {
  const { db, station, checkpoint, identity, grant } = open;
  await stageStation(db, station, checkpoint, shared);
  operator = await upgradeStation(db, station, checkpoint, pair, {
    identity,
    grant,
  });
}
export function prepareUpload(shared: string) {
  return operator.begin(shared);
}
export async function seed(shared: string) {
  await operator.begin(shared);
  const seeded = await operator.seed();
  check(seeded.status === 'confirmed' && seeded.head);
  return seeded.head;
}
export async function join(seed: Head) {
  const join = await operator.seed(seed);
  check(join.status === 'merge');
  await operator.seed(seed, join.review);
  await operator.seed(seed);
}
export function ready() {
  return operator.ready();
}
// This snapshot is for the test assertions only. Never relay it to a peer.
export function initialSnapshot() {
  return open.before;
}
export function answer(phase: Phase, challenge: string) {
  return operator.confirm(phase, challenge, open.grant.signal);
}
export function activate() {
  return operator.activate(askPeer);
}
// The test closes the lead page immediately after authorizing editing.
// Its saved SDK login can outlive the operator's page and editor lease.
export function releaseLead() {
  return operator.openEditors(askPeer);
}
export async function finishPeer() {
  try {
    await operator.admitEditor();
  } finally {
    await open.close();
  }
  return { before: open.before, after: await readV8(sourceName) };
}

export async function reserve(name: string) {
  const db = new CatalogDatabase(name);
  try {
    return await stationId(db);
  } finally {
    db.close();
  }
}
export async function inspectReservation(name: string) {
  const db = new CatalogDatabase(name);
  try {
    return {
      station: await stationId(db, false),
      active: !!(await db.manifest.get('active')),
      rows: await db.manifest.count(),
    };
  } finally {
    db.close();
  }
}

export function personalBackup(source: Original) {
  return JSON.stringify(fixture(source, 'personal').backup);
}
