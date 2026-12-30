// Synthetic service boundary. Only this authority owns the shared database.
import { FirstPublication, wire, write } from './publication';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { directEntries } from '../../../src/lib/domain/hierarchy';
import { validateSnapshotStructure } from '../../../src/lib/domain/validation';
import { projectLibrary } from '../../../src/lib/sync/canonical';
import {
  sharedKey,
  type SharedEnvelope,
} from '../../../src/lib/sync/confirmation';
import { canonicalJson } from '../../../src/lib/sync/intents';
import type { SharedItem } from '../../../src/lib/sync/types';

interface Attempt {
  account: string;
  epoch: string;
  revision: number;
  id: string;
}
export type Edit = Attempt & {
  change: {
    kind: 'edit';
    before: SharedItem;
    markdown: string;
    updatedAt: number;
  };
};
// Limit this experiment to one direct Trash leaf with no dependent metadata.
export function trashLeaf(shared: SharedEnvelope, id: string) {
  const { notes, orders, purges, epoch, groupRow } = shared;
  const target = notes.find((row) => row.id === id);
  if (
    target?.kind !== 'note' ||
    target.placement.parentId !== null ||
    target.placement.deletedAt === null ||
    notes.some(
      (row) =>
        row.placement.parentId === id || row.placement.restoreParentId === id,
    ) ||
    orders.some((row) => row.parentId === id) ||
    Object.keys(groupRow ?? {}).some(
      (key) => key.startsWith('m_') && key.endsWith('_' + id),
    )
  )
    return;
  const { items } = projectLibrary(notes, orders, purges, epoch, groupRow);
  const siblings = directEntries(
    { items, drafts: [], undoDeleteIds: [] },
    { scope: 'trash', itemId: null },
  ).map((item) => item.id);
  return {
    id,
    createdAt: target.createdAt,
    placement: { ...target.placement },
    siblings,
  };
}

export type Request =
  | Edit
  | (Attempt & {
      change: {
        kind: 'purge-leaf';
        before: NonNullable<ReturnType<typeof trashLeaf>>;
        purgedAt: number;
      };
    })
  | (Attempt & {
      change: { kind: 'publish'; shared: SharedEnvelope };
    });

function validKey(value: string) {
  return typeof value === 'string' && value.length > 0 && value.isWellFormed();
}

const maximum = 36_000_000;
export function usage(bytes: number) {
  const level =
    bytes >= maximum
      ? 'full'
      : bytes >= 32_000_000
        ? 'included'
        : bytes >= 28_000_000
          ? 'approaching'
          : 'normal';
  return { bytes, level };
}

// JSON.parse can produce Infinity for 1e999. Never let serialization coerce
// that to null (or -0 to 0) before comparing requests or saving pending work.
function checkNumbers(value: unknown) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0))
      throw Error('Invalid wire number.');
  } else if (value && typeof value === 'object') {
    for (const field of Object.values(value)) checkNumbers(field);
  }
}

export function validateAttempt(req: Request) {
  if (
    !validKey(req.id) ||
    !Number.isSafeInteger(req.revision) ||
    req.revision < 0 ||
    Object.is(req.revision, -0) ||
    (req.change?.kind !== 'edit' &&
      req.change?.kind !== 'purge-leaf' &&
      req.change?.kind !== 'publish')
  )
    throw Error('Invalid operation.');
  checkNumbers(
    req.change.kind === 'publish' ? wire(req.change.shared) : req.change,
  );
}

function validate(previous: SharedEnvelope, shared: SharedEnvelope) {
  const { epoch, notes, orders, purges, groupRow } = shared;
  if (
    epoch !== previous.epoch ||
    [notes, orders, purges].some((rows) =>
      rows.some((row) => row.epoch !== epoch),
    )
  ) {
    throw Error('Wrong shared row epoch.');
  }
  const markers = new Map(purges.map((row) => [row.id, row.purgedAt]));
  const retired = new Set(purges.map((row) => row.id.toLowerCase()));
  const retained = new Set(notes.map((row) => row.id));
  if (
    previous.purges.some((row) => markers.get(row.id) !== row.purgedAt) ||
    previous.notes.some(
      (row) => !retained.has(row.id) && !markers.has(row.id),
    ) ||
    notes.some((row) => retired.has(row.id.toLowerCase()))
  ) {
    throw Error('Missing, changed, or conflicting purge record.');
  }
  const { items, groups, notices } = projectLibrary(
    notes,
    orders,
    purges,
    epoch,
    groupRow,
  );
  if (
    notices.length ||
    'code' in
      validateSnapshotStructure({
        items,
        ...(groups && { groups }),
        drafts: [],
        undoDeleteIds: [],
      })
  )
    throw Error('Invalid shared library.');
}

export function edited(change: Edit['change']): SharedItem {
  return {
    ...change.before,
    markdown: change.markdown,
    updatedAt: change.updatedAt,
  };
}

function fingerprint(req: Request, serialized?: string) {
  const { account, epoch, id, revision, change } = req;
  return createHash('sha256')
    .update(canonicalJson([account, epoch, id, revision, change.kind]))
    .update(serialized ?? canonicalJson(change))
    .digest('hex');
}

