import { sessionWindows } from '../../src/lib/catalog/session-windows';
import { ScratchtreeDatabase } from '../../src/lib/sync/database';
import { SyncEngine } from '../../src/lib/sync/engine';
import type { IntentWitness } from '../../src/lib/sync/intents';
import { DexieRepository } from '../../src/lib/sync/repository';
import { sessionWriteQueue } from '../../src/lib/sync/repository-facade';
import type { SyncState } from '../../src/lib/sync/service-types';
import type { OrderRow, PurgeRow, SharedItem } from '../../src/lib/sync/types';
import { WorkspaceController } from '../../src/lib/workspace/controller';

const id = '00000000-0000-4000-8000-000000000001';
const libraryId = 'synthetic-pair';
const lost = 'Left **draft** 🌲\r\n  preserved  ';
const winner = 'Right _revision_';
const files = {
  chooseRead: async () => null,
  chooseWrite: async () => null,
  writeSafety: async () => {},
};

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw Error(message);
}

// Only the shared rows travel. The test chooses an explicit server outcome
// and delivers it independently of REST confirmation on either device.
function remote(trash: boolean) {
  const epoch = crypto.randomUUID();
  const notes: SharedItem[] = [
    {
      id,
      epoch,
      kind: 'note',
      markdown: 'original',
      done: false,
      color: null,
      createdAt: 1,
      updatedAt: 1,
      placement: {
        parentId: null,
        deletedAt: trash ? 2 : null,
        restoreParentId: null,
        restoreIndex: trash ? 0 : null,
      },
    },
  ];
  const scope = trash ? 'trash' : 'live';
  const orders: OrderRow[] = [
    { id: 'root:' + scope, parentId: null, scope, epoch, ids: [id] },
  ];
  const purges: PurgeRow[] = [];
  const witnesses: IntentWitness[] = [];
  const rows = {
    libraries: [{ id: libraryId, epoch }],
    notes,
    orders,
    purges,
    witnesses,
  };
  let drop = false;
  let witnessRead = false;
  const fetch: typeof window.fetch = async (input) => {
    const [, , table, raw] = new URL(String(input)).pathname.split('/');
    const collection = rows[table as keyof typeof rows];
    if (!raw) return Response.json(collection);
    const key = decodeURIComponent(raw);
    const target = key.startsWith('[') ? JSON.parse(key)[1] : key;
    const row = collection.find((entry) => entry.id === target);
    if (drop && table === 'witnesses' && row) witnessRead = true;
    if (drop && witnessRead && table === 'notes' && row) {
      drop = false;
      throw new TypeError('Lost the outcome reply after reading the witness');
    }
    return row ? Response.json(row) : new Response(null, { status: 404 });
  };
  return {
    rows,
    fetch,
    dropOutcome() {
      drop = true;
    },
    get dropped() {
      return witnessRead && !drop;
    },
    async publish(db: ScratchtreeDatabase) {
      rows.notes = await db.notes.toArray();
      rows.orders = await db.orders.toArray();
      rows.purges = await db.purges.toArray();
    },
    async admit(db: ScratchtreeDatabase) {
      rows.witnesses.push(...(await db.witnesses.toArray()));
    },
    async deliver(db: ScratchtreeDatabase) {
      await db.transaction(
        'rw',
        [db.notes, db.orders, db.purges, db.libraries],
        async () => {
          await db.libraries.bulkPut(rows.libraries);
          await db.notes.clear();
          await db.notes.bulkPut(rows.notes);
          await db.orders.clear();
          await db.orders.bulkPut(rows.orders);
          await db.purges.bulkPut(rows.purges);
        },
      );
    },
  };
}

function device(server: ReturnType<typeof remote>, name = crypto.randomUUID()) {
  const db = new ScratchtreeDatabase({ name });
  Object.defineProperties(db, {
    cloudEnabled: { value: true },
    cloud: {
      value: {
        options: { databaseUrl: 'https://example.invalid' },
        currentUser: {
          getValue: () => ({
            isLoggedIn: true,
            accessToken: 'synthetic',
            accessTokenExpiration: new Date(Date.now() + 60000),
          }),
        },
      },
    },
  });
  const repository = new DexieRepository(db, files, libraryId);
  const view = sessionWindows(repository, () => repository);
  const controller = new WorkspaceController(view);
  const engine = new SyncEngine({
    db,
    repository,
    files,
    fetch: server.fetch,
    serialize: sessionWriteQueue(),
    onInvalidation: () => {},
  });
  let state: SyncState;
  engine.subscribe((next) => (state = next));
  return {
    db,
    controller,
    view,
    get status() {
      return state;
    },
    async start() {
      check(await controller.start(), controller.state.error);
      check(controller.state.snapshot.window, 'Expected a Session window');
    },
    async edit(markdown: string) {
      check(await controller.selectNote(id), controller.state.error);
      controller.editSource(markdown);
      check(await controller.flush(), controller.state.error);
      check(
        (await db.notes.toArray())[0].markdown === markdown,
        'Offline edit was not durable',
      );
    },
    async confirm() {
      await engine.retry();
      return state;
    },
    async pull() {
      await server.deliver(db);
      check(await controller.refreshFromRepository(), controller.state.error);
    },
    close() {
      controller.dispose();
      view.workspaceIndex?.dispose();
      engine.close();
      repository.close();
    },
  };
}

type Device = ReturnType<typeof device>;
type Server = ReturnType<typeof remote>;

