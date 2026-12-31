import {
  exactKey,
  type CatalogDatabase,
  type Manifest,
  type Receipt,
  type Profile,
} from './database';
import { check, fields, integer, sameProfile } from './transfer-validation';

// A receipt proves a local write. Never infer confirmation from the pending
// counter, including after a lost reply or an interrupted replacement.
export function completion(receipt: Receipt, m: Manifest, sequence: number) {
  const { id, command, result, epoch } = receipt;
  const change = command.change;
  check(
    receipt.sequence === sequence &&
      epoch === m.epoch &&
      command.bound.epoch === epoch &&
      command.bound.sequence === sequence - 1 &&
      sameProfile(command.bound.profile, m.profile) &&
      exactKey(command.id) === id &&
      integer(command.at) &&
      integer(command.bound.revision) &&
      result.epoch === epoch &&
      result.revision === command.bound.revision + 1 &&
      result.revision <= m.revision,
    'Invalid receipt sequence.',
  );
  check(
    change.kind === 'done' &&
      change.version === 0 &&
      typeof change.done === 'boolean' &&
      fields(change, ['kind', 'id', 'version', 'done']),
    'Only first completion changes are eligible.',
  );
  exactKey(change.id);
  return change;
}

// The peer commit preserves every operation field except for the independently
// pinned peer binding. Verify that binding again when reading the local log.
export function verifyWitness(
  peer: { profile: Profile; epoch: string; revision: number },
  row: Receipt,
  witness: Receipt | undefined,
): asserts witness is Receipt {
  const { epoch, profile, revision } = peer;
  const change = row.command.change;
  check(
    witness &&
      fields(witness, ['epoch', 'id', 'command', 'result', 'sequence']) &&
      witness.id === row.id &&
      witness.epoch === epoch &&
      integer(witness.sequence) &&
      witness.sequence > 0 &&
      witness.result.epoch === epoch &&
      witness.sequence <= witness.result.revision &&
      witness.result.revision <= revision &&
      witness.command.bound.epoch === epoch &&
      witness.command.bound.sequence === witness.sequence - 1 &&
      integer(witness.command.bound.revision) &&
      witness.result.revision === witness.command.bound.revision + 1 &&
      sameProfile(witness.command.bound.profile, profile) &&
      witness.command.id === row.command.id &&
      witness.command.at === row.command.at &&
      change.kind === 'done' &&
      witness.command.change.kind === 'done' &&
      witness.command.change.id === change.id &&
      witness.command.change.version === change.version &&
      witness.command.change.done === change.done &&
      fields(witness.command.change, ['kind', 'id', 'version', 'done']),
    'Missing or mismatched peer witness for receipt.',
  );
}

// Call inside the same Dexie transaction as the manifest guard. Page the
// compound index and verify the total separately to catch unindexed extras.
export async function verifyJournal(db: CatalogDatabase, m: Manifest) {
  const { epoch, sequence, pending, confirmed } = m;
  const through = confirmed?.through ?? 0;
  check(
    integer(m.revision) &&
      integer(sequence) &&
      integer(pending) &&
      integer(through) &&
      through + pending === sequence &&
      sequence <= m.revision &&
      sequence <= m.items &&
      (confirmed === undefined ||
        (through > 0 && exactKey(confirmed.peerEpoch) !== exactKey(epoch))) &&
      (await db.receipts.where('epoch').equals(epoch).count()) === sequence,
    'Invalid journal frontier or receipt count.',
  );
  let lastLocal = 0,
    lastPeer = 0;
  for (let start = 1; start <= sequence; start += 128) {
    const end = Math.min(sequence, start + 127);
    const rows = await db.receipts
      .where('[epoch+sequence]')
      .between([epoch, start], [epoch, end], true, true)
      .toArray();
    check(rows.length === end - start + 1, 'Missing journal receipt.');
    const changes = rows.map((row, i) => completion(row, m, start + i));
    const headers = await db.headers.bulkGet(
      changes
        .slice(0, Math.max(0, through - start + 1))
        .map((change) => [epoch, exactKey(change.id)]),
    );
    for (const [i, row] of rows.entries()) {
      const change = changes[i];
      check(row.result.revision > lastLocal, 'Unordered journal receipt.');
      lastLocal = row.result.revision;
      const proof = row.confirmation;
      if (row.sequence > through) {
        check(
          !Object.hasOwn(row, 'confirmation'),
          'Confirmation outside journal frontier.',
        );
        continue;
      }
      const header = headers[i];
      check(
        header &&
          header.id === change.id &&
          header.version === row.result.revision &&
          header.done === change.done,
        'Local outcome differs from confirmed receipt.',
      );
      check(
        confirmed &&
          proof &&
          fields(proof, [
            'witness',
            'observedRevision',
            'outcomeVersion',
            'done',
          ]) &&
          integer(proof.observedRevision) &&
          integer(proof.outcomeVersion) &&
          proof.done === change.done &&
          proof.outcomeVersion <= proof.observedRevision,
        'Missing or invalid confirmation.',
      );
      verifyWitness(
        {
          profile: m.profile,
          epoch: confirmed.peerEpoch,
          revision: proof.observedRevision,
        },
        row,
        proof.witness,
      );
      check(
        proof.witness.sequence > lastPeer &&
          proof.outcomeVersion >= proof.witness.result.revision,
        'Inconsistent receipt confirmation.',
      );
      lastPeer = proof.witness.sequence;
    }
  }
}

// Standalone receipts describe committed changes in one local generation.
// They stay there for exact replay and never become portable sync commands.
// Read small pages because an individual receipt can carry a full source.
export async function verifyLocalJournal(
  db: CatalogDatabase,
  m: Manifest,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const { epoch, sequence } = m;
  check(
    m.profile.kind === 'local' &&
      m.pending === 0 &&
      !Object.hasOwn(m, 'confirmed') &&
      integer(sequence) &&
      sequence <= m.revision &&
      (await db.receipts.where('epoch').equals(epoch).count()) === sequence,
    'Invalid local receipt count or journal frontier.',
  );
  let lastRevision = 0;
  for (let start = 1; start <= sequence; start += 8) {
    signal?.throwIfAborted();
    const end = Math.min(sequence, start + 7);
    const rows = await db.receipts
      .where('[epoch+sequence]')
      .between([epoch, start], [epoch, end], true, true)
      .limit(9)
      .toArray();
    check(rows.length === end - start + 1, 'Missing local receipt.');
    for (const [i, row] of rows.entries()) {
      const { command, result } = row;
      const { bound } = command;
      check(
        row.epoch === epoch &&
          row.id === exactKey(command.id) &&
          row.sequence === start + i &&
          !Object.hasOwn(row, 'confirmation') &&
          bound.epoch === epoch &&
          sameProfile(bound.profile, m.profile) &&
          bound.sequence === row.sequence - 1 &&
          integer(bound.revision) &&
          bound.revision >= lastRevision &&
          result.epoch === epoch &&
          result.revision === bound.revision + 1 &&
          result.revision <= m.revision,
        'Invalid local receipt sequence.',
      );
      lastRevision = result.revision;
    }
  }
}
