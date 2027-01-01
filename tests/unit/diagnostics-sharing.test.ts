import { expect, test, vi } from 'vitest';
import {
  Diagnostics,
  day,
  measure,
  type Sink,
} from '../../src/lib/diagnostics/service';
import { problemKind, describe } from '../../src/lib/diagnostics/model';
import { envelope } from '../../src/lib/diagnostics/sentry';
import { emptyWorkspace, type Item } from '../../src/lib/domain/notes';

function fixture() {
  let now = day * 20000;
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const send = vi.fn<Sink>().mockResolvedValue(true);
  const create = () => new Diagnostics(storage, send, () => now);
  return {
    create,
    d: create(),
    send,
    values,
    advance: (n: number) => (now += n),
  };
}
test.each([undefined, 'health-v2'])(
  'a prior health notice (%s) cannot authorize pending or new reports',
  async (notice) => {
    const { d, values, create, send } = fixture();
    d.enable('storage', true);
    d.enable('health', true);
    d.record('open');
    const key = 'scratchtree.diagnostics.v1.health';
    const old = JSON.parse(values.get(key)!);
    expect(old.pending.open).toBeTruthy();
    old.notice = notice;
    values.set(key, JSON.stringify(old));
    await d.flush();
    expect(d.health).toBe(false);
    const next = create();
    expect(next.health).toBe(false);
    expect(next.storage).toBe(true);
    expect(values.has(key)).toBe(false);
    next.record('render');
    next.enable('health', true);
    await next.flush();
    expect(send).not.toHaveBeenCalled();
    const current = create();
    current.record('open');
    await current.flush();
    expect(send).toHaveBeenCalledTimes(1);
  },
);

