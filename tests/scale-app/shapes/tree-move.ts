import { catalogFiles } from '../../../src/lib/catalog/browser-files';
import {
  CatalogDatabase,
  exactKey,
  splitItem,
  type Order,
} from '../../../src/lib/catalog/database';
import { stageLibrary } from '../../../src/lib/catalog/transfer';
import { openCatalogProfile } from '../../../src/lib/catalog/workspace';
import type { Item } from '../../../src/lib/domain/notes';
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
const live = (n: number) => ({ scope: 'live', itemId: uuid(n) }) as const;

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

function treeFixture(total: number, descendants: number) {
  const firstBackground = firstDescendant + descendants;
  // The two disjoint subtrees each use breadth-first numbering with a fan-out
  // of ten. Source and destination each have their own stable live siblings.
  const subtreeId = (offset: number, root: number, firstChild: number) =>
    offset === 0 ? root : firstChild + offset - 1;
  const parent = (n: number) => {
    if (n < 3) return null;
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
    if (n === from) return moved ? [3, 5] : [3, 4, 5];
    if (n === to) return moved ? [6, 7, 4] : [6, 7];
    if (n < firstDescendant && n !== background && n !== movedTree) return [];
    const outside = n === background || n >= firstBackground;
    const firstChild = outside ? firstBackground : firstDescendant;
    const limit = outside ? total : firstBackground;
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
    const position =
      parentId === null ? n : children(parentId, false).indexOf(n);
    return {
      id: uuid(n),
      kind: children(n, false).length ? 'tree' : 'note',
      parentId: parentId === null ? null : uuid(parentId),
      position,
      markdown: `## Synthetic tree move ${n}\r\n\r\n> **雪** 🧭\r\n\r\n~~~txt\r\n  sample  \r\n~~~\r\n`,
      createdAt: createdAt + n,
      updatedAt: createdAt + n + 1,
      deletedAt: null,
      restoreParentId: null,
      restoreIndex: null,
      color: n % 7 === 0 ? 'green' : null,
      done: n % 11 === 0 && n >= firstDescendant,
    };
  }
  function* items() {
    for (let n = 0; n < total; n++) yield item(n);
  }
  return { items, item, children, parent, firstBackground };
}

export async function auditTreeMove(
  total: number,
  descendants: number,
  step: <T>(label: string, work: () => Promise<T>) => Promise<T>,
) {
  const fixture = treeFixture(total, descendants);
  const seed = new CatalogDatabase(database);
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
  const countOrders =
    3 +
    Math.ceil(descendants / fanOut) +
    Math.ceil((total - fixture.firstBackground) / fanOut);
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
    const root = await db.orders.get([epoch, 'root:live']);
    check(
      sameOrder(root, epoch, 'root:live', [from, to, background].map(uuid)),
      'Root order changed',
    );
    // Verify every descendant and each affected sibling group. Use bounded
    // exact-key reads even when the rest of the library is much larger.
    for (let start = 0; start < fixture.firstBackground; start += batchSize) {
      const ids = Array.from(
        { length: Math.min(batchSize, fixture.firstBackground - start) },
        (_, i) => start + i,
      );
      if (start === 0) ids.push(total - 1);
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
          expected.parentId = uuid(moved ? to : from);
          expected.version = active.revision;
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
  }

  async function withController(
    work: (c: WorkspaceController, db: CatalogDatabase) => Promise<void>,
  ) {
    const db = new CatalogDatabase(database);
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
  await withController(async (c, db) => {
    await step('open source parent through controller', async () => {
      check(await c.start(), c.state.error);
      check(await c.openLocation(live(from)), c.state.error);
      check(
        c.state.snapshot.window?.order.join() === [3, 4, 5].map(uuid).join(),
        'Source parent window differs',
      );
    });
    const request = await step('capture one tree move through controller', () =>
      c.prepareMove([uuid(movedTree)], live(to), 'append'),
    );
    check(
      request.ids.join() === uuid(movedTree),
      'Move captured multiple selected notes',
    );
    check(
      request.proof?.before.length && request.proof.after.length,
      'Missing move proof',
    );
    proofRows = request.proof.before.length + request.proof.after.length;
    check(
      request.liveEpoch && proofRows === 14,
      'Expected two exact orders and their live ancestors on each side of the move',
    );
    await step('apply one tree move and record history', async () => {
      check(await c.moveItems(request), c.state.error);
      check(c.state.undoAction === 'Move', 'Tree move did not record Undo');
    });
    await step('verify move rows and receipt', async () => {
      await verify(db, true, 1);
      await verifyReceipt(db, 1);
    });
    await step('undo one tree move through controller', async () => {
      check(await c.undoRemove(), c.state.error);
      check(
        c.state.redoAction === 'Move',
        'Tree move Undo did not record Redo',
      );
    });
    await step('verify Undo rows and receipt', async () => {
      await verify(db, false, 2);
      await verifyReceipt(db, 2, 'undo');
    });
    await step('redo one tree move through controller', async () => {
      check(await c.redo(), c.state.error);
      check(
        c.state.undoAction === 'Move',
        'Tree move Redo did not record Undo',
      );
    });
    await step('verify Redo rows and receipt', async () => {
      await verify(db, true, 3);
      await verifyReceipt(db, 3, 'redo');
    });
  });
  await step('reopen destination and deepest branch through controller', () =>
    withController(async (c) => {
      const leaf = fixture.firstBackground - 1;
      const parent = fixture.parent(leaf)!;
      check(await c.start(), c.state.error);
      check(await c.openLocation(live(to)), c.state.error);
      check(
        c.state.snapshot.window?.order.join() === [6, 7, 4].map(uuid).join(),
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
    const db = new CatalogDatabase(database);
    try {
      await verify(db, true, 3, true);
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
  };
}
