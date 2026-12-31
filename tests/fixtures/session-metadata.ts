import { sessionWindows } from '../../src/lib/catalog/session-windows';
import { ScratchtreeDatabase } from '../../src/lib/sync/database-core';
import { DexieRepository } from '../../src/lib/sync/repository';
import { PersistentSession } from '../../src/lib/sync/session';
import { WorkspaceController } from '../../src/lib/workspace/controller';

function check(value: unknown, reason: string): asserts value {
  if (!value) throw Error(reason);
}

const changed = 'The captured metadata operation changed.';
async function reject(
  write: () => Promise<unknown>,
  reason: string,
  expected = 'structure_changed',
) {
  try {
    await write();
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === expected ||
        ('code' in error && error.code === expected))
    )
      return;
    throw error;
  }
  throw Error(reason);
}

// Pause immediately before a real transaction starts so the peer wins the
// intended race deterministically. All reads and writes still use IndexedDB.
async function interleave(
  db: ScratchtreeDatabase,
  phase: 'preserve' | 'commit',
  peer: () => Promise<void>,
  run: () => Promise<unknown>,
) {
  const original = db.transaction;
  let fired = false;
  db.transaction = new Proxy(original, {
    apply(target, receiver, args) {
      const [mode, tables] = args;
      if (
        !fired &&
        mode === 'rw' &&
        Array.isArray(tables) &&
        tables.includes(db.pending) &&
        tables.includes(db.notes) === (phase === 'commit')
      ) {
        fired = true;
        return peer().then(() => Reflect.apply(target, receiver, args));
      }
      return Reflect.apply(target, receiver, args);
    },
  });
  try {
    await run();
    check(fired, 'Missed transaction interleaving');
  } finally {
    db.transaction = original;
  }
}