test('local failures are bounded and never backfilled or attached by consent', async () => {
  const { d, send, advance, create } = fixture();
  for (let i = 0; i < 501; i++) d.record('render');
  expect(d.incidents).toHaveLength(500);
  d.enable('health', true);
  advance(day);
  await d.flush();
  expect(send).not.toHaveBeenCalled();
  d.start();
  d.record('render');
  expect(d.sessions[0].events.length).toBe(1);
  advance(16 * 60000);
  d.record('render');
  expect(d.sessions[0].events.length).toBe(1);
  advance(day * 8);
  expect(create().sessions).toHaveLength(0);
  advance(day * 31);
  expect(create().incidents).toHaveLength(0);
});
test('serious failures send once per 24 hours and daily metrics count repeats only once', async () => {
  const { d, send, advance, create } = fixture();
  d.enable('health', true);
  d.record('open');
  await d.flush();
  expect(send).toHaveBeenCalledTimes(1);
  const next = create();
  next.record('open');
  await next.flush();
  expect(send).toHaveBeenCalledTimes(1);
  advance(day);
  await next.flush();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][0]).toEqual({
    kind: 'health',
    counts: { open: 1 },
  });
  next.record('open');
  next.enable('health', false);
  advance(day);
  await create().flush();
  expect(send).toHaveBeenCalledTimes(2);
});
test('only selected categories leave the device, without raw values or identifiers', async () => {
  const { d, send, advance, values } = fixture();
  d.enable('storage', true);
  d.record('open');
  advance(day);
  d.sample({ notes: 12345, characters: 98765, trash: 7, bytes: 174934 });
  await d.flush();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0].kind).toBe('storage');
  expect(JSON.stringify(send.mock.calls)).not.toMatch(
    /12345|98765|174934|open/,
  );
  expect(JSON.stringify([...values])).not.toContain('markdown');
});
test('counts Unicode points and inherited Trash, including each active tree once', () => {
  const item = (
    id: string,
    parentId: string | null,
    deletedAt: number | null,
  ) => ({ id, parentId, deletedAt, kind: 'tree', markdown: '👋a' }) as Item;
  const snapshot = {
    ...emptyWorkspace(),
    items: [item('a', null, null), item('b', 'a', 3), item('c', 'b', null)],
  };
  expect(measure(snapshot, 419)).toEqual({
    notes: 1,
    characters: 2,
    trash: 2,
    bytes: 419,
    savedBytes: 5,
    trashBytes: 10,
  });
});
test('recounts changed text and scope without counting a surrogate pair twice', () => {
  const note = {
    id: 'a',
    parentId: null,
    deletedAt: null,
    kind: 'note',
    markdown: '',
  } as Item;
  const snapshot = { ...emptyWorkspace(), items: [note] };
  for (const markdown of [
    'a'.repeat(1_048_576),
    '北京 🌲🌲 e\u0301',
    '\ud800\ud800x\udc00',
    'same length',
    'other text!',
    '',
  ]) {
    note.markdown = markdown;
    const bytes = new TextEncoder().encode(markdown).byteLength;
    for (const trash of [false, true]) {
      note.deletedAt = trash ? 1 : null;
      expect(measure(snapshot, null)).toEqual({
        notes: trash ? 0 : 1,
        characters: trash ? 0 : [...markdown].length,
        trash: trash ? 1 : 0,
        bytes: null,
        savedBytes: trash ? 0 : bytes,
        trashBytes: trash ? bytes : 0,
      });
    }
  }
});
test('only explicit feedback fields reach Sentry', () => {
  const text = envelope(
    { kind: 'support', message: 'my report', attachments: [] },
    'web',
  );
  expect(text).toContain('my report');
  expect(text).not.toMatch(
    /contact_email|user_id|screenshot|attachment|url|replay|stacktrace/,
  );
});
test('withdrawal aborts an in-flight upload without removing a later opt-in', async () => {
  const { d, send, advance, create } = fixture();
  let finish!: (ok: boolean) => void;
  send.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  d.enable('health', true);
  d.record('open');
  const uploading = d.flush();
  d.enable('health', false);
  expect(send.mock.calls[0][1].aborted).toBe(true);
  d.enable('health', true);
  d.record('edit', 112);
  finish(true);
  await uploading;
  advance(day);
  await create().flush();
  expect(send.mock.calls[1][0]).toEqual({
    kind: 'health',
    counts: { attempts: 1, edit: 1, edit_1: 1 },
  });
});
test('offline retry, tampered storage, and concurrent measurements stay bounded', async () => {
  const { d, send, advance, create, values } = fixture();
  d.enable('health', true);
  d.record('capture', 400, 500);
  const key = 'scratchtree.diagnostics.v1.health';
  const saved = JSON.parse(values.get(key)!);
  saved.counts['PRIVATE CONTENT'] = 1;
  saved.counts.edit = 'SECRET';
  saved.pending.invalid = 1;
  values.set(key, JSON.stringify(saved));
  advance(day);
  const next = create();
  send.mockResolvedValueOnce(false);
  await next.flush();
  expect(send.mock.calls[0][0]).toEqual({
    kind: 'health',
    counts: { attempts: 1, capture: 1, capture_1: 1, queue_1: 1, total_2: 1 },
  });
  advance(16 * 60000);
  const retry = next.flush();
  next.record('draft', 5);
  await retry;
  expect(create().counts).toEqual({ attempts: 1, draft: 1, draft_0: 1 });
});
test('storage changes require a full opted-in comparison and reset with the library', async () => {
  const { d, advance } = fixture();
  const row = { notes: 200, characters: 1000, trash: 2, bytes: 1024 };
  d.sample(row);
  d.enable('storage', true);
  expect(d.storageCounts).toEqual({});
  advance(day);
  d.sample(row);
  advance(30 * day);
  d.sample({ ...row, notes: 400 });
  expect(d.storageCounts.notes_grew).toBe(1);
  d.resetLibrary();
  expect(d.storageCounts).toEqual({});
});

