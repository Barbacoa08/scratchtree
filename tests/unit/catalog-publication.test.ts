import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  sharedKey,
  type SharedEnvelope,
} from '../../src/lib/sync/confirmation';
import { orderRows, toSharedItem } from '../../src/lib/sync/representation';
import { encodeCloudBackup } from '../../src/lib/sync/backup';
import { Authority } from '../scale-app/quota/authority';
import { prepareUpload } from '../scale-app/quota/publication';

const actor = 'synthetic';
let dir: string, file: string, db: DatabaseSync, server: Authority;
function reopen(wireLimit?: number) {
  if (db?.isOpen) db.close();
  db = new DatabaseSync(file);
  server = new Authority(db, wireLimit);
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'scratchtree-publication-'));
  file = join(dir, 'test.db');
  reopen();
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
function candidate(count = 1, length = 40) {
  const epoch = crypto.randomUUID();
  const items = Array.from({ length: count }, (_, position) => ({
    id: crypto.randomUUID(),
    kind: 'note' as const,
    parentId: null,
    position,
    markdown: ('Synthetic ' + position + ' ').padEnd(length, 'x'),
    done: false,
    color: null,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    deletedAt: null,
    restoreParentId: null,
    restoreIndex: null,
  }));
  const shared: SharedEnvelope = {
    epoch,
    notes: items.map((item) => toSharedItem(item, epoch)),
    orders: orderRows({ items, drafts: [], undoDeleteIds: [] }, epoch),
    purges: [],
  };
  return { items, shared };
}

it('keeps the rejected 512-note upload invisible through every interruption and verifies the exact final view', () => {
  const { items, shared } = candidate(512, 20180);
  const file = encodeCloudBackup({
    library: { items, purgedIds: [] },
    device: { drafts: [], undoDeleteIds: [], recovery: [] },
  });
  expect(Buffer.byteLength(file)).toBe(10456635);
  const { manifest, parts } = prepareUpload(actor, 'attempt', shared);
  expect(manifest.bytes).toBe(10500282);
  expect(parts).toHaveLength(11);
  for (const [i, part] of parts.entries()) {
    expect(part.byteLength).toBeLessThanOrEqual(1048576);
    expect(server.first.put(actor, manifest, i, part)).toBe('staged');
    reopen();
    expect(server.first.put(actor, manifest, i, part)).toBe('duplicate');
    expect(() => server.read(actor)).toThrow('Unknown account');
    if (i + 1 < parts.length)
      expect(server.first.publish(actor, manifest)).toBe('incomplete');
  }
  server.first.publish(actor, manifest); // Lost response.
  reopen();
  expect(server.first.publish(actor, manifest)).toBe('replay');
  const view = server.read(actor);
  expect(view.revision).toBe(1);
  expect(sharedKey(view.shared)).toBe(sharedKey(shared));
  expect(db.prepare('SELECT count(*) n FROM first_parts').get()?.n).toBe(0);
});

it('preserves the active account when another device tries to stage a different first upload', () => {
  const { manifest, parts } = prepareUpload(actor, 'first', candidate().shared);
  server.create(actor, 'active');
  expect(server.first.put(actor, manifest, 0, parts[0])).toBe('stale');
  expect(server.first.publish(actor, manifest)).toBe('stale');
  expect(server.read(actor).shared.epoch).toBe('active');
});

it('prevents ordinary provisioning from stranding an unfinished upload', () => {
  const { manifest, parts } = prepareUpload(actor, 'first', candidate().shared);
  server.first.put(actor, manifest, 0, parts[0]);
  expect(() => server.create(actor, 'existing')).toThrow();
  expect(server.first.publish(actor, manifest)).toBe('accepted');
});

it('binds a bounded number of incomplete attempts to the exact actor, bytes, and operation', () => {
  const { manifest, parts } = prepareUpload(actor, 'one', candidate().shared);
  const other = { ...manifest, id: 'two' };
  const third = { ...manifest, id: 'three' };
  expect(() => server.first.put('other', manifest, 0, parts[0])).toThrow();
  expect(() => server.first.put(actor, manifest, 1, parts[0])).toThrow();
  expect(() =>
    server.first.put(actor, manifest, 0, parts[0].subarray(1)),
  ).toThrow();
  expect(server.first.put(actor, manifest, 0, parts[0])).toBe('staged');
  expect(() =>
    server.first.put(actor, manifest, 0, Buffer.alloc(manifest.bytes)),
  ).toThrow();
  const changed = { ...manifest, digest: '0'.repeat(64) };
  expect(() => server.first.publish(actor, changed)).toThrow();
  expect(() => server.first.discard(actor, changed)).toThrow();
  expect(() => server.first.discard('other', manifest)).toThrow();
  expect(server.first.put(actor, other, 0, parts[0])).toBe('staged');
  expect(server.first.put(actor, third, 0, parts[0])).toBe('busy');
  expect(server.first.discard(actor, other)).toBe('discarded');
  expect(server.first.put(actor, third, 0, parts[0])).toBe('staged');
  expect(server.first.publish(actor, manifest)).toBe('accepted');
  expect(() => server.first.publish(actor, changed)).toThrow();
  expect(server.first.discard(actor, manifest)).toBe('replay');
  expect(server.first.publish(actor, third)).toBe('stale');
  expect(db.prepare('SELECT count(*) n FROM first_parts').get()?.n).toBe(0);
});

