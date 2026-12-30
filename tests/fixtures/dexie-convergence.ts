import { MAX_ENVELOPE, MAX_SOURCE } from '../../src/lib/domain/notes';
import { Diagnostics } from '../../src/lib/diagnostics/service';
import { problemKind } from '../../src/lib/diagnostics/model';
import { encodeCloudBackup } from '../../src/lib/sync/backup';
import { sharedKey } from '../../src/lib/sync/confirmation';
import { groupRowId } from '../../src/lib/sync/group-metadata';
import {
  libraryIdForUser,
  preservePendingIntent,
  digest,
  type PendingIntent,
  installJournalMetadata,
  readJournalMetadata,
} from '../../src/lib/sync/intents';
import { ScratchtreeDatabase } from '../../src/lib/sync/database';
import { DexieRepository } from '../../src/lib/sync/repository';
import { SyncEngine, type SyncEngineOptions } from '../../src/lib/sync/engine';
import { WorkspaceController } from '../../src/lib/workspace/controller';
import {
  cleanupResolvedWitness,
  resolveIntent,
  rawRecovery,
  retainRawBuffers,
} from '../../src/lib/sync/recovery';
const id = '00000000-0000-4000-8000-000000000001';
function serial() {
  let queue: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>) => {
    const task = queue.then(work);
    queue = task.catch(() => {});
    return task;
  };
}
const files = {
  chooseRead: async () => null,
  chooseWrite: async () => null,
  writeSafety: async () => {},
};
function assert(v: unknown, m: string): asserts v {
  if (!v) throw new Error(m);
}
function observeLog(engine: SyncEngine) {
  const history = new Diagnostics(
    { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    async () => true,
  );
  history.start();
  engine.subscribe((s) => history.sync.observe(s));
  const events = () => history.sessions[0].events;
  return {
    codes: () => events().map((e) => ('code' in e ? e.code : e.action)),
    problems: () => events().map(problemKind).filter(Boolean),
  };
}
async function remoteHarness(
  db: ScratchtreeDatabase,
  repo: DexieRepository,
  beforeUpToDate?: SyncEngineOptions['beforeUpToDate'],
) {
  const server = {
    groupRow: await db.libraries.get(groupRowId(await repo.getEpoch())),
    pointer: (await db.libraries.get(repo.libraryId))!,
    notes: await db.notes.toArray(),
    orders: await db.orders.toArray(),
    purges: await db.purges.toArray(),
    witnesses: new Map(
      (await db.witnesses.toArray()).map((row) => [row.id, row]),
    ),
  };
  Object.defineProperty(db, 'cloudEnabled', { value: true });
  Object.defineProperty(db, 'cloud', {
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
  });
  let before: (() => Promise<void | Response>) | null = null,
    beforeExact: (() => Promise<void>) | null = null,
    clock = Date.now(),
    failCollection = false,
    collections = 0;
  const witnessReads: (string | null)[] = [];
  const fetcher: typeof fetch = async (input) => {
    if (before) {
      const hook = before;
      before = null;
      const response = await hook();
      if (response) return response;
    }
    const path = new URL(String(input)).pathname.split('/'),
      table = path[2],
      key = path[3] ? decodeURIComponent(path[3]) : null;
    if (table === 'notes' && key && beforeExact) {
      const hook = beforeExact;
      beforeExact = null;
      await hook();
    }
    if (['notes', 'orders', 'purges'].includes(table) && !key) {
      if (failCollection) {
        failCollection = false;
        throw new TypeError('Network connection lost during library read');
      }
      collections++;
    }
    let value: unknown;
    if (table === 'libraries')
      value =
        key === server.pointer.id
          ? server.pointer
          : key === server.groupRow?.id
            ? server.groupRow
            : undefined;
    else if (table === 'witnesses') {
      witnessReads.push(key);
      value = key
        ? server.witnesses.get(key)
        : [...server.witnesses.values()].filter(
            (row) =>
              row.epoch === new URL(String(input)).searchParams.get('epoch'),
          );
    } else {
      const rows =
        table === 'notes'
          ? server.notes
          : table === 'orders'
            ? server.orders
            : server.purges;
      value = key ? rows.find((row) => row.id === JSON.parse(key)[1]) : rows;
    }
    return value === undefined
      ? new Response('', { status: 404 })
      : new Response(JSON.stringify(value));
  };
  const queue = serial();
  const engine = new SyncEngine({
    db,
    repository: repo,
    files,
    serialize: queue,
    onInvalidation: () => {},
    fetch: fetcher,
    beforeUpToDate,
    now: () => clock,
  });
  let state!: import('../../src/lib/sync/service-types').SyncState;
  engine.subscribe((next) => (state = next));
  return {
    server,
    engine,
    witnessReads,
    queue,
    async drain() {
      // Let an automatic turn finish and enqueue its coalesced follow-up.
      await queue(async () => {});
      await queue(async () => {});
    },
    failNextCollection() {
      failCollection = true;
    },
    get collections() {
      return collections;
    },
    get state() {
      return state;
    },
    advance() {
      clock += 1000;
    },
    hook(work: () => Promise<void | Response>) {
      before = work;
    },
    hookExact(work: () => Promise<void>) {
      beforeExact = work;
    },
    async publishWitnesses() {
      for (const row of await db.witnesses.toArray())
        server.witnesses.set(row.id, row);
    },
  };
}
async function checkNearLimitConfirmation(
  db: ScratchtreeDatabase,
  repo: DexieRepository,
) {
  const epoch = await repo.getEpoch();
  const notes = Array.from({ length: 512 }, (_, index) => ({
    epoch,
    id: '00000000-0000-4000-8000-' + String(index + 1).padStart(12, '0'),
    kind: 'note' as const,
    markdown: ('🌱' + index).padEnd(20_178, 'x'),
    done: false,
    color: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    placement: {
      parentId: null,
      deletedAt: null,
      restoreParentId: null,
      restoreIndex: null,
    },
  }));
  // A delayed body can coexist with the marker for its permanent deletion.
  const shadowed = { ...notes[0], id: crypto.randomUUID(), markdown: 'purged' };
  await db.notes.bulkAdd([...notes, shadowed]);
  await db.purges.add({ epoch, id: shadowed.id, purgedAt: 42 });
  await db.orders.add({
    epoch,
    id: 'root:live',
    parentId: null,
    scope: 'live',
    ids: notes.map((row) => row.id),
  });
  const { items, drafts, undoDeleteIds } = await repo.loadWorkspace();
  const backup = encodeCloudBackup({
    library: { items, purgedIds: [] },
    device: { drafts, undoDeleteIds, recovery: [] },
  });
  const h = await remoteHarness(db, repo);
  const stringify = JSON.stringify;
  let wholeViews = 0;
  try {
    const { orders, purges } = h.server;
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    const backupBytes = bytes(backup);
    const sharedBytes = bytes(sharedKey({ epoch, notes, orders, purges }));
    assert(
      backupBytes < MAX_ENVELOPE && sharedBytes > MAX_ENVELOPE,
      `expected compact V8 (${backupBytes}) below 10 MiB and shared rows (${sharedBytes}) above it`,
    );
    // Count comparison copies only. The server mock serializes wire rows,
    // and the repository must still validate the complete V8 envelope.
    JSON.stringify = new Proxy(stringify, {
      apply(target, receiver, args) {
        const value = args[0];
        if (
          value?.notes?.length === notes.length + 1 ||
          (Array.isArray(value) &&
            value.length === notes.length &&
            value[0]?.position !== undefined)
        )
          wholeViews++;
        return Reflect.apply(target, receiver, args);
      },
    });
    h.server.notes.reverse();
    await h.engine.retry();
    assert(
      h.state.state === 'up-to-date' && h.state.lastConfirmed,
      'shuffled rows confirm with the same Root order',
    );
    assert(
      h.state.confirmedStorage?.bytes ===
        notes.reduce((n, row) => n + bytes(row.markdown), 0) &&
        h.state.confirmedStorage.epoch === epoch,
      'cloud storage counts only confirmed UTF-8 note sources',
    );
    const first = h.state.lastConfirmed;
    const collections = h.collections;
    h.advance();
    const saved = await repo.setItemDone(id, true);
    assert(
      saved.items.find((row) => row.id === id)?.done &&
        (await db.pending.count()) === 1,
      'completion is saved locally and awaits confirmation',
    );
    const completed = (await db.notes.get([epoch, id]))!;
    h.server.notes = h.server.notes.map((row) =>
      row.id === id ? completed : row,
    );
    await h.publishWitnesses();
    await h.engine.retry();
    assert(
      h.state.state === 'up-to-date' &&
        h.state.lastConfirmed !== first &&
        !(await db.pending.count()) &&
        h.collections === collections,
      'the exact completion advances the baseline without refetching collections',
    );
    const confirmed = h.state.lastConfirmed;
    h.advance();
    // Simulate a cache delivery that disagrees with the server by one byte.
    const last = notes.at(-1)!;
    const markdown = last.markdown.slice(0, -1) + 'y';
    await db.notes.update([epoch, last.id], { markdown });
    const states: string[] = [];
    const unsubscribe = h.engine.subscribe((next) => states.push(next.state));
    states.length = 0; // Discard the previous confirmation sent on subscription.
    await h.engine.retry();
    unsubscribe();
    assert(
      h.state.issue === 'syncIncoming' &&
        states.at(-1) === 'needs-sync' &&
        !states.includes('up-to-date') &&
        h.state.lastConfirmed === confirmed &&
        h.collections > collections,
      'the previous proof cannot confirm a different final byte',
    );
    h.server.notes.find((row) => row.id === last.id)!.markdown = markdown;
    await h.engine.retry();
    assert(
      h.state.state === 'up-to-date' && h.state.lastConfirmed !== confirmed,
      'agreement restores confirmation',
    );
    const raw = await db.notes.toArray();
    const rows = raw.filter((row) => row.id !== shadowed.id);
    assert(
      raw.some(
        (row) => row.id === shadowed.id && row.markdown === shadowed.markdown,
      ) &&
        rows.length === notes.length &&
        rows.every(
          (row, i) =>
            row.id === notes[i].id &&
            row.done === (row.id === id) &&
            row.markdown ===
              (row.id === last.id ? markdown : notes[i].markdown),
        ),
      'exact sources and completion survive the stale read and retry',
    );
    assert(
      wholeViews === 0,
      `serialized ${wholeViews} whole views for comparison (V8 ${backupBytes} bytes, shared ${sharedBytes} bytes)`,
    );
  } finally {
    JSON.stringify = stringify;
    h.engine.close();
  }
}
async function checkConnectivity(
  db: ScratchtreeDatabase,
  repo: DexieRepository,
  scenario: string,
  advanceClock?: (ms: number) => Promise<void>,
) {
  const h = await remoteHarness(db, repo);
  const idle = { subscribe: () => ({ unsubscribe() {} }) };
  let socket!: (status: string) => void;
  Object.assign(db.cloud, {
    events: { syncComplete: idle },
    syncState: idle,
    webSocketStatus: {
      subscribe(listener: typeof socket) {
        socket = listener;
        return { unsubscribe() {} };
      },
    },
  });
  let focused = true;
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    value: false,
  });
  Object.defineProperty(document, 'hasFocus', {
    configurable: true,
    value: () => focused,
  });
  const resume = () => {
    focused = true;
    window.dispatchEvent(new Event('focus'));
  };
  const online = () => window.dispatchEvent(new Event('online'));
  const fail = async () => {
    throw new TypeError('Network connection lost');
  };
  const edit = () =>
    repo.saveItemSource(id, 'new edit', { key: id, revision: 1 });
  try {
    await h.engine.retry();
    h.engine.start();
    await h.drain();
    const confirmed = h.state.lastConfirmed;
    assert(
      confirmed && !(await db.pending.count()),
      'confirmed before going idle',
    );
    const log = observeLog(h.engine);
    const states: string[] = [];
    const deadlines: (number | null)[] = [];
    h.engine.subscribe((s) => {
      states.push(s.state);
      if (s.issue === 'syncTimeout') deadlines.push(s.lastConfirmed);
    });
    h.advance();
    const expectOffline = () =>
      assert(
        states.at(-1) === 'offline' &&
          !states.includes('needs-sync') &&
          h.state.lastConfirmed === confirmed,
        'connection loss alone preserves the previous confirmation without warning',
      );
    if (scenario === 'stalled-view') {
      assert(advanceClock, 'paused clock required');
      const original = repo.assessView.bind(repo);
      const entered = Promise.withResolvers<void>();
      const pending =
        Promise.withResolvers<Awaited<ReturnType<typeof original>>>();
      h.hook(async () => {
        repo.assessView = () => {
          repo.assessView = original;
          entered.resolve();
          return ScratchtreeDatabase.Promise.resolve(pending.promise);
        };
        await advanceClock(10000);
      });
      socket('disconnected');
      await entered.promise;
      let released = false;
      const drained = h.queue(async () => {
        released = true;
        return h.state.state;
      });
      await advanceClock(2000);
      const bounded = released;
      pending.resolve(await original());
      const atBarrier = await drained;
      assert(
        bounded && atBarrier === 'needs-sync' && !states.includes('offline'),
        'failed local verification releases the queue and cannot publish late Offline ' +
          JSON.stringify({ bounded, atBarrier, states }),
      );
      return;
    }
    focused = !scenario.startsWith('background-');
    h.hook(async () => {
      switch (scenario) {
        case 'remote-during-failure':
          h.server.notes[0].markdown = 'Incoming while disconnecting';
          h.server.notes[0].updatedAt++;
          await db.notes.put(h.server.notes[0]);
          h.hook(fail);
          break;
        case 'change':
          await edit();
          break;
        case 'invalid':
          return new Response('{');
        case 'http':
          return new Response(null, { status: 401 });
        case 'cleanup':
          h.hook(fail);
          return;
        case 'stream-loss':
        case 'body':
          return new Response(
            new ReadableStream({
              start(controller) {
                if (scenario === 'stream-loss') {
                  Object.defineProperty(navigator, 'onLine', {
                    value: false,
                    configurable: true,
                  });
                }
                controller.error(new TypeError('Unreadable response body'));
              },
            }),
          );
        case 'late-body':
        case 'overlap':
        case 'socket':
          return;
        case 'background-inflight':
          resume();
          break;
        case 'foreground-timeout':
          assert(advanceClock, 'clock required');
          await advanceClock(10000);
          return;
        case 'background-timeout': {
          assert(advanceClock, 'paused clock required');
          const disconnected = async () => {
            if (!focused) {
              h.hook(disconnected);
              await fail();
            }
          };
          h.hook(disconnected);
          await advanceClock(10000);
          return;
        }
      }
      return fail();
    });
    if (scenario === 'manual') await h.engine.retry();
    else socket('disconnected');
    await h.drain();

    if (scenario === 'foreground-timeout') {
      // A queued SDK turn may already have verified recovery by drain().
      const expected =
        h.state.lastConfirmed === confirmed
          ? 'syncTimeout'
          : 'syncTimeout,syncRecovered';
      assert(
        deadlines.length === 1 &&
          deadlines[0] === confirmed &&
          log.codes().join(',') === expected,
        'timeout preserves confirmation until fresh proof ' + log.codes(),
      );
      return;
    }
    if (['change', 'invalid', 'body', 'http', 'manual'].includes(scenario)) {
      assert(
        states.includes('needs-sync'),
        'actual errors and manual retries still warn',
      );
      if (scenario === 'change')
        assert(await db.pending.count(), 'unconfirmed edit retained');
      return;
    }
    if (scenario === 'background-inflight') {
      assert(
        states.includes('offline'),
        'interruption recognized even if focus returned first',
      );
    } else if (!['socket', 'overlap', 'late-body'].includes(scenario))
      expectOffline();

    if (scenario.startsWith('background-'))
      assert(
        !log.problems().length,
        'inactive window produced a problem ' + log.codes(),
      );
    switch (scenario) {
      case 'closed': {
        h.engine.close();
        let attempted = false;
        h.hook(async () => {
          attempted = true;
        });
        online();
        resume();
        await h.drain();
        assert(!attempted, 'no retry after close');
        return;
      }
      case 'pending':
        h.hook(fail);
        await edit();
        socket('disconnected');
        await h.drain();
        assert(
          states.includes('needs-sync') && (await db.pending.count()),
          'new pending work requires attention',
        );
        return;
      case 'incoming':
      case 'overlap':
      case 'late-body':
      case 'delivery-timeout':
      case 'socket':
        h.server.notes[0].markdown = 'Edited on another Mac';
        h.server.notes[0].updatedAt++;
        states.length = 0;
        if (scenario === 'late-body') {
          h.hook(
            async () =>
              new Response(
                new ReadableStream({
                  start(controller) {
                    window.dispatchEvent(new Event('offline'));
                    online();
                    controller.error(
                      new TypeError('Old connection was interrupted'),
                    );
                  },
                }),
              ),
          );
          socket('disconnected');
        } else if (scenario === 'overlap') {
          // A socket reconnect supersedes the in-flight browser online check.
          h.hook(async () => socket('connected'));
          online();
        } else socket('connected');
        await h.drain();
        assert(
          states.at(-1) === 'syncing' &&
            !states.includes('up-to-date') &&
            !states.includes('needs-sync') &&
            h.state.lastConfirmed === confirmed,
          'a remote edit awaiting delivery cannot advance confirmation or flash a warning',
        );
        if (scenario === 'delivery-timeout') {
          assert(advanceClock, 'paused clock required');
          // Let any queued SDK check finish before crossing its request
          // deadline. This case holds delivery, while the server stays responsive.
          await advanceClock(9999);
          await h.drain();
          assert(
            states.at(-1) === 'syncing' &&
              h.state.lastConfirmed === confirmed &&
              !log.codes().includes('syncIncoming'),
            'delivery remains pending before grace expires',
          );
          await advanceClock(1);
          await h.drain();
          assert(
            states.at(-1) === 'needs-sync' &&
              h.state.lastConfirmed === confirmed,
            'persistent mismatch needs retry',
          );
          assert(
            log.codes().filter((c) => c === 'syncIncoming').length === 1 &&
              !log.problems().includes('error'),
            'one delivery warning',
          );
          return;
        }
        await db.notes.put(h.server.notes[0]);
        socket('connected');
        break;
      case 'auto-retry':
        assert(advanceClock, 'paused clock required');
        await advanceClock(30001);
        break;
      case 'background-offline':
        h.hook(fail);
        resume();
        await h.drain();
        expectOffline();
        online();
        break;
      case 'reconnect-drop':
        h.failNextCollection();
        online();
        await h.drain();
        expectOffline();
        online();
        break;
      case 'stream-loss':
        Reflect.deleteProperty(navigator, 'onLine');
        online();
        break;
      case 'background-inflight':
        break;
      case 'foreground':
        online();
        break;
      default:
        resume();
    }
    await h.drain();
    if (scenario === 'foreground' || scenario === 'background-offline')
      assert(
        log.codes().join(',') === 'connectionLost,connectionRestored',
        'one foreground warning then verified restoration ' + log.codes(),
      );
    else if (scenario.startsWith('background-'))
      assert(
        !log.problems().length,
        'background resume is quiet ' + log.codes(),
      );
    if (scenario === 'incoming')
      assert(
        log.codes().includes('syncReceiving') &&
          log.codes().includes('syncReceived') &&
          !log.problems().includes('error'),
        'verified incoming change ' + log.codes(),
      );
    assert(
      !states.includes('needs-sync') &&
        states.at(-1) === 'up-to-date' &&
        h.state.lastConfirmed !== confirmed,
      'only fresh matching data restores confirmation ' + states.join(', '),
    );
  } finally {
    h.engine.close();
    Reflect.deleteProperty(document, 'hidden');
    Reflect.deleteProperty(document, 'hasFocus');
    if (scenario === 'stream-loss') Reflect.deleteProperty(navigator, 'onLine');
  }
}
async function checkConfirmationDeadline(
  db: ScratchtreeDatabase,
  repo: DexieRepository,
  hang: 'fetch' | 'body',
  advanceClock: (ms: number) => Promise<void>,
) {
  const deadlineMs = 100;
  let enter!: (signal: AbortSignal) => void;
  const entered = new Promise<AbortSignal>((resolve) => (enter = resolve));
  let observed: AbortSignal | undefined;
  const stall = <T>(signal: AbortSignal) => {
    observed = signal;
    enter(signal);
    return new Promise<T>(() => {});
  };
  const queue = serial();
  const engine = new SyncEngine({
    db,
    repository: repo,
    files,
    serialize: queue,
    onInvalidation: () => {},
    turnTimeoutMs: deadlineMs,
    fetch: async (_input, init) => {
      const signal = init?.signal;
      assert(signal, 'confirmation fetch receives its abort signal');
      if (hang === 'fetch') return stall<Response>(signal);
      const response = new Response('{}');
      response.json = () => stall(signal);
      return response;
    },
  });
  try {
    const pendingIds = await db.pending.toCollection().primaryKeys();
    assert(pendingIds.length > 0, 'deadline case starts with pending work');
    const retry = engine.retry();
    const lifecycle = queue(async () => observed?.aborted === true);
    const signal = await Promise.race([
      entered,
      retry.then(() => {
        throw new Error(`confirmation returned before entering hung ${hang}`);
      }),
    ]);
    await advanceClock(deadlineMs - 1);
    assert(!signal.aborted, `${hang} is still hung before the deadline`);
    await advanceClock(1);
    assert(
      await lifecycle,
      `deadline aborted hung ${hang} before lifecycle work`,
    );
    await retry;
    assert(
      JSON.stringify(await db.pending.toCollection().primaryKeys()) ===
        JSON.stringify(pendingIds),
      `hung ${hang} retains the same pending IDs`,
    );
  } finally {
    engine.close();
  }
}
export async function run(
  scenario: string,
  advanceConfirmationClock?: (ms: number) => Promise<void>,
) {
  const name = 'task3-' + crypto.randomUUID(),
    db = new ScratchtreeDatabase({ name }),
    repo = new DexieRepository(
      db,
      files,
      scenario.startsWith('overflow-cloud')
        ? await libraryIdForUser('synthetic-overflow')
        : undefined,
    );
  await repo.loadWorkspace();
  try {
    if (scenario === 'near-limit-confirmation') {
      await checkNearLimitConfirmation(db, repo);
      return 'ok';
    }
    if (scenario === 'retired-rollback-groups') {
      const epoch = await repo.getEpoch();
      const group = { id: crypto.randomUUID(), name: 'Reading', itemIds: [] };
      await repo.changeGroups({ type: 'createGroup', group });
      await db.libraries.delete(groupRowId(epoch));
      await db.libraries.put({
        id: repo.libraryId,
        epoch: crypto.randomUUID(),
      });
      const current = await repo.loadWorkspace();
      assert(
        !current.groups?.some((g) => g.id === group.id) &&
          (await db.recovery.toArray()).some(
            (r) =>
              r.kind === 'library' &&
              r.originEpoch === epoch &&
              r.snapshot.groups?.some(
                (g) => g.id === group.id && g.name === group.name,
              ),
          ),
        'a group-only library belongs in local recovery after a lost first upload',
      );
      return 'ok';
    }
    await repo.captureItem({
      id,
      location: { scope: 'live', itemId: null },
      markdown: 'original',
      draft: { key: 'compose', revision: 0 },
    });
    const epoch = await repo.getEpoch();
    if (scenario.startsWith('logging-')) {
      const h = await remoteHarness(db, repo);
      try {
        await h.engine.retry();
        const log = observeLog(h.engine);
        const previous = h.state.lastConfirmed;
        h.advance();
        const states: import('../../src/lib/sync/service-types').SyncState[] =
          [];
        h.engine.subscribe((s) => states.push(s));
        const runCheck = async () => {
          window.dispatchEvent(new Event('online'));
          await h.drain();
        };
        const idle = { subscribe: () => ({ unsubscribe() {} }) };
        Object.assign(db.cloud, {
          events: { syncComplete: idle },
          syncState: idle,
          webSocketStatus: idle,
        });
        Object.defineProperty(document, 'hasFocus', {
          configurable: true,
          value: () => true,
        });
        if (scenario === 'logging-replaced') {
          h.hook(async () => {
            await db.libraries.put({
              id: repo.libraryId,
              epoch: 'replacement',
            });
            const result = await repo.refreshFromRemote([]);
            assert(result.replaced, 'new epoch installed before stale reply');
            return new Response(null, { status: 503 });
          });
          await h.engine.retry();
          assert(
            repo.viewEpoch === 'replacement' && !log.problems().length,
            'previous library error must not reach replacement ' + log.codes(),
          );
          return 'ok';
        }
        if (scenario === 'logging-ownership') {
          for (const kind of ['setup', 'retry'] as const) {
            h.hook(async () => new Response(null, { status: 503 }));
            await h.engine.retry(kind);
            assert(
              h.state.attempt?.manual === (kind === 'retry'),
              'only deliberate retry is manual',
            );
          }
          return 'ok';
        }
        if (scenario === 'logging-batch') {
          for (let i = 0; i < 9; i++)
            await repo.captureItem({
              id: crypto.randomUUID(),
              location: { scope: 'live', itemId: null },
              markdown: 'batch',
              draft: { key: 'compose', revision: 0 },
            });
          assert(advanceConfirmationClock, 'clock required');
          await advanceConfirmationClock(12000);
          await h.publishWitnesses();
          h.server.notes = await db.notes.toArray();
          h.server.orders = await db.orders.toArray();
          h.engine.start();
          await h.drain();
          await h.drain();
          assert(
            !states.some((s) => s.state === 'needs-sync'),
            'a ninth verified write is progress',
          );
          assert(
            h.state.state === 'up-to-date' && !(await db.pending.count()),
            'all nine confirmed',
          );
          assert(
            log.codes().join(',') === 'syncStarted,confirmed',
            'one measured batch across scans ' + log.codes(),
          );
          return 'ok';
        }
        await repo.saveItemSource(id, 'updated', { key: id, revision: 0 });
        h.server.notes = await db.notes.toArray();
        if (scenario === 'logging-inflight-offline') {
          h.hook(async () => {
            Object.defineProperty(navigator, 'onLine', {
              configurable: true,
              value: false,
            });
            window.dispatchEvent(new Event('offline'));
            throw new TypeError('network changed');
          });
          h.engine.start();
          await h.drain();
          assert(
            h.state.state === 'offline' &&
              (await db.pending.count()) &&
              log.problems().join(',') === 'warning',
            'a known disconnection supersedes the automatic check ' +
              log.codes(),
          );
          Reflect.deleteProperty(navigator, 'onLine');
        } else if (scenario === 'logging-offline') {
          Object.defineProperty(navigator, 'onLine', {
            configurable: true,
            value: false,
          });
          let attempted = false;
          h.hook(async () => {
            attempted = true;
          });
          h.engine.start();
          await h.drain();
          assert(
            h.state.state === 'offline' && h.state.pending && !attempted,
            'offline write stays pending without a failed request',
          );
          Reflect.deleteProperty(navigator, 'onLine');
        } else if (scenario === 'logging-invalid') {
          h.server.notes[0].markdown = 123 as unknown as string;
          await h.engine.retry();
          assert(
            h.state.issue === 'integrity' && (await db.pending.count()),
            'valid JSON with malformed rows is a validation failure',
          );
          h.server.notes = await db.notes.toArray();
        } else if (scenario === 'logging-old-receipt') {
          assert(advanceConfirmationClock, 'clock required');
          await advanceConfirmationClock(12000);
          Object.defineProperty(document, 'hidden', {
            configurable: true,
            value: true,
          });
          h.engine.start();
          await h.drain();
          assert(
            h.state.state === 'syncing' && h.state.quiet,
            'hidden healthy server waits quietly',
          );
          Object.defineProperty(document, 'hidden', {
            configurable: true,
            value: false,
          });
          window.dispatchEvent(new Event('focus'));
          await h.drain();
          assert(
            h.state.issue === 'syncWaiting',
            'an old receipt keeps its original deadline on resume',
          );
        } else if (scenario === 'logging-receipt') {
          assert(advanceConfirmationClock, 'clock required');
          h.engine.start();
          await h.drain();
          assert(
            h.state.state === 'syncing' && h.state.pending,
            'missing receipt stays pending',
          );
          await advanceConfirmationClock(9999);
          await runCheck();
          assert(
            h.state.state === 'syncing',
            'later checks do not promote waiting to failure',
          );
          await advanceConfirmationClock(1);
          await h.drain();
          assert(
            String(h.state.state) === 'needs-sync' &&
              h.state.issue === 'syncWaiting',
            'bounded wait offers retry',
          );
          assert(
            previous === h.state.lastConfirmed && (await db.pending.count()),
            'receipt still required',
          );
          assert(
            log.problems().join(',') === 'warning',
            'single wait warning ' + log.codes(),
          );
        } else if (scenario === 'logging-failures') {
          for (const [status, issue] of [
            [401, 'syncSignIn'],
            [403, 'syncDenied'],
            [503, 'syncUnavailable'],
            [200, 'syncInvalid'],
          ] as const) {
            h.hook(async () => new Response('{', { status }));
            await h.engine.retry();
            assert(h.state.issue === issue, 'distinguish ' + issue);
            assert(
              previous === h.state.lastConfirmed && (await db.pending.count()),
              'failed check retains work',
            );
          }
        } else if (scenario === 'logging-timeout') {
          assert(advanceConfirmationClock, 'clock required');
          h.hook(async () => advanceConfirmationClock(10000));
          await h.engine.retry();
          assert(
            states.filter((s) => s.state === 'needs-sync').length === 1 &&
              h.state.issue === 'syncTimeout',
            'one typed deadline failure',
          );
        } else {
          Object.defineProperty(document, 'hidden', {
            configurable: true,
            value: true,
          });
          const lost = async () => {
            h.hook(lost);
            throw new TypeError('hidden');
          };
          h.hook(lost);
          h.engine.start();
          await h.drain();
          assert(
            h.state.state === 'offline' &&
              h.state.quiet &&
              (await db.pending.count()),
            'hidden interruptions retain work quietly',
          );
          Object.defineProperty(document, 'hidden', {
            configurable: true,
            value: false,
          });
          h.hook(async () => {});
          assert(
            !log.problems().length,
            'a hidden but running window stays quiet',
          );
        }
        await h.publishWitnesses();
        await h.engine.retry();
        assert(
          h.state.state === 'up-to-date' &&
            h.state.lastConfirmed !== previous &&
            !(await db.pending.count()),
          'fresh proof restores confirmation',
        );
        if (scenario === 'logging-timeout')
          assert(
            log.problems().filter((k) => k === 'error').length === 1 &&
              log.codes().at(-1) === 'syncRecovered',
            'one failed check and verified recovery ' + log.codes(),
          );
        if (scenario === 'logging-hidden')
          assert(
            !log.problems().length,
            'no deferred incident after reopening ' + log.codes(),
          );
        if (scenario === 'logging-receipt')
          assert(
            log.codes().at(-1) === 'confirmed',
            'receipt ends the original measured batch',
          );
        return 'ok';
      } finally {
        h.engine.close();
        Reflect.deleteProperty(document, 'hidden');
        Reflect.deleteProperty(document, 'hasFocus');
      }
    }
    if (scenario === 'overlapping-group-memberships') {
      const other = crypto.randomUUID();
      await repo.captureItem({
        id: other,
        location: { scope: 'live', itemId: null },
        markdown: 'Second',
        draft: { key: 'compose', revision: 0 },
      });
      await repo.changeGroups({
        type: 'setGroupMembership',
        groupId: 'favorites',
        itemIds: [id, other],
        present: true,
      });
      await repo.changeGroups({
        type: 'setGroupMembership',
        groupId: 'favorites',
        itemIds: [id],
        present: false,
      });
      const harness = await remoteHarness(db, repo);
      try {
        await harness.engine.retry();
        assert(
          (await db.pending.count()) === 0,
          'both membership receipts settled',
        );
        assert(
          (await db.recovery.count()) === 0,
          'intentional later removal leaves no rejected group snapshot',
        );
      } finally {
        harness.engine.close();
      }
      return 'ok';
    }
    if (scenario.startsWith('history-confirmation')) {
      const root = { scope: 'live', itemId: null } as const;
      const template = (await db.notes.get([epoch, id]))!;
      const synthetic = Array.from({ length: 6 }, (_, n) => ({
        ...template,
        id: crypto.randomUUID(),
        markdown: String(n).padEnd(900_000, 'x'),
      }));
      await db.notes.bulkAdd(synthetic);
      const unrelated = scenario.endsWith('-unrelated');
      const controller = new WorkspaceController(repo);
      await controller.start();
      assert(
        await controller.reorderItem({ id, group: root, toIndex: 1 }),
        'first reorder saved',
      );
      if (!unrelated) {
        assert(
          await controller.reorderItem({ id, group: root, toIndex: 2 }),
          'second reorder saved',
        );
        assert(await controller.undoRemove(), 'second reorder undone');
      }
      assert(await controller.undoRemove(), 'first reorder undone');
      const partiallySynced = scenario.endsWith('-partial');
      const intermediate = partiallySynced
        ? await remoteHarness(db, repo)
        : null;
      assert(await controller.redo(), 'first reorder redone');
      if (!unrelated) assert(await controller.redo(), 'second reorder redone');
      if (unrelated)
        await repo.captureItem({
          id: crypto.randomUUID(),
          location: { scope: 'live', itemId: synthetic[0].id },
          markdown: 'Unrelated later capture',
          draft: { key: 'compose:' + synthetic[0].id, revision: 0 },
        });
      const h = intermediate ?? (await remoteHarness(db, repo));
      try {
        await h.engine.retry();
        if (partiallySynced) {
          const pending = await db.pending.toArray();
          assert(
            pending.length === 2 &&
              pending.every(
                (p) =>
                  p.command.kind === 'applyHistory' &&
                  p.command.request.direction === 'redo',
              ),
            'only the unpublished redos still await a witness',
          );
          h.server.notes = await db.notes.toArray();
          h.server.orders = await db.orders.toArray();
          await h.publishWitnesses();
        }
        await h.engine.retry();
        assert(
          !(await db.pending.count()),
          'all witnessed local history writes settle against the final Redo',
        );
        assert(
          !(await db.recovery.count()),
          'no alternate whole-library copy for a verified local inverse',
        );
        assert(
          h.state.state === 'up-to-date',
          'final full shared view matches',
        );
      } finally {
        h.engine.close();
        controller.dispose();
      }
      return 'ok';
    } else if (
      scenario === 'retired-order-only' ||
      scenario === 'retired-partial' ||
      scenario === 'retired-partial-purge' ||
      scenario === 'retired-partial-malformed'
    ) {
      const other = crypto.randomUUID(),
        next = crypto.randomUUID();
      const partial = scenario !== 'retired-order-only';
      const purge = scenario === 'retired-partial-purge';
      if (partial) {
        await repo.captureItem({
          id: other,
          location: { scope: 'live', itemId: null },
          markdown: 'second note',
          draft: { key: 'compose', revision: 0 },
        });
        if (purge) {
          await db.notes.delete([epoch, other]);
          await db.purges.put({ id: other, epoch, purgedAt: Date.now() });
        } else
          await db.notes.update([epoch, other], {
            markdown: 'newer surviving source',
          });
      }
      const malformed = scenario === 'retired-partial-malformed';
      if (malformed) {
        const broken = { id: groupRowId(epoch), epoch, invalid: 'malformed' };
        await db.libraries.put(broken);
      }
      const missing = (await db.notes.get([epoch, id]))!;
      await db.notes.delete([epoch, id]);
      await db.libraries.put({ id: repo.libraryId, epoch: next });
      assert(
        (await repo.assessView()).kind === 'invalid-shared',
        'an unexplained gap must block adoption and allow raw recovery',
      );
      let blocked = false;
      try {
        await repo.loadWorkspace();
      } catch {
        blocked = true;
      }
      const raw = await rawRecovery(db, repo.libraryId, next);
      assert(
        blocked &&
          raw.retired?.epoch === epoch &&
          raw.retired.orders.length === 1 &&
          raw.retired.lastValid.items.some(
            (row) => row.id === id && row.markdown === missing.markdown,
          ) &&
          raw.retired.purges.length === Number(purge) &&
          (!partial ||
            purge ||
            raw.retired.notes.some(
              (row) =>
                typeof row === 'object' &&
                row !== null &&
                'markdown' in row &&
                row.markdown === 'newer surviving source',
            )) &&
          !raw.recovery.some(
            (row) => row.kind === 'library' && row.originEpoch === epoch,
          ),
        'preserve the exact last view and retained rows for raw recovery',
      );
      await db.notes.add(missing);
      if (malformed) {
        assert(
          (await repo.assessView()).kind === 'invalid-shared',
          'a surviving unreadable group must keep raw recovery reachable',
        );
        const dangling = {
          id: groupRowId(epoch),
          epoch,
          ['m_favorites_' + crypto.randomUUID()]: 0,
        };
        await db.libraries.put(dangling);
        assert(
          (await repo.assessView()).kind === 'invalid-shared' &&
            (await rawRecovery(db, repo.libraryId, next)).retired?.epoch ===
              epoch,
          'an invalid group membership after projection must retain raw export',
        );
        await db.libraries.delete(groupRowId(epoch));
      }
      await repo.loadWorkspace();
      const copies = (await db.recovery.toArray()).filter(
        (r) => r.kind === 'library' && r.originEpoch === epoch,
      );
      assert(
        copies.length === 1 &&
          copies[0].kind === 'library' &&
          copies[0].snapshot.items.length === (partial && !purge ? 2 : 1) &&
          copies[0].snapshot.items.some(
            (row) => row.id === id && row.markdown === missing.markdown,
          ) &&
          (!partial ||
            purge ||
            copies[0].snapshot.items.some(
              (row) =>
                row.id === other && row.markdown === 'newer surviving source',
            )),
        'once complete, archive only retained sources, including later edits',
      );
      return 'ok';
    } else if (scenario === 'retired-invalid-with-purge') {
      await db.notes.delete([epoch, id]);
      await db.purges.add({ epoch, id, purgedAt: Date.now() });
      const invalid = { id: groupRowId(epoch), epoch, invalid: 'malformed' };
      await db.libraries.put(invalid);
      await db.libraries.put({
        id: repo.libraryId,
        epoch: crypto.randomUUID(),
      });
      const key = 'library-view:' + repo.libraryId;
      const before = await db.device.get(key);
      let failed = false;
      try {
        await repo.loadWorkspace();
      } catch {
        failed = true;
      }
      assert(
        failed &&
          before &&
          JSON.stringify(await db.device.get(key)) === JSON.stringify(before) &&
          !(await db.recovery.toArray()).some(
            (r) => r.kind === 'library' && r.originEpoch === epoch,
          ),
        'invalid retired data must not revive purged notes from the last device view',
      );
      return 'ok';
    } else if (scenario === 'retired-rollback-reopen') {
      const before = await repo.loadWorkspace();
      const older = crypto.randomUUID();
      await db.recovery.add({
        id: older,
        kind: 'library',
        snapshot: before,
        originEpoch: epoch,
        reason: 'rejected',
        recordedAt: 1,
      });
      await repo.checkpointDraft(id, 'local inline edit', 2);
      await repo.checkpointDraft('compose', 'local capture', 3);
      const original = await repo.loadWorkspace();
      const next = crypto.randomUUID();
      await db.notes.clear();
      await db.orders.clear();
      await db.libraries.put({ id: repo.libraryId, epoch: next });
      const prior = await db.recovery.toArray();
      const reopened = new DexieRepository(db, files);
      assert(
        (await reopened.assessView()).kind === 'adoption' &&
          JSON.stringify(await db.recovery.toArray()) === JSON.stringify(prior),
        'preview of the competing upload must be side-effect free',
      );
      await reopened.loadWorkspace();
      await reopened.loadWorkspace();
      const copies = (await db.recovery.toArray()).filter(
        (r) => r.kind === 'library' && r.originEpoch === epoch,
      );
      const found = copies.find((row) => row.id !== older);
      assert(
        copies.length === 2 &&
          found?.kind === 'library' &&
          found.originEpoch === epoch &&
          found.reason === 'replaced' &&
          original.drafts.length === 2 &&
          JSON.stringify(found.snapshot) === JSON.stringify(original),
        'an older archive must not hide the later acknowledged draft checkpoints',
      );
      return 'ok';
    } else if (
      scenario === 'retired-export' ||
      scenario === 'retired-marker-export' ||
      scenario === 'retired-rollback-export'
    ) {
      const template = (await db.notes.get([epoch, id]))!;
      const marked = 'last acknowledged E1'.padEnd(1024 * 1024, 'm');
      const latest = 'retired E1 rows'.padEnd(1024 * 1024, 'r');
      const incoming = 'current E2'.padEnd(1024 * 1024, 'c');
      const rows = Array.from({ length: 6 }, () => ({
        ...template,
        id: crypto.randomUUID(),
        markdown: marked,
      }));
      await db.notes.bulkAdd(rows);
      await repo.loadWorkspace();
      const rolledBack = scenario === 'retired-rollback-export';
      const fallback = rolledBack || scenario === 'retired-marker-export';
      if (rolledBack) {
        await db.notes.clear();
        await db.orders.clear();
      } else
        await db.notes.bulkPut(
          rows.map((r) => ({
            ...r,
            markdown: latest,
            ...(fallback ? { color: 'invalid' as never } : {}),
          })),
        );
      const next = crypto.randomUUID();
      await db.notes.bulkAdd(
        rows.map((r) => ({ ...r, epoch: next, markdown: incoming })),
      );
      await db.libraries.put({ id: repo.libraryId, epoch: next });
      // Another library's marker and epoch have no relationship to the active account.
      await db.device.put({
        key: 'library-view:other',
        value: {
          epoch: 'other',
          snapshot: { items: [{ markdown: 'unrelated account text' }] },
        },
      });
      await db.notes.put({
        ...template,
        epoch: 'other',
        markdown: 'unrelated account text',
      });
      if (rolledBack)
        assert(
          (await repo.assessView()).kind === 'device-capacity',
          'missing first upload must count toward the replacement envelope',
        );
      let failed = false;
      try {
        await repo.loadWorkspace();
      } catch {
        failed = true;
      }
      assert(
        failed &&
          !(await db.recovery.toArray()).some(
            (r) => r.kind === 'library' && r.originEpoch === epoch,
          ),
        'retired archive has not committed',
      );
      let exported = '';
      const engine = new SyncEngine({
        db,
        repository: repo,
        files: {
          ...files,
          chooseRecoveryWrite: async (chunks) => {
            exported = '';
            for await (const chunk of chunks) exported += chunk;
            return 'saved';
          },
        },
        serialize: serial(),
        onInvalidation: () => {},
      });
      try {
        await engine.exportRecovery();
        assert(
          !exported.includes('last acknowledged E1') &&
            !exported.includes('retired E1 rows') &&
            !exported.includes('current E2'),
          'ordinary export stays narrow',
        );
        await engine.exportOverflow();
        const raw = JSON.parse(exported);
        assert(
          raw.epoch === next &&
            raw.notes.some(
              (n: { markdown: string }) => n.markdown === incoming,
            ),
          'current exact source exported',
        );
        assert(
          raw.retired?.epoch === epoch &&
            (fallback ? raw.retired.lastValid.items : raw.retired.notes).some(
              (n: { id: string; markdown: string }) =>
                n.id === rows[0].id &&
                n.markdown === (fallback ? marked : latest),
            ),
          'exact retired source and epoch exported',
        );
        assert(
          !exported.includes('unrelated account text'),
          'full export stays account-bound',
        );
      } finally {
        engine.close();
      }
      if (rolledBack) {
        await db.notes.where('epoch').equals(next).delete();
        await repo.loadWorkspace();
        const copies = (await db.recovery.toArray()).filter(
          (r) => r.kind === 'library' && r.originEpoch === epoch,
        );
        assert(
          copies.length === 1 &&
            copies[0].kind === 'library' &&
            copies[0].originEpoch === epoch &&
            copies[0].snapshot.items.filter((n) => n.markdown === marked)
              .length === rows.length,
          'retry after reducing the incoming library must recover the full original',
        );
      }
      return 'ok';
    }
    if (scenario === 'device-capacity' || scenario === 'adoptable-input') {
      const template = (await db.notes.get([epoch, id]))!;
      const draftText = 'exact draft 雪'.padEnd(900 * 1024, 'd');
      if (scenario === 'device-capacity') {
        const rows = Array.from({ length: 8 }, () => ({
          ...template,
          id: crypto.randomUUID(),
          markdown: 's'.repeat(1024 * 1024),
        }));
        await db.notes.bulkAdd(rows);
        await db.drafts.bulkAdd(
          rows.slice(0, 3).map((r) => ({
            epoch,
            key: r.id,
            markdown: draftText,
            revision: 5,
            updatedAt: 2,
          })),
        );
      } else
        await retainRawBuffers(
          db,
          [{ key: id, markdown: 'adoptable', revision: 7 }],
          epoch,
        );
      const h = await remoteHarness(db, repo);
      try {
        await h.engine.retry();
        assert(
          h.state.state === 'needs-sync',
          'unadopted full device view cannot confirm',
        );
        assert(
          scenario === 'device-capacity'
            ? !!h.state.overflow
            : !h.state.overflow,
          'capacity differs from adoptable raw input',
        );
        assert(
          !(await h.engine.inspectOverflow()).overflow,
          'device data alone cannot authorize shared purge',
        );
        let rejected = false;
        try {
          await h.engine.purgeOverflow({
            libraryId: repo.libraryId,
            epoch,
            rows: [template],
          });
        } catch {
          rejected = true;
        }
        assert(
          rejected && (await db.notes.get([epoch, id])),
          'valid shared notes are protected',
        );
        if (scenario === 'device-capacity') {
          const shrink = h.server.notes.filter((r) => r.id !== id).slice(-3);
          for (const r of shrink) {
            r.markdown = 'smaller';
            await db.notes.put(r);
          }
        }
        const next = await repo.loadWorkspace();
        assert(
          scenario === 'device-capacity'
            ? next.drafts.length === 3 &&
                next.drafts.every(
                  (d) => d.markdown === draftText && d.revision === 5,
                )
            : next.drafts.some(
                (d) => d.key === id && d.markdown === 'adoptable',
              ),
          'exact device input resumes',
        );
        await h.engine.retry();
        assert(
          String(h.state.state) === 'up-to-date',
          'valid full view can confirm after resumption',
        );
      } finally {
        h.engine.close();
      }
      return 'ok';
    }
    if (scenario.startsWith('connectivity-')) {
      await checkConnectivity(
        db,
        repo,
        scenario.slice('connectivity-'.length),
        advanceConfirmationClock,
      );
      return 'ok';
    }
    if (scenario === 'confirmation-late-source') {
      const markdown = 'originaL';
      let changed = false;
      const h = await remoteHarness(db, repo, async (provenEpoch) => {
        if (changed) return;
        changed = true;
        await db.notes.update([provenEpoch, id], { markdown });
      });
      const states: (typeof h.state)[] = [];
      h.engine.subscribe((state) => states.push(state));
      try {
        await h.engine.retry();
        assert(
          changed &&
            h.state.issue === 'syncIncoming' &&
            states.at(-1)?.state === 'needs-sync' &&
            states.every(
              (s) => s.state !== 'up-to-date' && s.lastConfirmed === null,
            ),
          'a cache change after proof blocks publication and the confirmation timestamp',
        );
        h.server.notes[0].markdown = markdown;
        h.advance();
        await h.engine.retry();
        assert(
          h.state.state === 'up-to-date' &&
            h.state.lastConfirmed &&
            (await db.notes.get([epoch, id]))?.markdown === markdown,
          'fresh agreement confirms the late source',
        );
      } finally {
        h.engine.close();
      }
      return 'ok';
    }
    if (scenario === 'engine-quiet-status') {
      const h = await remoteHarness(db, repo);
      const states: string[] = [];
      h.engine.subscribe((state) => states.push(state.state));
      try {
        await h.engine.retry();
        assert(
          states.includes('syncing') && h.state.state === 'up-to-date',
          'initial shared confirmation is visible',
        );
        const initial = h.state.lastConfirmed;
        states.length = 0;
        h.advance();
        await repo.checkpointDraft('compose', 'local draft 雪', 1);
        await h.engine.retry();
        assert(
          !states.some((state) => state !== 'up-to-date') &&
            h.state.lastConfirmed === initial,
          'a device-only checkpoint does not reannounce sync',
        );

        states.length = 0;
        await repo.saveItemSource(id, 'real shared change', {
          key: id,
          revision: 1,
        });
        await h.publishWitnesses();
        h.server.notes = await db.notes.toArray();
        await h.engine.retry();
        assert(
          states.includes('syncing') && h.state.lastConfirmed !== initial,
          'a new shared save still announces its confirmation',
        );
        const confirmed = h.state.lastConfirmed;
        states.length = 0;
        h.advance();
        const receiptMarkers = db.device
          .where('key')
          .startsWith('resolved-witness:');
        assert(
          (await receiptMarkers.count()) > 0,
          'receipt cleanup is pending',
        );
        h.server.witnesses.clear();
        await h.engine.retry();
        assert(
          !states.some((state) => state !== 'up-to-date') &&
            h.state.lastConfirmed === confirmed &&
            (await receiptMarkers.count()) === 0,
          'retiring the receipt marker stays quiet',
        );

        states.length = 0;
        h.hook(async () => {
          await db.notes.update([epoch, id], {
            markdown: 'changed during check',
          });
        });
        await h.engine.retry();
        assert(
          states.includes('syncing') &&
            states.at(-1) === 'needs-sync' &&
            h.state.lastConfirmed === confirmed,
          'a same-epoch change during a quiet turn requires fresh evidence',
        );
      } finally {
        h.engine.close();
      }
    } else if (
      scenario === 'fix2-mixed-source' ||
      scenario === 'fix2-mixed-unrelated'
    ) {
      const h = await remoteHarness(db, repo);
      try {
        await h.engine.retry();
        assert(
          h.state.state === 'up-to-date',
          'baseline exists before mixed structural batch',
        );
        const stamp = h.state.lastConfirmed;
        await repo.promoteItem(id);
        await repo.saveItemSource(id, 'local A', { key: id, revision: 1 });
        await h.publishWitnesses();
        h.server.notes = await db.notes.toArray();
        h.hookExact(async () => {
          if (scenario === 'fix2-mixed-source')
            h.server.notes[0].markdown = 'remote B';
          else h.server.notes[0].done = true;
        });
        h.advance();
        const collections = h.collections;
        await h.engine.retry();
        assert(
          (h.state.state as string) === 'needs-sync' &&
            h.state.lastConfirmed === stamp,
          'later contradictory exact evidence cannot revive earlier structural full view',
        );
        assert(
          h.collections >= collections + 6,
          'contradiction obtains full evidence after earlier structural read',
        );
        assert(
          (await db.notes.get([await repo.getEpoch(), id]))?.markdown ===
            'local A',
          'SDK delivery remains delayed',
        );
        await db.notes.put(h.server.notes[0]);
        await h.engine.retry();
        assert(
          h.state.state === 'up-to-date' && h.state.lastConfirmed !== stamp,
          'matching SDK delivery and fresh comparison restore status',
        );
      } finally {
        h.engine.close();
      }
    } else if (scenario === 'fix1-latest') {
      await resolveIntent(db, (await db.pending.toArray())[0], 'matching');
      await repo.saveItemSource(id, 'first', { key: id, revision: 1 });
      const first = (await db.pending.toArray())[0];
      await repo.saveItemSource(id, 'latest', { key: id, revision: 2 });
      const latest = (await db.pending.toArray()).find(
        (p) => p.id !== first.id,
      )!;
      await resolveIntent(db, latest, 'matching');
      const reopenedDb = new ScratchtreeDatabase({ name }),
        reopened = new DexieRepository(reopenedDb, files);
      try {
        await reopened.loadWorkspace();
        const transfer = await reopened.readTransfer();
        assert(
          transfer.journal.sequence === latest.sequence &&
            transfer.journal.sources.some(
              (head) =>
                head.sequence === latest.sequence &&
                head.intentId === latest.id,
            ),
          'resolved latest head included in protected transfer',
        );
        const detachedDb = new ScratchtreeDatabase({
            name: name + '-detached',
          }),
          detached = new DexieRepository(detachedDb, files);
        try {
          await detachedDb.open();
          await detachedDb.libraries.put({
            id: repo.libraryId,
            epoch: first.epoch,
          });
          await detachedDb.notes.bulkPut(await reopenedDb.notes.toArray());
          await detachedDb.orders.bulkPut(await reopenedDb.orders.toArray());
          await detachedDb.recovery.bulkPut(transfer.backup.device.recovery);
          await detachedDb.pending.bulkPut(transfer.pending);
          await installJournalMetadata(detachedDb, transfer.journal);
          await detached.loadWorkspace();
          assert(
            (await detached.readTransfer()).journal.sources[0].intentId ===
              latest.id,
            'protected metadata survives detached install',
          );
          for (const changed of [
            { ...transfer.journal.sources[0], epoch: 'wrong' },
            {
              ...transfer.journal.sources[0],
              itemId: '00000000-0000-4000-8000-000000000099',
            },
            { ...transfer.journal.sources[0], intentId: crypto.randomUUID() },
            { ...transfer.journal.sources[0], digest: 'a'.repeat(64) },
          ]) {
            let rejected = false;
            try {
              await installJournalMetadata(detachedDb, {
                sequence: transfer.journal.sequence,
                sources: [changed],
              });
            } catch {
              rejected = true;
            }
            assert(rejected, 'mismatched transfer metadata rejected');
          }
          await detached.saveItemSource(id, 'newest after transfer', {
            key: id,
            revision: 3,
          });
          const newer = (await detachedDb.pending.toArray()).find(
            (p) => p.sequence > latest.sequence,
          )!;
          await installJournalMetadata(detachedDb, transfer.journal);
          assert(
            (await readJournalMetadata(detachedDb)).sources[0].sequence ===
              newer.sequence,
            'older transfer cannot clobber newer target head',
          );
          await resolveIntent(detachedDb, first, 'superseded');
          assert(
            !(await detachedDb.recovery.toArray()).some(
              (r) => r.kind === 'source' && r.markdown === 'first',
            ),
            'detached old acknowledgment cannot add earlier version',
          );
          await resolveIntent(detachedDb, newer, 'matching');
          const clean = await detached.readTransfer();
          assert(
            clean.pending.length === 0 &&
              clean.journal.sequence === newer.sequence &&
              clean.journal.sources.length === 0,
            'clean transfer retains highwater and prunes unused heads',
          );
          const freshDb = new ScratchtreeDatabase({ name: name + '-clean' }),
            fresh = new DexieRepository(freshDb, files);
          try {
            await fresh.loadWorkspace();
            await installJournalMetadata(freshDb, clean.journal);
            await fresh.captureItem({
              id: '00000000-0000-4000-8000-000000000099',
              location: { scope: 'live', itemId: null },
              markdown: 'after clean transfer',
              draft: { key: 'compose', revision: 0 },
            });
            assert(
              (await freshDb.pending.toArray())[0].sequence ===
                newer.sequence + 1,
              'empty-pending transfer does not reset journal order',
            );
          } finally {
            fresh.close();
            await freshDb.delete();
          }
        } finally {
          detached.close();
          await detachedDb.delete();
        }
        await resolveIntent(reopenedDb, first, 'superseded');
        const recovery = await reopenedDb.recovery.toArray();
        assert(
          recovery.some((r) => r.kind === 'source' && r.markdown === 'latest'),
          'latest survives newer-first/reopen',
        );
        assert(
          !recovery.some((r) => r.kind === 'source' && r.markdown === 'first'),
          'resolved newer intent prevents older recovery version after reopen',
        );
        const child = '00000000-0000-4000-8000-000000000077';
        await reopened.createChildTree({
          id: child,
          parent: { scope: 'live', itemId: null },
        });
        const tree = (await reopenedDb.pending.toArray())[0];
        await reopened.saveItemSource(child, 'latest tree body', {
          key: child,
          revision: 1,
        });
        const source = (await reopenedDb.pending.toArray()).find(
          (intent) => intent.id !== tree.id,
        )!;
        await resolveIntent(reopenedDb, source, 'matching');
        assert(
          (await reopenedDb.recovery.toArray()).some(
            (r) =>
              r.kind === 'source' &&
              r.itemId === child &&
              r.markdown === 'latest tree body',
          ),
          'older tree creation keeps latest source recovery until resolution',
        );
        await resolveIntent(reopenedDb, tree, 'superseded');
        assert(
          !(await reopenedDb.recovery.toArray()).some(
            (r) =>
              r.kind === 'source' &&
              r.itemId === child &&
              r.markdown === 'Untitled',
          ),
          'older tree acknowledgment cannot recreate its initial source',
        );
      } finally {
        reopened.close();
      }
    } else if (scenario === 'confirmed-local-successors') {
      await resolveIntent(db, (await db.pending.toArray())[0], 'matching');
      const root = { scope: 'live', itemId: null } as const;
      for (const markdown of ['second', 'third']) {
        await repo.captureItem({
          id: crypto.randomUUID(),
          location: root,
          markdown,
          draft: { key: 'compose', revision: 0 },
        });
        await resolveIntent(db, (await db.pending.toArray())[0], 'matching');
      }
      await repo.setItemColor(id, 'red');
      await repo.setItemColor(id, 'blue');
      await repo.reorderItem({ id, group: root, toIndex: 1 });
      await repo.reorderItem({ id, group: root, toIndex: 2 });
      const h = await remoteHarness(db, repo);
      try {
        await h.engine.retry();
        assert(
          h.state.state === 'up-to-date',
          'final order and color confirmed',
        );
        assert(
          (await db.pending.count()) === 0,
          'all journal entries confirmed',
        );
        assert(
          (await db.recovery.count()) === 0,
          'confirmed local successors leave no archived snapshot',
        );
      } finally {
        h.engine.close();
      }
    } else if (scenario === 'successor-admitted-during-confirmation') {
      await resolveIntent(db, (await db.pending.toArray())[0], 'matching');
      await repo.setItemColor(id, 'red');
      const h = await remoteHarness(db, repo);
      h.hookExact(async () => {
        await repo.setItemColor(id, 'blue');
        h.server.notes = await db.notes.toArray();
        await h.publishWitnesses();
        // The local editor can advance again before that write reaches the server.
        await repo.setItemColor(id, 'green');
      });
      try {
        await h.engine.retry();
        await h.engine.retry();
        assert(
          (await db.recovery.count()) === 0,
          'witnessed blue avoids a false archive',
        );
        assert(
          (await db.pending.count()) === 1,
          'only unconfirmed green remains pending',
        );
        h.server.notes = await db.notes.toArray();
        await h.publishWitnesses();
        await h.engine.retry();
        assert(h.state.state === 'up-to-date', 'the final color confirms');
      } finally {
        h.engine.close();
      }
    } else if (scenario === 'successor-arrives-after-journal-read') {
      await resolveIntent(db, (await db.pending.toArray())[0], 'matching');
      await repo.setItemColor(id, 'red');
      const h = await remoteHarness(db, repo);
      h.server.notes[0].color = 'teal';
      const pendingProbe: { toArray(): Promise<PendingIntent[]> } = db.pending;
      const readPending = pendingProbe.toArray.bind(pendingProbe);
      h.hookExact(async () => {
        pendingProbe.toArray = async () => {
          pendingProbe.toArray = readPending;
          const original = await readPending();
          await repo.setItemColor(id, 'blue');
          h.server.notes = await db.notes.toArray();
          await h.publishWitnesses();
          return original;
        };
      });
      try {
        await h.engine.retry();
        await h.engine.retry();
        assert(
          h.state.state === 'up-to-date',
          'both colors settle after the journal changes',
        );
        assert(
          (await db.recovery.count()) === 0,
          'deferred write kept its successor proof',
        );
      } finally {
        h.engine.close();
      }
    } else if (scenario === 'server-advances-between-successor-reads') {
      await resolveIntent(db, (await db.pending.toArray())[0], 'matching');
      await repo.setItemColor(id, 'red');
      await repo.setItemColor(id, 'blue');
      const blue = (await db.pending.toArray()).find(
        (intent) =>
          intent.command.kind === 'setItemColor' &&
          intent.command.color === 'blue',
      )!;
      const h = await remoteHarness(db, repo);
      await repo.setItemColor(id, 'green');
      const greenRows = await db.notes.toArray();
      await h.publishWitnesses();
      const readWitness = h.server.witnesses.get.bind(h.server.witnesses);
      h.server.witnesses.get = (id) => {
        if (id === blue.id) h.server.notes = greenRows;
        return readWitness(id);
      };
      try {
        await h.engine.retry();
        await h.engine.retry();
        assert(h.state.state === 'up-to-date', 'final green confirms');
        assert(
          (await db.recovery.count()) === 0,
          'changing server color keeps the successor proof',
        );
      } finally {
        h.engine.close();
      }
    } else if (scenario === 'rejected-source-survives-next-edit') {
      await resolveIntent(db, (await db.pending.toArray())[0], 'matching');
      await repo.saveItemSource(id, 'uniquely rejected', {
        key: id,
        revision: 1,
      });
      await resolveIntent(db, (await db.pending.toArray())[0], 'superseded');
      await db.notes.update([epoch, id], { markdown: 'different server note' });
      await repo.saveItemSource(id, 'next edit', { key: id, revision: 2 });
      await resolveIntent(db, (await db.pending.toArray())[0], 'matching');
      const records = await db.recovery.toArray();
      assert(
        records.some(
          (record) =>
            record.kind === 'source' && record.markdown === 'uniquely rejected',
        ),
        'later successful edit preserves the distinct rejected source',
      );
    } else if (scenario === 'confirmed-source-during-capture') {
      await resolveIntent(db, (await db.pending.toArray())[0], 'matching');
      await repo.saveItemSource(id, 'confirmed edit', { key: id, revision: 1 });
      const h = await remoteHarness(db, repo);
      const pause = Promise.withResolvers<void>();
      const proofRead = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const repository = repo as unknown as {
        expected: (...args: unknown[]) => Promise<unknown>;
      };
      const expected = repository.expected.bind(repository);
      repository.expected = async (...args) => {
        pause.resolve();
        await resume.promise;
        return expected(...args);
      };
      h.hookExact(async () => {
        proofRead.resolve();
        await pause.promise;
      });
      const confirmation = h.engine.retry();
      try {
        await proofRead.promise;
        const capture = repo.captureItem({
          id: crypto.randomUUID(),
          location: { scope: 'live', itemId: null },
          markdown: 'separate new note',
          draft: { key: 'compose', revision: 0 },
        });
        try {
          await confirmation;
          assert(
            (await db.recovery.count()) === 0,
            'first edit confirmed during capture',
          );
        } finally {
          resume.resolve();
          await capture;
        }
        h.server.notes = await db.notes.toArray();
        h.server.orders = await db.orders.toArray();
        await h.publishWitnesses();
        await h.engine.retry();
        assert(h.state.state === 'up-to-date', 'both edits confirmed');
        assert(
          (await db.recovery.count()) === 0,
          'capture did not resurrect confirmed text',
        );
      } finally {
        h.engine.close();
      }
    } else if (scenario === 'fix1-baseline') {
      const h = await remoteHarness(db, repo);
      try {
        await h.engine.retry();
        const confirmed = h.state.lastConfirmed;
        assert(h.state.state === 'up-to-date', 'initial baseline established');
        const initialCollections = h.collections;
        await repo.saveItemSource(id, 'ordinary matching', {
          key: id,
          revision: 1,
        });
        await h.publishWitnesses();
        h.server.notes = await db.notes.toArray();
        await h.engine.retry();
        assert(
          h.state.state === 'up-to-date' &&
            h.collections === initialCollections,
          'exact observed target advances baseline without whole-library fetch',
        );
        await repo.saveItemSource(id, 'local A', { key: id, revision: 1 });
        await h.publishWitnesses();
        h.server.notes = await db.notes.toArray();
        h.server.notes[0].markdown = 'remote B';
        h.advance();
        await h.engine.retry();
        assert(
          (h.state.state as string) === 'needs-sync' &&
            h.state.lastConfirmed === confirmed,
          'known supersession before pull cannot reuse baseline',
        );
        await db.notes.put(h.server.notes[0]);
        await h.engine.retry();
        assert(
          h.state.state === 'up-to-date',
          'matching SDK delivery restores status',
        );
        const before = h.state.lastConfirmed;
        h.advance();
        h.hook(async () => {
          await db.notes.update([await repo.getEpoch(), id], {
            markdown: 'mutation during REST',
          });
        });
        await h.engine.retry();
        assert(
          (h.state.state as string) === 'needs-sync' &&
            h.state.lastConfirmed === before,
          'final shared view rather than early snapshot governs status',
        );
        h.server.notes = await db.notes.toArray();
        await h.engine.retry();
        assert(
          h.state.state === 'up-to-date',
          'fresh server evidence restores changed local view',
        );
        await repo.saveItemSource(id, 'matching source', {
          key: id,
          revision: 2,
        });
        await h.publishWitnesses();
        h.server.notes = await db.notes.toArray();
        h.server.notes[0].done = true;
        const stamp = h.state.lastConfirmed;
        h.advance();
        await h.engine.retry();
        assert(
          (h.state.state as string) === 'needs-sync' &&
            h.state.lastConfirmed === stamp,
          'matching desired source does not hide unrelated observed server mismatch',
        );
        await db.notes.put(h.server.notes[0]);
        await h.engine.retry();
        assert(
          h.state.state === 'up-to-date',
          'full canonical target matches after delayed unrelated pull',
        );
      } finally {
        h.engine.close();
      }
    } else if (scenario === 'fix1-neutral') {
      await resolveIntent(db, (await db.pending.toArray())[0], 'matching');
      await repo.captureItem({
        id,
        location: { scope: 'live', itemId: null },
        markdown: 'original',
        draft: { key: 'compose', revision: 0 },
      });
      const p = (await db.pending.toArray())[0];
      assert(p.expected.items.length === 0, 'real capture replay is neutral');
      const { classifyOutcome } =
        await import('../../src/lib/sync/confirmation');
      const result = await classifyOutcome(p, await db.witnesses.get(p.id), {
        epoch: await repo.getEpoch(),
        items: [],
        purgedIds: [],
      });
      assert(
        result === 'superseded',
        'neutral admitted capture missing remotely is not success',
      );
      await resolveIntent(db, p, result);
      assert(
        (await db.recovery.toArray()).some(
          (r) => r.kind === 'source' && r.markdown === 'original',
        ),
        'neutral creation alternative survives resolution',
      );
      const child = '00000000-0000-4000-8000-000000000002';
      await repo.createChildTree({
        id: child,
        parent: { scope: 'live', itemId: null },
      });
      await resolveIntent(db, (await db.pending.toArray())[0], 'matching');
      await repo.createChildTree({
        id: child,
        parent: { scope: 'live', itemId: null },
      });
      const tree = (await db.pending.toArray())[0];
      assert(tree.expected.items.length === 0, 'real child replay neutral');
      const outcome = await classifyOutcome(
        tree,
        await db.witnesses.get(tree.id),
        { epoch: tree.epoch, items: [], purgedIds: [] },
      );
      assert(outcome === 'superseded', 'neutral missing tree is not success');
      await resolveIntent(db, tree, outcome);
      assert(
        (await db.recovery.toArray()).some(
          (r) =>
            r.kind === 'source' &&
            r.itemId === child &&
            r.markdown === 'Untitled',
        ),
        'neutral tree exact source retained',
      );
    } else if (scenario === 'device-tables') {
      assert(
        [
          db.drafts.name,
          db.undo.name,
          db.recovery.name,
          db.pending.name,
          db.device.name,
        ].join(',') ===
          'deviceDrafts,deviceUndo,deviceRecovery,devicePending,deviceState',
        'device aliases have distinct physical tables',
      );
      assert(
        !db.tables.some((table) =>
          ['drafts', 'undo', 'recovery', 'pending', 'device'].includes(
            table.name,
          ),
        ),
        'no legacy physical device-table aliases',
      );
      const cloud = new ScratchtreeDatabase({
        name: name + '-configured',
        databaseUrl: 'https://example.invalid',
      });
      try {
        assert(
          cloud.cloud.options?.unsyncedTables?.join(',') ===
            'deviceDrafts,deviceUndo,deviceRecovery,devicePending,deviceState',
          'every physical device table unsynced',
        );
        assert(
          cloud.cloud.options?.largeStringThreshold === Infinity &&
            cloud.cloud.options.socialAuth === false,
          'source REST representation and explicit OTP configuration',
        );
      } finally {
        cloud.close();
      }
    } else if (scenario === 'overflow-input') {
      const template = (await db.notes.toArray())[0];
      await db.notes.bulkAdd(
        Array.from({ length: 20000 }, (_, n) => ({
          ...template,
          id: `00000000-0000-4000-8000-${String(n + 2).padStart(12, '0')}`,
          markdown: 'overflow',
        })),
      );
      let failed = false;
      try {
        await repo.refreshFromRemote([
          { key: id, markdown: 'latest overflow input 雪😀', revision: 7 },
        ]);
      } catch {
        failed = true;
      }
      assert(failed, 'overflow cannot replace last valid view');
      try {
        await repo.checkpointDraft(id, 'latest after overflow 雪😀', 8);
      } catch {}

      assert(
        (await rawRecovery(db, repo.libraryId)).buffers.some(
          (b) => b.key === id && b.markdown === 'latest after overflow 雪😀',
        ),
        'raw export durably retains latest dirty input',
      );
      const reopenedDb = new ScratchtreeDatabase({ name }),
        reopened = new DexieRepository(reopenedDb, files);
      await reopenedDb.open();
      assert(
        (await rawRecovery(reopenedDb, repo.libraryId)).buffers.some(
          (b) => b.revision === 8,
        ),
        'raw input survives reopen',
      );
      const engine = new SyncEngine({
        db: reopenedDb,
        repository: reopened,
        files,
        serialize: serial(),
        onInvalidation: () => {},
      });
      await engine.purgeOverflow({
        libraryId: reopened.libraryId,
        epoch,
        rows: (await engine.inspectOverflow()).rows.filter(
          (row) => row.id === '00000000-0000-4000-8000-000000020001',
        ),
      });
      const view = await reopened.loadWorkspace();
      assert(
        view.drafts.some(
          (d) => d.key === id && d.markdown === 'latest after overflow 雪😀',
        ),
        'valid resumption installs exact latest draft',
      );
      assert(
        (await rawRecovery(reopenedDb, repo.libraryId)).buffers.length === 0,
        'raw input clears only after strict adoption',
      );
      engine.close();
      reopened.close();
    } else if (scenario === 'latest-intent') {
      await repo.saveItemSource(id, 'first saved', { key: id, revision: 1 });
      const p = (await db.pending.toArray()).find(
        (x) => x.command.kind === 'saveItemSource',
      )!;
      await repo.saveItemSource(id, 'second saved', { key: id, revision: 2 });
      await repo.saveItemSource(id, 'newest during acknowledgment', {
        key: id,
        revision: 3,
      });
      await resolveIntent(db, p, 'superseded');
      const recoveries = await db.recovery.toArray();
      assert(
        !recoveries.some(
          (r) => r.kind === 'source' && r.markdown === 'first saved',
        ),
        'older local intermediate is not invented version history',
      );
      assert(
        recoveries.some(
          (r) =>
            r.kind === 'source' &&
            r.markdown === 'newest during acknowledgment',
        ),
        'latest in-flight local alternative retained',
      );
      assert(
        (await db.pending.toArray()).some(
          (x) =>
            x.command.kind === 'saveItemSource' &&
            x.command.markdown === 'newest during acknowledgment',
        ),
        'older acknowledgment does not clear newest intent',
      );
    } else if (
      scenario === 'engine-confirmation' ||
      scenario === 'engine-bounds' ||
      scenario === 'engine-fetch-deadline' ||
      scenario === 'engine-body-deadline'
    ) {
      if (scenario === 'engine-bounds')
        for (let i = 0; i < 18; i++)
          await repo.setItemColor(id, i % 2 ? 'red' : 'blue');
      let offline = false,
        invalidExpiration = false,
        fetches = 0;
      Object.defineProperty(db, 'cloudEnabled', { value: true });
      Object.defineProperty(db, 'cloud', {
        value: {
          options: { databaseUrl: 'https://example.invalid' },
          currentUser: {
            getValue: () => ({
              isLoggedIn: true,
              accessToken: 'synthetic-token',
              accessTokenExpiration: invalidExpiration
                ? new Date(NaN)
                : new Date(Date.now() + 60000),
            }),
          },
        },
      });
      if (
        scenario === 'engine-fetch-deadline' ||
        scenario === 'engine-body-deadline'
      ) {
        assert(
          advanceConfirmationClock,
          'deadline case requires a paused clock',
        );
        await checkConfirmationDeadline(
          db,
          repo,
          scenario === 'engine-fetch-deadline' ? 'fetch' : 'body',
          advanceConfirmationClock,
        );
        return 'ok';
      }
      const pointer = await db.libraries.get(repo.libraryId);
      const notes = await db.notes.toArray(),
        orders = await db.orders.toArray(),
        purges = await db.purges.toArray();
      const fetcher: typeof fetch = async (input) => {
        fetches++;
        if (offline) throw new Error('offline');
        const url = new URL(String(input)),
          parts = url.pathname.split('/'),
          table = parts[2];
        let value: unknown;
        if (table === 'libraries')
          value =
            pointer && decodeURIComponent(parts[3]) === pointer.id
              ? pointer
              : undefined;
        else if (table === 'notes' && parts[3])
          value = notes.find(
            (row) => row.id === JSON.parse(decodeURIComponent(parts[3]))[1],
          );
        else if (table === 'purges' && parts[3])
          value = purges.find(
            (row) => row.id === JSON.parse(decodeURIComponent(parts[3]))[1],
          );
        else if (table === 'witnesses')
          value = await db.witnesses.get(decodeURIComponent(parts[3]));
        else
          value =
            table === 'notes' ? notes : table === 'orders' ? orders : purges;
        return value === undefined
          ? new Response('', { status: 404 })
          : new Response(JSON.stringify(value));
      };
      const queue = serial();
      const engine = new SyncEngine({
        db,
        repository: repo,
        files,
        serialize: queue,
        onInvalidation: () => {},
        fetch: fetcher,
      });
      if (scenario === 'engine-bounds') {
        const appliedCount = async () =>
          (await db.pending.toArray()).filter((row) => row.localApplied).length;
        const before = await appliedCount();
        assert(
          before > 8,
          'batch case starts with more than eight applied intents',
        );
        const retry = engine.retry();
        const lifecycle = queue(async () => {
          const after = await appliedCount();
          assert(
            after < before,
            'bounded turn makes real confirmation progress',
          );
          assert(
            after >= before - 8,
            'lifecycle receives queue after bounded intent batch',
          );
        });
        await lifecycle;
        await retry;
        engine.close();
        const retained = await db.pending.count();
        let attempts = 0;
        const unknown = new SyncEngine({
          db,
          repository: repo,
          files,
          serialize: queue,
          onInvalidation: () => {},
          fetch: async (input, init) => {
            attempts++;
            return String(input).includes('/witnesses/')
              ? new Response('', { status: 404 })
              : fetcher(input, init);
          },
        });
        await unknown.retry();
        await new Promise((r) => setTimeout(r, 150));
        const afterPass = attempts;
        await new Promise((r) => setTimeout(r, 150));
        assert(
          attempts === afterPass,
          'no-progress unknown pass does not self-poll',
        );
        unknown.close();
        let entered!: () => void;
        const ready = new Promise<void>((resolve) => (entered = resolve));
        let observed: AbortSignal | undefined;
        const stopping = new SyncEngine({
          db,
          repository: repo,
          files,
          serialize: queue,
          onInvalidation: () => {},
          fetch: async (_input, init) => {
            observed = init?.signal ?? undefined;
            entered();
            return new Promise(() => {});
          },
        });
        const stoppingWork = stopping.retry();
        await ready;
        stopping.close();
        await queue(async () => {});
        await stoppingWork;
        assert(
          observed?.aborted && (await db.pending.count()) === retained,
          'close aborts active REST before lifecycle proceeds',
        );
        const captured = (await db.pending.toArray())[0];
        const abort = new AbortController();
        const hook = (key: unknown) => {
          if (key === captured.id) abort.abort();
        };
        db.pending.hook('deleting', hook);
        try {
          try {
            await resolveIntent(db, captured, 'matching', abort.signal);
          } catch {}
          assert(
            !!(await db.pending.get(captured.id)),
            'abort at acknowledgment transaction rolls back pending deletion',
          );
        } finally {
          db.pending.hook('deleting').unsubscribe(hook);
        }
        return 'ok';
      }
      let state = '';
      engine.subscribe((s) => (state = s.state));
      await engine.retry();
      assert(
        state === 'up-to-date',
        'admission and validated remote outcome confirm',
      );
      invalidExpiration = true;
      const beforeFetches = fetches;
      await engine.retry();
      assert(
        (state as string) === 'needs-sync' && fetches === beforeFetches,
        'invalid token expiration is unknown without sending credentials',
      );
      invalidExpiration = false;
      await engine.retry();
      offline = true;
      await engine.retry();
      assert(
        (state as string) === 'needs-sync',
        'a clean offline retry cannot invent a new confirmation',
      );
      engine.close();
    } else if (scenario === 'convergence') {
      const second = new ScratchtreeDatabase({ name: name + '-second' });
      const r2 = new DexieRepository(second, files);
      try {
        await second.open();
        await second.libraries.add({ id: repo.libraryId, epoch });
        await second.notes.bulkPut(await db.notes.toArray());
        await second.orders.bulkPut(await db.orders.toArray());
        await r2.loadWorkspace();
        const id2 = '00000000-0000-4000-8000-000000000002',
          id3 = '00000000-0000-4000-8000-000000000003';
        await repo.captureItem({
          id: id2,
          location: { scope: 'live', itemId: null },
          markdown: 'offline A',
          draft: { key: 'compose', revision: 1 },
        });
        await r2.captureItem({
          id: id3,
          location: { scope: 'live', itemId: null },
          markdown: 'offline B',
          draft: { key: 'compose', revision: 1 },
        });
        const left = await db.notes.toArray(),
          right = await second.notes.toArray(),
          winningOrder = await second.orders.toArray();
        await db.notes.bulkPut(right.filter((x) => x.id === id3));
        await second.notes.bulkPut(left.filter((x) => x.id === id2));
        await db.orders.bulkPut(winningOrder);
        assert(
          JSON.stringify((await repo.loadWorkspace()).items) ===
            JSON.stringify((await r2.loadWorkspace()).items),
          'actual clients converge concurrent inserts with lost order',
        );
        const rows = await db.notes.toArray();
        rows.find((x) => x.id === id)!.placement.parentId = id2;
        rows.find((x) => x.id === id2)!.placement.parentId = id;
        await db.notes.bulkPut(rows);
        await second.notes.bulkPut([...rows].reverse());
        assert(
          JSON.stringify((await repo.loadWorkspace()).items) ===
            JSON.stringify((await r2.loadWorkspace()).items),
          'cycle projection permutation convergence',
        );
        const tombstone = { id: id2, epoch, purgedAt: Date.now() };
        await db.purges.put(tombstone);
        await second.purges.put(tombstone);
        const a = await repo.loadWorkspace(),
          b = await r2.loadWorkspace();
        assert(
          JSON.stringify(a.items) === JSON.stringify(b.items),
          'purged-parent orphan source convergence',
        );
        assert(
          a.items.find((x) => x.id === id)?.markdown === 'original',
          'orphan source retained',
        );
      } finally {
        r2.close();
        await second.delete();
      }
    } else if (scenario === 'sequence') {
      const now = Date.now,
        base = now();
      try {
        Date.now = () => base + 1000;
        await repo.saveItemSource(id, 'second', { key: id, revision: 1 });
        await repo.setItemDone(id, true);
        Date.now = () => base + 500;
        await repo.setItemColor(id, 'red');
      } finally {
        Date.now = now;
      }
      const transfer = await repo.readTransfer();
      assert(
        transfer.pending.map((p) => p.sequence).join(',') === '1,2,3,4',
        'monotonic sequence despite same/back clock',
      );
      assert(
        transfer.pending.map((p) => p.command.kind).join(',') ===
          'captureItem,saveItemSource,setItemDone,setItemColor',
        'journal preserves dependent command order',
      );
      const reopenedDb = new ScratchtreeDatabase({ name });
      const reopened = new DexieRepository(reopenedDb, files);
      await reopened.loadWorkspace();
      assert(
        (await reopened.readTransfer()).pending
          .map((p) => p.sequence)
          .join(',') === '1,2,3,4',
        'ordered journal survives reopen',
      );
      await reopened.saveItemSource(id, 'after reopen', {
        key: id,
        revision: 2,
      });
      assert(
        (await reopened.readTransfer()).pending.at(-1)?.sequence === 5,
        'counter survives reopen',
      );
      reopened.close();
    } else if (
      scenario.startsWith('overflow-cloud') ||
      scenario === 'overflow-legacy' ||
      scenario === 'overflow-owner' ||
      scenario === 'overflow-tombstone' ||
      scenario === 'overflow-stale' ||
      scenario === 'overflow-race' ||
      scenario === 'overflow-metadata'
    ) {
      const first = (await db.notes.get([epoch, id]))!;
      const oversized = {
        ...first,
        id: crypto.randomUUID(),
        markdown: 'Same heading\n'.padEnd(
          (scenario === 'overflow-stale' ? MAX_ENVELOPE : MAX_SOURCE) + 1,
          'x',
        ),
      };
      const unrelated = { ...first, id: crypto.randomUUID() };
      const extra =
        scenario === 'overflow-cloud-batch'
          ? Array.from({ length: 7 }, () => ({
              ...first,
              id: crypto.randomUUID(),
            }))
          : [];
      await db.notes.bulkAdd([oversized, unrelated, ...extra]);
      const cloud = scenario.startsWith('overflow-cloud')
        ? await remoteHarness(db, repo)
        : undefined;
      const engine =
        cloud?.engine ??
        new SyncEngine({
          db,
          repository: repo,
          files,
          serialize: serial(),
          onInvalidation: () => {},
        });
      try {
        const inspect = async () => {
          const inspection = await engine.inspectOverflow();
          assert(inspection.overflow, 'expected shared overflow');
          const rows = [id, oversized.id, ...extra.map((row) => row.id)].map(
            (key) => inspection.rows.find((row) => row.id === key)!,
          );
          return { libraryId: inspection.libraryId, epoch, rows };
        };
        const selection = await inspect();
        const witnesses = await db.witnesses.count();
        const pending = JSON.stringify(await db.pending.toArray());
        const user = cloud
          ? { ...db.cloud.currentUser.getValue(), userId: 'synthetic-overflow' }
          : undefined;
        if (user) Object.assign(db.cloud.currentUser, { getValue: () => user });
        if (
          scenario === 'overflow-legacy' ||
          scenario === 'overflow-cloud-legacy'
        ) {
          const oldCorrection = async (
            ids: string[],
            options: { applied?: boolean; epoch?: string } = {},
          ) => {
            const oldEpoch = options.epoch ?? epoch;
            const command = {
              kind: 'correctivePurge' as const,
              epoch: oldEpoch,
              ids,
            };
            const expected = { items: [], orders: [], purgedIds: ids };
            return preservePendingIntent(db, {
              id: crypto.randomUUID(),
              epoch: oldEpoch,
              command,
              expected,
              fingerprint: await digest({ epoch: oldEpoch, command }),
              digest: await digest({ command, expected }),
              recordedAt: Date.now(),
              localApplied: options.applied ?? false,
              sequence: 0,
            });
          };
          const ids = selection.rows.map((row) => row.id);
          const retire = [
            await oldCorrection(ids),
            await oldCorrection(ids),
            await oldCorrection([...ids].reverse()),
          ];
          const witnessed = await oldCorrection(ids);
          await db.witnesses.put({
            id: witnessed.id,
            epoch,
            digest: witnessed.digest,
            recordedAt: witnessed.recordedAt,
          });
          const resolved = await oldCorrection(ids);
          await db.device.put({
            key: 'resolved-witness:' + resolved.id,
            value: { id: resolved.id },
          });
          const malformed = await oldCorrection(ids);
          await db.pending.update(malformed.id, { digest: 'bad-proof' });
          const wrongOrder = await oldCorrection([...ids].reverse());
          await db.pending.update(wrongOrder.id, {
            fingerprint: retire[0].fingerprint,
          });
          await oldCorrection(ids, { applied: true });
          await oldCorrection(ids, { epoch: 'other-epoch' });
          await oldCorrection([id, id]);
          await oldCorrection([id, unrelated.id]);
          if (cloud) {
            for (let i = 0; i < 8; i++) retire.push(await oldCorrection(ids));
            const remote = await oldCorrection([...ids].reverse());
            cloud.server.witnesses.set(remote.id, {
              id: remote.id,
              epoch,
              digest: remote.digest,
              recordedAt: remote.recordedAt,
            });
          }
          const before = await db.pending.toArray();
          await engine.purgeOverflow(selection);
          const entries = await db.pending.toArray();
          const keep = before.filter(
            (entry) => !retire.some((item) => item.id === entry.id),
          );
          assert(
            entries.length === keep.length + 1 &&
              keep.every((item) =>
                entries.some(
                  (entry) => JSON.stringify(item) === JSON.stringify(entry),
                ),
              ) &&
              entries.some(
                (entry) =>
                  entry.localApplied &&
                  entry.command.kind === 'correctivePurge' &&
                  entry.command.reviewDigest,
              ),
            'retire every exact unwitnessed unapplied correction in either order and preserve every other receipt',
          );
          if (cloud)
            assert(
              cloud.witnessReads.length === 1 && cloud.witnessReads[0] === null,
              'multiple stale commands use one epoch witness read',
            );
          return 'ok';
        }
        if (scenario === 'overflow-owner') {
          const other = new DexieRepository(db, files, 'other-account');
          await db.libraries.put({ id: other.libraryId, epoch });
          const otherEngine = new SyncEngine({
            db,
            repository: other,
            files,
            serialize: serial(),
            onInvalidation: () => {},
          });
          try {
            assert(
              (await otherEngine.purgeOverflow(selection).then(
                () => false,
                () => true,
              )) && (await db.notes.count()) === 3,
              'identical rows in a different library cannot reuse the selection',
            );
          } finally {
            otherEngine.close();
          }
          return 'ok';
        }
        if (scenario === 'overflow-tombstone') {
          await db.purges.put({ epoch, id, purgedAt: 42 });
          assert(
            (await engine.purgeOverflow(selection).then(
              () => false,
              () => true,
            )) &&
              (await db.purges.get([epoch, id]))?.purgedAt === 42 &&
              (await db.notes.count()) === 3,
            'a peer purge must keep its timestamp and reject the batch',
          );
          return 'ok';
        }
        const changed =
          scenario === 'overflow-metadata'
            ? { ...oversized, done: true }
            : { ...oversized, markdown: oversized.markdown + ' peer edit 雪' };
        if (cloud && user) {
          const reject = async (message: string, request = selection) => {
            const rejected = await engine.purgeOverflow(request).then(
              () => false,
              () => true,
            );
            assert(
              rejected &&
                (await db.notes.count()) === 3 + extra.length &&
                (await db.purges.count()) === 0 &&
                (await db.witnesses.count()) === witnesses &&
                JSON.stringify(await db.pending.toArray()) === pending,
              message,
            );
          };
          const index = cloud.server.notes.findIndex(
            (row) => row.id === oversized.id,
          );
          cloud.server.notes[index] = changed;
          await reject('undelivered server edit must prevent correction');
          cloud.server.notes[index] = {
            ...oversized,
            markdown: 'already corrected',
          };
          await reject(
            'a smaller server library no longer authorizes deletion of an unchanged note',
            { ...selection, rows: [selection.rows[0]] },
          );
          cloud.server.notes[index] = oversized;
          const orders = cloud.server.orders;
          cloud.server.orders = [];
          await reject('an unseen order change must prevent correction');
          cloud.server.orders = orders;
          const groups = cloud.server.groupRow;
          cloud.server.groupRow = {
            id: groupRowId(epoch),
            epoch: 'unseen group changes',
          };
          await reject('an unseen group change must prevent correction');
          cloud.server.groupRow = groups;
          cloud.server.pointer.epoch = 'replacement';
          await reject('a replaced server pointer must prevent correction');
          cloud.server.pointer.epoch = epoch;
          cloud.hook(async () => new Response('', { status: 503 }));
          await reject('unavailable confirmation must prevent correction');
          cloud.server.purges.push({ epoch, id, purgedAt: 42 });
          await reject('a remote tombstone must prevent correction');
          cloud.server.purges.length = 0;
          cloud.hook(async () => {
            user.userId = 'another-account';
          });
          await reject(
            'a change of authenticated user must prevent correction',
          );
          user.userId = 'synthetic-overflow';
          await engine.purgeOverflow(selection);
          assert(
            (await db.purges.count()) === selection.rows.length &&
              (await db.notes.get([epoch, unrelated.id]))?.markdown ===
                unrelated.markdown,
            'matching server and cache allow the exact selection',
          );
          return 'ok';
        }
        if (scenario === 'overflow-race') {
          const assess = repo.assessView.bind(repo);
          repo.assessView = (...args) =>
            assess(...args).then(async (result) => {
              repo.assessView = assess;
              await db.notes.put(changed);
              return result;
            });
        } else await db.notes.put(changed);
        for (const attempt of ['confirmation', 'retry']) {
          const rejected = await engine.purgeOverflow(selection).then(
            () => false,
            () => true,
          );
          const saved = await db.notes.get([epoch, oversized.id]);
          assert(
            rejected &&
              saved?.markdown === changed.markdown &&
              saved.done === changed.done &&
              (await db.notes.get([epoch, id])) &&
              (await db.witnesses.count()) === witnesses &&
              (await db.purges.count()) === 0,
            'stale ' + attempt + ' must preserve every selected note',
          );
        }
        assert(
          JSON.stringify(await db.pending.toArray()) === pending,
          'stale rejection must leave no pending correction',
        );
        const reviewed = await inspect();
        if (scenario === 'overflow-race') reviewed.rows.shift();
        await db.notes.update([epoch, unrelated.id], { markdown: 'newer' });
        await engine.purgeOverflow(reviewed);
        const corrections = (await db.pending.toArray()).filter(
          (p) => p.command.kind === 'correctivePurge',
        );
        assert(
          corrections.length === 1 &&
            corrections[0].localApplied &&
            corrections[0].command.kind === 'correctivePurge' &&
            corrections[0].command.reviewDigest === (await digest(reviewed)),
          'only the newly reviewed batch gets a receipt',
        );
        assert(
          (await db.purges.count()) === reviewed.rows.length &&
            (await db.notes.count()) === 3 - reviewed.rows.length &&
            (await db.notes.get([epoch, unrelated.id]))?.markdown === 'newer',
          'fresh inspection authorizes only the selected rows',
        );
      } finally {
        engine.close();
      }
    } else if (scenario === 'overflow') {
      const template = (await db.notes.toArray())[0];
      const rows = Array.from({ length: 20000 }, (_, n) => ({
        ...template,
        id: `00000000-0000-4000-8000-${String(n + 2).padStart(12, '0')}`,
        markdown: `overflow ${n}`,
      }));
      await db.notes.bulkAdd(rows);
      const engine = new SyncEngine({
        db,
        repository: repo,
        files,
        serialize: serial(),
        onInvalidation: () => {},
      });
      const before = await engine.inspectOverflow();
      assert(
        before.overflow && before.rows.length === 20001,
        'all raw overflow rows available',
      );
      await engine.purgeOverflow({
        libraryId: before.libraryId,
        epoch,
        rows: before.rows.filter((row) => row.id === id),
      });
      assert(
        !(await engine.inspectOverflow()).overflow,
        'exact corrective deletion returns valid',
      );
      assert((await db.notes.count()) === 20000, 'no unrelated source removed');
      assert(
        (await db.pending.toArray()).some(
          (p) =>
            p.command.kind === 'correctivePurge' &&
            p.expected.purgedIds.length === 1,
        ),
        'corrective intent exact',
      );
      engine.close();
    } else if (scenario === 'transfer') {
      const transfer = await repo.readTransfer();
      assert(
        transfer.epoch === epoch &&
          transfer.backup.library.items[0].id === id &&
          transfer.pending.length === 1,
        'consistent full transfer',
      );
    } else if (scenario === 'engine') {
      const engine = new SyncEngine({
        db,
        repository: repo,
        files,
        serialize: serial(),
        onInvalidation: () => {},
      });
      engine.start();
      await engine.retry();
      engine.close();
      assert(db.isOpen(), 'engine does not own database');
      assert((await db.pending.count()) === 1, 'local-only intent retained');
    } else if (scenario === 'refresh') {
      await db.libraries.put({ id: repo.libraryId, epoch: 'replacement' });
      let result = await repo.refreshFromRemote([
        { key: id, markdown: 'latest unsaved', revision: 2 },
      ]);
      assert(result.replaced, 'replacement reported');
      assert(result.workspace.items.length === 0, 'replacement empty');
      result = await repo.refreshFromRemote([
        {
          key: id,
          markdown: 'newer during IO',
          revision: 3,
          originEpoch: epoch,
        },
      ]);
      assert(
        (await db.recovery.toArray()).some(
          (r) =>
            r.kind === 'draft' &&
            r.markdown === 'newer during IO' &&
            r.originEpoch === epoch,
        ),
        'latest old-epoch input retained',
      );
    } else if (scenario === 'receipts') {
      const p = (await db.pending.toArray())[0];
      await repo.saveItemSource(id, 'newest', { key: id, revision: 1 });
      const newer = (await db.pending.toArray()).find((x) => x.id !== p.id)!;
      await resolveIntent(db, p, 'matching');
      assert(!(await db.pending.get(p.id)), 'exact accepted intent removed');
      const receipt = await db.witnesses.get(p.id);
      await cleanupResolvedWitness(db, p.id, receipt);
      assert(
        !!(await db.device.get(`resolved-witness:${p.id}`)),
        'cleanup retains receipt marker until server absence',
      );
      await cleanupResolvedWitness(db, p.id, null);
      assert(
        !(await db.device.get(`resolved-witness:${p.id}`)),
        'proven absent witness releases marker',
      );
      assert(!!(await db.pending.get(newer.id)), 'newer intent retained');
      await resolveIntent(db, newer, 'superseded');
      assert(
        !(await db.pending.get(newer.id)),
        'resolved superseded intent retired',
      );
      assert(
        (await db.recovery.toArray()).some(
          (r) => r.kind === 'source' && r.markdown === 'newest',
        ),
        'superseded source recoverable',
      );
    } else if (scenario === 'purge') {
      await db.purges.put({ id, epoch, purgedAt: 5 });
      const result = await repo.refreshFromRemote([
        { key: id, markdown: 'latest purged input', revision: 5 },
      ]);
      assert(result.removedIds.includes(id), 'exact removed owner');
      assert(
        (await db.recovery.toArray()).some(
          (r) => r.kind === 'draft' && r.markdown === 'latest purged input',
        ),
        'purged input durable',
      );
    } else throw new Error('Unknown Task3 scenario: ' + scenario);
    return 'ok';
  } finally {
    repo.close();
    await db.delete();
  }
}