test('an unconfirmed prompt does not repeat or hold other categories and daily counts hostage', async () => {
  const { d, advance, send, create } = fixture();
  d.enable('health', true);
  d.record('open');
  d.record('integrity');
  advance(day);
  send.mockRejectedValueOnce(Error('response lost'));
  await d.flush();
  expect(send.mock.calls.map(([report]) => report)).toEqual([
    { kind: 'urgent', code: 'open' },
    { kind: 'urgent', code: 'integrity' },
    { kind: 'health', counts: { open: 1 } },
  ]);
  const next = create();
  next.record('open');
  await next.flush();
  expect(send).toHaveBeenCalledTimes(3);
});
test('a new consent generation stops an earlier batch between requests', async () => {
  const { d, create, send, advance } = fixture();
  d.enable('health', true);
  d.record('open');
  d.record('render');
  advance(day);
  const other = create();
  send.mockImplementationOnce(async () => {
    other.enable('health', false);
    other.enable('health', true);
    return true;
  });
  await d.flush();
  expect(send).toHaveBeenCalledTimes(1);
  expect(d.health).toBe(false);
  expect(create().health).toBe(true);
  expect(create().urgent).toEqual([]);
});
test('a failed withdrawal removal overwrites stale consent and draft recovery is distinct', async () => {
  const values = new Map<string, string>();
  const create = () =>
    new Diagnostics(
      {
        getItem: (k) => values.get(k) ?? null,
        setItem: (k, v) => {
          values.set(k, v);
        },
        removeItem: () => {
          throw Error();
        },
      },
      async () => true,
    );
  const d = create();
  d.enable('health', true);
  d.record('draftFailed');
  d.record('capture');
  expect(d.counts.recovered).toBeUndefined();
  d.record('draft');
  expect(d.counts.recovered).toBe(1);
  d.enable('health', false);
  expect(create().health).toBe(false);
});

