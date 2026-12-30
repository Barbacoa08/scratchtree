import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  sharedKey,
  type SharedEnvelope,
} from '../../../src/lib/sync/confirmation';

const partBytes = 1024 * 1024;
const digest = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');
export interface Manifest {
  account: string;
  id: string;
  bytes: number;
  digest: string;
}

// Select shared fields explicitly. Device state must never enter storage or receipts.
export function wire({
  epoch,
  notes,
  orders,
  purges,
  groupRow,
}: SharedEnvelope): SharedEnvelope {
  return {
    epoch,
    notes,
    orders,
    purges,
    ...(groupRow !== undefined && { groupRow }),
  };
}

export function prepareUpload(
  account: string,
  id: string,
  shared: SharedEnvelope,
) {
  const data = Buffer.from(sharedKey(wire(shared)));
  const parts: Buffer[] = [];
  for (let i = 0; i < data.length; i += partBytes)
    parts.push(data.subarray(i, i + partBytes));
  return {
    manifest: { account, id, bytes: data.length, digest: digest(data) },
    parts,
  };
}

// Synthetic service only. No asynchronous work can run inside this lock.
export function write<T>(db: DatabaseSync, operation: () => T) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

const key = (value: string) =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 256 &&
  value.isWellFormed();

export class FirstPublication {
  constructor(
    private db: DatabaseSync,
    private maximum: number,
    private install: (
      account: string,
      id: string,
      shared: SharedEnvelope,
      proof: string,
    ) => void,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS first_parts (
      account TEXT,id TEXT,proof TEXT NOT NULL,position INTEGER NOT NULL,
      data BLOB NOT NULL CHECK(length(data) BETWEEN 1 AND ${partBytes}),
      PRIMARY KEY(account,id,position)
   ) STRICT`);
  }

  private inspect(actor: string, m: Manifest) {
    if (
      !key(actor) ||
      actor !== m.account ||
      !key(m.id) ||
      !Number.isSafeInteger(m.bytes) ||
      m.bytes <= 0 ||
      typeof m.digest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(m.digest)
    )
      throw Error('Invalid upload.');
    const proof = 'first:' + m.bytes + ':' + m.digest;
    const receipt = this.db
      .prepare('SELECT fingerprint FROM receipts WHERE account=? AND id=?')
      .get(actor, m.id);
    if (receipt) {
      if (receipt.fingerprint === 'discarded:' + proof)
        return { status: 'discarded' } as const;
      if (receipt.fingerprint !== proof) throw Error('Reused operation ID.');
      return { status: 'replay' } as const;
    }
    if (this.db.prepare('SELECT 1 FROM libraries WHERE account=?').get(actor))
      return { status: 'stale' } as const;
    const saved = this.db
      .prepare('SELECT proof FROM first_parts WHERE account=? AND id=? LIMIT 1')
      .get(actor, m.id);
    if (saved && saved.proof !== proof) throw Error('Changed upload.');
    if (m.bytes > this.maximum) return { status: 'blocked' } as const;
    return { status: 'pending', proof, started: !!saved } as const;
  }

  put(actor: string, m: Manifest, index: number, data: Uint8Array) {
    return write(this.db, () => {
      const state = this.inspect(actor, m);
      if (state.status !== 'pending') return state.status;
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= Math.ceil(m.bytes / partBytes) ||
        !(data instanceof Uint8Array) ||
        data.byteLength !== Math.min(partBytes, m.bytes - index * partBytes)
      )
        throw Error('Invalid part.');
      const old = this.db
        .prepare(
          'SELECT data FROM first_parts WHERE account=? AND id=? AND position=?',
        )
        .get(actor, m.id, index);
      if (old) {
        if (!Buffer.from(old.data as Uint8Array).equals(data))
          throw Error('Changed part.');
        return 'duplicate';
      }
      // Bound temporary storage to two concurrent first devices per account.
      if (
        !state.started &&
        this.db
          .prepare('SELECT DISTINCT id FROM first_parts WHERE account=?')
          .all(actor).length >= 2
      )
        return 'busy';
      this.db
        .prepare('INSERT INTO first_parts VALUES(?,?,?,?,?)')
        .run(actor, m.id, state.proof, index, data);
      return 'staged';
    });
  }

  discard(actor: string, m: Manifest) {
    return write(this.db, () => {
      const state = this.inspect(actor, m);
      if (state.status !== 'pending') return state.status;
      this.db
        .prepare('DELETE FROM first_parts WHERE account=? AND id=?')
        .run(actor, m.id);
      // Retain the decision even if a delayed part arrives after cancellation.
      this.db
        .prepare('INSERT INTO receipts VALUES (?,?,?,0)')
        .run(actor, m.id, 'discarded:' + state.proof);
      return 'discarded';
    });
  }

  publish(actor: string, m: Manifest) {
    return write(this.db, () => {
      const state = this.inspect(actor, m);
      if (state.status !== 'pending') return state.status;
      const rows = this.db
        .prepare(
          'SELECT position,proof,data FROM first_parts WHERE account=? AND id=? ORDER BY position',
        )
        .all(actor, m.id);
      if (rows.length !== Math.ceil(m.bytes / partBytes)) return 'incomplete';
      const bytes = Buffer.concat(
        rows.map((row, i) => {
          if (row.position !== i || row.proof !== state.proof)
            throw Error('Changed upload.');
          return row.data as Uint8Array;
        }),
      );
      if (bytes.length !== m.bytes || digest(bytes) !== m.digest)
        throw Error('Upload mismatch.');
      const source = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes);
      const shared = wire(JSON.parse(source) as SharedEnvelope);
      if (sharedKey(shared) !== source) throw Error('Noncanonical upload.');
      // Retire both candidate prefixes with the winning state and receipt.
      // A failed validation, install, or receipt restores every part.
      this.db.prepare('DELETE FROM first_parts WHERE account=?').run(actor);
      this.install(actor, m.id, shared, state.proof);
      return 'accepted';
    });
  }
}
