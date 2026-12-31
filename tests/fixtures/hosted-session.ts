import { WorkspaceController } from '../../src/lib/workspace/controller';
import { sessionWindows } from '../../src/lib/catalog/session-windows';
import { PersistentSession } from '../../src/lib/sync/session';
import {
  ScratchtreeDatabase,
  type DatabaseOptions,
} from '../../src/lib/sync/database';
import { groupRowId } from '../../src/lib/sync/group-metadata';
import type { RecoveryRecord } from '../../src/lib/sync/backup';
import {
  type ArchivedIntent,
  readActivation,
} from '../../src/lib/sync/detached';
import { digest, libraryIdForUser } from '../../src/lib/sync/intents';
import {
  readRemoteRow,
  readRemoteEpochRows,
  witnessMatches,
} from '../../src/lib/sync/confirmation';
import type { SyncState } from '../../src/lib/sync/service-types';
/** Explicit manual exercise; the server and user are pinned by its private runner.
 * Only the test replaces OTP/preflight with the existing disposable demo flow. */
export async function run(config: {
  databaseUrl: string;
  demoEmail: string;
  attachedConflict: boolean;
}) {
  if (
    config.databaseUrl !== 'https://zjf0aymuw.dexie.cloud' ||
    !config.demoEmail.endsWith('@demo.local') ||
    location.origin !== 'http://127.0.0.1:4672'
  )
    throw Error('Disposable configuration required.');
  const prefix = 'task4-managed-' + crypto.randomUUID(),
    name = 'Synthetic ' + prefix;
  let id = '';
  let recovery = '';
  const controllers = new Map<PersistentSession, WorkspaceController>();
  const files = {
    chooseRead: async () => null,
    chooseWrite: async () => null,
    writeSafety: async () => {},
    chooseRecoveryWrite: async (chunks: AsyncIterable<string>) => {
      recovery = '';
      for await (const part of chunks) recovery += part;
      return 'saved';
    },
  };
  let a: PersistentSession | undefined, b: PersistentSession | undefined;
  const dbs = new Map<string, ScratchtreeDatabase>();
  let epoch = '',
    libraryId = '',
    loggedOut = false,
    signIns = 0;
  const stage = (s: string) => console.log('task4-managed: ' + s);
  let admitted = false;
  let withholdProof = false;
  let missedProofs = 0;
  const paused = new Set<ScratchtreeDatabase>();
  function account(db: ScratchtreeDatabase) {
    const { userId, isLoggedIn, email } = db.cloud.currentUser.getValue();
    if (
      !isLoggedIn ||
      !userId ||
      (email !== config.demoEmail && userId !== config.demoEmail)
    )
      throw Error('Missing demo binding.');
    return libraryIdForUser(userId);
  }
  function evidence(db: ScratchtreeDatabase) {
    const { accessToken, isLoggedIn } = db.cloud.currentUser.getValue();
    if (!isLoggedIn || !accessToken) throw Error('Missing synthetic proof.');
    return { databaseUrl: config.databaseUrl, token: accessToken };
  }
  const open = async (mac: string) => {
    const session = await PersistentSession.open({
      present: sessionWindows,
      databaseUrl: config.databaseUrl,
      accountCheckUrl: 'https://example.invalid/preflight',
      files,
      localName: prefix + mac + 'plain',
      cloudName: prefix + mac + 'cloud',
      fetch: async (input, init) => {
        if (String(input) === 'https://example.invalid/preflight')
          return Response.json({ exists: true });
        const discard = withholdProof;
        const response = await fetch(input, init);
        if (discard || withholdProof) {
          // Finish the real authenticated read, then lose the response
          // before the Session can confirm any pending operation.
          await response.arrayBuffer();
          if (response.ok && mac === 'A') missedProofs++;
          throw new TypeError('Synthetic lost confirmation.');
        }
        return response;
      },
      createDatabase: (opts: DatabaseOptions) => {
        // The conflict case controls SDK delivery explicitly. Both clients
        // still authenticate, journal, and confirm through the real Session.
        const db = new ScratchtreeDatabase(
          config.attachedConflict ? { ...opts, automaticSync: false } : opts,
        );
        dbs.set(opts.name, db);
        if (opts.databaseUrl) {
          if (config.attachedConflict) {
            const sync = db.cloud.sync.bind(db.cloud);
            db.cloud.sync = async (options) => {
              if (paused.has(db))
                throw Error('Waiting for controlled delivery.');
              return sync(options);
            };
          }
          if (mac === 'A') {
            const logout = db.cloud.logout.bind(db.cloud);
            db.cloud.logout = async (options) => {
              await logout(options);
              loggedOut = !db.cloud.currentUser.getValue().isLoggedIn;
            };
          }
          const login = db.cloud.login.bind(db.cloud);
          db.cloud.login = async (hints) => {
            if (
              hints?.grant_type !== 'otp' ||
              hints.intent !== 'login' ||
              hints.email !== config.demoEmail
            )
              throw Error('Unexpected test authentication request.');
            await login({ grant_type: 'demo', email: config.demoEmail });
            signIns++;
            const k = await account(db);
            if (libraryId && k !== libraryId)
              throw Error('Unexpected demo binding.');
            libraryId = k;
            // Refuse the very first join before Session can write anything if an existing run
            // already owns the product library ID for this synthetic account.
            if (signIns === 1) {
              await db.cloud.sync({ purpose: 'pull', wait: true });
              if (
                (await db.libraries.count()) ||
                (await db.notes.count()) ||
                (await db.orders.count()) ||
                (await db.purges.count()) ||
                (await db.witnesses.count()) ||
                (await readRemoteRow(evidence(db), 'libraries', k))
              )
                throw Error(
                  'Existing disposable session library: refusing to touch it.',
                );
              admitted = true;
            }
          };
        }
        return db;
      },
    });
    const editor = new WorkspaceController(session.repository);
    controllers.set(session, editor);
    session.attachController(editor);
    if (!(await editor.start()) || !editor.state.snapshot.window)
      throw Error('Expected the windowed editor.');
    return session;
  };
  function close(session: PersistentSession) {
    controllers.get(session)?.dispose();
    controllers.delete(session);
    session.close();
  }
  const current = (s: PersistentSession) =>
    controllers.get(s)!.state.snapshot.items.find((item) => item.id === id);
  const signin = async (s: PersistentSession) => {
    s.auth.showSignIn();
    const generation = controllers.get(s)!.state.cacheGeneration;
    await s.auth.submitEmail(config.demoEmail);
    if (s.auth.state.phase !== 'signed-in')
      throw Error(
        'Integration sign-in failed: ' +
          s.auth.state.phase +
          ' ' +
          s.auth.state.error,
      );
    if (controllers.get(s)!.state.cacheGeneration !== generation + 1)
      throw Error('Editor did not adopt cloud session.');
  };
  async function confirmed(s: PersistentSession) {
    let state!: SyncState;
    const off = s.sync.subscribe((x) => (state = x));
    try {
      // A subscriber may initially receive the previous write's status.
      const until = Date.now() + 24000;
      await s.sync.retry();
      while (state.state !== 'up-to-date' && Date.now() < until) {
        await s.sync.retry();
        await new Promise((r) => setTimeout(r, 250));
      }
      if (state.state !== 'up-to-date')
        throw Error('Integrated server evidence timed out: ' + state.state);
    } finally {
      off();
    }
  }
  const edit = async (s: PersistentSession, text: string) => {
    const view = controllers.get(s)!;
    if (!(await view.selectNote(id)))
      throw Error('Cannot select synthetic note.');
    view.editSource(text);
    if (!(await view.flush()) || current(s)?.markdown !== text)
      throw Error('Editor did not save.');
  };
  async function detach(session: PersistentSession) {
    loggedOut = false;
    await session.auth.signOut();
    const detached = await readActivation(dbs.get(prefix + 'Aplain')!);
    if (
      session.auth.state.authenticated ||
      !loggedOut ||
      detached.mode !== 'detached' ||
      detached.cleanupNeeded
    )
      throw Error(
        'Sign-out barrier did not finish: ' + session.auth.state.error,
      );
  }
  function verifyConflict(text: string) {
    const archive = JSON.parse(recovery);
    if (
      !archive.archived.some(
        ({ reason, intent, account }: ArchivedIntent) =>
          reason === 'detached-conflict' &&
          account === libraryId &&
          intent.epoch === epoch &&
          intent.command.kind === 'saveItemSource' &&
          intent.command.id === id &&
          intent.command.markdown === text,
      )
    )
      throw Error('Missing exact archived command.');
    if (
      archive.format !== 'scratchtree-recovery' ||
      !archive.recovery.some(
        (record: RecoveryRecord) =>
          record.kind === 'source' &&
          record.itemId === id &&
          record.originEpoch === epoch &&
          record.reason === 'detached-conflict' &&
          record.markdown === text,
      )
    )
      throw Error('Missing exact archived conflict.');
  }
  const failures: unknown[] = [];
  try {
    stage('fresh local synthetic note');
    a = await open('A');
    const editor = controllers.get(a)!;
    editor.editSource(name);
    const capture = editor.submit('compose');
    id = capture.capture!.id;
    if (!(await capture.saved))
      throw Error('Failed to capture synthetic note.');
    const plain = dbs.get(prefix + 'Aplain')!;
    epoch = (await plain.libraries.get('local'))!.epoch;
    stage('existing demo authentication and first seed');
    await signin(a);
    stage('wait for independently confirmed first seed');
    await confirmed(a);
    stage('second editor adopts initial cloud notes');
    b = await open('B');
    await signin(b);
    if (current(b)?.markdown !== name)
      throw Error('Second client did not receive seed.');
    stage('first editor reloads attached cache');
    close(a);
    a = await open('A');
    if (!a.auth.state.authenticated || current(a)?.markdown !== name)
      throw Error('Attached cold session lost credential.');
    if (config.attachedConflict) await race(a, b);
    else await detached(a, b);
  } catch (error) {
    failures.push(error);
  } finally {
    for (const session of controllers.keys()) close(session);
    if (admitted && libraryId && epoch && id)
      await cleanRemote().catch((error) => failures.push(error));
    await Promise.all(
      [...dbs.values()].map(async (db) => {
        db.close();
        await db.delete().catch((error) => failures.push(error));
      }),
    );
  }
  if (failures.length)
    throw Error(
      failures
        .map((e) =>
          e instanceof Error ? e.message : 'Synthetic session failure.',
        )
        .join(' / '),
    );

  async function race(first: PersistentSession, second: PersistentSession) {
    const firstText = 'First attached ' + name,
      secondText = 'Second attached ' + name;
    await Promise.all([confirmed(first), confirmed(second)]);
    const left = dbs.get(prefix + 'Acloud')!,
      right = dbs.get(prefix + 'Bcloud')!;
    withholdProof = true;
    paused.add(left);
    paused.add(right);
    await Promise.all([edit(first, firstText), edit(second, secondText)]);
    if (!(await controllers.get(first)!.setNoteDone(id, true)))
      throw Error('Completion failed.');
    const initial = await left.pending.toArray(),
      other = await right.pending.toArray();
    if (initial.length !== 2 || other.length !== 1)
      throw Error('Missing pending operations.');
    stage('both attached edits saved before delivery');
    async function deliver(db: ScratchtreeDatabase, writes: typeof initial) {
      paused.delete(db);
      await db.cloud.sync({ purpose: 'push', wait: true });
      for (const op of writes) {
        const witness = await readRemoteRow(evidence(db), 'witnesses', op.id);
        if (!witnessMatches(op, witness))
          throw Error(
            'Missing exact server admission for a concurrent operation.',
          );
      }
    }
    await deliver(left, initial);
    const misses = missedProofs;
    await first.sync.retry();
    if (missedProofs === misses || !(await left.pending.count()))
      throw Error('Missing confirmation did not preserve the operation.');
    await deliver(right, other);
    const state = async (db: ScratchtreeDatabase) => {
      const row = await readRemoteRow(evidence(db), 'notes', [epoch, id]);
      if (
        !row ||
        typeof row !== 'object' ||
        !('markdown' in row) ||
        (row.markdown !== firstText && row.markdown !== secondText) ||
        !('done' in row) ||
        row.done !== true ||
        (await readRemoteRow(evidence(db), 'purges', [epoch, id]))
      )
        throw Error(
          'Server lost competing sources or the independent completion.',
        );
      return row.markdown;
    };
    // Concurrent edits have no prescribed winner. Verify both admissions,
    // then use the independently read result to check both clients and recovery.
    const winning = await state(right);
    const losing = winning === firstText ? secondText : firstText;
    stage('verified all three witnesses and the independent completion');
    close(first);
    const reopened = await open('A');
    const cache = dbs.get(prefix + 'Acloud')!;
    if (
      (await digest(initial)) !== (await digest(await cache.pending.toArray()))
    )
      throw Error('Unconfirmed operations changed on restart.');
    withholdProof = false;
    await Promise.all(
      [cache, right].map((db) =>
        db.cloud.sync({ purpose: 'pull', wait: true }),
      ),
    );
    await Promise.all([confirmed(reopened), confirmed(second)]);
    for (const session of [reopened, second]) {
      const view = current(session);
      if (
        view?.markdown !== winning ||
        !view.done ||
        controllers.get(session)!.sourceFor(id) !== winning
      )
        throw Error('Attached editors disagree.');
    }
    if ((await cache.pending.count()) || (await right.pending.count()))
      throw Error('Unresolved operations after confirmation.');
    if ((await state(cache)) !== winning)
      throw Error('Server changed after convergence.');
    await (losing === firstText ? reopened : second).sync.exportRecovery();
    if (
      !JSON.parse(recovery).recovery.some(
        (row: RecoveryRecord) =>
          row.kind === 'source' &&
          row.itemId === id &&
          row.originEpoch === epoch &&
          row.markdown === losing &&
          row.reason === 'rejected',
      )
    )
      throw Error('Missing exact competing attached input.');
    stage(
      'verified attached editors, recovery of the losing edit, and resolved journals',
    );
  }
  async function detached(a: PersistentSession, b: PersistentSession) {
    stage('public logout after protected detach');
    await detach(a);
    close(a);
    const attempts = signIns;
    a = await open('A');
    if (
      a.auth.state.authenticated ||
      signIns !== attempts ||
      current(a)?.markdown !== name
    )
      throw Error('Detached restart lost the saved view.');
    if (!(await controllers.get(a)!.setNoteDone(id, true)))
      throw Error('Detached completion failed.');
    await edit(a, 'Local detached ' + name);
    stage('second editor makes competing source edit');
    await edit(b, 'Remote ' + name);
    await confirmed(b);
    stage('first editor reconciles without replacing competing source');
    await signin(a);
    const merged = current(a)!;
    if (merged.markdown !== 'Remote ' + name || !merged.done)
      throw Error('Unsafe integrated rejoin.');
    await confirmed(a);
    await b.sync.retry();
    const until = Date.now() + 12000;
    while (!current(b)?.done && Date.now() < until)
      await new Promise((resolve) => setTimeout(resolve, 100));
    const seen = current(b)!;
    if (!seen.done || seen.markdown !== merged.markdown)
      throw Error('Second client did not receive rejoin result.');
    const row = await readRemoteRow(
      evidence(dbs.get(prefix + 'Bcloud')!),
      'notes',
      [epoch, id],
    );
    if (
      !row ||
      typeof row !== 'object' ||
      !('markdown' in row) ||
      row.markdown !== seen.markdown ||
      !('done' in row) ||
      row.done !== true
    )
      throw Error('Server disagrees with the editors.');
    await a.sync.exportRecovery();
    verifyConflict('Local detached ' + name);
    stage(
      'verified both windowed editors, server state, and conflict recovery',
    );
    stage('returning stale detached editor after permanent deletion');
    await detach(a);
    close(a);
    a = await open('A');
    const staleText = 'Late detached ' + name;
    await edit(a, staleText);
    const peer = controllers.get(b)!;
    if (
      !(await peer.remove(id)) ||
      !(await peer.openLocation({ scope: 'trash', itemId: null })) ||
      !(await peer.purgeSelection([id]))
    )
      throw Error('Peer purge failed: ' + peer.state.error);
    await confirmed(b);
    const proof = evidence(dbs.get(prefix + 'Bcloud')!);
    const marker = await readRemoteRow(proof, 'purges', [epoch, id]);
    if (
      !marker ||
      typeof marker !== 'object' ||
      !('purgedAt' in marker) ||
      typeof marker.purgedAt !== 'number' ||
      'markdown' in marker ||
      (await readRemoteRow(proof, 'notes', [epoch, id]))
    )
      throw Error('Server did not preserve the purge.');
    stage('confirmed a text-free deletion marker');
    close(a);
    a = await open('A');
    if (current(a)?.markdown !== staleText)
      throw Error('Late edit not durable before refresh.');
    await signin(a);
    await confirmed(a);
    await b.sync.retry();
    if (!(await peer.openLocation({ scope: 'live', itemId: null })))
      throw Error('Could not verify the live Root.');
    for (const editor of [controllers.get(a)!, peer]) {
      const page = editor.state.snapshot.window;
      if (
        page?.epoch !== epoch ||
        page.location.scope !== 'live' ||
        page.location.itemId !== null ||
        page.order.length ||
        page.trash.length
      )
        throw Error('A client retained the deleted note.');
    }
    const finalMarker = await readRemoteRow(proof, 'purges', [epoch, id]);
    if (
      current(a) ||
      current(b) ||
      (await readRemoteRow(proof, 'notes', [epoch, id])) ||
      !finalMarker ||
      typeof finalMarker !== 'object' ||
      !('purgedAt' in finalMarker) ||
      finalMarker.purgedAt !== marker.purgedAt
    )
      throw Error('Purged note returned.');
    await a.sync.exportRecovery();
    verifyConflict(staleText);
    stage('verified deletion and exact late input after detached restart');
  }
  // The clients can both be signed out after a failed handoff. Use a third
  // empty profile, restricted to this test's preflighted demo identity.
  async function cleanRemote() {
    const db = new ScratchtreeDatabase({
      name: prefix + 'cleanup',
      databaseUrl: config.databaseUrl,
      automaticSync: false,
    });
    dbs.set(db.name, db);
    await db.open();
    await db.cloud.login({ grant_type: 'demo', email: config.demoEmail });
    if ((await account(db)) !== libraryId)
      throw Error('Unexpected cleanup identity.');
    await db.cloud.sync({ purpose: 'pull', wait: true });
    const identity = db.cloud.currentUser.getValue().userId;
    if ((await account(db)) !== libraryId)
      throw Error('Unexpected cleanup binding.');
    const remote = await readRemoteRow(evidence(db), 'libraries', libraryId);
    async function verifyEmpty() {
      if (
        (await readRemoteRow(evidence(db), 'libraries', libraryId)) ||
        (await readRemoteRow(evidence(db), 'libraries', groupRowId(epoch)))
      )
        throw Error('Disposable library still exists.');
      for (const table of ['notes', 'orders', 'witnesses', 'purges'] as const)
        if ((await readRemoteEpochRows(evidence(db), table, epoch)).length)
          throw Error('Disposable rows still exist.');
    }
    if (remote === null) return verifyEmpty();
    const ids = new Map<string, Set<string>>();
    for (const table of ['notes', 'orders', 'witnesses', 'purges'] as const) {
      const keys = new Set<string>();
      for (const row of await readRemoteEpochRows(evidence(db), table, epoch)) {
        if (
          !row ||
          typeof row !== 'object' ||
          !('id' in row) ||
          typeof row.id !== 'string' ||
          ((table === 'notes' || table === 'purges') && row.id !== id) ||
          (table === 'orders' &&
            (!['root:live', 'root:trash'].includes(row.id) ||
              !('ids' in row) ||
              !Array.isArray(row.ids) ||
              row.ids.some((key) => key !== id)))
        )
          throw Error('Unexpected rows in disposable epoch.');
        keys.add(row.id);
      }
      ids.set(table, keys);
    }
    if (await readRemoteRow(evidence(db), 'libraries', groupRowId(epoch)))
      throw Error('Unexpected group metadata. Refusing cleanup.');
    if (
      !remote ||
      typeof remote !== 'object' ||
      !('epoch' in remote) ||
      remote.epoch !== epoch
    )
      throw Error('Cannot prove remote ownership. Refusing cleanup.');
    await db.transaction(
      'rw',
      [db.libraries, db.notes, db.orders, db.witnesses, db.purges],
      async () => {
        const pointer = await db.libraries.get(libraryId);
        for (const table of [db.notes, db.orders, db.witnesses, db.purges]) {
          const keys = ids.get(table.name)!;
          const rows = await table.where('epoch').equals(epoch).toArray();
          if (
            keys.size !== rows.length ||
            rows.some((row) => !keys.has(row.id))
          )
            throw Error('Disposable rows changed before cleanup.');
        }
        const user = db.cloud.currentUser.getValue();
        if (
          !user.isLoggedIn ||
          user.userId !== identity ||
          pointer?.epoch !== epoch
        )
          throw Error('Cleanup binding changed.');
        await db.libraries.delete(libraryId);
        await db.notes.delete([epoch, id]);
        await db.purges.delete([epoch, id]);
        await db.orders.where('epoch').equals(epoch).delete();
        await db.witnesses.where('epoch').equals(epoch).delete();
      },
    );
    await db.cloud.sync({ purpose: 'push', wait: true });
    await verifyEmpty();
    stage('verified removal of owned synthetic rows');
  }
  return {
    attachedConflict: config.attachedConflict,
    deletionConfirmed: !config.attachedConflict,
    twoClients: true,
    detachedRecovery: !config.attachedConflict,
    publicLogout: !config.attachedConflict,
    persistentReopen: true,
    itemsRemoved: true,
  };
}