export async function runHosted(config: {
  databaseUrl: string;
  demoEmail: string;
}) {
  if (
    config.databaseUrl !== 'https://zjf0aymuw.dexie.cloud' ||
    !config.demoEmail.endsWith('@demo.local')
  )
    throw new Error('Disposable synthetic database required.');
  const { readRemoteLibrary, readRemoteRow, classifyOutcome } =
    await import('../../src/lib/sync/confirmation');
  const name = 'task3-hosted-' + crypto.randomUUID(),
    libraryId = 'task3-' + crypto.randomUUID(),
    epoch = crypto.randomUUID();
  let db = new ScratchtreeDatabase({
    name,
    databaseUrl: config.databaseUrl,
    automaticSync: true,
  });
  const other = new ScratchtreeDatabase({
    name: name + '-other',
    databaseUrl: config.databaseUrl,
    automaticSync: true,
  });
  db.cloud.configure({ ...db.cloud.options!, largeStringThreshold: Infinity });
  other.cloud.configure({
    ...other.cloud.options!,
    largeStringThreshold: Infinity,
  });
  let repo = new DexieRepository(db, files, libraryId);
  const repo2 = new DexieRepository(other, files, libraryId);
  const step = async <T>(name: string, work: Promise<T>): Promise<T> =>
    Promise.race([
      work,
      new Promise<T>((_, reject) =>
        setTimeout(
          () => reject(new Error('Hosted step timed out: ' + name)),
          20000,
        ),
      ),
    ]);
  try {
    await step('first open', db.open());
    await step(
      'first login',
      db.cloud.login({ email: config.demoEmail, grant_type: 'demo' }),
    );
    await db.libraries.add({ id: libraryId, epoch });
    await repo.loadWorkspace();
    await repo.captureItem({
      id,
      location: { scope: 'live', itemId: null },
      markdown: 'synthetic ' + name,
      draft: { key: 'compose', revision: 0 },
    });
    await step('first push', db.cloud.sync({ purpose: 'push', wait: true }));
    const schemaKeys = () =>
      Object.fromEntries(
        ['notes', 'orders', 'purges', 'libraries', 'witnesses'].map((table) => [
          table,
          (
            db.cloud.schema as Record<string, { primaryKey?: unknown }> | null
          )?.[table]?.primaryKey ?? null,
        ]),
      );
    const schemaBefore = schemaKeys();
    db.close();
    db = new ScratchtreeDatabase({
      name,
      databaseUrl: config.databaseUrl,
      automaticSync: true,
    });
    db.cloud.configure({
      ...db.cloud.options!,
      largeStringThreshold: Infinity,
    });
    await step('reopened first client', db.open());
    const schemaAfter = schemaKeys();
    console.info(
      'task3-schema:' + JSON.stringify({ schemaBefore, schemaAfter }),
    );
    await step(
      'reopened schema push',
      db.cloud.sync({ purpose: 'push', wait: true }),
    );
    repo = new DexieRepository(db, files, libraryId);
    await repo.loadWorkspace();
    await repo.saveItemSource(id, 'synthetic reopened ' + name, {
      key: id,
      revision: 1,
    });
    await step(
      'forced enriched schema push',
      db.cloud.sync({ purpose: 'push', wait: true }),
    );

    await other.open();
    await step(
      'second login',
      other.cloud.login({ email: config.demoEmail, grant_type: 'demo' }),
    );
    await step(
      'second pull',
      other.cloud.sync({ purpose: 'pull', wait: true }),
    );
    await repo2.loadWorkspace();
    assert(
      (await repo2.loadWorkspace()).items.some((x) => x.id === id),
      'actual second client source',
    );
    const user = db.cloud.currentUser.getValue(),
      options = {
        databaseUrl: config.databaseUrl,
        automaticSync: true,
        token: user.accessToken!,
        libraryId,
        epoch,
      };
    const remote = await readRemoteLibrary(options);
    assert(
      remote.items.some((x) => x.id === id),
      'managed collection projection',
    );
    const pending = (await db.pending.toArray()).find(
        (p) => p.command.kind === 'saveItemSource',
      )!,
      witness = await readRemoteRow(options, 'witnesses', pending.id);
    assert(
      (await classifyOutcome(pending, witness, remote)) === 'matching',
      'actual witness admission and source',
    );
    const engine = new SyncEngine({
      db,
      repository: repo,
      files,
      serialize: serial(),
      onInvalidation: () => {},
    });
    await engine.retry();
    assert(
      (await db.pending.count()) === 0,
      'production engine confirmed admitted creation',
    );
    const source = 'Large synthetic exact 雪😀\r\n' + 'x'.repeat(40000);
    await repo.saveItemSource(id, source, { key: id, revision: 2 });
    await step('first push', db.cloud.sync({ purpose: 'push', wait: true }));
    await engine.retry();
    assert(
      (await db.pending.count()) === 0,
      'large source direct REST confirmed',
    );
    await step(
      'second pull',
      other.cloud.sync({ purpose: 'pull', wait: true }),
    );
    assert(
      (await repo2.loadWorkspace()).items.find((x) => x.id === id)?.markdown ===
        source,
      'large source second client exact',
    );
    await repo.saveItemSource(id, 'local alternative before external write', {
      key: id,
      revision: 3,
    });
    await step(
      'alternative push',
      db.cloud.sync({ purpose: 'push', wait: true }),
    );
    await step(
      'competing pull',
      other.cloud.sync({ purpose: 'pull', wait: true }),
    );
    await repo2.saveItemSource(id, 'remote canonical source', {
      key: id,
      revision: 1,
    });
    await step(
      'competing push',
      other.cloud.sync({ purpose: 'push', wait: true }),
    );
    await step(
      'local supersession pull',
      db.cloud.sync({ purpose: 'pull', wait: true }),
    );
    await engine.retry();
    assert(
      (await db.recovery.toArray()).some(
        (r) =>
          r.kind === 'source' &&
          r.markdown === 'local alternative before external write',
      ),
      'genuine superseded local alternative durable',
    );
    const missing = crypto.randomUUID(),
      command = {
        kind: 'saveItemSource' as const,
        id: missing,
        markdown: 'missing-target exact recovery',
        draft: { key: missing, revision: 1 },
      },
      expected = { items: [], orders: [], purgedIds: [] };
    const noop: PendingIntent = {
      id: crypto.randomUUID(),
      epoch,
      sequence: 0,
      recordedAt: Date.now(),
      command,
      expected,
      localApplied: false,
      fingerprint: await digest({ epoch, command }),
      digest: await digest({ command, expected }),
    };
    await preservePendingIntent(db, noop);
    await db.transaction(
      'rw',
      [db.notes, db.witnesses, db.pending],
      async () => {
        assert(
          (await db.notes.update([epoch, missing], {
            markdown: command.markdown,
          })) === 0,
          'actual missing-target update no-op',
        );
        await db.witnesses.add({
          id: noop.id,
          epoch,
          digest: noop.digest,
          recordedAt: noop.recordedAt,
        });
        await db.pending.update(noop.id, { localApplied: true });
      },
    );
    await step(
      'no-op witness push',
      db.cloud.sync({ purpose: 'push', wait: true }),
    );
    await engine.retry();
    assert(
      !(await db.pending.get(noop.id)) &&
        (await db.recovery.toArray()).some(
          (r) =>
            r.kind === 'source' &&
            r.itemId === missing &&
            r.markdown === command.markdown,
        ),
      'admitted no-op is recovered rather than acknowledged source',
    );
    await repo.saveItemSource(id, 'cleanup survives failure', {
      key: id,
      revision: 4,
    });
    const cleanup = (await db.pending.toArray()).find(
      (p) =>
        p.command.kind === 'saveItemSource' &&
        p.command.markdown === 'cleanup survives failure',
    )!;
    await step(
      'cleanup source push',
      db.cloud.sync({ purpose: 'push', wait: true }),
    );
    const originalDelete = db.witnesses.delete.bind(db.witnesses);
    db.witnesses.delete = () =>
      ScratchtreeDatabase.Promise.reject(
        new Error('synthetic cleanup IO failure'),
      );
    try {
      await engine.retry();
      assert(
        !(await db.pending.get(cleanup.id)),
        'cleanup failure cannot revoke acknowledged source',
      );
      assert(
        !!(await db.device.get('resolved-witness:' + cleanup.id)),
        'cleanup retry context retained',
      );
    } finally {
      db.witnesses.delete = originalDelete;
    }
    await engine.retry();
    await step(
      'cleanup deletion push',
      db.cloud.sync({ purpose: 'push', wait: true }),
    );
    await engine.retry();
    assert(
      !(await db.device.get('resolved-witness:' + cleanup.id)),
      'server witness absence completes exact cleanup',
    );
    await repo.saveItemSource(id, 'lost reply survives persistent reopen', {
      key: id,
      revision: 5,
    });
    const lost = (await db.pending.toArray()).find(
      (p) => p.command.kind === 'saveItemSource',
    )!;
    await step(
      'lost source push',
      db.cloud.sync({ purpose: 'push', wait: true }),
    );
    let drop = true;
    const lostEngine = new SyncEngine({
      db,
      repository: repo,
      files,
      serialize: serial(),
      onInvalidation: () => {},
      fetch: async (...args) => {
        const response = await fetch(...args);
        if (drop) {
          drop = false;
          throw new Error('synthetic lost REST reply');
        }
        return response;
      },
    });
    await lostEngine.retry();
    assert(
      !!(await db.pending.get(lost.id)),
      'lost reply retains exact intent',
    );
    lostEngine.close();
    engine.close();
    db.close();
    db = new ScratchtreeDatabase({
      name,
      databaseUrl: config.databaseUrl,
      automaticSync: true,
    });
    await step('persistent restart open', db.open());
    await step(
      'persistent restart pull',
      db.cloud.sync({ purpose: 'pull', wait: true }),
    );
    repo = new DexieRepository(db, files, libraryId);
    await repo.loadWorkspace();
    assert(
      db.cloud.currentUser.getValue().isLoggedIn,
      'public persistent user restored without login',
    );
    assert(
      !!(await db.pending.get(lost.id)),
      'restart retains unknown exact intent',
    );
    const resumed = new SyncEngine({
      db,
      repository: repo,
      files,
      serialize: serial(),
      onInvalidation: () => {},
    });
    await resumed.retry();
    assert(
      !(await db.pending.get(lost.id)),
      'restart confirms only exact admitted intent',
    );
    resumed.start();
    const liveSource = 'event-driven source ' + crypto.randomUUID();
    await repo.saveItemSource(id, liveSource, { key: id, revision: 6 });
    await step(
      'event-driven second client source',
      new Promise<void>((resolve, reject) => {
        const check = async () => {
          try {
            if ((await other.notes.get([epoch, id]))?.markdown === liveSource) {
              sub.unsubscribe();
              resolve();
            }
          } catch (error) {
            reject(error);
          }
        };
        const sub = other.cloud.events.syncComplete.subscribe(() => {
          void check();
        });
        void check();
      }),
    );
    await step(
      'event-driven confirmation',
      new Promise<void>((resolve, reject) => {
        let unsubscribe = () => {};
        unsubscribe = resumed.subscribe((state) => {
          void (async () => {
            try {
              if (
                state.state === 'up-to-date' &&
                (await db.pending.count()) === 0
              ) {
                unsubscribe();
                resolve();
              }
            } catch (error) {
              reject(error);
            }
          })();
        });
      }),
    );
    resumed.close();
    const deniedCommand = {
        kind: 'saveItemSource' as const,
        id,
        markdown: 'permission-rejected exact alternative',
        draft: { key: id, revision: 7 },
      },
      deniedExpected = { items: [], orders: [], purgedIds: [] };
    const denied: PendingIntent = {
      id: crypto.randomUUID(),
      epoch,
      sequence: 0,
      recordedAt: Date.now(),
      command: deniedCommand,
      expected: deniedExpected,
      localApplied: false,
      fingerprint: await digest({ epoch, command: deniedCommand }),
      digest: await digest({
        command: deniedCommand,
        expected: deniedExpected,
      }),
    };
    await preservePendingIntent(db, denied);
    await db.recovery.put({
      id: crypto.randomUUID(),
      kind: 'source',
      itemId: id,
      markdown: deniedCommand.markdown,
      originEpoch: epoch,
      recordedAt: Date.now(),
      reason: 'unknown',
    });
    await db.transaction(
      'rw',
      [db.notes, db.witnesses, db.pending],
      async () => {
        const current = (await db.notes.get([epoch, id]))!;
        await db.notes.update([epoch, id], {
          markdown: deniedCommand.markdown,
          updatedAt: Date.now(),
        });
        await db.witnesses.add({
          id: denied.id,
          epoch,
          digest: denied.digest,
          recordedAt: denied.recordedAt,
        });
        const deniedRow = {
          ...current,
          id: crypto.randomUUID(),
          markdown: 'synthetic denied realm marker',
          owner: null,
          realmId: 'denied-' + crypto.randomUUID(),
        };
        await db.notes.add(deniedRow);
        await db.pending.update(denied.id, { localApplied: true });
      },
    );
    await step(
      'actual permission rejection push',
      db.cloud.sync({ purpose: 'push', wait: true }),
    );
    const finalOptions = {
      databaseUrl: config.databaseUrl,
      token: db.cloud.currentUser.getValue().accessToken!,
    };
    assert(
      (await readRemoteRow(finalOptions, 'witnesses', denied.id)) === null,
      'forbidden realm transaction has no admitted witness',
    );
    assert(
      (
        (await readRemoteRow(finalOptions, 'notes', [epoch, id])) as {
          markdown: string;
        }
      ).markdown === liveSource,
      'server retains canonical source after actual permission rejection',
    );
    const rejectedEngine = new SyncEngine({
      db,
      repository: repo,
      files,
      serialize: serial(),
      onInvalidation: () => {},
    });
    await rejectedEngine.retry();
    assert(
      !!(await db.pending.get(denied.id)) &&
        (await db.recovery.toArray()).some(
          (r) => r.kind === 'source' && r.markdown === deniedCommand.markdown,
        ),
      'HTTP-successful SDK rejection preserves exact pending and source alternative',
    );
    rejectedEngine.close();
    return {
      collection: true,
      twoClients: true,
      largeSource: true,
      supersession: true,
      noop: true,
      cleanup: true,
      lostReplyRestart: true,
      eventDriven: true,
      rejection: true,
      schemaBefore,
      schemaAfter,
    };
  } finally {
    db.close();
    other.close();
  }
}
