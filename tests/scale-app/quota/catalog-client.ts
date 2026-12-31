// Synthetic one-edit bridge for the Scale publication rehearsal only.
import {
  CatalogDatabase,
  type Manifest,
} from '../../../src/lib/catalog/database';
import { activeReader, stageLibrary } from '../../../src/lib/catalog/transfer';
import { validatedRecords } from '../../../src/lib/catalog/transfer-stream';
import { check } from '../../../src/lib/catalog/transfer-validation';
import { openCatalogProfile } from '../../../src/lib/catalog/workspace';
import { catalogFiles } from '../../../src/lib/catalog/browser-files';
import { WorkspaceController } from '../../../src/lib/workspace/controller';
import { projectLibrary } from '../../../src/lib/sync/canonical';
import { initialGroupRow } from '../../../src/lib/sync/group-metadata';
import { orderRows, toSharedItem } from '../../../src/lib/sync/representation';
import { canonicalJson } from '../../../src/lib/sync/intents';
import { sameSharedView } from '../../../src/lib/sync/shared-view';
import type { SharedEnvelope } from '../../../src/lib/sync/confirmation';
import type { Item, NoteGroup } from '../../../src/lib/domain/notes';
import { item } from '../../fixtures/items';
import type { Edit } from './authority';

const profile = { kind: 'local' } as const;
const key = 'scale-first-publication';
type Remote = { actor: string; revision: number; shared: SharedEnvelope };
type Link = {
  key: string;
  account: string;
  local: Manifest;
  id: string;
  before: Edit['change']['before'];
  revision?: number;
  request?: Edit;
};
const links = (db: CatalogDatabase) => db.table<Link, string>('manifest');
const equal = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

function encode(
  epoch: string,
  items: Item[],
  purges: SharedEnvelope['purges'],
  groups?: NoteGroup[],
): SharedEnvelope {
  const groupRow = initialGroupRow(epoch, { groups });
  return {
    epoch,
    notes: items.map((row) => toSharedItem(row, epoch)),
    orders: orderRows({ items, drafts: [], undoDeleteIds: [] }, epoch),
    purges,
    ...(groupRow && { groupRow }),
  };
}

