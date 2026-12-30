import { race } from '../scale-app/quota/race-clients';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  sharedKey,
  type SharedEnvelope,
} from '../../src/lib/sync/confirmation';
import type { SharedItem } from '../../src/lib/sync/types';
import {
  Authority,
  trashLeaf,
  usage,
  type Edit,
  type Request,
} from '../scale-app/quota/authority';
import { OfflineEdits } from '../scale-app/quota/offline';

const account = 'synthetic-account';
const epoch = 'wire epoch 1';
let dir: string;
let file: string;
let db: DatabaseSync;
let server: Authority;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'scratchtree-quota-'));
  file = join(dir, 'authority.db');
  db = new DatabaseSync(file);
  server = new Authority(db);
  server.create(account, epoch);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function note(n: number, markdown = ''): SharedItem {
  return {
    id: 'cafecafe-0000-4000-8000-' + String(n).padStart(12, '0'),
    epoch,
    kind: 'note',
    markdown,
    done: false,
    color: null,
    createdAt: 10,
    updatedAt: 10,
    placement: {
      parentId: null,
      deletedAt: null,
      restoreParentId: null,
      restoreIndex: null,
    },
  };
}
function library(...notes: SharedItem[]): SharedEnvelope {
  return { epoch, notes, orders: [], purges: [] };
}
function publish(shared: SharedEnvelope, revision = 0): Request {
  return {
    account,
    epoch,
    revision,
    id: 'publish-' + revision,
    change: { kind: 'publish', shared },
  };
}
function edit(before: SharedItem, markdown: string, revision = 1): Edit {
  return {
    account,
    epoch,
    revision,
    id: 'change-' + before.id + '-' + revision,
    change: { kind: 'edit', before, markdown, updatedAt: before.updatedAt + 1 },
  };
}
const measureWire = (shared: SharedEnvelope) =>
  Buffer.byteLength(sharedKey(shared));
const measure = (shared: SharedEnvelope) =>
  shared.notes.reduce(
    (total, row) => total + Buffer.byteLength(row.markdown),
    0,
  );
function nearLimit() {
  const shared = library(note(1), note(2), note(3, 'r'.repeat(300_000)));
  for (let i = 0; i < 35; i++)
    shared.notes.push(note(10 + i, 'x'.repeat(1_000_000)));
  shared.notes.push(note(50));
  shared.notes.at(-1)!.markdown = 'y'.repeat(35_800_000 - measure(shared));
  expect(server.commit(account, publish(shared))).toMatchObject({
    status: 'accepted',
    bytes: 35_800_000,
  });
}

it('switches warnings at the inclusive decimal thresholds', () => {
  expect(
    [
      27_999_999, 28_000_000, 31_999_999, 32_000_000, 34_999_999, 35_000_000,
      35_999_999, 36_000_000, 36_000_001,
    ].map((bytes) => usage(bytes).level),
  ).toEqual([
    'normal',
    'approaching',
    'approaching',
    'included',
    'included',
    'near',
    'near',
    'full',
    'paused',
  ]);
});

