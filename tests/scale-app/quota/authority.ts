// Synthetic service boundary. Only this authority owns the shared database.
import { FirstPublication, wire, write } from './publication';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { directEntries } from '../../../src/lib/domain/hierarchy';
import { MAX_SOURCE } from '../../../src/lib/domain/notes';
import { fitsUtf8, utf8Bytes } from '../../../src/lib/domain/utf8';
import {
  STORAGE_LIMIT,
  storageAdmission,
  storageStage,
} from '../../../src/lib/sync/storage-usage';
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

// Canonical JSON can take six bytes for one saved control byte. Leave room
// for that expansion plus metadata, and bound the transport independently.
const maximumWireBytes = 240_000_000;
const savedBytes = (notes: Iterable<SharedItem>) => {
  let total = 0;
  for (const note of notes) total += utf8Bytes(note.markdown);
  return total;
};
export function usage(bytes: number) {
  return { bytes, level: storageStage(bytes) };
}
const equal = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const empty = (epoch: string): SharedEnvelope => ({
  epoch,
  notes: [],
  orders: [],
  purges: [],
});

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

function validateAttempt(req: Request) {
  if (
    !validKey(req.account) ||
    !validKey(req.epoch) ||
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

export function validateEdit(req: Request) {
  validateAttempt(req);
  if (
    req.change.kind !== 'edit' ||
    !validKey(req.change.before?.id) ||
    req.change.before.epoch !== req.epoch ||
    typeof req.change.before.markdown !== 'string' ||
    typeof req.change.markdown !== 'string' ||
    !Number.isSafeInteger(req.change.updatedAt)
  )
    throw Error('Invalid source edit.');
  if (
    !fitsUtf8(req.change.before.markdown, MAX_SOURCE) ||
    !fitsUtf8(req.change.markdown, MAX_SOURCE)
  )
    throw Error('Source exceeds 1 MiB.');
}

function validate(previous: SharedEnvelope, shared: SharedEnvelope) {
  const { epoch, notes, orders, purges, groupRow } = shared;
  if (
    !validKey(epoch) ||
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

function edited(change: Edit['change']): SharedItem {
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

type QueuedEdit = {
  request: Edit;
  proof: string;
  receipt: number | undefined;
};

function planEdits(
  shared: SharedEnvelope,
  revision: number,
  edits: QueuedEdit[],
) {
  const current = new Map(shared.notes.map((row) => [row.id, row]));
  const byNote = Map.groupBy(edits, (edit) => edit.request.change.before.id);
  const confirmed = new Set<QueuedEdit>();
  const eligible = new Set<QueuedEdit>();
  const reductions = new Set<QueuedEdit>();
  for (const [id, queue] of byNote) {
    let replayed = 0;
    let accepted: { revision: number; note: SharedItem } | undefined;
    for (const { request, receipt } of queue) {
      if (
        receipt === undefined ||
        (accepted &&
          (receipt <= accepted.revision ||
            !equal(request.change.before, accepted.note)))
      )
        break;
      accepted = { revision: receipt, note: edited(request.change) };
      replayed++;
    }

    let note = current.get(id);
    if (accepted && !equal(note, accepted.note)) continue;
    for (const edit of queue.slice(0, replayed)) confirmed.add(edit);

    let independent = true;
    const originalBytes = note ? utf8Bytes(note.markdown) : 0;
    const nonGrowing: QueuedEdit[] = [];
    let reductionEnd = 0;
    for (const edit of queue.slice(replayed)) {
      const { request, receipt } = edit;
      const { change } = request;
      if (
        receipt !== undefined ||
        request.revision > revision ||
        !note ||
        !equal(note, change.before) ||
        change.updatedAt < note.updatedAt
      )
        break;

      eligible.add(edit);
      const nextBytes = utf8Bytes(change.markdown);
      independent &&= nextBytes <= utf8Bytes(note.markdown);
      if (independent) {
        nonGrowing.push(edit);
        if (nextBytes < originalBytes) reductionEnd = nonGrowing.length;
      }
      note = edited(change);
    }
    for (const edit of nonGrowing.slice(0, reductionEnd)) reductions.add(edit);
  }
  return { current, confirmed, eligible, reductions };
}

function wireSafeReductions(reductions: Set<QueuedEdit>, room: number) {
  const byNote = Map.groupBy(
    reductions,
    (edit) => edit.request.change.before.id,
  );
  const chains = [...byNote.values()].map((edits) => {
    const original = edits[0].request.change.before;
    const sourceBytes = utf8Bytes(original.markdown);
    const wireBytes = Buffer.byteLength(canonicalJson(original));
    const deltas = edits.map(({ request: { change } }) =>
      utf8Bytes(change.markdown) < sourceBytes
        ? Buffer.byteLength(canonicalJson(edited(change))) - wireBytes
        : undefined,
    );
    return { edits, deltas, end: 0, wireDelta: 0 };
  });

  // Reserve room for every wire-nonincreasing chain before letting a
  // wire-expanding chain use spare room. Select only whole prefixes per note.
  for (const spendRoom of [false, true]) {
    for (const chain of chains) {
      for (let i = chain.edits.length - 1; i >= chain.end; i--) {
        const delta = chain.deltas[i];
        if (
          delta === undefined ||
          delta - chain.wireDelta > (spendRoom ? room : 0)
        )
          continue;
        room -= delta - chain.wireDelta;
        chain.end = i + 1;
        chain.wireDelta = delta;
        break;
      }
    }
  }
  return new Set(chains.flatMap(({ edits, end }) => edits.slice(0, end)));
}

function validWireLimit(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

function openLibraryTables(db: DatabaseSync, requested?: number) {
  if (requested !== undefined && !validWireLimit(requested))
    throw Error('Invalid wire limit.');
  return write(db, () => {
    // The SQL CHECK is itself the durable policy, including in older
    // synthetic files that already have a library table.
    const schema = db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name='libraries'",
      )
      .get();
    const existing =
      schema &&
      Number(
        /CHECK\(length\(CAST\(shared AS BLOB\)\) <= (\d+)\)/.exec(
          String(schema.sql),
        )?.[1],
      );
    if (existing !== undefined && !validWireLimit(existing))
      throw Error('Unrecognized library wire limit.');
    if (
      requested !== undefined &&
      existing !== undefined &&
      requested !== existing
    )
      throw Error('Requested wire limit differs from the stored wire limit.');
    const wireLimit = existing ?? requested ?? maximumWireBytes;
    db.exec(`
      CREATE TABLE IF NOT EXISTS libraries (
        account TEXT PRIMARY KEY, revision INTEGER NOT NULL,
        shared TEXT NOT NULL CHECK(length(CAST(shared AS BLOB)) <= ${wireLimit})
      ) STRICT;
      CREATE TABLE IF NOT EXISTS receipts (
        account TEXT, id TEXT, fingerprint TEXT NOT NULL, revision INTEGER NOT NULL,
        PRIMARY KEY(account, id)
      ) STRICT;
    `);
    return wireLimit;
  });
}

export class Authority {
  readonly first: FirstPublication;
  private readonly wireLimit: number;
  constructor(
    private readonly db: DatabaseSync,
    wireLimit?: number,
  ) {
    db.exec('PRAGMA busy_timeout=10000; PRAGMA synchronous=FULL;');
    this.wireLimit = openLibraryTables(db, wireLimit);
    this.first = new FirstPublication(
      db,
      this.wireLimit,
      (account, id, shared, proof, encoded) => {
        checkNumbers(shared);
        validate(empty(shared.epoch), shared);
        if (savedBytes(shared.notes) > STORAGE_LIMIT) return 'blocked';

        // Retire both staged candidates with the winning state and receipt.
        this.db.prepare('DELETE FROM first_parts WHERE account=?').run(account);
        this.db
          .prepare('INSERT INTO libraries VALUES (?,1,?)')
          .run(account, encoded);
        this.addReceipt(account, id, proof, 1);
        return 'accepted';
      },
    );
  }

  create(account: string, epoch: string) {
    if (!validKey(account)) throw Error('Invalid account.');
    if (!validKey(epoch)) throw Error('Invalid epoch.');
    projectLibrary([], [], [], epoch);
    const encoded = sharedKey(empty(epoch));
    if (Buffer.byteLength(encoded) > this.wireLimit)
      throw Error('Empty library exceeds the wire limit.');
    const result = this.db
      .prepare(
        `INSERT INTO libraries SELECT ?,0,? WHERE NOT EXISTS
      (SELECT 1 FROM first_parts WHERE account=?)`,
      )
      .run(account, encoded, account);
    if (result.changes !== 1) throw Error('First publication in progress.');
  }

  read(actor: string) {
    if (!validKey(actor)) throw Error('Invalid account.');
    const row = this.db
      .prepare('SELECT revision,shared FROM libraries WHERE account=?')
      .get(actor);
    if (!row) throw Error('Unknown account.');
    const encoded = row.shared as string;
    const shared = JSON.parse(encoded) as SharedEnvelope;
    return {
      revision: row.revision as number,
      shared,
      ...usage(savedBytes(shared.notes)),
      wireBytes: Buffer.byteLength(encoded),
    };
  }

  // actor comes from the authenticated connection, separately from request data.
  commit(actor: string, req: Request) {
    if (actor !== req.account) throw Error('Wrong account.');
    if (req.change?.kind === 'edit') validateEdit(req);
    else validateAttempt(req);
    return write(this.db, () => this.apply(actor, req));
  }

  // Admission and every receipt share the write lock. An unrelated writer
  // cannot consume room between the group projection and the commit.
  flushEdits(actor: string, epoch: string, requests: Edit[]) {
    const ids = new Set<string>();
    for (const req of requests) {
      validateEdit(req);
      if (actor !== req.account || epoch !== req.epoch || ids.has(req.id))
        throw Error('Invalid queue binding or repeated operation.');
      ids.add(req.id);
    }
    return write(this.db, () => {
      const { bytes, revision, shared, wireBytes } = this.read(actor);
      if (shared.epoch !== epoch) throw Error('Wrong epoch.');
      const edits = requests.map((request) => {
        const proof = fingerprint(request);
        return {
          request,
          proof,
          receipt: this.receipt(actor, request.id, proof),
        };
      });
      const { current, confirmed, eligible, reductions } = planEdits(
        shared,
        revision,
        edits,
      );
      const prepare = (selected: Set<QueuedEdit>) => {
        const proposed = new Map(current);
        for (const { request } of selected)
          proposed.set(request.change.before.id, edited(request.change));
        const candidate = { ...shared, notes: [...proposed.values()] };
        return { candidate, bytes: savedBytes(candidate.notes) };
      };
      const planned = prepare(eligible);
      // An unresolved, unadmitted increase still consumes projected room.
      // An unproven reduction cannot make room and a receipt never adds twice.
      let projected = planned.bytes;
      for (const edit of edits) {
        if (edit.receipt !== undefined || eligible.has(edit)) continue;
        const { before, markdown } = edit.request.change;
        projected += Math.max(
          0,
          utf8Bytes(markdown) - utf8Bytes(before.markdown),
        );
      }
      const store = (selected: Set<QueuedEdit>, candidate: SharedEnvelope) => {
        if (!selected.size) return true;
        validate(shared, candidate);
        const encoded = sharedKey(candidate);
        if (Buffer.byteLength(encoded) > this.wireLimit) return false;
        this.store(actor, encoded, revision + selected.size);
        let admitted = revision;
        for (const edit of edits) {
          if (!selected.has(edit)) continue;
          this.addReceipt(actor, edit.request.id, edit.proof, ++admitted);
          confirmed.add(edit);
        }
        return true;
      };

      // A final net decrease can still exceed the paid limit in an over-limit
      // library. In that case grant only independent decreases.
      const paused =
        projected > STORAGE_LIMIT || !store(eligible, planned.candidate);
      if (paused && reductions.size) {
        const reduced = prepare(reductions);
        if (
          storageAdmission(bytes, reduced.bytes, projected) === 'allow' &&
          !store(reductions, reduced.candidate)
        ) {
          const safe = wireSafeReductions(
            reductions,
            this.wireLimit - wireBytes,
          );
          store(safe, prepare(safe).candidate);
        }
      }
      return {
        paused,
        confirmed: [...confirmed].map(({ request }) => request.id),
      };
    });
  }

  private apply(actor: string, req: Request) {
    const { revision, shared, bytes, level, wireBytes } = this.read(actor);
    if (req.epoch !== shared.epoch) throw Error('Wrong epoch.');
    const current = { revision, bytes, level, wireBytes };
    const encoded =
      req.change.kind === 'publish'
        ? sharedKey(wire(req.change.shared))
        : undefined;
    const proof = fingerprint(req, encoded);
    const receipt = this.receipt(actor, req.id, proof);
    if (receipt !== undefined) {
      return {
        ...current,
        status: 'replay',
        acceptedRevision: receipt,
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
        !equal(shared.notes[index], before) ||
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
    const nextBytes = savedBytes(candidate.notes);
    const nextWireBytes = Buffer.byteLength(next);
    if (
      nextWireBytes > this.wireLimit ||
      storageAdmission(bytes, nextBytes, nextBytes) === 'pause'
    )
      return { ...current, status: 'blocked' } as const;
    this.store(actor, next, revision + 1);
    this.addReceipt(actor, req.id, proof, revision + 1);
    return {
      ...usage(nextBytes),
      wireBytes: nextWireBytes,
      status: 'accepted',
      revision: revision + 1,
      acceptedRevision: revision + 1,
    } as const;
  }

  private receipt(actor: string, id: string, proof: string) {
    const receipt = this.db
      .prepare(
        'SELECT fingerprint,revision FROM receipts WHERE account=? AND id=?',
      )
      .get(actor, id);
    if (!receipt) return;
    if (receipt.fingerprint !== proof) throw Error('Reused operation ID.');
    return receipt.revision as number;
  }

  private addReceipt(
    actor: string,
    id: string,
    proof: string,
    revision: number,
  ) {
    this.db
      .prepare('INSERT INTO receipts VALUES (?,?,?,?)')
      .run(actor, id, proof, revision);
  }

  private store(actor: string, next: string, revision: number) {
    this.db
      .prepare('UPDATE libraries SET shared=?,revision=? WHERE account=?')
      .run(next, revision, actor);
  }
}
