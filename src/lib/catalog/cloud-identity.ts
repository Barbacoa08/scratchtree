import Dexie from 'dexie';
import dexieCloud from 'dexie-cloud-addon';
import { renewAccountTokenWithExpiry } from '../sync/account-token';
import type { CloudLogin } from '../sync/auth';
import { permittedIssuer } from './build-policy';
import { awaitCatalogSignal, catalogToken } from './cloud-http';
import { catalogIdentityName } from './cloud-publication-names';
import {
  type Attempt,
  SnapshotCursor,
  publishCatalogSlot,
  removePublicationCaches,
  sdkRefreshWindow,
} from './cloud-publication';
import { validCatalogAccount } from './cloud-protocol';

import {
  type UpgradeControl,
  validateUpgradeControl,
} from './cloud-activation';
import type { Slot } from './cloud-dexie';
import { validateHead } from './cloud-protocol';
import { libraryIdForUser } from '../sync/intents';

const requestDeadline = 30_000;
// Only the operator checks both frozen profiles and their full V8 copies
// during the SDK insert. Keep routine publication on its shorter deadline.
const transferDeadline = 180_000;
const loginDeadline = 5 * 60_000;

export interface CatalogIdentity {
  withAttempt?<T>(
    account: string,
    caller: AbortSignal,
    run: (attempt: Attempt) => Promise<T>,
  ): Promise<T>;
  addSlot(
    account: string,
    slot: Slot,
    signal: AbortSignal,
    beforeInsert?: (signal: AbortSignal) => Promise<void>,
  ): Promise<void>;
  login: CloudLogin;
  subject(): string | null;
  token(account: string, signal: AbortSignal, force?: boolean): Promise<string>;
  logout(): Promise<void>;
  close(): void;
}

export interface TransferIdentity extends CatalogIdentity {
  readonly issuer: string;
  addSeed(
    account: string,
    slot: Slot,
    caller: AbortSignal,
    beforeInsert: (signal: AbortSignal) => Promise<void>,
  ): Promise<void>;
  addControl(
    account: string,
    control: UpgradeControl,
    caller: AbortSignal,
    beforeInsert: (signal: AbortSignal) => Promise<void>,
  ): Promise<void>;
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
    !permittedIssuer(url.origin)
  )
    throw Error('Use a dedicated Dexie database for Catalog sign-in.');
  return url;
}

const inactive = () => Error('The Catalog sign-in is no longer active.');

