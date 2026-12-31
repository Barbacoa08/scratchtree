import { auditRequests } from './requests';
import { auditTreeMove } from './tree-move';
import { catalogFiles } from '../../../src/lib/catalog/browser-files';
import type {
  RetentionReply,
  RetentionRequest,
} from '../../../src/lib/catalog/retention-scheduler';
import {
  CatalogDatabase,
  indexHeader,
  type Manifest,
} from '../../../src/lib/catalog/database';
import { openLocalCatalog } from '../../../src/lib/catalog/local-editor';
import { stageLibrary } from '../../../src/lib/catalog/transfer';
import { openCatalogProfile } from '../../../src/lib/catalog/workspace';
import { trashCutoff } from '../../../src/lib/domain/trash-retention';
import type { Draft, Item, Location } from '../../../src/lib/domain/notes';
import { WorkspaceController } from '../../../src/lib/workspace/controller';
import { utf8Bytes } from '../../../src/lib/domain/utf8';
import { params, uuid } from '../../performance/catalog/workload';

const name = 'scratchtree-synthetic-catalog-editor';
const root = { scope: 'live', itemId: null } as const;
const profile = { kind: 'local' } as const;
const live = (i: number): Location => ({ scope: 'live', itemId: uuid(i) });
const source = (i: number) => `Synthetic ${i}\r\n> **雪** 🧭`;
const now = Date.now();
const day = 24 * 60 * 60 * 1000;
const old = trashCutoff(now) - day;
const young = trashCutoff(now) + day;

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function step<T>(label: string, work: () => Promise<T>) {
  console.info(JSON.stringify({ phase: 'start', label }));
  const at = performance.now();
  const value = await work();
  console.info(
    JSON.stringify({ phase: 'end', label, ms: performance.now() - at }),
  );
  return value;
}

function fixture(
  total: number,
  width: number,
  depth: number,
  draftCount: number,
  savedText: typeof source,
) {
  const chain = width + width * 2;
  const overdue = chain + depth + 1;
  const protectedLeaf = overdue + 1;
  const youngerLeaf = overdue + 2;
  const expiredBranch = overdue + 3;
  const expiredEnd = expiredBranch + Math.floor(width / 2);
  const detached = expiredEnd;
  const fillers = detached + 1;
  const orders = new Map<string | null, number>();
  const expectedDated = (i: number) => i === overdue || i === expiredBranch;

  function* items(): Generator<Item> {
    for (let i = 0; i < total; i++) {
      const parent =
        i < width || i === overdue || i === expiredBranch || i === detached
          ? null
          : i < chain
            ? uuid(0)
            : i <= chain + depth
              ? uuid(i === chain ? 2 : i - 1)
              : i < expiredBranch
                ? uuid(overdue)
                : i < expiredEnd
                  ? uuid(expiredBranch)
                  : uuid(3 + ((i - fillers) % 10));
      const order =
        parent ?? (expectedDated(i) || i === detached ? 'trash' : null);
      const position = orders.get(order) ?? 0;
      orders.set(order, position + 1);
      const createdAt = i === youngerLeaf ? young : old - 60_000;
      yield {
        id: uuid(i),
        kind:
          i < 13 || (i >= chain && i < chain + depth) || expectedDated(i)
            ? 'tree'
            : 'note',
        markdown: savedText(i),
        position,
        parentId: parent,
        updatedAt: createdAt + 1,
        createdAt,
        deletedAt: expectedDated(i) ? old : i === detached ? young : null,
        restoreParentId: i === detached ? uuid(expiredBranch) : null,
        restoreIndex: i === detached ? 7 : null,
        color: i % 19 === 0 ? 'green' : null,
        done: i >= width && i % 23 === 0,
      };
    }
  }

  function* drafts(): Generator<Draft> {
    for (let i = 0; i < draftCount; i++) {
      yield {
        key: i === 0 ? uuid(protectedLeaf) : uuid(total - i),
        markdown: `Draft ${i} 雪`,
        revision: 3,
        updatedAt: now,
      };
    }
  }

  function* purgedIds() {
    for (let i = total; i < 2 * total; i++) yield uuid(i);
  }

  return {
    chain,
    overdue,
    protectedLeaf,
    youngerLeaf,
    expiredBranch,
    expiredEnd,
    detached,
    data: {
      items: items(),
      drafts: drafts(),
      purgedIds: purgedIds(),
      undoDeleteIds: [uuid(expiredBranch), uuid(detached)],
      groups: [
        {
          id: 'favorites',
          name: 'Favorites',
          itemIds: [uuid(protectedLeaf), uuid(expiredBranch), uuid(width)],
        },
      ],
    },
  };
}