it('rejects damaged and invalid data and rolls back failures between installation and receipt', () => {
  const { shared } = candidate();
  const { manifest, parts } = prepareUpload(actor, 'A', shared);
  const damaged = Buffer.from(parts[0]);
  damaged[0] ^= 1;
  const cancelled = { ...manifest, id: 'damaged' };
  server.first.put(actor, cancelled, 0, damaged);
  expect(() => server.first.publish(actor, cancelled)).toThrow('mismatch');
  expect(() => server.read(actor)).toThrow('Unknown account');
  server.first.discard(actor, cancelled);
  const invalid = candidate().shared;
  invalid.notes[0].epoch = 'other';
  const broken = prepareUpload(actor, 'invalid', invalid);
  server.first.put(actor, broken.manifest, 0, broken.parts[0]);
  expect(() => server.first.publish(actor, broken.manifest)).toThrow();
  expect(() => server.read(actor)).toThrow('Unknown account');
  server.first.put(actor, manifest, 0, parts[0]);
  db.exec(
    "CREATE TEMP TRIGGER fail BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT, 'interruption'); END",
  );
  expect(() => server.first.publish(actor, manifest)).toThrow('interruption');
  expect(() => server.read(actor)).toThrow('Unknown account');
  reopen();
  expect(server.first.put(actor, broken.manifest, 0, broken.parts[0])).toBe(
    'duplicate',
  );
  expect(server.first.put(actor, manifest, 0, parts[0])).toBe('duplicate');
  expect(server.first.publish(actor, manifest)).toBe('accepted');
  expect(server.read(actor).revision).toBe(1);
});

it('leaves a well-encoded upload with an ill-formed epoch private', () => {
  const { shared } = candidate();
  const epoch = 'invalid\ud800';
  const invalid: SharedEnvelope = {
    ...shared,
    epoch,
    notes: shared.notes.map((row) => ({ ...row, epoch })),
    orders: shared.orders.map((row) => ({ ...row, epoch })),
  };
  const { manifest, parts } = prepareUpload(actor, 'invalid-epoch', invalid);
  expect(server.first.put(actor, manifest, 0, parts[0])).toBe('staged');
  expect(() => server.first.publish(actor, manifest)).toThrow(/epoch/i);
  reopen();
  expect(() => server.read(actor)).toThrow(/unknown account/i);
  expect(db.prepare('SELECT count(*) n FROM receipts').get()?.n).toBe(0);
  expect(server.first.discard(actor, manifest)).toBe('discarded');
});

it(
  'keeps the legacy 36 MB canonical-wire workload independently bounded',
  { timeout: 30000 },
  () => {
    file = join(dir, 'legacy-wire.db');
    reopen(36_000_000);
    const { shared } = candidate(36, 1000000);
    const last = shared.notes.at(-1)!;
    const excess = Buffer.byteLength(sharedKey(shared)) - 36000000;
    last.markdown = last.markdown.slice(0, -excess + 1);
    const tooBig = prepareUpload(actor, 'oversize', shared);
    expect(tooBig.manifest.bytes).toBe(36000001);
    reopen();
    expect(server.first.put(actor, tooBig.manifest, 0, tooBig.parts[0])).toBe(
      'blocked',
    );
    expect(db.prepare('SELECT count(*) n FROM first_parts').get()?.n).toBe(0);
    last.markdown = last.markdown.slice(1);
    const { manifest, parts } = prepareUpload(actor, 'exact', shared);
    for (const [index, part] of parts.entries())
      server.first.put(actor, manifest, index, part);
    expect(server.first.publish(actor, manifest)).toBe('accepted');
    expect(server.read(actor)).toMatchObject({
      level: 'near',
      wireBytes: 36_000_000,
      bytes: 36_000_000 - excess,
      revision: 1,
    });
  },
);

