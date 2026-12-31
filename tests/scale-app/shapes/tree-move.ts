import { catalogFiles } from '../../../src/lib/catalog/browser-files';
import {
  CatalogDatabase,
  exactKey,
  splitItem,
  type Order,
} from '../../../src/lib/catalog/database';
import { stageLibrary } from '../../../src/lib/catalog/transfer';
import { openCatalogProfile } from '../../../src/lib/catalog/workspace';
import type { Item, Location } from '../../../src/lib/domain/notes';
import { utf8Bytes } from '../../../src/lib/domain/utf8';
import { WorkspaceController } from '../../../src/lib/workspace/controller';
import { uuid } from '../../performance/catalog/workload';

const database = 'scratchtree-synthetic-catalog-tree-move';
const profile = { kind: 'local' } as const;
const from = 0;
const to = 1;
const background = 2;
const movedTree = 4;
const firstDescendant = 8;
const fanOut = 10;
const batchSize = 512;
const createdAt = 1_700_000_000_000;
const root = { scope: 'live', itemId: null } as const;
const live = (n: number): Location => ({ scope: 'live', itemId: uuid(n) });

function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}

function equalRows<T extends object>(actual: T | undefined, expected: T) {
  return (
    actual &&
    Object.keys(actual).length === Object.keys(expected).length &&
    (Object.keys(expected) as (keyof T)[]).every(
      (key) => actual[key] === expected[key],
    )
  );
}

function sameOrder(
  order: Order | undefined,
  epoch: string,
  owner: string,
  ids: string[],
) {
  if (!ids.length) return order === undefined;
  return (
    order?.epoch === epoch &&
    order.owner === owner &&
    order.ids.join() === ids.join() &&
    (!order.positions ||
      (order.positions.length === ids.length &&
        order.positions.every((position, i) => position === i)))
  );
}

function treeFixture(total: number, descendants: number, crossRoot: boolean) {
  const firstBackground = firstDescendant + descendants;
  const trashItems = crossRoot ? descendants : 0;
  const firstTrash = total - trashItems;
  const deletedAt = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const trashRoots = Array.from(
    { length: Math.ceil(trashItems / fanOut) },
    (_, i) => firstTrash + i * fanOut,
  );
  const rootOrder = (moved: boolean) =>
    crossRoot && !moved
      ? [from, to, background, movedTree]
      : [from, to, background];
  // The two live subtrees each use breadth-first numbering with a fan-out
  // of ten. Trash has detached roots with up to nine inherited children each.
  const subtreeId = (offset: number, root: number, firstChild: number) =>
    offset === 0 ? root : firstChild + offset - 1;
  const parent = (n: number) => {
    if (n >= firstTrash) {
      const trashRoot =
        firstTrash + Math.floor((n - firstTrash) / fanOut) * fanOut;
      return n === trashRoot ? null : trashRoot;
    }
    if (n < 3 || (crossRoot && n === movedTree)) return null;
    if (n < firstDescendant) return n < 6 ? from : to;
    const outside = n >= firstBackground;
    const firstChild = outside ? firstBackground : firstDescendant;
    return subtreeId(
      Math.floor((n - firstChild) / fanOut),
      outside ? background : movedTree,
      firstChild,
    );
  };
  function children(n: number, moved: boolean): number[] {
    if (n === from) return moved || crossRoot ? [3, 5] : [3, 4, 5];
    if (n === to) return moved ? [6, 7, 4] : [6, 7];
    if (n >= firstTrash)
      return parent(n) === null
        ? Array.from(
            { length: Math.min(fanOut - 1, total - n - 1) },
            (_, i) => n + i + 1,
          )
        : [];
    if (n < firstDescendant && n !== background && n !== movedTree) return [];
    const outside = n === background || n >= firstBackground;
    const firstChild = outside ? firstBackground : firstDescendant;
    const limit = outside ? firstTrash : firstBackground;
    const start =
      firstChild +
      (n === background || n === movedTree ? 0 : n - firstChild + 1) * fanOut;
    return Array.from(
      { length: Math.max(0, Math.min(fanOut, limit - start)) },
      (_, i) => start + i,
    );
  }
  function item(n: number): Item {
    const parentId = parent(n);
    const isTrashRoot = n >= firstTrash && parentId === null;
    const position =
      parentId !== null
        ? children(parentId, false).indexOf(n)
        : isTrashRoot
          ? (n - firstTrash) / fanOut
          : rootOrder(false).indexOf(n);
    return {
      id: uuid(n),
      kind: children(n, false).length ? 'tree' : 'note',
      parentId: parentId === null ? null : uuid(parentId),
      position,
      markdown: `## Synthetic tree move ${n}\r\n\r\n> **雪** 🧭\r\n\r\n~~~txt\r\n  sample  \r\n~~~\r\n`,
      createdAt: createdAt + n,
      updatedAt: isTrashRoot ? deletedAt : createdAt + n + 1,
      deletedAt: isTrashRoot ? deletedAt : null,
      restoreParentId: isTrashRoot ? uuid(background) : null,
      restoreIndex: isTrashRoot ? (n - firstTrash) / fanOut : null,
      color: n % 7 === 0 ? 'green' : null,
      done: n % 11 === 0 && n >= firstDescendant,
    };
  }
  function* items() {
    for (let n = 0; n < total; n++) yield item(n);
  }
  const source = crossRoot ? root : live(from);
  const destination = live(to);
  const sourceOrder = (moved: boolean) =>
    crossRoot ? rootOrder(moved) : children(from, moved);
  return {
    items,
    item,
    children,
    parent,
    rootOrder,
    sourceOrder,
    source,
    destination,
    firstBackground,
    firstTrash,
    trashRoots,
  };
}