// Drive the first permission exchange directly. The production scheduler
// can terminate a slow worker and roll back the transaction before the crash.
// Use the ordinary editor and scheduler for both subsequent opens.
function beginInterruption(initial: Manifest): Promise<never> {
  const worker = new Worker(new URL('./interrupt.worker.ts', import.meta.url), {
    type: 'module',
  });
  return new Promise((_, reject) => {
    const send = (request: RetentionRequest) => worker.postMessage(request);
    worker.onerror = worker.onmessageerror = () =>
      reject(Error('Interrupted worker failed before crash'));
    let allowed = false;
    worker.onmessage = ({ data }: MessageEvent<RetentionReply>) => {
      if (allowed || data.kind !== 'ready') {
        reject(Error('Unexpected cleanup response before crash: ' + data.kind));
        return;
      }
      allowed = true;
      send({ kind: 'allow', id: crypto.randomUUID() });
    };
    send({ kind: 'start', name, expected: indexHeader(initial) });
  });
}

async function audit(
  size: 'tiny' | 'initial' | 'long-term',
  mode:
    | 'operators'
    | 'retention'
    | 'retention-crash'
    | 'requests'
    | 'tree'
    | 'tree-root'
    | 'tree-root-full',
  resume = false,
) {
  if (mode === 'requests') return auditRequests();
  const scale = size === 'initial' ? 100 : 1024;
  if (mode === 'tree-root-full') {
    if (size === 'tiny') throw Error('Choose initial or long-term.');
    return auditTreeMove({ scale }, step);
  }
  const {
    B: bytes,
    N: total,
    W: width,
    F: draftCount,
  } = size === 'tiny' ? { N: 512, W: 40, F: 100, B: 1048576 } : params(scale);
  if (mode === 'tree' || mode === 'tree-root')
    return auditTreeMove(
      { total, descendants: width, crossRoot: mode === 'tree-root' },
      step,
    );
  const depth = size === 'tiny' ? 64 : size === 'initial' ? 1024 : 2048;
  const interrupt = mode === 'retention-crash';
  const savedText = (i: number) => {
    const text = source(i);
    if (!interrupt) return text;
    const length = Math.floor(bytes / total) + Number(i < bytes % total);
    return text + 'a'.repeat(length - utf8Bytes(text));
  };
  const fixtureData = fixture(total, width, depth, draftCount, savedText);
  const db = new CatalogDatabase(name);
  try {
    const initial = resume
      ? await db.manifest.get('active')
      : await step('stage synthetic shapes', () =>
          stageLibrary(db, profile, fixtureData.data, null),
        );
    check(
      initial && (!interrupt || initial.bytes === bytes),
      'Unexpected source volume',
    );
    const { epoch } = initial;
    if (interrupt) {
      const { expiredBranch, detached } = fixtureData;
      const orders = await db.orders.bulkGet([
        [epoch, 'root:trash'],
        [epoch, uuid(expiredBranch)],
      ]);
      const pointer = await db.headers.get([epoch, uuid(detached)]);
      check(
        orders[0] &&
          orders[1] &&
          pointer?.restoreParentId === uuid(expiredBranch) &&
          pointer.restoreIndex === 7,
        'Missing cleanup preconditions',
      );
      const evidence = JSON.stringify({ initial, orders, pointer });
      if (!resume) {
        localStorage.setItem(name, evidence);
        return await beginInterruption(initial);
      }
      check(
        evidence === localStorage.getItem(name),
        'Crash changed the active generation, orders, or restore pointer',
      );
    }
    if (resume) {
      check(interrupt, 'Unexpected restart');
      check(
        (await db.receipts.where('epoch').equals(epoch).count()) === 0 &&
          (await db.headers.where('epoch').equals(epoch).count()) === total &&
          (await db.sources.where('epoch').equals(epoch).count()) === total &&
          (await db.tombstones.where('epoch').equals(epoch).count()) === total,
        'Interrupted cleanup leaked changes',
      );
      const { expiredBranch, expiredEnd } = fixtureData;
      for (let start = expiredBranch; start < expiredEnd; start += 256) {
        const keys = Array.from(
          { length: Math.min(256, expiredEnd - start) },
          (_, i): [string, string] => [epoch, uuid(start + i)],
        );
        const batch = await db.sources.bulkGet(keys);
        check(
          batch.every((row, i) => row?.markdown === savedText(start + i)),
          'Interrupted cleanup lost source',
        );
      }
      console.info(
        'Verified precommit counts and all candidate sources after crash',
      );
    }
    check(
      initial.items === total &&
        initial.purges === total &&
        initial.drafts === draftCount,
      'Incorrect seeded dimensions',
    );

    if (mode === 'operators') {
      const binding = await openCatalogProfile(
        db,
        profile,
        catalogFiles(db, profile),
        new AbortController().signal,
      );
      const c = new WorkspaceController(binding.workspace.repository);
      try {
        await step('controller startup without retention', async () => {
          check(await c.start(), c.state.error);
        });
        check(
          c.state.snapshot.window?.order.length === width,
          'Root order incomplete',
        );
        check(
          c.state.snapshot.items.length <= 40,
          'Root opened too much source',
        );
        const { chain } = fixtureData;
        await step('open deep tree by exact ID', async () => {
          check(await c.openLocation(live(chain + depth - 1)), c.state.error);
        });
        check(
          c.state.snapshot.items[0]?.markdown === source(chain + depth),
          'Deep source differs',
        );
        await step('open high-fan-out tail by exact ID', async () => {
          check(await c.openLocation(live(0), 'tail'), c.state.error);
        });
        check(
          c.state.snapshot.window?.order.length === width * 2,
          'Fan-out order incomplete',
        );
        check(
          c.state.snapshot.items.at(-1)?.markdown === source(chain - 1),
          'Fan-out tail differs',
        );

        const ids = Array.from({ length: width }, (_, i) => uuid(width + i));
        const untouched = await db.headers.get([epoch, uuid(chain - 1)]);
        const request = await step(
          'capture large move through controller',
          () => c.prepareMove(ids, live(1), 'append'),
        );
        await step('apply large move and record history', async () => {
          check(await c.moveItems(request, 'Synthetic 1'), c.state.error);
        });
        check(c.state.undoAction === 'Move', 'Large move did not record Undo');
        check(
          (await db.headers.get([epoch, ids[0]]).then((h) => h?.parentId)) ===
            uuid(1),
          'Move header changed differently',
        );
        check(
          (await db.sources
            .get([epoch, ids[ids.length - 1]])
            .then((r) => r?.markdown)) === source(width * 2 - 1),
          'Move lost saved source',
        );
        check(
          JSON.stringify(untouched) ===
            JSON.stringify(await db.headers.get([epoch, uuid(chain - 1)])),
          'Neighbor metadata changed on move',
        );
        check(
          (await db.orders.get([epoch, uuid(1)]).then((o) => o?.ids.join())) ===
            ids.join(),
          'Destination order differs',
        );
        // Once the move has been recorded, neither history traversal should
        // request a projection of every note from the repository.
        const repo = binding.workspace.repository;
        Object.defineProperty(repo, 'readStructure', {
          get() {
            throw Error('History requested the entire structure.');
          },
        });
        const generation = c.state.snapshot.window?.generation;
        check(generation !== undefined, 'Missing catalog generation');
        const deep = await repo.readHistoryItem?.(
          uuid(chain + depth),
          generation,
          true,
        );
        check(
          deep?.kind === 'note' &&
            deep.location?.scope === 'live' &&
            deep.location.itemId === uuid(chain + depth - 1),
          'History did not resolve the off-screen deep note',
        );
        await step('undo large move through controller', async () => {
          check(await c.undoRemove(), c.state.error);
        });
        check(c.state.redoAction === 'Move', 'Large Undo did not record Redo');
        check(
          (await db.orders.get([epoch, uuid(1)])) === undefined,
          'Undo left destination children',
        );
        check(
          (await db.orders.get([epoch, uuid(0)]).then((o) => o?.ids.join())) ===
            Array.from({ length: width * 2 }, (_, i) => uuid(width + i)).join(),
          'Undo did not restore source order',
        );
        await step('redo large move through controller', async () => {
          check(await c.redo(), c.state.error);
        });
        check(
          (await db.orders.get([epoch, uuid(1)]).then((o) => o?.ids.join())) ===
            ids.join(),
          'Redo destination order differs',
        );
        check(
          (await db.receipts.where('epoch').equals(epoch).count()) === 3,
          'Structural history generated extra receipts',
        );
      } finally {
        c.dispose();
        binding.workspace.close();
      }
      const reopened = new CatalogDatabase(name);
      try {
        const matching = await reopened.orders.get([epoch, uuid(1)]);
        check(matching?.ids.length === width, 'Reopen lost exact destination');
        const first = await reopened.sources.get([epoch, uuid(width)]);
        check(first?.markdown === source(width), 'Reopen lost exact Markdown');
      } finally {
        reopened.close();
      }
    } else {
      async function open() {
        const workspace = await step('open local catalog profile', () =>
          openLocalCatalog(new AbortController().signal),
        );
        const c = new WorkspaceController(workspace.repository);
        let activating: number | undefined;
        const label = 'activate Trash cleanup and rebind';
        const unsubscribe = c.subscribe(({ operation }) => {
          if (operation === 'save' && activating === undefined) {
            activating = performance.now();
            console.info(JSON.stringify({ phase: 'start', label }));
          }
          if (operation === null && activating !== undefined) {
            console.info(
              JSON.stringify({
                phase: 'end',
                label,
                ms: performance.now() - activating,
              }),
            );
            activating = undefined;
          }
        });
        try {
          await step('open first editable Root window', async () => {
            check(await c.start(), c.state.error);
            check(
              c.state.snapshot.window?.epoch === epoch &&
                c.state.snapshot.window.order.length === width,
              'Startup altered live Root',
            );
          });
          await step('complete background Trash cleanup', async () => {
            workspace.attachController(c);
            await workspace.retention;
          });
        } finally {
          unsubscribe();
          c.dispose();
          workspace.close();
        }
      }
      await open();
      const {
        overdue,
        protectedLeaf,
        youngerLeaf,
        expiredBranch,
        expiredEnd,
        detached,
      } = fixtureData;
      const removed = expiredEnd - expiredBranch;
      if (interrupt) {
        check(resume, 'Expected a renderer interruption');
        check(
          (await db.sources.get([epoch, uuid(protectedLeaf)]))?.markdown ===
            savedText(protectedLeaf) &&
            (await db.sources.where('epoch').equals(epoch).count()) ===
              total - removed,
          'Incorrect source retention',
        );
        console.info(JSON.stringify({ removed }));
      }
      const after = await db.manifest.get('active');
      check(
        after?.items === total - removed &&
          after.purges === total + removed &&
          after.drafts === draftCount &&
          after.sequence > 0 &&
          after.sequence ===
            (await db.receipts.where('epoch').equals(epoch).count()),
        `Sweep counts or journal differ: ${JSON.stringify(after)}`,
      );
      const receipts = await db.receipts.where('epoch').equals(epoch).toArray();
      const ids = receipts.flatMap(({ command }) =>
        command.change.kind === 'retention' ? command.change.removed : [],
      );
      check(
        ids.length === removed && new Set(ids).size === removed,
        'Repeated or missing retirement',
      );
      const kept = [overdue, protectedLeaf, youngerLeaf, detached];
      const records = await db.headers.bulkGet(
        kept.map((i) => [epoch, uuid(i)]),
      );
      check(
        records.every((r, i) => r?.id === uuid(kept[i])),
        'Sweep removed protected or young note',
      );
      check(
        records.at(-1)?.restoreIndex === 7 &&
          records.at(-1)?.restoreParentId === null,
        'Sweep did not remove only the dangling pointer',
      );
      check(
        after.groups?.[0].itemIds.join() ===
          [uuid(protectedLeaf), uuid(width)].join() &&
          after.undoDeleteIds.join() === uuid(detached),
        'Sweep did not prune exact references',
      );
      check(
        (await db.drafts
          .get([epoch, uuid(protectedLeaf)])
          .then((d) => d?.markdown)) === 'Draft 0 雪',
        'Sweep lost protected source',
      );
      for (let start = expiredBranch; start < expiredEnd; start += 512) {
        const ids = Array.from(
          { length: Math.min(512, expiredEnd - start) },
          (_, i) => uuid(start + i),
        );
        const keys = ids.map((id): [string, string] => [epoch, id]);
        const headers = await db.headers.bulkGet(keys);
        const sources = await db.sources.bulkGet(keys);
        const purges = await db.tombstones.bulkGet(keys);
        check(
          headers.every((h) => h === undefined) &&
            sources.every((s) => s === undefined) &&
            purges.every((p, i) => p?.id === ids[i] && p.purgedAt !== 0),
          'Sweep omitted or mismatched exact deletion facts',
        );
      }
      await open();
      check(
        JSON.stringify(await db.manifest.get('active')) ===
          JSON.stringify(after),
        'Reopen repeated cleanup',
      );
    }
    return {
      total,
      width,
      fanOut: width * 2,
      depth,
      drafts: draftCount,
      bytes: initial.bytes,
    };
  } finally {
    db.close();
  }
}

declare global {
  interface Window {
    shapeAudit: typeof audit;
  }
}

window.shapeAudit = audit;
