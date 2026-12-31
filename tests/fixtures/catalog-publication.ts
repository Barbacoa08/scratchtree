import {
  openCatalogIdentity,
  type CatalogIdentity,
} from '../../src/lib/catalog/cloud-identity';
import {
  catalogPublicationName,
  isPublicationName,
} from '../../src/lib/catalog/cloud-publication-names';
import { libraryIdForUser } from '../../src/lib/sync/intents';

const account = 'fixture-user';
let identity: CatalogIdentity;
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