export class Authority {
  private readonly db: DatabaseSync;
  readonly first: FirstPublication;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      PRAGMA busy_timeout=10000;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS libraries (
        account TEXT PRIMARY KEY, revision INTEGER NOT NULL,
        shared TEXT NOT NULL CHECK(length(CAST(shared AS BLOB)) <= ${maximum})
      ) STRICT;
      CREATE TABLE IF NOT EXISTS receipts (
        account TEXT, id TEXT, fingerprint TEXT NOT NULL, revision INTEGER NOT NULL,
        PRIMARY KEY(account, id)
      ) STRICT;
    `);
    // FirstPublication holds the same write lock across candidate removal,
    // account creation, validated publication, and receipt insertion.
    this.first = new FirstPublication(
      db,
      maximum,
      (account, id, shared, proof) => {
        const request: Request = {
          account,
          id,
          epoch: shared.epoch,
          revision: 0,
          change: { kind: 'publish', shared },
        };
        validateAttempt(request);
        this.create(account, shared.epoch);
        if (this.apply(account, request, proof).status !== 'accepted')
          throw Error('First publication failed.');
      },
    );
  }

  create(account: string, epoch: string) {
    if (!validKey(account)) throw Error('Invalid account.');
    projectLibrary([], [], [], epoch);
    const result = this.db
      .prepare(
        `INSERT INTO libraries SELECT ?,0,? WHERE NOT EXISTS
      (SELECT 1 FROM first_parts WHERE account=?)`,
      )
      .run(
        account,
        sharedKey({ epoch, notes: [], orders: [], purges: [] }),
        account,
      );
    if (result.changes !== 1) throw Error('First publication in progress.');
  }

  read(actor: string) {
    if (!validKey(actor)) throw Error('Invalid account.');
    const row = this.db
      .prepare('SELECT revision,shared FROM libraries WHERE account=?')
      .get(actor);
    if (!row) throw Error('Unknown account.');
    const encoded = row.shared as string;
    return {
      revision: row.revision as number,
      shared: JSON.parse(encoded) as SharedEnvelope,
      ...usage(Buffer.byteLength(encoded)),
    };
  }

  // actor comes from the authenticated connection, separately from request data.
  commit(actor: string, req: Request) {
    if (actor !== req.account) throw Error('Wrong account.');
    validateAttempt(req);
    return write(this.db, () => this.apply(actor, req));
  }

  private apply(actor: string, req: Request, firstProof?: string) {
    const { revision, shared, bytes, level } = this.read(actor);
    if (req.epoch !== shared.epoch) throw Error('Wrong epoch.');
    const current = { revision, bytes, level };
    const encoded =
      req.change.kind === 'publish'
        ? sharedKey(wire(req.change.shared))
        : undefined;
    const proof = firstProof ?? fingerprint(req, encoded);
    const receipt = this.db
      .prepare(
        'SELECT fingerprint,revision FROM receipts WHERE account=? AND id=?',
      )
      .get(actor, req.id);
    if (receipt) {
      if (receipt.fingerprint !== proof) throw Error('Reused operation ID.');
      return {
        ...current,
        status: 'replay',
        acceptedRevision: receipt.revision as number,
      } as const;
    }
    if (req.revision > revision)
      return { ...current, status: 'conflict' } as const;
    // Only this scoped command rechecks its original structure against the
    // locked current state. Never refresh the revision on a full publication.
    if (req.revision < revision && req.change.kind !== 'purge-leaf')
      return { ...current, status: 'stale' } as const;

    let candidate: SharedEnvelope;
    if (req.change.kind === 'edit') {
      const { before, updatedAt } = req.change;
      const index = shared.notes.findIndex((row) => row.id === before.id);
      if (
        index < 0 ||
        canonicalJson(shared.notes[index]) !== canonicalJson(before) ||
        updatedAt < before.updatedAt
      ) {
        return { ...current, status: 'conflict' } as const;
      }
      candidate = { ...shared, notes: [...shared.notes] };
      candidate.notes[index] = edited(req.change);
    } else if (req.change.kind === 'purge-leaf') {
      const { before, purgedAt } = req.change;
      const actual = trashLeaf(shared, before.id);
      if (!actual || canonicalJson(actual) !== canonicalJson(before))
        return { ...current, status: 'conflict' } as const;
      const { id } = before;
      candidate = {
        ...shared,
        notes: shared.notes.filter((row) => row.id !== id),
        orders: shared.orders.map((row) => ({
          ...row,
          ids: row.ids.filter((entry) => entry !== id),
        })),
        purges: [...shared.purges, { epoch: shared.epoch, id, purgedAt }],
      };
    } else {
      candidate = wire(req.change.shared);
    }
    validate(shared, candidate);
    const next = encoded ?? sharedKey(candidate);
    const size = Buffer.byteLength(next);
    if (size > maximum) return { ...current, status: 'blocked' } as const;
    this.db
      .prepare('UPDATE libraries SET shared=?,revision=? WHERE account=?')
      .run(next, revision + 1, actor);
    this.db
      .prepare('INSERT INTO receipts VALUES (?,?,?,?)')
      .run(actor, req.id, proof, revision + 1);
    return {
      ...usage(size),
      status: 'accepted',
      revision: revision + 1,
      acceptedRevision: revision + 1,
    } as const;
  }
}
