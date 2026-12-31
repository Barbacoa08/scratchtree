import type { DesktopUpdateAccess } from '../platform/desktop-update-policy';
import { accountView } from '../sync/account-view';
import type { StagingBillingPort } from '../sync/staging-account';
import { ALLOWANCE } from './cloud-protocol';
import type {
  CatalogGrantReceipt,
  catalogGrantService,
} from './cloud-account-grant';
import { awaitCatalogSignal } from './cloud-http';
import type { CatalogIdentity } from './cloud-identity';

type Service = ReturnType<typeof catalogGrantService>['billing'];
type AccountBinding = Parameters<Service['refresh']>[0];
type BillingListener = Parameters<StagingBillingPort['subscribe']>[0];
type UpdateListener = (access: DesktopUpdateAccess) => void;

interface Options {
  service: Service;
  signal: AbortSignal;
  account(): string | null;
  open(signal: AbortSignal): Promise<CatalogIdentity>;
  activeSync(): Promise<unknown> | undefined;
  savedBytes(): number;
  canUpdate(): boolean;
  syncResumed(): void | Promise<void>;
  resumeSetup(): Promise<void>;
}

function serverNow({ grant, monotonic, requested }: CatalogGrantReceipt) {
  return (
    Date.parse(grant.serverTime) +
    Math.max(0, Date.now() - requested, performance.now() - monotonic)
  );
}

export function catalogBilling(options: Options) {
  const { service } = options;
  const listeners = new Set<BillingListener>();
  const updates = new Set<UpdateListener>();
  let receipt: CatalogGrantReceipt | undefined;
  let published: CatalogGrantReceipt | undefined;
  let pending: AbortController | undefined;
  let updateReceipt: CatalogGrantReceipt | undefined;
  let lastEligibility: CatalogGrantReceipt | null | undefined;
  let lastCoverage: boolean | undefined;

  function currentReceipt() {
    if (receipt?.grant.subject === options.account()) return receipt;
  }

  function updateAccess(): DesktopUpdateAccess {
    const current = currentReceipt();
    if (!current || !options.canUpdate()) return null;
    const { grant } = current;
    let paidUntil: number | null = null;
    if (current === updateReceipt && grant.canSync && grant.automaticUpdates) {
      if (grant.state === 'lifetime' && grant.accessUntil === null)
        paidUntil = Infinity;
      else if (grant.state === 'paid' && grant.accessUntil) {
        const remaining = Date.parse(grant.accessUntil) - serverNow(current);
        if (remaining > 0) paidUntil = Date.now() + remaining;
      }
    }
    return { mode: 'billing', account: grant.subject, paidUntil };
  }

  function changed() {
    const current = currentReceipt();
    if (current !== published) {
      published = current;
      for (const listener of listeners)
        listener(current?.grant, current?.monotonic);
    }
    updateEligibility();
  }

  function updateEligibility() {
    const access = updateAccess();
    const eligible = access ? currentReceipt() : null;
    // Repeated workspace changes cannot re-authorize a stale status.
    const covered = access?.paidUntil != null;
    if (eligible === lastEligibility && covered === lastCoverage) return;
    lastEligibility = eligible;
    lastCoverage = covered;
    for (const listener of updates) listener(access);
  }

  function invalidateUpdates() {
    updateReceipt = undefined;
    updateEligibility();
  }

  function accept(next: CatalogGrantReceipt) {
    const previous = receipt?.grant;
    if (
      next.grant.earlyStatus === 'unknown' &&
      next.grant.earlyId &&
      previous?.earlyStatus === 'failed' &&
      previous.earlyId === next.grant.earlyId &&
      previous.subject === next.grant.subject
    ) {
      next = { ...next, grant: { ...next.grant, earlyStatus: 'failed' } };
    }
    receipt = next;
    updateReceipt = next;
    changed();
  }

  async function run<T>(
    request: (binding: AccountBinding) => Promise<T>,
    checkAction = () => {},
  ): Promise<T> {
    const account = options.account();
    if (!account) throw Error('Sign in to manage your account.');
    if (pending) throw Error('Wait for the current account request to finish.');
    const cancel = (pending = new AbortController());
    const signal = AbortSignal.any([options.signal, cancel.signal]);
    function checkScope() {
      signal.throwIfAborted();
      if (options.account() !== account)
        throw Error('The sync account changed.');
    }
    try {
      await awaitCatalogSignal(signal, options.activeSync);
      checkScope();
      const identity = await options.open(signal);
      function check() {
        checkScope();
        if (identity.subject() !== account)
          throw Error('The sync account changed.');
        checkAction();
      }
      check();
      const result = await request([identity, account, signal, check]);
      checkScope();
      if (identity.subject() !== account)
        throw Error('The sync account changed.');
      checkAction();
      return result;
    } finally {
      pending = undefined;
    }
  }

  async function refresh(subscription: boolean) {
    const previouslyAllowed = currentReceipt()?.grant.canSync;
    const account = options.account();
    const next = await run((binding) =>
      service.refresh(binding, subscription),
    ).catch((error) => {
      if (account && options.account() === account) invalidateUpdates();
      throw error;
    });
    if (!previouslyAllowed && next.grant.canSync) await options.syncResumed();
  }

  function requireAction(current: CatalogGrantReceipt | undefined) {
    if (!current || current !== currentReceipt())
      throw Error('Refresh your account status and try again.');
    return accountView(current.grant, serverNow(current));
  }

  const port: StagingBillingPort = {
    environment: service.environment,
    subscribe(listener) {
      listeners.add(listener);
      const current = currentReceipt();
      listener(current?.grant, current?.monotonic);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh: () => refresh(true),
    resumeSetup: options.resumeSetup,
    manage() {
      const current = currentReceipt();
      return run(service.manage, () => {
        if (!requireAction(current).canManage)
          throw Error(
            'Subscription management is unavailable for this account.',
          );
      });
    },
    checkout(quote, stillEligible) {
      const current = currentReceipt();
      return run(
        (binding) => service.checkout(binding, quote),
        () => {
          if (
            !requireAction(current).canCheckout ||
            !stillEligible() ||
            options.savedBytes() > ALLOWANCE
          )
            throw Error(
              'Checkout is unavailable. Refresh your account status and try again.',
            );
        },
      );
    },
    async cancelEarly(id) {
      const current = currentReceipt();
      await run(
        (binding) => service.cancelEarly(binding, id),
        () => {
          if (
            !current ||
            current !== currentReceipt() ||
            current.grant.earlyId !== id
          )
            throw Error('Refresh your account status before trying again.');
        },
      );
      await refresh(true);
    },
  };

  return {
    port,
    accept,
    changed,
    updateEligibility,
    invalidateUpdates,
    get busy() {
      return !!pending;
    },
    cancel() {
      pending?.abort();
    },
    clear() {
      receipt = undefined;
      updateReceipt = undefined;
      changed();
    },
    observeDesktopUpdateAccess(listener: UpdateListener) {
      updates.add(listener);
      listener(updateAccess());
      return () => {
        updates.delete(listener);
      };
    },
    async refreshDesktopUpdateAccess(account: string) {
      if (options.account() === account) await refresh(false);
    },
  };
}
