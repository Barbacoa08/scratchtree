import { randomUUID } from 'node:crypto';
import type { BillingEvent, StrongStore } from './service';

const hour = 3_600_000;
const leaseDuration = 5 * 60_000;
const initialLookback = 48 * hour;
const replayOverlap = 2 * hour;
const providerLag = 60_000;
const checkpoint = 'jobs/billing-event-stream-v1';

interface Window {
  from: number;
  to: number;
  after?: string;
}
interface Cursor {
  lastComplete?: number;
  window?: Window;
  pendingEvents?: BillingEvent[];
  lease?: { owner: string; until: number };
}
interface Reconciliation {
  store: StrongStore;
  listEvents(
    from: number,
    to: number,
    after?: string,
  ): Promise<{ events: BillingEvent[]; after?: string }>;
  process(event: BillingEvent): Promise<void>;
  now?: () => number;
}

/** Replays a bounded, durable window through the same canonical processor as webhooks. */
export async function reconcileBillingEvents(job: Reconciliation) {
  const now = job.now ?? Date.now;
  const initial = await job.store.read(checkpoint);
  let cursor = (initial?.value ?? {}) as Cursor;
  const startedAt = now();
  if (cursor.lease && cursor.lease.until > startedAt) return 'busy';
  const owner = randomUUID();
  const latest = startedAt - providerLag;
  if (
    !cursor.window &&
    !cursor.pendingEvents?.length &&
    cursor.lastComplete !== undefined &&
    cursor.lastComplete >= latest
  )
    return 'complete';
  const window = cursor.window ?? {
    from:
      cursor.lastComplete === undefined
        ? latest - initialLookback
        : cursor.lastComplete - replayOverlap,
    to: latest,
  };
  cursor = {
    ...cursor,
    window,
    lease: { owner, until: startedAt + leaseDuration },
  };
  if (!(await job.store.write(checkpoint, cursor, initial?.etag ?? null)))
    return 'busy';

  async function persist(next: Cursor) {
    const current = await job.store.read(checkpoint);
    if (!current || (current.value as Cursor).lease?.owner !== owner)
      throw Error('The billing worker lease changed.');
    if (!(await job.store.write(checkpoint, next, current.etag)))
      throw Error('The billing worker cursor changed.');
    cursor = next;
  }

  // Commit failed events and the next page in the same conditional write.
  // A crash may replay an idempotent event, but cannot skip its settlement.
  const pending = new Map(
    (cursor.pendingEvents ?? []).map((event) => [event.id, event]),
  );
  const attempted = new Set<string>();
  async function processOnce(event: BillingEvent) {
    if (attempted.has(event.id)) return;
    attempted.add(event.id);
    try {
      await job.process(event);
      pending.delete(event.id);
    } catch {
      if (pending.size >= 2048 && !pending.has(event.id))
        throw Error('Unresolved billing events require operator review.');
      pending.delete(event.id);
      pending.set(event.id, event);
    }
  }

  try {
    for (const held of [...pending.values()].slice(0, 8))
      await processOnce(held);
    if (attempted.size)
      await persist({ ...cursor, pendingEvents: [...pending.values()] });
    for (
      let page = 0;
      page < 8 && now() < startedAt + leaseDuration - 15_000;
      page++
    ) {
      const next = await job.listEvents(window.from, window.to, window.after);
      if (next.after && next.after <= (window.after ?? ''))
        throw Error('Paddle returned a stale reconciliation page.');
      for (const event of next.events) {
        if (now() >= startedAt + leaseDuration - 15_000) return 'partial';
        await processOnce(event);
      }
      if (!next.after) {
        await persist({
          lastComplete: window.to,
          pendingEvents: [...pending.values()],
        });
        return pending.size ? 'pending' : 'complete';
      }
      window.after = next.after;
      await persist({
        ...cursor,
        window,
        pendingEvents: [...pending.values()],
      });
    }
    return 'partial';
  } finally {
    if (cursor.lease?.owner === owner)
      await persist({ ...cursor, lease: undefined });
  }
}
