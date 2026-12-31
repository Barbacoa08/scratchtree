import {
  openCatalogIdentity,
  type TransferIdentity,
} from '../../src/lib/catalog/cloud-identity';
import {
  catalogPublicationName,
  isPublicationName,
} from '../../src/lib/catalog/cloud-publication-names';
import { libraryIdForUser } from '../../src/lib/sync/intents';

const account = 'fixture-user';
let identity: TransferIdentity;
let issuer: URL;
let attempt: AbortController;

export async function open(url: string) {
  issuer = new URL(url);
  identity = await openCatalogIdentity(url, new AbortController().signal);
}
export function subject() {
  return identity.subject();
}
export async function login() {
  const prompts = identity.login.userInteraction.subscribe((prompt) => {
    if (prompt?.type === 'otp') prompt.onSubmit({ otp: '000000' });
  });
  try {
    await identity.login.login({
      email: 'fixture@example.test',
      grant_type: 'otp',
      intent: 'login',
    });
  } finally {
    prompts.unsubscribe();
  }
}
export async function databases() {
  return (await indexedDB.databases())
    .map(({ name }) => name ?? '')
    .filter((name) => isPublicationName(name, issuer.hostname));
}
export function cancel() {
  attempt.abort();
}
export async function publish(revision: number) {
  const id = crypto.randomUUID();
  attempt = new AbortController();
  try {
    await identity.addSlot(
      account,
      {
        id: 's1-' + (await libraryIdForUser(account)) + '-' + revision,
        head: {
          account,
          library: '11111111-1111-4111-8111-111111111111',
          id,
          base: revision - 1,
          revision,
          chunks: ['a'.repeat(64)],
          size: 1,
          bytes: 1,
        },
        sources: [id],
      },
      attempt.signal,
    );
    return 'published';
  } catch {
    return 'failed';
  }
}

export function orphan() {
  return new Promise<void>((resolve, reject) => {
    const open = indexedDB.open(catalogPublicationName(issuer.hostname));
    open.onsuccess = () => {
      open.result.close();
      resolve();
    };
    open.onerror = () => reject(open.error);
  });
}
export function logout() {
  return identity.logout();
}

export async function prepareStation() {
  const id = 'b1-' + (await libraryIdForUser(account));
  const row = {
    id,
    issuer: issuer.origin,
    shared: '1'.repeat(64),
    epoch: crypto.randomUUID(),
    lead: crypto.randomUUID(),
    peer: crypto.randomUUID(),
  };
  const signal = new AbortController().signal;
  const refuse = async () => {
    throw Error('Not reviewed');
  };
  const allowed = async () => {};
  for (const [change, guard] of [
    [{ issuer: 'https://other.dexie.cloud' }, allowed],
    [{ id: 'b1-' + '0'.repeat(64) }, allowed],
    [{ lead: row.peer }, allowed],
    [{}, refuse],
  ] as const) {
    let failed = false;
    try {
      await identity.addControl(account, { ...row, ...change }, signal, guard);
    } catch {
      failed = true;
    }
    if (!failed) throw Error('Invalid preparation accepted.');
  }
  // A peer that disappears inside an SDK guard must release the lock
  // without sending the queued control or blocking the next attempt.
  const interrupted = new AbortController();
  let entered = false;
  await identity
    .addControl(account, row, interrupted.signal, async (signal) => {
      entered = true;
      interrupted.abort();
      if (!signal.aborted) throw Error('Guard kept the wrong signal.');
      return new Promise<void>(() => {});
    })
    .then(
      () => {
        throw Error('Interrupted control accepted');
      },
      (e) => {
        if (!entered || e?.name !== 'AbortError') throw e;
      },
    );
  await identity.addControl(account, row, signal, allowed);
  return id;
}