/** The caller opens this cache only for a saved session or explicit sign-in. */
export async function openCatalogIdentity(
  databaseUrl: string,
  signal: AbortSignal,
  register = false,
  openingMode: 'standard' | 'mac-resume' = 'standard',
): Promise<TransferIdentity> {
  signal.throwIfAborted();
  const issuer = issuerOrigin(databaseUrl);
  if (
    typeof location !== 'undefined' &&
    new URLSearchParams(location.search).has('dxc-auth')
  )
    throw Error('Open Catalog without an authentication callback.');

  const db = new Dexie(catalogIdentityName(issuer.hostname), {
    addons: [dexieCloud],
    autoOpen: false,
  });
  const cloud = db.cloud;
  const lifetime = new AbortController();
  let loggingIn = false;
  let signingOut: Promise<void> | undefined;
  let bearer: CachedBearer | undefined;
  const metadata = new SnapshotCursor();
  // Reuse a read-only proof for a burst of edits. Keep the short-lived
  // content copy separate from metadata used for periodic checks.
  const proof = new SnapshotCursor(60_000);
  const publications = new Set<AbortController>();

  function stop(reason: unknown) {
    if (lifetime.signal.aborted) return;
    bearer = undefined;
    lifetime.abort(reason);
    metadata.clear();
    proof.clear();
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
    // A cold login may sync before account access has been checked. This
    // namespace has never contained a shared table or a queued publication.
    db.version(1).stores({});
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
    await awaitCatalogSignal(opening, () =>
      removePublicationCaches(issuer, opening),
    );
    // The macOS key prompt is user-paced. The SDK can also perform an
    // initial identity pull during open. Keep cancellation active throughout.
    const sdkOpen = openingMode === 'mac-resume' ? lifetime.signal : opening;
    await awaitCatalogSignal(sdkOpen, () => db.open());
    sdkOpen.throwIfAborted();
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
    metadata.clear();
    proof.clear();
    bearer = undefined;
    for (const publication of publications) publication.abort(inactive());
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
      await awaitCatalogSignal(logoutSignal, () =>
        removePublicationCaches(issuer, logoutSignal),
      );
    } catch (error) {
      if (logoutSignal.aborted) stop(error);
      throw error;
    } finally {
      unsubscribe?.();
      signingOut = undefined;
    }
  }

  async function getCredential(
    account: string,
    caller: AbortSignal,
    force: boolean,
    extraLifetime = 0,
  ) {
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
    const freshAfter = Date.now() + requestDeadline + extraLifetime;
    if (
      !force &&
      bearer &&
      sameLogin(bearer, binding) &&
      bearer.expiresAt > freshAfter
    )
      return { token: bearer.token, expiresAt: bearer.expiresAt };
    bearer = undefined;
    if (
      !force &&
      catalogToken(user.accessToken) &&
      user.accessTokenExpiration &&
      +user.accessTokenExpiration > freshAfter
    )
      return {
        token: user.accessToken,
        expiresAt: +user.accessTokenExpiration,
      };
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
    if (
      !catalogToken(renewed.token) ||
      !(renewed.expiresAt > Date.now() + extraLifetime)
    )
      throw inactive();
    bearer = { ...binding, ...renewed };
    return renewed;
  }

  async function withAttempt<T>(
    account: string,
    caller: AbortSignal,
    run: (attempt: Attempt) => Promise<T>,
    deadline = requestDeadline,
  ) {
    const ownership = new AbortController();
    const request = budget(
      deadline,
      AbortSignal.any([caller, ownership.signal]),
    );
    const lastLogin = +cloud.currentUser.getValue().lastLogin;
    const ownsPublication = () =>
      subject() === account &&
      +cloud.currentUser.getValue().lastLogin === lastLogin;
    const current = () => {
      request.throwIfAborted();
      if (!ownsPublication()) throw inactive();
    };
    current();
    publications.add(ownership);
    const user = cloud.currentUser.subscribe(() => {
      if (!ownsPublication()) ownership.abort(inactive());
    });
    try {
      const credential = await getCredential(
        account,
        request,
        false,
        sdkRefreshWindow + deadline,
      );
      current();
      const result = await run({
        issuer,
        account,
        credential,
        signal: request,
        check: current,
        snapshots: { metadata, proof, login: lastLogin },
      });
      current();
      return result;
    } finally {
      user.unsubscribe();
      publications.delete(ownership);
    }
  }

  async function publish(
    account: string,
    slot: Slot | UpgradeControl,
    caller: AbortSignal,
    beforeInsert?: (signal: AbortSignal) => Promise<void>,
    deadline = requestDeadline,
  ) {
    const captured = structuredClone(slot);
    return withAttempt(
      account,
      caller,
      async (attempt) => {
        const namespace = await libraryIdForUser(account);
        if ('head' in captured) {
          if (captured.id !== 's1-' + namespace + '-' + captured.head.revision)
            throw inactive();
        } else validateUpgradeControl(captured, issuer.origin, namespace);
        attempt.check();
        await publishCatalogSlot({ ...attempt, slot: captured, beforeInsert });
      },
      deadline,
    );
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
          hint.intent !== (register ? 'register' : 'login') ||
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
                intent: register ? 'register' : 'login',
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
    withAttempt,
    issuer: issuer.origin,
    addSlot(account, slot, caller, beforeInsert) {
      validateHead(slot.head, account);
      return publish(account, slot, caller, beforeInsert);
    },
    addSeed(account, slot, caller, beforeInsert) {
      validateHead(slot.head, account);
      if (slot.head.revision !== 1 || !beforeInsert) throw inactive();
      return publish(account, slot, caller, beforeInsert, transferDeadline);
    },
    addControl(account, control, caller, beforeInsert) {
      if ('head' in control || !beforeInsert) throw inactive();
      return publish(account, control, caller, beforeInsert, transferDeadline);
    },
    async token(account, caller, force = false) {
      return (await getCredential(account, caller, force)).token;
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