test('only explicit location consent sends a standalone, unlinked monthly sample', async () => {
  const { d, send, create, advance, values } = fixture();
  await d.flush();
  expect(send).not.toHaveBeenCalled();
  d.enable('location', true);
  d.record('open');
  const other = create();
  await Promise.all([d.flush(), other.flush()]);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toEqual({ kind: 'location' });
  expect(d.health || d.storage).toBe(false);
  const healthUrl =
    'https://o0.ingest.us.sentry.io/api/1/envelope/?sentry_key=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const packet = envelope({ kind: 'location' }, 'arch', healthUrl)
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(packet[0]).toEqual({
    trace: {
      trace_id: packet[2].items[0].trace_id,
      public_key: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
  });
  expect(packet[1]).toEqual({
    type: 'span',
    item_count: 1,
    content_type: 'application/vnd.sentry.items.span.v2+json',
  });
  expect(packet[2]).toEqual({
    version: 2,
    ingest_settings: { infer_ip: 'auto', infer_user_agent: 'never' },
    items: [
      {
        trace_id: expect.stringMatching(/^[0-9a-f]{32}$/),
        span_id: expect.stringMatching(/^[0-9a-f]{16}$/),
        start_timestamp: expect.any(Number),
        end_timestamp: expect.any(Number),
        status: 'ok',
        name: 'scratchtree.location',
      },
    ],
  });
  expect(packet[2].items[0].trace_id).not.toBe(
    JSON.parse(envelope({ kind: 'location' }, 'web', healthUrl).split('\n')[2])
      .items[0].trace_id,
  );
  advance(29 * day);
  await create().flush();
  expect(send).toHaveBeenCalledTimes(1);
  advance(day);
  await create().flush();
  expect(send).toHaveBeenCalledTimes(2);
  const key = 'scratchtree.diagnostics.v1.location';
  const state = JSON.parse(values.get(key)!);
  delete state.notice;
  values.set(key, JSON.stringify(state));
  advance(30 * day);
  await d.flush();
  expect(create().location).toBe(false);
  expect(send).toHaveBeenCalledTimes(2);
});
test('location withdrawal cancels delivery and never backfills offline samples', async () => {
  const { d, send, create, advance } = fixture();
  d.enable('location', true);
  send.mockImplementationOnce(async (_, signal) => {
    create().enable('location', false);
    d.checkConsent();
    expect(signal.aborted).toBe(true);
    return false;
  });
  await d.flush();
  advance(day * 90);
  await create().flush();
  expect(send).toHaveBeenCalledTimes(1);
  expect(d.location).toBe(false);
});

test('Share all respects available choices, and withdrawal cancels all categories', async () => {
  const { d, create, send, advance } = fixture();
  expect(d.setSharing(true, false)).toBe(true);
  expect(create()).toMatchObject({
    health: true,
    storage: true,
    location: false,
  });
  expect(d.setSharing(true, true)).toBe(true);
  expect(create()).toMatchObject({
    health: true,
    storage: true,
    location: true,
  });
  d.record('open');
  d.setSharing(false, true);
  advance(31 * day);
  const next = create();
  expect(next).toMatchObject({
    health: false,
    storage: false,
    location: false,
    dismissed: true,
  });
  await next.flush();
  expect(send).not.toHaveBeenCalled();
});
test('a failed Share all rolls back new grants and preserves a deliberate earlier choice', () => {
  const { d, create, values } = fixture();
  d.enable('health', true);
  const original = values.set.bind(values);
  vi.spyOn(values, 'set').mockImplementation((key, val) => {
    if (key.endsWith('.location')) throw Error('full');
    return original(key, val);
  });
  expect(d.setSharing(true, true)).toBe(false);
  expect(create()).toMatchObject({
    health: true,
    storage: false,
    location: false,
  });
});

test('Share all respects an existing grant in another tab, even after a failed expansion', async () => {
  const { d, create, send, values } = fixture();
  const other = create();
  other.enable('storage', true);
  other.enable('location', true);
  await other.flush();
  const old = [...values].filter(
    ([k]) => k.endsWith('.location') || k.endsWith('.storage'),
  );
  expect(d.setSharing(true, true)).toBe(true);
  await d.flush();
  expect(send).toHaveBeenCalledTimes(1);
  for (const [key, value] of old) expect(values.get(key)).toBe(value);
  d.setSharing(false, true);
  d.setSharing(true, true);
  await create().flush();
  expect(send).toHaveBeenCalledTimes(1);
});
test('withdrawal stays blocked and retryable when durable storage temporarily refuses removal and overwrite', async () => {
  const { d, values, create, send } = fixture();
  d.setSharing(true, true);
  const fail = () => {
    throw Error('denied');
  };
  const remove = vi.spyOn(values, 'delete').mockImplementation(fail);
  const write = vi.spyOn(values, 'set').mockImplementation(fail);
  expect(d.setSharing(false, true)).toBe(false);
  expect(d.withdrawalPending).toBe(true);
  await d.flush();
  expect(send).not.toHaveBeenCalled();
  remove.mockRestore();
  write.mockRestore();
  d.retryWithdrawal();
  expect(d.withdrawalPending).toBe(false);
  expect(create()).toMatchObject({
    health: false,
    location: false,
    storage: false,
  });
});
test('a hidden app does not reserve or send a monthly sample when a delayed lock becomes available', async () => {
  let visible = true;
  const { d, send } = fixture();
  d.enable('location', true);
  vi.stubGlobal('navigator', {
    locks: {
      request: async (_key: string, _opts: unknown, reserve: () => boolean) => {
        visible = false;
        return reserve();
      },
    },
  });
  try {
    await d.flush(() => visible);
    expect(send).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
  await d.flush();
  expect(send).toHaveBeenCalledTimes(1);
});

test('action events only enter explicit sessions, retain counts across reload, and expire on time', async () => {
  const { d, send, advance, create, values } = fixture();
  d.enable('health', true);
  d.activity('enter', 'keyboard');
  expect(d.sessions).toHaveLength(0);
  d.start();
  for (let i = 0; i < 537; i++) d.activity('promote', 'keyboard');
  advance(901000);
  d.activity('leave', 'pointer');
  d.stop();
  const s = create().sessions[0];
  expect(s.events).toHaveLength(500);
  expect(s.total).toBe(537);
  expect(s.end).toBe(s.start + 900000);
  expect(s.events[0]).toMatchObject({ action: 'promote', input: 'keyboard' });
  expect(d.incidents).toHaveLength(0);
  advance(day);
  await d.flush();
  expect(send).not.toHaveBeenCalled();
  d.clear();
  expect(create().sessions).toEqual([]);
  expect(values.get('scratchtree.diagnostics.v1.sessions')).toBe('[]');
});
test('untrusted session fields never become free text or automatic counts', () => {
  const { values, create } = fixture();
  const at = day * 20000;
  values.set(
    'scratchtree.diagnostics.v1.sessions',
    JSON.stringify([
      {
        start: at,
        events: [
          { at, action: 'PRIVATE' },
          { at, action: 'enter', input: 'PRIVATE', id: 'PRIVATE' },
          { at, code: 'draft', text: 'PRIVATE' },
        ],
      },
    ]),
  );
  const { sessions } = create();
  expect(sessions[0].events).toHaveLength(2);
  expect(JSON.stringify(sessions)).not.toContain('PRIVATE');
});

test('clearing history prevents parked windows from restoring an old recording', () => {
  const { d, create } = fixture();
  d.start();
  d.activity('note', 'keyboard');
  d.record('saveFailed');
  const other = create();
  other.clear();
  d.activity('tree', 'pointer');
  d.stop();
  expect(d.until).toBe(0);
  expect(create().sessions).toEqual([]);
  expect(create().incidents).toEqual([]);
  d.start();
  d.stop();
  expect(create().sessions).toHaveLength(1);
});

test('split queue and write delays still yield a slow-save jump after reload', () => {
  const { d, create } = fixture();
  d.start();
  d.record('capture', 600, 1200);
  d.stop();
  const saved = create();
  const event = saved.sessions[0].events[0];
  expect(saved.incidents[0]).toEqual(event);
  expect(problemKind(event)).toBe('slow');
  expect(describe(event)).toContain('Total 1–4.9 s');
});

test('a parked or restarting tab neither uses nor erases a different retention grant', async () => {
  const { d, values, send, create } = fixture();
  d.enable('health', true);
  d.record('open');
  const key = 'scratchtree.diagnostics.v1.health';
  const current = JSON.parse(values.get(key)!);
  const other = JSON.stringify({
    ...current,
    generation: crypto.randomUUID(),
    notice: current.notice === 'health-v4-90' ? 'health-v4-30' : 'health-v4-90',
  });
  values.set(key, other);
  d.refreshChoices(true);
  await d.flush();
  expect(d.health).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(values.get(key)).toEqual(other);
  expect(create().health).toBe(false);
  expect(values.get(key)).toEqual(other);
});

test('existing consent shares coarse sync counts and excludes timeline details', async () => {
  const { d, create, send, advance } = fixture();
  d.enable('health', true);
  const current = create();
  current.start();
  for (const code of [
    'syncStarted',
    'connectionLost',
    'syncReceiving',
    'syncReceived',
    'syncQueued',
    'syncConflict',
    'syncRetry',
    'syncTimeout',
    'syncRecovered',
  ] as const)
    current.record(code);
  current.stop();
  expect(current.sessions[0].events).toHaveLength(9);
  advance(day);
  await create().flush();
  expect(send.mock.calls.map(([report]) => report)).toEqual([
    { kind: 'health', counts: { syncStarted: 1, syncFailed: 1, confirmed: 1 } },
  ]);
});