async function snapshot(db: CatalogDatabase, epoch: string) {
  const active = await db.manifest.get('active');
  check(active);
  const read = activeReader(db, profile, active);
  const local = await read();
  const items: Item[] = [],
    purges: SharedEnvelope['purges'] = [];
  for await (const row of validatedRecords(db, local).rows) {
    if (row[0] === 'item') items.push(row[1]);
    if (row[0] === 'purge')
      purges.push({ epoch, id: row[1], purgedAt: row[2] });
  }
  check(equal(local, await read()), 'Changed while reading.');
  return { local, shared: encode(epoch, items, purges, local.groups) };
}
async function update(
  db: CatalogDatabase,
  expected: Manifest,
  prior?: Link,
  next?: Link,
) {
  await db.transaction('rw', db.tables, async () => {
    check(
      equal(prior, await links(db).get(key)) &&
        equal(expected, await db.manifest.get('active')) &&
        !(await db.holds.count()),
      'Changed while waiting.',
    );
    if (next) await links(db).put(next);
    else await links(db).delete(key);
  });
}
async function editor<T>(
  db: CatalogDatabase,
  run: (c: WorkspaceController) => Promise<T>,
) {
  const opened = await openCatalogProfile(
    db,
    profile,
    catalogFiles(db, profile),
    new AbortController().signal,
  );
  const c = new WorkspaceController(opened.workspace.repository);
  try {
    check(
      (await c.start()) && c.state.snapshot.window,
      'Editor failed to start.',
    );
    return await run(c);
  } finally {
    c.dispose();
    opened.workspace.close();
  }
}
export async function initial(name: string, account: string) {
  const db = new CatalogDatabase(name);
  try {
    const now = Date.now();
    const items = Array.from({ length: 64 }, (_, position) =>
      item({
        id: crypto.randomUUID(),
        position,
        markdown:
          position === 0
            ? 'Original A'
            : ('\nBody ' + position + '\n').padEnd(180000, 'x'),
        createdAt: now,
        updatedAt: now,
      }),
    );
    items[1].kind = 'tree';
    items[62].parentId = items[1].id;
    items[62].position = 0;
    items[63].deletedAt = now;
    items[63].restoreIndex = 62;
    items[63].position = 0;
    await stageLibrary(
      db,
      profile,
      {
        items,
        groups: [
          {
            id: 'favorites',
            name: 'Favorites',
            itemIds: [items[0].id, items[63].id],
          },
        ],
        drafts: [
          {
            key: 'compose',
            markdown: 'PRIVATE draft',
            updatedAt: now,
            revision: 1,
          },
        ],
        purges: [0, 89, 90, 91].map((days) => ({
          id: crypto.randomUUID(),
          purgedAt: days === 0 ? 0 : now - days * 86400000,
        })),
        undoDeleteIds: [items[63].id],
        recovery: [
          {
            kind: 'source',
            reason: 'rejected',
            originEpoch: crypto.randomUUID(),
            id: crypto.randomUUID(),
            recordedAt: now,
            itemId: items[0].id,
            markdown: 'PRIVATE recovery',
          },
        ],
      },
      null,
    );
    const { local, shared } = await snapshot(db, crypto.randomUUID());
    check(
      local.items === 64 &&
        local.drafts === 1 &&
        local.recovery === 1 &&
        local.undoDeleteIds.length === 1,
    );
    const before = shared.notes.find((row) => row.id === items[0].id)!;
    const id = crypto.randomUUID();
    await update(db, local, undefined, { key, account, local, id, before });
    return { id, shared };
  } finally {
    db.close();
  }
}
export async function save(name: string, remote: Remote) {
  const db = new CatalogDatabase(name);
  try {
    const link = await links(db).get(key);
    check(
      link &&
        link.account === remote.actor &&
        link.before.epoch === remote.shared.epoch &&
        !link.revision &&
        remote.revision === 1,
    );
    const { local, shared } = await snapshot(db, remote.shared.epoch);
    check(
      equal(link.local, local) && sameSharedView(shared, remote.shared),
      'Initial view changed.',
    );
    await update(db, local, link, { ...link, revision: remote.revision });
    await editor(db, async (c) => {
      check(await c.selectNote(link.before.id), 'Missing initial note.');
      c.editSource('Saved from A 🪴\r\n**exact**  ');
      check((await c.finishEdit()) && (await c.flush()), 'Edit not saved.');
    });
  } finally {
    db.close();
  }
}
export async function resume(name: string, account: string) {
  const db = new CatalogDatabase(name);
  try {
    const link = await links(db).get(key);
    check(
      link && link.account === account && link.revision,
      'No account-bound attempt.',
    );
    const { before } = link;
    const { local, shared } = await snapshot(db, before.epoch);
    check(
      local.epoch === link.local.epoch &&
        local.sequence === link.local.sequence + 1,
      'Unexpected command.',
    );
    const receipt = await db.receipts
      .where('[epoch+sequence]')
      .equals([local.epoch, local.sequence])
      .first();
    const saved = shared.notes.find((row) => row.id === before.id);
    const action = receipt?.command.change;
    check(
      receipt &&
        action?.kind === 'edit' &&
        action.id === before.id &&
        action.version === 0 &&
        saved &&
        action.markdown === saved.markdown &&
        saved.updatedAt ===
          Math.max(receipt.command.at, before.updatedAt + 1) &&
        equal(saved, {
          ...before,
          markdown: action.markdown,
          updatedAt: saved.updatedAt,
        }),
    );
    const request: Edit = {
      account,
      epoch: before.epoch,
      revision: link.revision,
      id: receipt.id,
      change: {
        kind: 'edit',
        before,
        markdown: saved.markdown,
        updatedAt: saved.updatedAt,
      },
    };
    if (link.request) check(equal(request, link.request), 'Changed attempt.');
    await update(db, local, link, { ...link, request });
    return request;
  } finally {
    db.close();
  }
}
export async function confirm(
  name: string,
  remote: Remote,
  admission?: { request: Edit; revision: number },
) {
  const db = new CatalogDatabase(name);
  try {
    const link = await links(db).get(key);
    check(
      link?.request &&
        link.account === remote.actor &&
        link.request.epoch === remote.shared.epoch,
    );
    if (
      !admission ||
      admission.revision !== link.request.revision + 1 ||
      !equal(admission.request, link.request)
    )
      return false;
    const { local, shared } = await snapshot(db, remote.shared.epoch);
    const saved = shared.notes.find((row) => row.id === link.before.id);
    if (
      !saved ||
      !equal(saved, {
        ...link.before,
        markdown: link.request.change.markdown,
        updatedAt: link.request.change.updatedAt,
      }) ||
      local.epoch !== link.local.epoch ||
      local.sequence !== link.local.sequence + 1 ||
      remote.revision !== link.request.revision + 1 ||
      !sameSharedView(shared, remote.shared)
    )
      return false;
    const recovery = (
      await db.recovery.where('epoch').equals(local.epoch).first()
    )?.record;
    check(
      (await db.drafts.get([local.epoch, 'compose']))?.markdown ===
        'PRIVATE draft' &&
        recovery?.kind === 'source' &&
        recovery.markdown === 'PRIVATE recovery',
    );
    await update(db, local, link);
    return true;
  } finally {
    db.close();
  }
}
export async function adopt(name: string, remote: Remote, actor: string) {
  check(actor === remote.actor, 'Wrong account.');
  const db = new CatalogDatabase(name);
  try {
    const { epoch, notes, orders, purges, groupRow } = remote.shared;
    const { items, groups, notices } = projectLibrary(
      notes,
      orders,
      purges,
      epoch,
      groupRow,
    );
    check(
      !notices.length &&
        purges.every((p) => p.epoch === epoch) &&
        sameSharedView(remote.shared, encode(epoch, items, purges, groups)),
      'Lossy projection.',
    );
    const installed = await stageLibrary(
      db,
      profile,
      {
        items,
        purges: purges.map(({ id, purgedAt }) => ({ id, purgedAt })),
        ...(groups && { groups }),
        drafts: [],
        undoDeleteIds: [],
      },
      null,
    );
    const { shared, local } = await snapshot(db, epoch);
    check(
      installed.epoch !== epoch &&
        sameSharedView(shared, remote.shared) &&
        !local.undoDeleteIds.length,
    );
    return await editor(db, async (c) => {
      const first = items.find(
        (row) =>
          row.parentId === null && row.position === 0 && row.deletedAt === null,
      )!;
      check(await c.selectNote(first.id));
      return {
        markdown: c.sourceFor(first.id),
        items: local.items,
        drafts: await db.drafts.count(),
        recovery: await db.recovery.count(),
        receipts: await db.receipts.count(),
      };
    });
  } finally {
    db.close();
  }
}

export async function verifyPeer(name: string, remote: Remote) {
  const db = new CatalogDatabase(name);
  try {
    const { shared, local } = await snapshot(db, remote.shared.epoch);
    check(sameSharedView(shared, remote.shared));
    return canonicalJson(local);
  } finally {
    db.close();
  }
}
