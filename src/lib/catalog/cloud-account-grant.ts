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

export class CatalogSetupExpired extends CatalogAccessError {
  constructor(readonly canRestart: boolean) {
    super(
      'syncDenied',
      canRestart
        ? 'Sync setup expired. Your notes are saved locally.'
        : 'Sync setup expired. Contact Scratchtree support to continue.',
    );
  }
}

type AccountRequest =
  | { action: 'status' }
  | { action: 'setup'; canRestart: () => boolean }
  | {
      action: 'ready';
      proof: {
        libraryId: string;
        epoch: string;
        catalog: { version: 1; library: string; revision: number };
      };
      current: () => boolean;
    };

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

function expiredSetup(grant: StagingGrant) {
  return (
    grant.state === 'expired' &&
    !grant.canSync &&
    !grant.trialEndsAt &&
    !grant.firstPaymentSyncUntil &&
    !!grant.setupEndsAt &&
    grant.setupEndsAt === grant.accessUntil &&
    Date.parse(grant.setupEndsAt) <= Date.parse(grant.serverTime)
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
    request: AccountRequest,
    budget = AbortSignal.any([caller, AbortSignal.timeout(checkTimeout)]),
  ) {
    const requested = Date.now();
    const monotonic = performance.now();
    let status: number | undefined;
    const service = createStagingAccount(endpoint, async (target, init) => {
      const signal = AbortSignal.any([budget, init?.signal ?? budget]);
      const response = await awaitCatalogSignal(signal, () => {
        // Each send, including a 401 retry, may follow a delayed token.
        check();
        if (request.action === 'ready' && !request.current())
          throw new SupersededProof();
        if (request.action === 'setup' && !request.canRestart())
          throw new CatalogSetupExpired(true);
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
        // A setup POST belongs to one explicit click. Recheck status after
        // any failure instead of resending the action.
        ...(request.action !== 'setup' && {
          renew: (signal: AbortSignal) => {
            signal.throwIfAborted();
            status = undefined;
            return token(true);
          },
        }),
      };
      grant = await awaitCatalogSignal(budget, () => {
        if (request.action === 'ready')
          return service.ready(scoped, request.proof, budget);
        if (request.action === 'setup') return service.resumeSetup(scoped);
        return service.status(scoped);
      });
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
    if (request.action === 'setup' && grant.state !== 'setup')
      throw new CatalogAccessError('syncUnavailable');
    return { grant, requested, monotonic };
  }
  return async function authorize(
    identity: Pick<CatalogIdentity, 'token'>,
    account: string,
    caller: AbortSignal,
    check: () => void,
    restartSetup?: () => boolean,
  ) {
    const budget = AbortSignal.any([caller, AbortSignal.timeout(checkTimeout)]);
    let receipt = await requestGrant(
      identity,
      account,
      caller,
      check,
      { action: 'status' },
      budget,
    );
    if (allowSetup && expiredSetup(receipt.grant)) {
      const eligible = receipt.grant.canResumeSetup === true;
      if (!eligible || !restartSetup?.())
        throw new CatalogSetupExpired(eligible);
      receipt = await requestGrant(
        identity,
        account,
        caller,
        check,
        { action: 'setup', canRestart: restartSetup },
        budget,
      );
    }
    const { grant, requested, monotonic } = receipt;
    const duration = grantDuration(grant, allowSetup);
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
      matches: (client: Pick<CatalogIdentity, 'token'>, subject: string) =>
        client === identity && subject === account,
      remaining,
      signal,
      current,
      setup: grant.state === 'setup',
      serverTime: Date.parse(grant.serverTime),
      async ready(head: Head, proofCurrent: () => boolean) {
        current();
        if (grant.state !== 'setup' || head.account !== account)
          throw new CatalogAccessError('syncDenied');
        const libraryId = await libraryIdForUser(account);
        current();
        const receipt = await requestGrant(identity, account, signal, current, {
          action: 'ready',
          proof: {
            libraryId,
            epoch: head.id,
            catalog: {
              version: 1,
              library: head.library,
              revision: head.revision,
            },
          },
          current: proofCurrent,
        }).catch((error) => {
          if (error instanceof SupersededProof) return null;
          throw error;
        });
        if (!receipt) return false;
        current();
        if (
          grantDuration(receipt.grant) <=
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