export async function auditTreeMove(
  total: number,
  descendants: number,
  step: <T>(label: string, work: () => Promise<T>) => Promise<T>,
  crossRoot = false,
) {
  const fixture = treeFixture(total, descendants, crossRoot);
  const name = crossRoot ? database + '-root' : database;
  const seed = new CatalogDatabase(name);
  const manifest = await step('stage synthetic tree move fixture', async () => {
    try {
      return await stageLibrary(
        seed,
        profile,
        {
          items: fixture.items(),
          drafts: [],
          purgedIds: [],
          undoDeleteIds: [],
        },
        null,
      );
    } finally {
      seed.close();
    }
  });
  const { epoch } = manifest;
  const key = (n: number): [string, string] => [epoch, exactKey(uuid(n))];
  const trashIds = fixture.trashRoots.map(uuid);
  const countOrders =
    3 +
    (crossRoot ? 1 + fixture.trashRoots.length : 0) +
    Math.ceil(descendants / fanOut) +
    Math.ceil((fixture.firstTrash - fixture.firstBackground) / fanOut);
  const receiptBytes: number[] = [];
  let rootUpdatedAt = fixture.item(movedTree).updatedAt;

  async function verify(
    db: CatalogDatabase,
    moved: boolean,
    sequence: number,
    reopened = false,
  ) {
    const [active, headers, sources, orders, receipts] = await Promise.all([
      db.manifest.get('active'),
      db.headers.where('epoch').equals(epoch).count(),
      db.sources.where('epoch').equals(epoch).count(),
      db.orders.where('epoch').equals(epoch).count(),
      db.receipts.where('epoch').equals(epoch).count(),
    ]);
    check(
      active?.epoch === epoch &&
        active.items === total &&
        active.bytes === manifest.bytes &&
        active.sequence === sequence &&
        active.revision === manifest.revision + sequence &&
        headers === total &&
        sources === total &&
        orders === countOrders &&
        receipts === sequence,
      'Tree move changed the epoch, receipt count, or saved row totals',
    );
    const { revision } = active;
    const [liveOrder, trashOrder] = await db.orders.bulkGet([
      [epoch, 'root:live'],
      [epoch, 'root:trash'],
    ]);
    check(
      sameOrder(
        liveOrder,
        epoch,
        'root:live',
        fixture.rootOrder(moved).map(uuid),
      ),
      'Root order changed',
    );
    check(
      sameOrder(trashOrder, epoch, 'root:trash', trashIds),
      'Trash order changed',
    );
    // Verify each affected sibling group, every descendant, and every retained
    // Trash entry. Use bounded exact-key reads even when the library is larger.
    async function verifyBatch(ids: number[]) {
      const keys = ids.map(key);
      const [headers, sources, orders] = await Promise.all([
        db.headers.bulkGet(keys),
        db.sources.bulkGet(keys),
        db.orders.bulkGet(keys),
      ]);
      for (const [i, n] of ids.entries()) {
        const item = fixture.item(n);
        const [expected, source] = splitItem(epoch, item, manifest.revision);
        const header = headers[i];
        if (n === movedTree) {
          check(
            header &&
              (reopened
                ? header.updatedAt === rootUpdatedAt
                : header.updatedAt > rootUpdatedAt),
            'Moved tree timestamp regressed',
          );
          expected.updatedAt = header.updatedAt;
          expected.parentId = (
            moved ? fixture.destination : fixture.source
          ).itemId;
          expected.version = revision;
          expected.sourceVersion = source.version;
        }
        check(
          equalRows(header, expected),
          `Unexpected tree move header at fixture row ${n}`,
        );
        check(
          equalRows(sources[i], source),
          `Unexpected tree move source at fixture row ${n}`,
        );
        check(
          sameOrder(
            orders[i],
            epoch,
            uuid(n),
            fixture.children(n, moved).map(uuid),
          ),
          `Unexpected tree move order at fixture row ${n}`,
        );
        if (n === movedTree) rootUpdatedAt = expected.updatedAt;
      }
    }
    for (const [first, end] of [
      [0, fixture.firstBackground],
      [fixture.firstTrash, total],
    ]) {
      for (let start = first; start < end; start += batchSize) {
        const ids = Array.from(
          { length: Math.min(batchSize, end - start) },
          (_, i) => start + i,
        );
        if (start === 0) ids.push(fixture.firstTrash - 1);
        await verifyBatch(ids);
      }
    }
  }

  async function withController(
    work: (c: WorkspaceController, db: CatalogDatabase) => Promise<void>,
  ) {
    const db = new CatalogDatabase(name);
    try {
      const { workspace } = await openCatalogProfile(
        db,
        profile,
        catalogFiles(db, profile),
        new AbortController().signal,
      );
      const c = new WorkspaceController(workspace.repository);
      try {
        await work(c, db);
      } finally {
        c.dispose();
        workspace.close();
      }
    } finally {
      db.close();
    }
  }

  async function verifyReceipt(
    db: CatalogDatabase,
    sequence: number,
    direction?: 'undo' | 'redo',
  ) {
    const receipt = await db.receipts
      .where('[epoch+sequence]')
      .equals([epoch, sequence])
      .first();
    check(
      receipt?.touched?.join() === uuid(movedTree),
      'Tree move changed other headers',
    );
    const { change } = receipt.command;
    const intent = 'intent' in change ? change.intent : undefined;
    check(
      direction
        ? intent?.kind === 'applyHistory' &&
            intent.request.direction === direction &&
            intent.request.edit.ids.join() === uuid(movedTree)
        : change.kind === 'structure-proof' &&
            intent?.kind === 'moveItems' &&
            intent.request.ids.join() === uuid(movedTree),
      'Tree move receipt recorded a different action',
    );
    receiptBytes.push(utf8Bytes(JSON.stringify(receipt)));
  }

  let proofRows = 0;
  let sequence = 0;
  async function moveWithHistory(
    c: WorkspaceController,
    db: CatalogDatabase,
    inward: boolean,
  ) {
    const [source, destination] = inward
      ? [fixture.source, fixture.destination]
      : [fixture.destination, fixture.source];
    const label = crossRoot
      ? inward
        ? 'Root to live parent: '
        : 'live parent to Root: '
      : '';
    await step(label + 'open source parent through controller', async () => {
      if (sequence === 0) check(await c.start(), c.state.error);
      check(await c.openLocation(source), c.state.error);
      const order = inward
        ? fixture.sourceOrder(false)
        : fixture.children(to, true);
      check(
        c.state.snapshot.window?.order.join() === order.map(uuid).join(),
        'Source parent window differs',
      );
    });
    const gap = 'append';
    const request = await step(
      label + 'capture one tree move through controller',
      () => c.prepareMove([uuid(movedTree)], destination, gap),
    );
    check(
      request.ids.join() === uuid(movedTree) &&
        request.from.scope === 'live' &&
        request.from.itemId === source.itemId &&
        request.to.scope === 'live' &&
        request.to.itemId === destination.itemId,
      'Move did not capture exactly the selected tree and the intended live locations',
    );
    check(
      request.proof?.before.length && request.proof.after.length,
      'Missing move proof',
    );
    proofRows = request.proof.before.length + request.proof.after.length;
    check(
      request.liveEpoch === epoch && proofRows === (crossRoot ? 12 : 14),
      'Expected two exact orders and their live ancestors on each side of the move',
    );
    await step(label + 'apply one tree move and record history', async () => {
      check(await c.moveItems(request), c.state.error);
      check(c.state.undoAction === 'Move', 'Tree move did not record Undo');
    });
    await step(label + 'verify move rows and receipt', async () => {
      await verify(db, inward, ++sequence);
      await verifyReceipt(db, sequence);
    });
    await step(label + 'undo one tree move through controller', async () => {
      check(await c.undoRemove(), c.state.error);
      check(
        c.state.redoAction === 'Move',
        'Tree move Undo did not record Redo',
      );
    });
    await step(label + 'verify Undo rows and receipt', async () => {
      await verify(db, !inward, ++sequence);
      await verifyReceipt(db, sequence, 'undo');
    });
    await step(label + 'redo one tree move through controller', async () => {
      check(await c.redo(), c.state.error);
      check(
        c.state.undoAction === 'Move',
        'Tree move Redo did not record Undo',
      );
    });
    await step(label + 'verify Redo rows and receipt', async () => {
      await verify(db, inward, ++sequence);
      await verifyReceipt(db, sequence, 'redo');
    });
  }
  await withController(async (c, db) => {
    await moveWithHistory(c, db, true);
    if (crossRoot) await moveWithHistory(c, db, false);
  });
  const finalMoved = !crossRoot;
  const finalLocation = finalMoved ? fixture.destination : fixture.source;
  await step('reopen destination and deepest branch through controller', () =>
    withController(async (c) => {
      const leaf = fixture.firstBackground - 1;
      const parent = fixture.parent(leaf)!;
      check(await c.start(), c.state.error);
      check(await c.openLocation(finalLocation), c.state.error);
      const order = finalMoved
        ? fixture.children(to, true)
        : fixture.sourceOrder(false);
      check(
        c.state.snapshot.window?.order.join() === order.map(uuid).join(),
        'Reopen lost destination order',
      );
      check(await c.openLocation(live(parent)), c.state.error);
      const source = c.state.snapshot.items.find(({ id }) => id === uuid(leaf));
      check(
        source?.markdown === fixture.item(leaf).markdown,
        'Reopen lost deepest Markdown',
      );
    }),
  );
  await step('verify reopened rows', async () => {
    const db = new CatalogDatabase(name);
    try {
      await verify(db, finalMoved, sequence, true);
    } finally {
      db.close();
    }
  });
  return {
    total,
    descendants,
    fanOut,
    bytes: manifest.bytes,
    proofRows,
    receiptBytes,
    ...(crossRoot && {
      trashItems: total - fixture.firstTrash,
      trashRoots: trashIds.length,
    }),
  };
}