it('charges exact source bytes including Trash, with canonical wire size tracked separately', () => {
  const trash = note(2, '🌲\n"€"');
  trash.placement.deletedAt = 42;
  const shared = library(trash, note(1, 'a'));
  shared.orders.push({
    id: 'root',
    epoch,
    parentId: null,
    scope: 'live',
    ids: [note(1).id],
  });
  shared.purges.push({ id: note(3).id, epoch, purgedAt: 30 });
  shared.groupRow = {
    id: 'note-groups:' + epoch,
    epoch,
    ['m_favorites_' + trash.id]: 0,
  };
  const input = {
    ...shared,
    drafts: ['local'],
    preferences: {},
    recovery: ['private'],
    undoDeleteIds: [trash.id],
  };
  const result = server.commit(account, publish(input));
  // Pin bytes and exact spelling independently of the confirmation serializer.
  const wire =
    '{"epoch":"wire epoch 1","groupRow":{"epoch":"wire epoch 1","id":"note-groups:wire epoch 1",' +
    '"m_favorites_cafecafe-0000-4000-8000-000000000002":0},"notes":[' +
    '{"color":null,"createdAt":10,"done":false,"epoch":"wire epoch 1","id":"cafecafe-0000-4000-8000-000000000001","kind":"note","markdown":"a",' +
    '"placement":{"deletedAt":null,"parentId":null,"restoreIndex":null,"restoreParentId":null},"updatedAt":10},' +
    '{"color":null,"createdAt":10,"done":false,"epoch":"wire epoch 1","id":"cafecafe-0000-4000-8000-000000000002","kind":"note","markdown":"🌲\\n\\"€\\"",' +
    '"placement":{"deletedAt":42,"parentId":null,"restoreIndex":null,"restoreParentId":null},"updatedAt":10}],' +
    '"orders":[{"epoch":"wire epoch 1","id":"root","ids":["cafecafe-0000-4000-8000-000000000001"],"parentId":null,"scope":"live"}],' +
    '"purges":[{"epoch":"wire epoch 1","id":"cafecafe-0000-4000-8000-000000000003","purgedAt":30}]}';
  expect(result).toMatchObject({
    status: 'accepted',
    bytes: 11,
    wireBytes: 873,
  });
  expect(
    db.prepare('SELECT shared FROM libraries WHERE account=?').get(account)
      ?.shared,
  ).toBe(wire);
  expect(
    server.commit(
      account,
      publish({ ...shared, notes: [...shared.notes].reverse() }),
    ).status,
  ).toBe('replay');
});

it('measures ignored raw order entries only against the separate wire budget', () => {
  const first = note(1);
  const shared = library(first);
  shared.orders.push({
    id: 'root',
    epoch,
    parentId: null,
    scope: 'live',
    ids: [first.id, first.id, note(2).id],
  });
  const result = server.commit(account, publish(shared));
  expect(server.read(account).shared).toEqual(shared);
  expect(result.bytes).toBe(0);
  expect(result.wireBytes).toBe(measureWire(shared));
  shared.orders[0].ids = [first.id];
  const cleaned = server.commit(account, publish(shared, 1));
  expect(cleaned.bytes).toBe(0);
  expect(cleaned.wireBytes).toBeLessThan(result.wireBytes);
});

it('rejects stale authority, request reuse, missing purge facts, marker edits, and resurrection even under a UUID alias', () => {
  const first = note(1, 'one');
  const req = publish(library(first));
  server.create('second', epoch);
  expect(() => server.commit('second', req)).toThrow(/account/);
  expect(() => server.commit(account, { ...req, epoch: 'obsolete' })).toThrow(
    /epoch/,
  );
  expect(() =>
    server.commit(account, publish(library({ ...first, epoch: 'obsolete' }))),
  ).toThrow(/epoch/);
  server.commit(account, req);
  expect(() => server.commit(account, publish(library()))).toThrow(/operation/);
  expect(server.commit(account, { ...req, id: 'old' }).status).toBe('stale');
  expect(() => server.commit(account, publish(library(), 1))).toThrow(/purge/);
  const removed = library();
  removed.purges.push({ epoch, id: first.id, purgedAt: 100 });
  server.commit(account, publish(removed, 1));
  for (const shared of [
    library(),
    { ...removed, purges: [{ ...removed.purges[0], purgedAt: 101 }] },
    { ...removed, notes: [first] },
    { ...removed, notes: [{ ...first, id: first.id.toUpperCase() }] },
  ])
    expect(() => server.commit(account, publish(shared, 2))).toThrow(/purge/);
  expect(server.read(account)).toMatchObject({ shared: removed, revision: 2 });
  expect(server.read('second').revision).toBe(0);
});

function preparePurge(target: SharedItem) {
  const { shared, revision } = server.read(account);
  const before = trashLeaf(shared, target.id);
  if (!before) throw Error('Expected a Trash leaf.');
  return {
    account,
    epoch,
    revision,
    id: 'purge-' + target.id,
    change: { kind: 'purge-leaf', before, purgedAt: 20 },
  } as const;
}

