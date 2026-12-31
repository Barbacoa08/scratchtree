import Dexie from 'dexie';
import dexieCloud from 'dexie-cloud-addon';
import { renewAccountTokenWithExpiry } from '../sync/account-token';
import type { CloudLogin } from '../sync/auth';
import { cloudConfiguration } from '../sync/configuration';
import { awaitCatalogSignal, catalogToken } from './cloud-http';
import { validCatalogAccount } from './cloud-protocol';

import type { Slot } from './cloud-dexie';
import { validateHead } from './cloud-protocol';
import { libraryIdForUser } from '../sync/intents';

const requestDeadline = 30_000;
const loginDeadline = 5 * 60_000;

export interface CatalogIdentity {
  addSlot(account: string, slot: Slot, signal: AbortSignal): Promise<void>;
  login: CloudLogin;
  subject(): string | null;
  token(account: string, signal: AbortSignal, force?: boolean): Promise<string>;
  logout(): Promise<void>;
  close(): void;
}

interface LoginBinding {
  account: string;
  refreshToken?: string;
  key?: CryptoKey;
  lastLogin: number;
}

type CachedBearer = LoginBinding & { token: string; expiresAt: number };

function sameLogin(first: LoginBinding, second: LoginBinding) {
  return (
    first.account === second.account &&
    first.refreshToken === second.refreshToken &&
    first.key === second.key &&
    first.lastLogin === second.lastLogin
  );
}

function issuerOrigin(databaseUrl: string) {
  const url = URL.parse(databaseUrl);
  if (
    !url ||
    !/^https:\/\/[a-z0-9-]+\.dexie\.cloud$/.test(url.origin) ||
    (databaseUrl !== url.origin && databaseUrl !== `${url.origin}/`) ||
    url.origin === cloudConfiguration.databaseUrl
  )
    throw Error('Use a dedicated Dexie database for Catalog sign-in.');
  return url;
}

const inactive = () => Error('The Catalog sign-in is no longer active.');

