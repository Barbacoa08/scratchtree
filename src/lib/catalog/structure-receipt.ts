import type { MoveItems, UndoDeleteRequest } from '../platform/workspace';
import type { Command } from './database';
import { canonicalProof, type StructuralIntent } from './structure-intent';

// Local receipts establish exact admission and feed the two indexes. They
// are never replayed on a peer, used as a new command, or exported as notes.
// Keep affected orders and caller identity, with a digest of *both* complete
// structural proofs instead of copying unrelated branches into every receipt.
type CompactStructuralCommand = Omit<Command, 'change'> & {
  change: {
    kind: 'structure-proof';
    digest: string;
    intent:
      | { kind: 'moveItems'; request: Omit<MoveItems, 'proof'> }
      | { kind: 'undoDelete'; request: Omit<UndoDeleteRequest, 'proof'> };
  };
};
// This startup-only receipt invalidates indexes like a manual purge. It
// must never become a replayable user command.
type RetentionReceipt = Omit<Command, 'change'> & {
  change: { kind: 'retention'; removed: string[] };
};
export type RecordedCommand =
  Command | CompactStructuralCommand | RetentionReceipt;

export function executable(command: RecordedCommand): command is Command {
  return (
    command.change.kind !== 'structure-proof' &&
    command.change.kind !== 'retention'
  );
}

export function compactIntent(intent: StructuralIntent) {
  if (intent.kind === 'moveItems') {
    const { proof, ...request } = intent.request;
    if (proof) return { kind: intent.kind, request };
  } else if (intent.kind === 'undoDelete') {
    return { kind: intent.kind, request: { ids: intent.request.ids } };
  }
}

// Run WebCrypto before opening IndexedDB. The actual command still carries
// its proof through validation and application inside the pinned transaction.
// On Retry the caller supplies that proof again, and the receipt comparison
// checks its digest along with the exact original binding and operation.
export async function receiptCommand(
  command: Command,
): Promise<RecordedCommand> {
  const { change, bound } = command;
  if (bound.profile.kind !== 'local' || change.kind !== 'structure')
    return command;
  const intent = change.intent;
  if (intent.kind !== 'moveItems' && intent.kind !== 'undoDelete')
    return command;
  const compact = compactIntent(intent);
  if (!compact || !intent.request.proof) return command;
  const bytes = new TextEncoder().encode(canonicalProof(intent.request.proof));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const digest = Array.from(new Uint8Array(hash), (n) =>
    n.toString(16).padStart(2, '0'),
  ).join('');
  return {
    ...command,
    change: {
      kind: 'structure-proof',
      digest,
      intent: compact,
    },
  };
}