export async function exercise(scenario: string) {
  const name = 'synthetic-metadata-' + crypto.randomUUID();
  const files = {
    chooseRead: async () => null,
    chooseWrite: async () => null,
    writeSafety: async () => {},
  };
  const db = new ScratchtreeDatabase({ name });
  const peer = new DexieRepository(db, files, undefined, true);
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  await peer.loadWorkspace();
  const epoch = peer.viewEpoch!;
  for (const id of [first, second])
    await peer.captureItem({
      id,
      markdown: 'Original ' + id,
      location: { scope: 'live', itemId: null },
      draft: { key: 'compose', revision: 0 },
    });
  await peer.setItemDone(second, true);
  const session = await PersistentSession.open({
    localName: name,
    files,
    databaseUrl: '',
    present: sessionWindows,
  });
  const view = session.repository;
  const controller = new WorkspaceController(view);
  const sequence = async () => (await db.device.get('intent-sequence'))?.value;
  const read = (id: string) => db.notes.get([epoch, id]);
  try {
    check(await controller.start(), controller.state.error);
    check(controller.state.snapshot.window, 'Expected a projected Session');
    const op = crypto.randomUUID();
    if (scenario === 'preserve-abort') {
      const fail = () => {
        throw Error('Injected preservation failure');
      };
      const retry = () => peer.setItemColor(first, 'red', op);
      db.pending.hook('creating', fail);
      try {
        await reject(
          retry,
          'Expected preservation abort',
          'Injected preservation failure',
        );
      } finally {
        db.pending.hook('creating').unsubscribe(fail);
      }
      check(!(await db.pending.count()), 'Preservation did not abort');
      await view.setItemColor(first, 'blue');
      await reject(retry, 'Rebased an aborted request onto a new color');
      check(
        (await read(first))?.color === 'blue',
        'Lost peer after preservation failure',
      );
      return;
    }
    if (scenario === 'identity') {
      await view.setItemsDone([first, second], true, op);
      const saved = await sequence();
      await reject(
        () => view.setItemsDone([second, first], true, op),
        'Changed order reused the operation',
        changed,
      );
      await reject(
        () => view.setItemDone(first, false, op),
        'Changed targets reused the operation',
        changed,
      );
      await reject(
        () => view.setItemColor(first, 'red', op),
        'Changed field reused the operation',
        changed,
      );
      await reject(
        () => view.setItemsDone([first, second], false, op),
        'Changed value reused the operation',
        changed,
      );
      check((await sequence()) === saved, 'Divergence created a receipt');
      return;
    }
    if (scenario === 'epoch') {
      await view.setItemColor(first, 'blue', op);
      const next = crypto.randomUUID();
      await db.libraries.put({ id: 'local', epoch: next });
      await db.notes.put({
        ...(await read(first))!,
        epoch: next,
        color: 'red',
      });
      check(await controller.refreshFromRepository(), controller.state.error);
      check(view.viewEpoch === next, 'Replacement did not take effect');
      await reject(
        () => view.setItemColor(first, 'blue', op),
        'Operation crossed epochs',
        changed,
      );
      check(
        (await db.notes.get([next, first]))?.color === 'red',
        'Replacement changed',
      );
      return;
    }
    if (scenario === 'journal') {
      const retained = new DexieRepository(db, files);
      await retained.loadWorkspace();
      await retained.setItemColor(first, 'blue', op);
      const [pending] = await db.pending.toArray();
      check(
        pending?.localApplied && (await db.witnesses.get(pending.id)),
        'Missing pending witness',
      );
      await db.notes.update([epoch, first], { color: 'red' });
      await reject(
        () => retained.setItemColor(first, 'blue', op),
        'Retry replaced peer with a new witness',
      );
      check((await read(first))?.color === 'red', 'Lost peer color');
      check(
        (await db.pending.count()) === 1 && (await db.witnesses.count()) === 1,
        'Retry changed the journal',
      );
      return;
    }
    if (scenario === 'applied-race' || scenario === 'changed-race') {
      const retained = new DexieRepository(db, files);
      await retained.loadWorkspace();
      const other = new DexieRepository(
        new ScratchtreeDatabase({ name }),
        files,
      );
      try {
        await other.loadWorkspace();
        const write = () => retained.setItemColor(first, 'red', op);
        await interleave(
          db,
          'commit',
          async () => {
            // The ordinary writer can complete the existing pending command.
            await other.setItemColor(first, 'red');
            if (scenario === 'changed-race')
              await other.setItemColor(first, null);
          },
          async () => {
            if (scenario === 'changed-race')
              await reject(
                write,
                'Overwrote a later change to the original field value',
              );
            else await write();
          },
        );
        const expected = scenario === 'applied-race' ? 'red' : null;
        check((await read(first))?.color === expected, 'Lost the peer outcome');
        check(
          (await db.pending.count()) === (expected ? 1 : 2),
          'An extra shared intent was created',
        );
      } finally {
        other.close();
      }
      return;
    }
    if (
      [
        'abort',
        'abort-peer',
        'retired',
        'fresh',
        'retire-race',
        'two-aborts',
        'cleanup',
      ].includes(scenario)
    ) {
      const abort = async (id: string) => {
        const fail = () => {
          throw Error('Injected local abort');
        };
        db.notes.hook('updating', fail);
        try {
          await reject(
            () => peer.setItemColor(first, 'red', id),
            'Expected local abort',
            'Injected local abort',
          );
        } finally {
          db.notes.hook('updating').unsubscribe(fail);
        }
        check((await read(first))?.color === null, 'Aborted write leaked');
      };
      await abort(op);
      const [original] = await db.pending.toArray();
      check(original && !original.localApplied, 'Missing aborted intent');
      const otherOp = crypto.randomUUID();
      if (scenario === 'fresh') {
        await view.setItemColor(first, 'blue');
        await view.setItemColor(first, 'red', otherOp);
        const saved = await sequence();
        await view.setItemColor(first, 'red', otherOp);
        check(
          (await sequence()) === saved && (await read(first))?.color === 'red',
          'Fresh command was poisoned',
        );
        check(
          JSON.stringify(await db.pending.get(original.id)) ===
            JSON.stringify(original),
          'Fresh command changed another pending row',
        );
        return;
      }
      if (scenario === 'two-aborts') {
        await abort(otherOp);
        check(
          (await db.pending.count()) === 2,
          'Two operations used one pending identity',
        );
        await peer.setItemColor(first, 'red', op);
        check(
          !(await db.pending.get(original.id)) &&
            (await db.pending.count()) === 1,
          'The wrong intent was settled',
        );
        return;
      }
      if (scenario === 'retire-race') {
        const retained = new DexieRepository(db, files);
        await retained.loadWorkspace();
        await interleave(
          db,
          'preserve',
          () => db.pending.delete(original.id),
          () => retained.setItemColor(first, 'red', otherOp),
        );
        check(
          !(await db.pending.get(original.id)) &&
            !(await db.witnesses.get(original.id)),
          'Fresh write resurrected a retired identity',
        );
        check((await read(first))?.color === 'red', 'Fresh write was lost');
        return;
      }
      if (scenario === 'cleanup') {
        await view.setItemColor(first, 'blue');
        const fail = () => {
          throw Error('Injected cleanup failure');
        };
        db.pending.hook('deleting', fail);
        const retry = () => peer.setItemColor(first, 'red', op);
        try {
          await reject(
            retry,
            'Unexpected stale write',
            'Injected cleanup failure',
          );
        } finally {
          db.pending.hook('deleting').unsubscribe(fail);
        }
        check(await db.pending.get(original.id), 'Missed cleanup fault');
        await reject(retry, 'Cleanup replay wrote stale metadata');
        check(
          !(await db.pending.get(original.id)) &&
            (await read(first))?.color === 'blue',
          'Failed to clean up a rejected operation',
        );
        return;
      }
      if (scenario === 'retired') {
        // A second writer finishes the same request and settles the journal.
        // Its later color change must survive the original caller's Retry.
        await view.setItemColor(first, 'red');
        await view.setItemColor(first, 'blue');
        await reject(
          () => peer.setItemColor(first, 'red', op),
          'Recreated retired pending write',
        );
        check((await read(first))?.color === 'blue', 'Lost newer color');
      } else if (scenario === 'abort-peer') {
        await view.setItemColor(first, 'blue');
        await reject(
          () => peer.setItemColor(first, 'red', op),
          'Aborted retry overwrote peer',
        );
        check(
          (await read(first))?.color === 'blue',
          'Lost post-abort peer color',
        );
        check(
          !(await db.pending.count()),
          'Rejected retry left an unapplied intent',
        );
      } else {
        await peer.setItemColor(first, 'red', op);
        check((await read(first))?.color === 'red', 'Exact retry failed');
      }
      return;
    }
    const color = scenario === 'rebind';
    const group = scenario === 'group';
    const method = color
      ? 'setItemColor'
      : group
        ? 'setItemsDone'
        : 'setItemDone';
    const original = view[method].bind(view);
    // Drop the acknowledgment after the actual IndexedDB transaction settled.
    Object.assign(view, {
      [method]: async (...args: unknown[]) => {
        await Reflect.apply(original, view, args);
        throw Error('Lost metadata acknowledgment');
      },
    });
    const result = color
      ? await controller.setItemColor(first, 'blue')
      : group
        ? await controller.setNotesDone([first, second], true)
        : await controller.setNoteDone(first, true);
    check(
      !result &&
        controller.state.error.includes('Lost metadata acknowledgment'),
      'Missed the lost acknowledgment',
    );
    Object.assign(view, { [method]: original });
    check(
      color ? (await read(first))?.color === 'blue' : (await read(first))?.done,
      'Missing committed outcome',
    );
    check(
      !(await db.pending.count()) && !(await db.witnesses.count()),
      'Local settlement did not retire receipts',
    );
    if (color) {
      await peer.setItemColor(first, 'red');
      // Replace the repository over the same database and epoch, as a
      // transport rebind does, without opening a cloud connection.
      const reopened = new DexieRepository(db, files, undefined, true);
      await reopened.loadWorkspace();
      (session as unknown as { bind(repo: DexieRepository): void }).bind(
        reopened,
      );
      check(await controller.refreshFromRepository(), controller.state.error);
    } else if (scenario === 'exact') {
      await peer.setItemColor(first, 'red');
    } else {
      // The second member was already done when the group command committed.
      await peer.setItemDone(group ? second : first, false);
    }
    const before = await sequence();
    const retried = color
      ? await controller.retryMutation()
      : await controller.retryCompletion();
    check(
      retried === (scenario === 'exact'),
      'Wrong retry result: ' + scenario,
    );
    check((await sequence()) === before, 'Retry created a new receipt');
    if (scenario === 'exact') {
      const saved = controller.state.snapshot.items.find(
        (item) => item.id === first,
      );
      check(saved?.color === 'red' && saved.done, 'Lost unrelated peer field');
    } else if (color) {
      check((await read(first))?.color === 'red', 'Retry replaced peer color');
    } else {
      check(
        (await read(group ? second : first))?.done === false,
        'Retry replaced peer completion',
      );
    }
  } finally {
    controller.dispose();
    session.close();
    await db.delete();
  }
}