/** The caller opens this cache only for a saved session or explicit sign-in. */
export async function openCatalogIdentity(
  databaseUrl: string,
  signal: AbortSignal,
): Promise<CatalogIdentity> {
  signal.throwIfAborted();
  const issuer = issuerOrigin(databaseUrl);
  if (
    typeof location !== 'undefined' &&
    new URLSearchParams(location.search).has('dxc-auth')
  )
    throw Error('Open Catalog without an authentication callback.');

  const db = new Dexie(`scratchtree-catalog-identity-v1-${issuer.hostname}`, {
    addons: [dexieCloud],
    autoOpen: false,
  });
  const cloud = db.cloud;
  const lifetime = new AbortController();
  let loggingIn = false;
  let signingOut: Promise<void> | undefined;
  let bearer: CachedBearer | undefined;

  function stop(reason: unknown) {
    if (lifetime.signal.aborted) return;
    bearer = undefined;
    lifetime.abort(reason);
    signal.removeEventListener('abort', abort);
    db.close();
  }
  const abort = () => stop(signal.reason);
  const budget = (ms: number, caller?: AbortSignal) =>
    AbortSignal.any([
      lifetime.signal,
      ...(caller ? [caller] : []),
      AbortSignal.timeout(ms),
    ]);

  signal.addEventListener('abort', abort, { once: true });
  try {
    // Only publication metadata shares the SDK login. Staged note data
    // is accessed independently through account-scoped object requests.
    db.version(1).stores({ catalogSlots: 'id' });
    cloud.configure({
      databaseUrl: issuer.origin,
      nameSuffix: false,
      requireAuth: false,
      customLoginGui: true,
      socialAuth: false,
      tryUseServiceWorker: false,
      disableWebSocket: true,
      disableEagerSync: true,
      unsyncedTables: ['members', 'roles', 'realms'],
      blobMode: 'lazy',
    });
    const opening = budget(requestDeadline);
    await awaitCatalogSignal(opening, () => db.open());
    opening.throwIfAborted();
  } catch (error) {
    stop(error);
    throw error;
  }

  const subject = () => {
    const user = cloud.currentUser.getValue();
    return !lifetime.signal.aborted &&
      !signingOut &&
      user.isLoggedIn &&
      validCatalogAccount(user.userId)
      ? user.userId
      : null;
  };

  async function clearSignIn() {
    bearer = undefined;
    const logoutSignal = budget(requestDeadline);
    let unsubscribe: (() => void) | undefined;
    const anonymous = () => {
      const user = cloud.currentUser.getValue();
      return db.isOpen() && !user.isLoading && !user.isLoggedIn;
    };
    try {
      await awaitCatalogSignal(logoutSignal, () => {
        if (anonymous()) return;
        // This observer reads the committed SDK login. Its force-logout
        // promise also waits for an anonymous network pull after the clear.
        const committed = new Promise<void>((resolve) => {
          const observer = cloud.currentUser.subscribe(() => {
            if (anonymous()) resolve();
          });
          unsubscribe = () => observer.unsubscribe();
        });
        return Promise.race([committed, cloud.logout({ force: true })]);
      });
      logoutSignal.throwIfAborted();
      if (!anonymous()) throw Error('Catalog sign-out has not finished.');
    } catch (error) {
      if (logoutSignal.aborted) stop(error);
      throw error;
    } finally {
      unsubscribe?.();
      signingOut = undefined;
    }
  }

  return {
    login: {
      currentUser: {
        getValue() {
          const userId = subject() ?? undefined;
          const { lastLogin } = cloud.currentUser.getValue();
          return {
            userId,
            isLoggedIn: !!userId,
            claims: {},
            lastLogin: new Date(lastLogin),
          };
        },
      },
      userInteraction: {
        subscribe: (listener) => cloud.userInteraction.subscribe(listener),
      },
      async login(hint) {
        lifetime.signal.throwIfAborted();
        const email = hint?.email?.trim();
        if (
          !email ||
          /@demo\.local$/i.test(email) ||
          !hint ||
          hint.grant_type !== 'otp' ||
          hint.intent !== 'login' ||
          hint.userId ||
          hint.otp ||
          hint.otpId ||
          hint.provider ||
          hint.oauthCode ||
          hint.redirectPath
        )
          throw Error('Catalog uses email and a sign-in code.');
        if (loggingIn || signingOut || cloud.currentUser.getValue().isLoggedIn)
          throw Error('Finish the current Catalog sign-in first.');
        loggingIn = true;
        const loginSignal = budget(loginDeadline);
        try {
          await awaitCatalogSignal(loginSignal, async () => {
            const prompts = cloud.userInteraction.subscribe((prompt) => {
              if (loginSignal.aborted) prompt?.onCancel();
            });
            const cancelPrompt = () =>
              cloud.userInteraction.getValue()?.onCancel();
            loginSignal.addEventListener('abort', cancelPrompt, { once: true });
            try {
              await cloud.login({
                email,
                grant_type: 'otp',
                intent: 'login',
              });
            } finally {
              loginSignal.removeEventListener('abort', cancelPrompt);
              prompts.unsubscribe();
            }
          });
          loginSignal.throwIfAborted();
        } catch (error) {
          // Public login cannot accept a signal. Close this connection to
          // prevent a late provider response writing through it after timeout.
          if (loginSignal.aborted) stop(error);
          throw error;
        } finally {
          loggingIn = false;
        }
      },
    },
    subject,
    async addSlot(account, slot, caller) {
      const request = budget(requestDeadline, caller);
      const current = () => {
        request.throwIfAborted();
        if (subject() !== account) throw inactive();
      };
      current();
      validateHead(slot.head, account);
      if (
        slot.id !==
        's1-' + (await libraryIdForUser(account)) + '-' + slot.head.revision
      )
        throw inactive();
      const table = db.table<Slot, string>('catalogSlots');
      await awaitCatalogSignal(request, async () => {
        current();
        await db.transaction('rw', table, async () => {
          current();
          const prior = await table.get(slot.id);
          current();
          if (!prior) await table.add(slot);
          current();
        });
        current();
        // Never treat this push as proof. The user-scoped slot read resolves
        // a competing insert, or a retry after a lost reply.
        await cloud.sync({ purpose: 'push', wait: true });
        current();
      });
    },
    async token(account, caller, force = false) {
      const request = budget(requestDeadline, caller);
      request.throwIfAborted();
      const user = cloud.currentUser.getValue();
      const binding: LoginBinding = {
        account,
        refreshToken: user.refreshToken,
        key: user.nonExportablePrivateKey,
        lastLogin: +user.lastLogin,
      };
      const checkBinding = () => {
        request.throwIfAborted();
        const current = cloud.currentUser.getValue();
        if (
          subject() !== account ||
          current.refreshToken !== binding.refreshToken ||
          current.nonExportablePrivateKey !== binding.key ||
          +current.lastLogin !== binding.lastLogin
        )
          throw inactive();
      };
      checkBinding();
      const freshAfter = Date.now() + requestDeadline;
      if (
        !force &&
        bearer &&
        sameLogin(bearer, binding) &&
        bearer.expiresAt > freshAfter
      )
        return bearer.token;
      bearer = undefined;
      const cachedToken = user.accessToken;
      if (
        !force &&
        catalogToken(cachedToken) &&
        user.accessTokenExpiration &&
        +user.accessTokenExpiration > freshAfter
      )
        return cachedToken;
      const renewed = await awaitCatalogSignal(request, () =>
        renewAccountTokenWithExpiry(
          issuer.origin,
          user,
          checkBinding,
          request,
          fetch,
        ),
      );
      checkBinding();
      if (!catalogToken(renewed.token) || !(renewed.expiresAt > Date.now()))
        throw inactive();
      bearer = { ...binding, ...renewed };
      return renewed.token;
    },
    async logout() {
      lifetime.signal.throwIfAborted();
      if (loggingIn) throw Error('Finish the current Catalog sign-in first.');
      signingOut ??= clearSignIn();
      return signingOut;
    },
    close: () => stop(inactive()),
  };
}