it('purges a confirmed edit without publishing a stale copy of another note', () => {
  const trash = note(1, 'initial');
  trash.placement.deletedAt = 10;
  const live = note(2, 'unrelated');
  const order = {
    epoch,
    id: 'trash',
    parentId: null,
    scope: 'trash' as const,
    ids: [trash.id],
  };
  const groupRow = {
    epoch,
    id: 'note-groups:' + epoch,
    ['m_favorites_' + live.id]: 0,
  };
  const original = { ...library(trash, live), orders: [order], groupRow };
  server.commit(account, publish(original));
  const purge = preparePurge(trash);
  const removed = {
    ...library(live),
    groupRow,
    orders: [{ ...order, ids: [] }],
    purges: [{ epoch, id: trash.id, purgedAt: 20 }],
  };
  const stale = publish(removed, purge.revision);

  const other = new DatabaseSync(file);
  const device = new OfflineEdits(join(dir, 'device.db'));
  const markdown = '**saved** 🌲\n  with spaces  \n';
  const survivor = { ...live, markdown: 'also changed', updatedAt: 11 };
  const confirmed = {
    revision: 3,
    shared: { ...original, notes: [{ ...trash, markdown }, survivor] },
  };
  try {
    const peer = new Authority(other);
    const base = peer.read(account);
    const save = edit(base.shared.notes[0], markdown, base.revision);
    save.change.updatedAt = trash.updatedAt;
    device.save(save);
    expect(peer.commit(account, save).status).toBe('accepted');
    device.flush(account, epoch, peer);
    expect(device.pending(account, epoch)).toEqual([]);
    expect(peer.commit(account, edit(live, survivor.markdown, 2)).status).toBe(
      'accepted',
    );
    expect(server.read(account)).toMatchObject(confirmed);
  } finally {
    device.close();
    other.close();
  }

  expect(server.commit(account, stale).status).toBe('stale');
  expect(server.read(account)).toMatchObject(confirmed);
  db.close();
  db = new DatabaseSync(file);
  server = new Authority(db);
  expect(server.read(account)).toMatchObject(confirmed);
  expect(server.commit(account, stale).status).toBe('stale');
  expect(server.commit(account, purge).status).toBe('accepted');
  expect(server.commit(account, purge).status).toBe('replay');
  expect(server.read(account)).toMatchObject({
    revision: 4,
    shared: { ...removed, notes: [survivor] },
  });
});

it.each([
  'restored',
  'replaced',
  'moved',
  'reordered',
  'new child',
  'incoming restore pointer',
  'owned order row',
  'raw group membership',
])(
  'refuses a captured Trash leaf purge after a structural change (%s)',
  (change) => {
    const trash = note(1, 'initial');
    trash.placement.deletedAt = 10;
    const sibling = note(2);
    sibling.placement.deletedAt = 10;
    sibling.kind = 'tree';
    const shared = library(trash, sibling);
    shared.orders.push({
      epoch,
      id: 'trash',
      parentId: null,
      scope: 'trash',
      ids: [trash.id, sibling.id],
    });
    server.commit(account, publish(shared));
    const purge = preparePurge(trash);
    if (change === 'restored') trash.placement.deletedAt = null;
    if (change === 'replaced') trash.createdAt = 9;
    if (change === 'moved') trash.placement.parentId = sibling.id;
    if (change === 'reordered') shared.orders[0].ids.reverse();
    if (change === 'new child') {
      const child = note(3);
      child.placement.parentId = trash.id;
      shared.notes.push(child);
    }
    if (change === 'incoming restore pointer') {
      sibling.placement.restoreParentId = trash.id;
      sibling.placement.restoreIndex = 0;
    }
    if (change === 'owned order row') {
      shared.orders.unshift({
        epoch,
        id: 'children',
        parentId: trash.id,
        scope: 'trash',
        ids: [],
      });
    }
    if (change === 'raw group membership') {
      // The membership survives in storage even without a visible group name.
      shared.groupRow = {
        epoch,
        id: 'note-groups:' + epoch,
        ['m_' + note(3).id + '_' + trash.id]: 0,
      };
    }
    expect(server.commit(account, publish(shared, 1)).status).toBe('accepted');
    expect(server.commit(account, purge).status).toBe('conflict');
    expect(server.read(account)).toMatchObject({ revision: 2, shared });
  },
);