async function restoreBeforePurge(server: Server, left: Device, right: Device) {
  const a = left.controller,
    b = right.controller;
  const captured = a.capturePurge(
    id,
    await left.view.readStructure!(a.state.snapshot.window!.generation),
  );
  check(await b.restoreItem(id), b.state.error);
  await server.publish(right.db);
  await server.admit(right.db);
  check(
    (await right.confirm()).state === 'up-to-date',
    'Peer restore not confirmed',
  );
  await left.pull();
  check(!(await a.purgeItem(captured)), 'Deleted the restored note');
  check(a.state.mutationRetry, 'Missing captured purge Retry');
  check(!(await a.retryMutation()), 'Retry deleted the restored note');
  check(!(await left.db.purges.count()), 'Created a stale tombstone');
  check(
    !(await left.db.pending.toArray()).some(
      (p) => p.command.kind === 'purgeItem',
    ),
    'Queued a stale purge',
  );
  check(await a.openLocation({ scope: 'live', itemId: null }), a.state.error);
  return a.sourceFor(id);
}

async function editBoth(server: Server, left: Device, right: Device) {
  const a = left.controller,
    b = right.controller;
  await Promise.all([left.edit(lost), right.edit(winner)]);
  check(await a.setNoteDone(id, true), a.state.error);
  check(await b.setItemColor(id, 'teal'), b.state.error);
  const [local] = await left.db.notes.toArray();
  const [peer] = await right.db.notes.toArray();
  check(
    local.done && local.color === null && !peer.done && peer.color === 'teal',
    'Offline metadata leaked between caches',
  );
  server.rows.notes = [{ ...peer, done: local.done }];
}

async function editBeforePurge(server: Server, left: Device, right: Device) {
  const b = right.controller;
  await left.edit(lost);
  check(await b.purgeSelection([id]), b.state.error);
  await server.publish(right.db);
  check(
    !server.rows.notes.length && server.rows.purges[0]?.id === id,
    'Missing peer tombstone',
  );
  // A delayed pre-purge row can coexist with the permanent deletion.
  server.rows.notes = await left.db.notes.toArray();
}

export async function exercise(scenario: 'conflict' | 'purge' | 'restore') {
  const server = remote(scenario !== 'conflict');
  const leftName = crypto.randomUUID();
  let left = device(server, leftName);
  const right = device(server);
  try {
    for (const client of [left, right]) {
      await server.deliver(client.db);
      await client.start();
      check(
        (await client.confirm()).state === 'up-to-date',
        'Initial view not confirmed',
      );
    }
    if (scenario !== 'conflict') {
      for (const c of [left.controller, right.controller])
        check(
          await c.openLocation({ scope: 'trash', itemId: null }),
          c.state.error,
        );
    }
    if (scenario === 'restore')
      return await restoreBeforePurge(server, left, right);
    if (scenario === 'conflict') await editBoth(server, left, right);
    else await editBeforePurge(server, left, right);
    await server.admit(left.db);
    await server.admit(right.db);
    if (scenario === 'conflict') {
      const pending = await left.db.pending.toArray();
      check(pending.length === 2, 'Expected source and completion intents');
      const previous = left.status.lastConfirmed;
      server.dropOutcome();
      const interrupted = await left.confirm();
      check(
        server.dropped &&
          interrupted.state !== 'up-to-date' &&
          interrupted.lastConfirmed === previous,
        'Lost reply confirmed the edit',
      );
      left.close();
      left = device(server, leftName);
      await left.start();
      check(
        JSON.stringify(await left.db.pending.toArray()) ===
          JSON.stringify(pending),
        'Retry changed durable intent identities',
      );
      check(
        left.controller.sourceFor(id) === lost,
        'Offline edit did not reopen',
      );
      const waiting = await left.confirm();
      check(
        waiting.issue === 'syncIncoming' &&
          waiting.lastConfirmed === null &&
          !(await left.db.pending.count()),
        'Stale cache confirmed or original writes still pending',
      );
    }
    for (const client of [left, right]) {
      await client.pull();
      const state = await client.confirm();
      check(
        state.state === 'up-to-date',
        'Did not confirm the delivered view: ' + JSON.stringify(state),
      );
      check(!(await client.db.pending.count()), 'Unresolved local writes');
      const page = client.controller.state.snapshot;
      if (scenario === 'conflict') {
        check(
          page.items[0]?.markdown === winner &&
            page.items[0]?.done &&
            page.items[0]?.color === 'teal',
          'Missing winning source or independently saved metadata',
        );
        check(
          client.controller.sourceFor(id) === winner,
          'Stale editor buffer',
        );
      } else {
        check(
          !page.items.length &&
            page.window?.trash.length === 0 &&
            !client.controller.sourceFor(id),
          'Stale edit resurrected a purged note',
        );
      }
    }
    left.close();
    left = device(server, leftName);
    await left.start();
    const reopened = await left.confirm();
    check(
      reopened.state === 'up-to-date' && reopened.recoveries === 1,
      'Missing recovery notice after reopening',
    );
    const recovery = await left.db.recovery.toArray();
    check(
      recovery.length === 1 &&
        recovery[0].kind === 'source' &&
        recovery[0].reason === 'rejected' &&
        recovery[0].itemId === id &&
        recovery[0].markdown === lost,
      'Missing or duplicate losing source after restart',
    );
    check(!(await right.db.recovery.count()), 'Unexpected peer recovery');
    return left.controller.sourceFor(id);
  } finally {
    left.close();
    right.close();
    await Promise.all([left.db.delete(), right.db.delete()]);
  }
}