it(
  'checks paid source allowance after bounded upload and keeps an over-limit candidate private',
  { timeout: 30000 },
  () => {
    const { shared } = candidate(36, 1_000_000);
    const note = shared.notes.at(-1)!;
    note.markdown = note.markdown.slice(0, -4) + '🌱"';
    const over = prepareUpload(actor, 'over', shared);
    for (const [index, part] of over.parts.entries())
      expect(server.first.put(actor, over.manifest, index, part)).toBe(
        'staged',
      );
    expect(server.first.publish(actor, over.manifest)).toBe('blocked');
    expect(() => server.read(actor)).toThrow('Unknown account');
    expect(server.first.discard(actor, over.manifest)).toBe('discarded');

    note.markdown = note.markdown.slice(0, -1);
    const exact = prepareUpload(actor, 'exact', shared);
    expect(exact.manifest.bytes).toBeGreaterThan(36_000_000);
    for (const [index, part] of exact.parts.entries())
      expect(server.first.put(actor, exact.manifest, index, part)).toBe(
        'staged',
      );
    expect(server.first.publish(actor, exact.manifest)).toBe('accepted');
    expect(server.read(actor)).toMatchObject({
      level: 'full',
      bytes: 36_000_000,
      wireBytes: exact.manifest.bytes,
      revision: 1,
    });
  },
);

it(
  'only activates one of two candidate epochs and never treats a receipt as the current view',
  { timeout: 30000 },
  async () => {
    const { race } = await import('../scale-app/quota/race-clients');
    const proposals = [candidate().shared, candidate().shared];
    const manifests = proposals.map((shared, i) => {
      const { manifest, parts } = prepareUpload(actor, 'first-' + i, shared);
      server.first.put(actor, manifest, 0, parts[0]);
      return manifest;
    });
    const statuses = await race(file, actor, manifests);
    expect([...statuses].sort()).toEqual(['accepted', 'stale']);
    const win = statuses.indexOf('accepted'),
      lose = 1 - win;
    reopen();
    const current = server.read(actor);
    expect(current.revision).toBe(1);
    expect(sharedKey(current.shared)).toBe(sharedKey(proposals[win]));
    expect(server.first.publish(actor, manifests[lose])).toBe('stale');
    const before = current.shared.notes[0];
    const change = {
      kind: 'edit' as const,
      before,
      markdown: 'new save',
      updatedAt: before.updatedAt + 1,
    };
    const req = {
      account: actor,
      id: 'edit',
      epoch: current.shared.epoch,
      revision: 1,
      change,
    };
    expect(() =>
      server.commit(actor, { ...req, id: manifests[win].id }),
    ).toThrow('Reused operation');
    expect(server.commit(actor, req).status).toBe('accepted');
    expect(server.first.publish(actor, manifests[win])).toBe('replay');
    expect(server.read(actor).shared.notes[0].markdown).toBe('new save');
    expect(server.read(actor).revision).toBe(2);
    expect(db.prepare('SELECT count(*) n FROM first_parts').get()?.n).toBe(0);
  },
);

it('keeps a cancelled attempt closed across restarts and delayed uploads', () => {
  const { manifest, parts } = prepareUpload(
    actor,
    'cancel',
    candidate().shared,
  );
  server.first.put(actor, manifest, 0, parts[0]);
  expect(server.first.discard(actor, manifest)).toBe('discarded');
  reopen();
  expect(server.first.put(actor, manifest, 0, parts[0])).toBe('discarded');
  expect(server.first.publish(actor, manifest)).toBe('discarded');
  expect(() => server.read(actor)).toThrow();
  const next = { ...manifest, id: 'next' };
  server.first.put(actor, next, 0, parts[0]);
  expect(server.first.publish(actor, next)).toBe('accepted');
  expect(server.first.publish(actor, manifest)).toBe('discarded');
});

it('reassembles byte boundaries inside multibyte text without transforming Markdown', () => {
  const { shared } = candidate();
  shared.notes[0].markdown = '\uFEFF\r\n" \\ \ud800 🌱';
  const width = 1024 * 1024;
  const offset = Buffer.from(sharedKey(shared)).indexOf('🌱');
  expect(offset).toBeGreaterThan(0);
  shared.notes[0].markdown =
    'x'.repeat(width - offset - 1) + shared.notes[0].markdown;
  const { manifest, parts } = prepareUpload(actor, 'unicode', shared);
  expect(parts).toHaveLength(2);
  expect(parts[0].at(-1)).toBe(Buffer.from('🌱')[0]);
  server.first.put(actor, manifest, 1, parts[1]);
  server.first.put(actor, manifest, 0, parts[0]);
  expect(server.first.publish(actor, manifest)).toBe('accepted');
  expect(server.read(actor).shared.notes[0].markdown).toBe(
    shared.notes[0].markdown,
  );
});