it('retains a queued edit across reopen when another connection already purged the note', () => {
  const trash = note(1, 'initial');
  trash.placement.deletedAt = 10;
  server.commit(account, publish(library(trash)));
  const purge = preparePurge(trash);
  const other = new DatabaseSync(file);
  const path = join(dir, 'device.db');
  let device = new OfflineEdits(path);
  try {
    const peer = new Authority(other);
    const base = peer.read(account);
    const save = edit(base.shared.notes[0], 'unconfirmed 🌲\n', base.revision);
    device.save(save);
    expect(server.commit(account, purge).status).toBe('accepted');
    device.flush(account, epoch, peer);
    device.close();
    device = new OfflineEdits(path);
    const waiting = save;
    expect(device.pending(account, epoch)).toEqual([waiting]);
    expect(peer.commit(account, waiting).status).toBe('stale');
    device.flush(account, epoch, peer);
    expect(device.pending(account, epoch)).toEqual([waiting]);
    expect(peer.read(account)).toMatchObject({
      revision: 2,
      shared: {
        ...library(),
        purges: [{ epoch, id: trash.id, purgedAt: 20 }],
      },
    });
  } finally {
    device.close();
    other.close();
  }
});

it('rejects malformed commands and oversized individual sources without changing storage', () => {
  const prior = server.read(account);
  const request = publish(library(note(1)));
  const unknown = {
    ...request,
    change: { ...request.change, kind: 'other' },
  } as unknown as Request;
  expect(() => server.commit(account, unknown)).toThrow(/operation/);
  expect(() =>
    server.commit(
      account,
      publish(library(note(1, '🌲'.repeat(262_144) + '!'))),
    ),
  ).toThrow(/1 MiB/);
  expect(server.read(account)).toEqual(prior);
});

