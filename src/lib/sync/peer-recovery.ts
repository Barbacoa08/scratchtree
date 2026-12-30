import { MAX_ENVELOPE } from '../domain/notes';
import type { RemoteBuffer } from '../platform/workspace';
import type { ScratchtreeDatabase as DB } from './database';
import { readActivation } from './detached';
import { pendingHandoff } from './handoff';
import { canonicalJson } from './intents';
import { validateRawBuffer, type RawBuffer } from './recovery';

// Input from a never-bound editor can arrive after a peer fenced that profile.
// Keep the decision made inside the rejected transaction, even if the peer
// finishes or cancels the handoff before we can preserve the input.
export class PeerSwitch extends Error {
  readonly code = 'structure_changed';
  constructor(readonly account: string | null) {
    super(
      'Another window changed the active notes. Reopen Scratchtree to review recovery.',
    );
  }
}
export async function assertLocalActivation(db: DB) {
  const active = await readActivation(db).catch(async (error) => {
    if (await pendingHandoff(db)) throw new PeerSwitch(null);
    throw error;
  });
  if (active.mode !== 'local') throw new PeerSwitch(active.account);
}

// These rows stay in the original plain database across logout. They never
// participate in library adoption, journal settlement, or raw draft replay.
// While attachment is undecided the source still belongs to the local profile.
const prefix = 'peer-buffer:';
const scope = (account: string | null) => prefix + (account ?? 'local') + ':';
const rows = (db: DB, account: string | null) =>
  db.device
    .where('key')
    .startsWithAnyOf(account ? [scope(null), scope(account)] : [scope(null)]);
export const countPeerBuffers = (db: DB, account: string | null) =>
  rows(db, account).count();

function buffer(value: unknown) {
  validateRawBuffer(value);
  return value;
}
export async function readPeerBuffers(
  db: DB,
  account: string | null,
  mode: import('./detached').Activation['mode'],
) {
  return db.transaction('r', db.device, async () => {
    const current = await readActivation(db);
    if (current.account !== account || current.mode !== mode)
      throw Error('The active notes changed. Reopen Scratchtree.');
    return scopedPeerBuffers(db, account);
  });
}
// The caller must verify the active account or pending handoff inside the
// same transaction. No other account's recovery keys may enter the export.
export async function scopedPeerBuffers(db: DB, account: string | null) {
  return (await rows(db, account).toArray()).map(({ value }) => buffer(value));
}
function identity({ epoch, key, revision, captureId, markdown }: RawBuffer) {
  return canonicalJson([epoch, key, revision, captureId ?? null, markdown]);
}
export async function retainPeerBuffers(
  db: DB,
  switchError: PeerSwitch,
  inputs: RemoteBuffer[],
  originEpoch: string,
) {
  if (!inputs.length) return;
  await db.transaction('rw', db.device, async () => {
    const current = (await rows(db, switchError.account).toArray()).map(
      ({ value }) => buffer(value),
    );
    const seen = new Set(current.map(identity));
    for (const input of inputs) {
      const row = buffer({
        epoch: input.originEpoch ?? originEpoch,
        ...(input.captureId && { captureId: input.captureId }),
        key: input.key,
        markdown: input.markdown,
        revision: input.revision,
        recordedAt: Date.now(),
      });
      // Repeated retries are harmless. Different windows can use the same
      // key and revision for different text, so neither supersedes the other.
      const id = identity(row);
      if (seen.has(id)) continue;
      seen.add(id);
      current.push(row);
      await db.device.add({
        key: scope(switchError.account) + crypto.randomUUID(),
        value: row,
      });
    }
    if (
      current.length > 40002 ||
      new TextEncoder().encode(JSON.stringify(current)).length > MAX_ENVELOPE
    )
      throw Error('Recovery capacity reached. Your visible input is retained.');
  });
}
