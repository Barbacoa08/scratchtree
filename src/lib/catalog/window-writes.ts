import type { Draft } from '../domain/notes';
import type { CaptureItem } from '../platform/workspace';
import { canonicalJson } from '../sync/intents';
import { exactKey, type Command, type Receipt } from './database';
import { rebindQueuedCapture } from './queued-capture';
import type { CatalogSession } from './session';
import { executable } from './structure-receipt';

interface Pending {
  command: Command;
  protection?: Promise<void>;
}

// Protection runs outside the controller's serialized write queue. Publish
// the command synchronously so a repeated request shares its exact hold.
export class CaptureReservations {
  private pending = new Map<string, Pending>();
  private saved = new Map<string, string>();
  private preceding: Receipt[] = [];

  constructor(
    private session: CatalogSession,
    private timings: { reserved: number },
  ) {}

  private async reserve({ id, location, markdown, draft }: CaptureItem) {
    // protectCapture can also receive the controller's epoch field.
    const request = structuredClone({ id, location, markdown, draft });
    const key = exactKey(id);
    const prior = this.saved.get(key);
    const held = this.pending.get(key);
    if (!held && !prior) {
      const command = this.session.command({ kind: 'capture', request });
      this.pending.set(key, { command });
    }
    const entry = this.pending.get(key);
    const command = prior
      ? (await this.session.db.receipts.get([this.session.bound.epoch, prior]))
          ?.command
      : entry?.command;
    if (
      !command ||
      !executable(command) ||
      command.change.kind !== 'capture' ||
      canonicalJson(command.change.request) !== canonicalJson(request)
    )
      throw Error('The capture identity was already used by another request.');
    if (entry) {
      entry.protection ??= this.session.reserve(command).then(
        () => {
          this.timings.reserved = performance.now();
        },
        (error) => {
          entry.protection = undefined;
          throw error;
        },
      );
      await entry.protection;
    }
    return command;
  }

  async protect(request: CaptureItem) {
    await this.reserve(request);
  }

  async command(request: CaptureItem) {
    const command = await this.reserve(request);
    const pending = this.pending.get(exactKey(request.id));
    if (!pending || command.bound.revision === this.session.bound.revision)
      return command;
    const earlier = this.preceding.filter(
      (r) => r.sequence > command.bound.sequence,
    );
    return (pending.command = await rebindQueuedCapture(
      this.session,
      command,
      earlier,
    ));
  }

  // A newer draft can checkpoint while the failed head is waiting for Retry.
  // Advance only the exact protected requests still held by this controller.
  async checkpoint(draft: Draft, waiting: readonly CaptureItem[]) {
    const entries: Pending[] = [];
    for (const request of waiting) {
      const entry = this.pending.get(exactKey(request.id));
      if (!entry) continue; // A lost response may already have a receipt.
      await this.command(request);
      entries.push(entry);
    }
    const advanced = await this.session.checkpointAfterCaptures(
      entries.map(({ command }) => command),
      draft,
    );
    for (const [i, command] of advanced.entries()) entries[i].command = command;
  }

  returnToComposer(request: CaptureItem, revision: number) {
    const key = exactKey(request.id);
    const entry = this.pending.get(key);
    if (!entry) throw Error('The failed submission is no longer pending.');
    const { command } = entry;
    if (
      command.change.kind !== 'capture' ||
      canonicalJson(command.change.request) !== canonicalJson(request)
    )
      throw Error('The failed submission changed.');
    // A failed protection write has no durable hold to retire.
    if (entry.protection) this.session.returnToComposer(command, revision);
    this.pending.delete(key);
    if (!this.pending.size) this.preceding = [];
  }

  acknowledge(receipt: Receipt) {
    const { change } = receipt.command;
    if (change.kind !== 'capture') return;
    const key = exactKey(change.request.id);
    this.saved.set(key, receipt.id);
    this.pending.delete(key);
    // Queued proofs require the original session-owned receipt objects. Once
    // drained, keep just receipt IDs for retries, not every submitted source.
    if (this.pending.size) this.preceding.push(receipt);
    else this.preceding = [];
  }
}