it('rejects invalid wire numbers before a publish or edit receipt can match', () => {
  const original = note(1);
  server.commit(account, publish(library(original)));
  const accepted = edit(original, 'edited');
  server.commit(account, accepted);
  const prior = server.read(account);
  const device = new OfflineEdits(join(dir, 'device.db'));
  try {
    for (const value of [
      JSON.parse('1e999') as number,
      -Infinity,
      NaN,
      -0,
      0.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const malformed = { ...original, color: value } as unknown as SharedItem;
      expect(() => server.commit(account, publish(library(malformed)))).toThrow(
        /number/,
      );
      expect(() => server.commit(account, edit(malformed, 'edited'))).toThrow(
        /number/,
      );
      expect(() => device.save(edit(malformed, 'edited'))).toThrow(/number/);
    }
    expect(device.pending(account, epoch)).toEqual([]);
    expect(server.read(account)).toEqual(prior);
    expect(server.commit(account, accepted).status).toBe('replay');
  } finally {
    device.close();
  }
});

it('keeps a future revision pending without rebasing backward to the current state', () => {
  const original = note(1);
  server.commit(account, publish(library(original)));
  const future = edit(original, 'from a later revision', 42);
  const device = new OfflineEdits(join(dir, 'device.db'));
  try {
    device.save(future);
    device.flush(account, epoch, server);
    expect(device.pending(account, epoch)).toEqual([future]);
    expect(server.read(account)).toMatchObject({
      revision: 1,
      shared: library(original),
    });
    expect(server.commit(account, future).status).toBe('conflict');
  } finally {
    device.close();
  }
});

it('confirms an exact retry from the original account only and retains a competing unacknowledged save', () => {
  const before = note(1, 'initial');
  server.commit(account, publish(library(before)));
  const req = edit(before, 'first');
  const rival = { ...edit(before, 'second'), id: 'rival' };
  const device = new OfflineEdits(join(dir, 'device.db'));
  try {
    device.save(req);
    device.save(rival);
    server.commit(account, req);
    device.flush('second', epoch, server);
    device.flush(account, 'replacement', server);
    expect(device.pending(account, epoch)).toEqual([req, rival]);
    device.flush(account, epoch, server);
    expect(device.pending(account, epoch)).toEqual([rival]);
    expect(server.read(account).revision).toBe(2);
    expect(server.read(account).shared.notes[0].markdown).toBe('first');
  } finally {
    device.close();
  }
});

it('rolls back the content and usage when writing the receipt fails', () => {
  const prior = server.read(account);
  const req = publish(library(note(1)));
  db.exec(
    "CREATE TRIGGER interrupt BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT, 'interrupted'); END;",
  );
  expect(() => server.commit(account, req)).toThrow(/interrupted/);
  expect(server.read(account)).toEqual(prior);
  db.exec('DROP TRIGGER interrupt');
  expect(server.commit(account, req)).toMatchObject({
    status: 'accepted',
    revision: 1,
  });
});

it('keeps the losing edit after a dropped reply, restart, and a later conflicting change', () => {
  const first = note(1, 'initial');
  server.commit(account, publish(library(first)));
  const req = edit(first, 'offline');
  const path = join(dir, 'device.db');
  const device = new OfflineEdits(path);
  device.save(req);
  expect(server.commit(account, req).status).toBe('accepted');
  device.close();
  db.close();
  db = new DatabaseSync(file);
  server = new Authority(db);
  const next = server.read(account).shared.notes[0];
  server.commit(account, edit(next, 'another device', 2));
  expect(server.commit(account, req)).toMatchObject({
    status: 'replay',
    revision: 3,
    acceptedRevision: 2,
  });
  const reopened = new OfflineEdits(path);
  try {
    reopened.flush('second', epoch, server);
    reopened.flush(account, 'replacement', server);
    reopened.flush(account, epoch, server);
    expect(reopened.pending(account, epoch)).toEqual([req]);
    expect(server.read(account).shared.notes[0].markdown).toBe(
      'another device',
    );
  } finally {
    reopened.close();
  }
});

it(
  'retains blocked work, lets a later independent reduction through, then resumes from durable state',
  { timeout: 30_000 },
  () => {
    nearLimit();
    const path = join(dir, 'device.db');
    const device = new OfflineEdits(path);
    const first = edit(note(1), 'z'.repeat(150_000));
    const second = edit(note(2), '€'.repeat(50_000));
    device.save(first);
    device.save(second);
    expect(device.flush(account, epoch, server)).toMatchObject({
      paused: true,
    });
    expect(device.pending(account, epoch)).toEqual([first, second]);
    expect(server.read(account).bytes).toBe(35_800_000);
    device.close();
    const reopened = new OfflineEdits(path);
    try {
      expect(reopened.pending(account, epoch)).toEqual([first, second]);
      const reduction = edit(note(3, 'r'.repeat(300_000)), 'r'.repeat(200_001));
      reopened.save(reduction);
      expect(reopened.flush(account, epoch, server)).toMatchObject({
        paused: true,
      });
      expect(reopened.pending(account, epoch)).toEqual([first, second]);
      expect(server.read(account)).toMatchObject({
        revision: 2,
        bytes: 35_700_001,
      });
      const remaining = server.read(account).shared.notes[2];
      const lastByte = edit(remaining, remaining.markdown.slice(1), 2);
      expect(server.commit(account, lastByte).status).toBe('accepted');
      expect(reopened.flush(account, epoch, server)).toMatchObject({
        paused: false,
      });
      expect(reopened.pending(account, epoch)).toEqual([]);
      const result = server.read(account);
      expect(result).toMatchObject({
        revision: 5,
        level: 'full',
        bytes: 36_000_000,
      });
      expect(measure(result.shared)).toBe(36_000_000);
      expect(result.wireBytes).toBeGreaterThan(result.bytes);
      expect(result.shared.notes[0].markdown.length).toBe(150_000);
      expect(result.shared.notes[2].markdown.length).toBe(200_000);
      const current = result.shared.notes[1];
      expect(
        server.commit(account, edit(current, current.markdown + '!', 5)).status,
      ).toBe('blocked');
      expect(server.read(account).revision).toBe(5);
      const changed = {
        ...result.shared,
        orders: [
          {
            id: 'root',
            epoch,
            parentId: null,
            scope: 'live' as const,
            ids: [note(1).id],
          },
        ],
      };
      expect(server.commit(account, publish(changed, 5))).toMatchObject({
        status: 'accepted',
        bytes: 36_000_000,
        revision: 6,
      });
      expect(server.commit(account, first)).toMatchObject({
        status: 'replay',
        acceptedRevision: 4,
      });
    } finally {
      reopened.close();
    }
  },
);

it(
  'admits just one of two simultaneous exact fits on independent service connections',
  { timeout: 30_000 },
  async () => {
    nearLimit();
    const requests = [1, 2].map((n) => edit(note(n), 'x'.repeat(200_000)));
    const statuses = await race(file, account, requests);
    expect([...statuses].sort()).toEqual(['accepted', 'stale']);
    const stale = requests[statuses.indexOf('stale')];
    expect(server.commit(account, { ...stale, revision: 2 }).status).toBe(
      'blocked',
    );
    const current = server.read(account);
    expect(current.revision).toBe(2);
    expect(measure(current.shared)).toBe(36_000_000);
    expect(
      current.shared.notes
        .slice(0, 2)
        .map((n) => n.markdown.length)
        .sort(),
    ).toEqual([0, 200_000]);
  },
);

it('keeps every queued command when one receipt fails, then confirms a replayed edit chain exactly once', () => {
  const first = note(1);
  const second = note(2);
  server.commit(account, publish(library(first, second)));
  const grow = edit(first, 'first');
  const growAgain = {
    ...edit({ ...first, markdown: 'first', updatedAt: 11 }, 'longer'),
    id: 'follow-up',
  };
  const independent = edit(second, 'separate');
  const queue = [grow, independent, growAgain];
  const path = join(dir, 'device.db');
  let device = new OfflineEdits(path);
  try {
    for (const req of queue) device.save(req);
    db.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON receipts
      WHEN NEW.id = 'follow-up' BEGIN SELECT RAISE(ABORT, 'interrupted'); END;`);
    expect(() => device.flush(account, epoch, server)).toThrow(/interrupted/);
    expect(server.read(account)).toMatchObject({ revision: 1, bytes: 0 });
    expect(device.pending(account, epoch)).toEqual(queue);
    db.exec('DROP TRIGGER interrupt');

    // Drop the result after the remote transaction, before deleting local work.
    expect(server.flushEdits(account, epoch, queue).paused).toBe(false);
    device.close();
    device = new OfflineEdits(path);
    expect(device.pending(account, epoch)).toEqual(queue);
    expect(device.flush(account, epoch, server)).toEqual({ paused: false });
    expect(device.pending(account, epoch)).toEqual([]);
    expect(server.read(account)).toMatchObject({ revision: 4, bytes: 14 });
    expect(server.commit(account, grow)).toMatchObject({
      status: 'replay',
      acceptedRevision: 2,
    });
  } finally {
    device.close();
  }
});

it('rejects malformed or rebound queue entries before admitting any edits', () => {
  const first = note(1);
  server.commit(account, publish(library(first)));
  const req = edit(first, 'valid');
  const before = server.read(account);
  const malformed = {
    ...edit(first, 'bad'),
    change: { ...req.change, markdown: 5 },
  } as unknown as Edit;
  for (const queue of [
    [req, req],
    [req, { ...req, id: 'other', account: 'other' }],
    [req, { ...req, id: 'other', epoch: 'other' }],
    [req, { ...malformed, id: 'other' }],
  ]) {
    expect(() => server.flushEdits(account, epoch, queue)).toThrow();
    expect(server.read(account)).toEqual(before);
  }
  expect(server.commit(account, req).status).toBe('accepted');
  expect(() =>
    server.flushEdits(account, epoch, [
      { ...req, change: { ...req.change, markdown: 'changed' } },
    ]),
  ).toThrow(/reused operation/i);
  expect(server.read(account).revision).toBe(2);
});

it(
  'keeps the complete eligible addition group when a peer consumes enough room to block it',
  { timeout: 30_000 },
  async () => {
    nearLimit();
    const editOnPeer = edit(note(50, 'y'.repeat(500_000)), 'y'.repeat(500_001));
    const queue = [
      edit(note(1), 'x'.repeat(100_000)),
      edit(note(2), 'x'.repeat(100_000)),
    ];
    const [group, peer] = await race(file, account, [
      { epoch, edits: queue },
      editOnPeer,
    ]);
    const current = server.read(account);
    if (peer === 'stale') {
      expect(group).toEqual({
        paused: false,
        confirmed: queue.map((req) => req.id),
      });
      expect(current).toMatchObject({ revision: 3, bytes: 36_000_000 });
      expect(
        current.shared.notes.slice(0, 2).map((row) => row.markdown.length),
      ).toEqual([100_000, 100_000]);
    } else {
      expect(group).toEqual({ paused: true, confirmed: [] });
      expect(peer).toBe('accepted');
      expect(current).toMatchObject({ revision: 2, bytes: 35_800_001 });
      expect(
        current.shared.notes.slice(0, 2).map((row) => row.markdown),
      ).toEqual(['', '']);
    }
  },
);

it(
  'does not count a stale reduction or a dependent reduction as independent room',
  { timeout: 30_000 },
  () => {
    nearLimit();
    const source = note(3, 'r'.repeat(300_000));
    const changed = 'q' + source.markdown.slice(1);
    expect(server.commit(account, edit(source, changed)).status).toBe(
      'accepted',
    );
    const first = edit(note(1), 'x'.repeat(300_000));
    const dependent = {
      ...edit(
        { ...note(1), markdown: first.change.markdown, updatedAt: 11 },
        'x'.repeat(220_000),
      ),
      id: 'dependent',
    };
    const staleReduction = {
      ...edit(source, 'r'.repeat(200_000)),
      id: 'stale reduction',
    };
    const queued = [first, dependent, staleReduction];
    const device = new OfflineEdits(join(dir, 'device.db'));
    try {
      for (const req of queued) device.save(req);
      expect(device.flush(account, epoch, server)).toEqual({ paused: true });
      expect(device.pending(account, epoch)).toEqual(queued);
      expect(server.read(account)).toMatchObject({
        revision: 2,
        bytes: 35_800_000,
      });
      expect(server.read(account).shared.notes[0].markdown).toBe('');

      const final = {
        ...edit(
          {
            ...note(1),
            markdown: dependent.change.markdown,
            updatedAt: 12,
          },
          'x'.repeat(200_000),
        ),
        id: 'chain now fits',
      };
      device.save(final);
      expect(device.flush(account, epoch, server)).toEqual({ paused: false });
      expect(device.pending(account, epoch)).toEqual([staleReduction]);
      expect(server.read(account)).toMatchObject({
        revision: 5,
        bytes: 36_000_000,
      });
    } finally {
      device.close();
    }
  },
);

it(
  'reserves room for an unresolved increase without blocking an independent reduction',
  { timeout: 30_000 },
  () => {
    nearLimit();
    const first = note(1);
    expect(server.commit(account, edit(first, 'q')).status).toBe('accepted');
    const stale = { ...edit(first, 'x'.repeat(150_000)), id: 'stale increase' };
    const grow = edit(note(2), 'x'.repeat(150_000));
    const saved = note(3, 'r'.repeat(300_000));
    const reduce = edit(saved, 'r'.repeat(250_000));
    const device = new OfflineEdits(join(dir, 'device.db'));
    try {
      for (const req of [stale, grow, reduce]) device.save(req);
      expect(device.flush(account, epoch, server)).toEqual({ paused: true });
      expect(device.pending(account, epoch)).toEqual([stale, grow]);
      expect(server.read(account)).toMatchObject({
        revision: 3,
        bytes: 35_750_001,
      });
    } finally {
      device.close();
    }
  },
);

it('delivers a wire-safe reduction while a wire-expanding reduction stays queued', () => {
  const first = note(1, '1234567890');
  const second = note(2, 'abcdefghij');
  const third = note(3, 'klmnopqrst');
  const shared = library(first, second, third);
  const limitedDb = new DatabaseSync(join(dir, 'limited.db'));
  const device = new OfflineEdits(join(dir, 'device.db'));
  try {
    const limited = new Authority(limitedDb, measureWire(shared));
    limited.create(account, epoch);
    expect(limited.commit(account, publish(shared)).status).toBe('accepted');
    const expands = edit(first, '\u0001'.repeat(9));
    const reducesBoth = edit(second, 'a');
    const rewrite = edit(third, '\u0001'.repeat(10));
    const reduceAfterRewrite = {
      ...edit(
        { ...third, markdown: rewrite.change.markdown, updatedAt: 11 },
        'k',
      ),
      id: 'reduce after wire-expanding rewrite',
    };
    for (const request of [expands, reducesBoth, rewrite, reduceAfterRewrite])
      device.save(request);
    expect(device.flush(account, epoch, limited)).toEqual({ paused: true });
    expect(device.pending(account, epoch)).toEqual([expands]);
    expect(limited.read(account)).toMatchObject({
      bytes: 12,
      wireBytes: measureWire(shared) - 18,
      revision: 4,
      shared: library(
        first,
        { ...second, markdown: 'a', updatedAt: 11 },
        { ...third, markdown: 'k', updatedAt: 12 },
      ),
    });
  } finally {
    device.close();
    limitedDb.close();
  }
});

it('retains the wire ceiling on reopened and competing connections', async () => {
  const first = note(1, '1234567890');
  const shared = library(first);
  const limitedPath = join(dir, 'limited.db');
  const limit = measureWire(shared);
  let limitedDb = new DatabaseSync(limitedPath);
  try {
    const limited = new Authority(limitedDb, limit);
    limited.create(account, epoch);
    expect(limited.commit(account, publish(shared)).status).toBe('accepted');
    limitedDb.close();
    limitedDb = new DatabaseSync(limitedPath);
    expect(() => new Authority(limitedDb, limit + 1)).toThrow(/wire limit/i);
    const reopened = new Authority(limitedDb);
    const tooBig = edit(first, 'abcdefghijk');
    expect(reopened.commit(account, tooBig).status).toBe('blocked');
    expect(await race(limitedPath, account, [tooBig])).toEqual(['blocked']);
    expect(reopened.read(account)).toMatchObject({
      wireBytes: limit,
      revision: 1,
    });
  } finally {
    limitedDb.close();
  }
});

it(
  'admits an equal-size rewrite only with its dependent reduction when the queue is paused',
  { timeout: 30_000 },
  () => {
    nearLimit();
    const saved = note(3, 'r'.repeat(300_000));
    const rewrite = edit(saved, 'q'.repeat(300_000));
    const reduce = {
      ...edit(
        { ...saved, markdown: rewrite.change.markdown, updatedAt: 11 },
        'q'.repeat(200_001),
      ),
      id: 'dependent reduction',
    };
    const grow = edit(note(1), 'x'.repeat(300_000));
    const device = new OfflineEdits(join(dir, 'device.db'));
    try {
      device.save(grow);
      device.save(rewrite);
      expect(device.flush(account, epoch, server)).toEqual({ paused: true });
      expect(device.pending(account, epoch).map((req) => req.id)).toEqual([
        grow.id,
        rewrite.id,
      ]);
      expect(server.read(account).revision).toBe(1);
      device.save(reduce);
      expect(device.flush(account, epoch, server)).toEqual({ paused: true });
      expect(device.pending(account, epoch).map((req) => req.id)).toEqual([
        grow.id,
      ]);
      expect(server.read(account)).toMatchObject({
        bytes: 35_700_001,
        revision: 3,
      });
    } finally {
      device.close();
    }
  },
);

it('reports an unpaused worker queue with no admitted edits as unconfirmed', async () => {
  const first = note(1, 'initial');
  server.commit(account, publish(library(first)));
  expect(server.commit(account, edit(first, 'peer edit')).status).toBe(
    'accepted',
  );
  const queued = { ...edit(first, 'offline edit'), id: 'different operation' };
  expect(await race(file, account, [{ epoch, edits: [queued] }])).toEqual([
    { paused: false, confirmed: [] },
  ]);
  expect(server.read(account).revision).toBe(2);
});
