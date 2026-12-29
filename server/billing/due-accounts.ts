import { isAccountKey, type StrongStore } from './service';

const prefixSize = 32;

interface Cursor {
  prefix: string;
  after?: string;
  pending: boolean;
  lastSweep?: { result: 'pending' | 'complete'; at: number };
}

interface Sweep {
  store: StrongStore;
  list(prefix: string): AsyncIterable<{ key: string }[]>;
  refresh(key: string): Promise<'skipped' | 'unresolved' | 'terminal'>;
  now?: () => number;
}

function nextPrefix(prefix: string) {
  const base = prefix.replace(/f+$/, '');
  if (!base) return null;
  return base.slice(0, -1) + (parseInt(base.slice(-1), 16) + 1).toString(16);
}

// Blobs exposes paged iteration without a portable page token. Split large
// hash prefixes until the accounts in one prefix fit in a bounded batch.
async function batch(job: Sweep, prefix: string) {
  const keys = new Set<string>();
  for await (const rows of job.list('accounts/' + prefix)) {
    for (const row of rows) {
      const key = row.key.slice('accounts/'.length);
      if (
        row.key !== 'accounts/' + key ||
        !key.startsWith(prefix) ||
        !isAccountKey(key)
      )
        continue;
      keys.add(key);
      if (keys.size > prefixSize) return null;
    }
  }
  return [...keys].sort();
}

export async function refreshDueAccounts(
  job: Sweep,
  purpose: 'billing' | 'seats' = 'billing',
) {
  const checkpoint = 'jobs/' + purpose + '-due-accounts-v1';
  const now = job.now ?? Date.now;
  const deadline = now() + 90_000;
  const saved = await job.store.read(checkpoint);
  const cursor: Cursor = saved
    ? { ...(saved.value as Cursor) }
    : { prefix: '', pending: false };
  let result: 'pending' | 'complete' | 'partial' = 'partial';
  let remaining = 128;
  for (let i = 0; i < 64 && remaining > 0 && now() < deadline; i++) {
    const keys = await batch(job, cursor.prefix);
    if (!keys) {
      cursor.prefix += '0';
      continue;
    }
    for (const key of keys) {
      if (cursor.after && key <= cursor.after) continue;
      if (!remaining || now() >= deadline) break;
      try {
        if ((await job.refresh(key)) === 'unresolved') cursor.pending = true;
      } catch {
        // The next sweep retries the account even if another lookup failed.
        cursor.pending = true;
      }
      cursor.after = key;
      remaining--;
    }
    const last = keys.at(-1);
    if (last && (!cursor.after || cursor.after < last)) break;
    const next = nextPrefix(cursor.prefix);
    if (next === null) {
      result = cursor.pending ? 'pending' : 'complete';
      cursor.lastSweep = { result, at: now() };
      cursor.prefix = '';
      cursor.after = undefined;
      cursor.pending = false;
      break;
    }
    cursor.prefix = next;
    cursor.after = undefined;
  }
  const stored = await job.store.write(checkpoint, cursor, saved?.etag ?? null);
  return stored ? result : 'busy';
}
