import type { WorkspaceSnapshot } from '../domain/notes';
import { uuid } from '../domain/validation';
import {
  digest,
  type IntentCommand,
  type PendingIntent,
  type IntentWitness,
} from './intents';

type Metadata = Extract<
  IntentCommand,
  { kind: 'setItemDone' | 'setItemsDone' | 'setItemColor' }
>;

type JournalIdentity = Pick<
  PendingIntent,
  'id' | 'digest' | 'recordedAt' | 'sequence'
>;
interface Attempt {
  id: string;
  library: string;
  fingerprint: string;
  state: 'open' | 'committed' | 'rejected';
  before?: string;
  journal?: JournalIdentity;
}

// A controller can keep one completion and one color Retry alive independently.
// Keep recent identities bounded per kind so any number of color writes cannot
// evict a still-retryable completion, or vice versa. No note content is retained.
export class MetadataAttempts {
  private readonly colors = new Map<string, Attempt>();
  private readonly completions = new Map<string, Attempt>();

  capture(
    id: string,
    library: string,
    fingerprint: string,
    command: Metadata,
  ): Attempt {
    if (!uuid(id)) throw Error('Invalid metadata operation.');
    const key = id.toLowerCase();
    const prior = this.colors.get(key) ?? this.completions.get(key);
    if (prior) {
      // The existing journal fingerprint includes the epoch, ordered targets,
      // operation kind, and exact desired value.
      if (
        prior.id !== id ||
        prior.library !== library ||
        prior.fingerprint !== fingerprint
      )
        throw Error('The captured metadata operation changed.');
      return prior;
    }
    const attempts =
      command.kind === 'setItemColor' ? this.colors : this.completions;
    const attempt: Attempt = { id, library, fingerprint, state: 'open' };
    attempts.set(key, attempt);
    if (attempts.size > 100) attempts.delete(attempts.keys().next().value!);
    return attempt;
  }
}

// Pin the original owned values even if the first preservation transaction
// aborts. A group includes unchanged members, which have no journal delta.
export function readMetadata(snapshot: WorkspaceSnapshot, command: Metadata) {
  if (command.kind === 'setItemColor') {
    const item = snapshot.items.find((item) => item.id === command.id);
    return {
      value: item ? (item.color ?? 'none') : 'missing',
      matches: item?.color === command.color,
    };
  }
  const done = new Map(snapshot.items.map((item) => [item.id, item.done]));
  const ids = command.kind === 'setItemsDone' ? command.ids : [command.id];
  const values = ids.map((id) => done.get(id));
  return {
    value: values.map((v) => (v === undefined ? '?' : v ? '1' : '0')).join(''),
    matches: values.every((value) => value === command.done),
  };
}

// Only this operation's preserved row may supply its timestamp and deltas.
// Hash outside the IndexedDB transaction, then compare the row again inside it.
export async function sameMetadataIntent(
  row: PendingIntent,
  identity: JournalIdentity,
  fingerprint: string,
  epoch: string,
) {
  return (
    row.id === identity.id &&
    row.epoch === epoch &&
    row.fingerprint === fingerprint &&
    row.digest === identity.digest &&
    row.sequence === identity.sequence &&
    row.recordedAt === identity.recordedAt &&
    (await digest({ command: row.command, expected: row.expected })) ===
      identity.digest
  );
}

export function witnessedMetadata(row: PendingIntent, witness?: IntentWitness) {
  return (
    row.localApplied &&
    witness?.id === row.id &&
    witness.epoch === row.epoch &&
    witness.digest === row.digest &&
    witness.recordedAt === row.recordedAt
  );
}
