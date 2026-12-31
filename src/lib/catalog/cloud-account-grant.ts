import { libraryIdForUser } from '../sync/intents';
import type { Head } from './cloud-protocol';
import { cloudConfiguration } from '../sync/configuration';
import { liveAccount, liveCheckout, liveEditor } from '../sync/production';
import {
  createStagingAccount,
  type StagingGrant,
} from '../sync/staging-account';
import {
  awaitCatalogSignal,
  catalogToken,
  JSON_TYPE,
  mediaType,
  readCatalogBody,
} from './cloud-http';
import type { CatalogIdentity } from './cloud-identity';

const checkTimeout = 8_000;
const responseLimit = 8_192;

const accessMessages = {
  syncSignIn: 'Your sign-in expired. Sign out and sign in again.',
  syncUnavailable: 'Could not check sync access. Your notes are saved locally.',
  syncDenied: 'Sync is paused. You can keep editing.',
};

class SupersededProof extends Error {}

export class CatalogAccessError extends Error {
  constructor(
    readonly issue: keyof typeof accessMessages,
    message = accessMessages[issue],
  ) {
    super(message);
  }
}

function accountOrigin(value: string) {
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.origin !== value ||
    url.hostname.endsWith('.') ||
    /(^|\.)dexie\.cloud$/.test(url.hostname) ||
    [liveAccount, liveCheckout, liveEditor, cloudConfiguration.accountCheckUrl]
      .map((target) => new URL(target).hostname)
      .includes(url.hostname)
  )
    throw new CatalogAccessError('syncUnavailable');
  return url.origin;
}

function grantDuration(grant: StagingGrant, allowSetup = false) {
  if (grant.state === 'setup') {
    if (
      !allowSetup ||
      !grant.canSync ||
      !grant.setupEndsAt ||
      grant.setupEndsAt !== grant.accessUntil ||
      grant.firstPaymentSyncUntil
    )
      throw new CatalogAccessError(
        'syncDenied',
        'This account still needs sync setup. Your notes are saved locally.',
      );
    return Date.parse(grant.setupEndsAt) - Date.parse(grant.serverTime);
  }
  if (!grant.canSync) throw new CatalogAccessError('syncDenied');
  if (grant.state === 'lifetime' && grant.accessUntil === null) return Infinity;
  if (
    !grant.accessUntil ||
    !(
      grant.state === 'trial' ||
      grant.state === 'paid' ||
      grant.state === 'grace' ||
      (grant.state === 'checking-renewal' &&
        grant.firstPaymentSyncUntil === grant.accessUntil)
    )
  )
    throw new CatalogAccessError('syncDenied');
  return (
    Date.parse(grant.firstPaymentSyncUntil ?? grant.accessUntil) -
    Date.parse(grant.serverTime)
  );
}

export function catalogGrantService(
  origin: string,
  send: typeof fetch = fetch,
  allowSetup = false,
) {
  const endpoint = accountOrigin(origin);
  async function requestGrant(
    identity: Pick<CatalogIdentity, 'token'>,
    account: string,
    caller: AbortSignal,
    check: () => void,
    proof?: {
      libraryId: string;
      epoch: string;
      catalog: { version: 1; library: string; revision: number };
    },
    proofCurrent?: () => boolean,
  ) {
    const budget = AbortSignal.any([caller, AbortSignal.timeout(checkTimeout)]);
    const requested = Date.now();
    const monotonic = performance.now();
    let status: number | undefined;
    const service = createStagingAccount(endpoint, async (target, init) => {
      const signal = AbortSignal.any([budget, init?.signal ?? budget]);
      const response = await awaitCatalogSignal(signal, () => {
        // Each send, including a 401 retry, may follow a delayed token.
        check();
        if (proofCurrent && !proofCurrent()) throw new SupersededProof();
        return send(target, { ...init, signal, referrerPolicy: 'no-referrer' });
      });
      try {
        if (response.redirected || (response.url && response.url !== target))
          throw new CatalogAccessError('syncUnavailable');
        status = response.status;
        if (!response.ok) return response;
        if (status !== 200 || mediaType(response.headers) !== JSON_TYPE)
          throw new CatalogAccessError('syncUnavailable');
        const bytes = await readCatalogBody(response, responseLimit, signal);
        return new Response(bytes, { headers: response.headers });
      } finally {
        if (response.body && !response.bodyUsed)
          void response.body.cancel().catch(() => {});
      }
    });
    async function token(force = false) {
      budget.throwIfAborted();
      check();
      const value = await awaitCatalogSignal(budget, () =>
        identity.token(account, budget, force),
      );
      check();
      if (!catalogToken(value)) throw new CatalogAccessError('syncSignIn');
      return value;
    }
    let grant: StagingGrant;
    try {
      const bearer = await token();
      const scoped = {
        subject: account,
        token: bearer,
        checkBinding: check,
        renew: (signal: AbortSignal) => {
          signal.throwIfAborted();
          status = undefined;
          return token(true);
        },
      };
      grant = await awaitCatalogSignal(budget, () =>
        proof ? service.ready(scoped, proof, budget) : service.status(scoped),
      );
    } catch (error) {
      caller.throwIfAborted();
      check();
      if (
        error instanceof SupersededProof ||
        error instanceof CatalogAccessError
      )
        throw error;
      throw new CatalogAccessError(
        status === 401
          ? 'syncSignIn'
          : status === 403
            ? 'syncDenied'
            : 'syncUnavailable',
      );
    }
    check();
    const duration = grantDuration(grant, allowSetup && !proof);
    return { grant, duration, requested, monotonic };
  }
  return async function authorize(
    identity: Pick<CatalogIdentity, 'token'>,
    account: string,
    caller: AbortSignal,
    check: () => void,
  ) {
    const { grant, duration, requested, monotonic } = await requestGrant(
      identity,
      account,
      caller,
      check,
    );
    const remaining = () =>
      duration -
      Math.max(0, Date.now() - requested, performance.now() - monotonic);
    const expiry = new AbortController();
    const signal = AbortSignal.any([caller, expiry.signal]);
    const expired = () => expiry.abort(new CatalogAccessError('syncDenied'));
    const left = remaining();
    if (left <= 0) expired();
    signal.throwIfAborted();
    // Passes are bounded to five minutes. Avoid overflowing the browser timer.
    const timer = left <= 2_147_483_647 ? setTimeout(expired, left) : undefined;
    function current() {
      if (remaining() <= 0) expired();
      signal.throwIfAborted();
      check();
    }
    return {
      remaining,
      signal,
      current,
      setup: grant.state === 'setup',
      async ready(head: Head, proofCurrent: () => boolean) {
        current();
        if (grant.state !== 'setup' || head.account !== account)
          throw new CatalogAccessError('syncDenied');
        const libraryId = await libraryIdForUser(account);
        current();
        const receipt = await requestGrant(
          identity,
          account,
          signal,
          current,
          {
            libraryId,
            epoch: head.id,
            catalog: {
              version: 1,
              library: head.library,
              revision: head.revision,
            },
          },
          proofCurrent,
        ).catch((error) => {
          if (error instanceof SupersededProof) return null;
          throw error;
        });
        if (!receipt) return false;
        current();
        if (
          receipt.duration <=
          Math.max(
            0,
            Date.now() - receipt.requested,
            performance.now() - receipt.monotonic,
          )
        )
          throw new CatalogAccessError('syncDenied');
        return true;
      },
      dispose: () => clearTimeout(timer),
    };
  };
}
