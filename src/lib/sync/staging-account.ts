import {
  cancellationLead,
  firstPaymentAllowance,
  type TrialTerm,
} from './checkout-policy';
import { liveAccount, liveCheckout } from './production';
const states = [
  'setup',
  'trial',
  'paid',
  'grace',
  'lifetime',
  'checking-renewal',
  'expired',
] as const;

export const stagingOffers = [
  {
    id: 'standard-monthly',
    name: 'Standard',
    price: 'US$2',
    cents: 200,
    cadence: 'monthly',
  },
  {
    id: 'standard-annual',
    name: 'Standard',
    price: 'US$18',
    cents: 1800,
    cadence: 'annually',
  },
  {
    id: 'generous-monthly',
    name: 'Generous',
    price: 'US$3',
    cents: 300,
    cadence: 'monthly',
  },
  {
    id: 'generous-annual',
    name: 'Generous',
    price: 'US$20',
    cents: 2000,
    cadence: 'annually',
  },
] as const;

export type StagingOffer = (typeof stagingOffers)[number]['id'];

export type CheckoutQuote = { offer: StagingOffer } & (
  | {
      mode: 'deferred';
      dueTodayCents: 0;
      firstChargeAt: string;
      cancelBefore: string;
    }
  | { mode: 'immediate'; dueTodayCents: number; firstChargeAt: null }
);
export interface StagingBillingPort {
  readonly environment: 'live' | 'sandbox';
  subscribe(
    listener: (
      grant: StagingGrant | undefined,
      requestedAtMonotonic?: number,
    ) => void,
  ): () => void;
  refresh(): Promise<void>;
  resumeSetup(): Promise<void>;
  cancelEarly(id: string): Promise<void>;
  checkout(quote: CheckoutQuote, stillEligible: () => boolean): Promise<string>;
  manage(): Promise<string>;
}

export interface StagingGrant {
  subject: string;
  email: string;
  state: (typeof states)[number];
  canSync: boolean;
  accessUntil: string | null;
  retainUntil: string | null;
  automaticUpdates: boolean;
  version: number;
  serverTime: string;
  trialEndsAt?: string | null;
  firstChargeAt?: string | null;
  firstPaymentSyncUntil?: string;
  renewalStatus?: 'renewing' | 'ending' | 'unknown';
  cloudCopy?: 'unavailable' | 'unknown';
  trialTerm?: TrialTerm;
  renewsAt?: string | null;
  paymentFailedAt?: string | null;
  offer?: StagingOffer | null;
  canManage?: boolean;
  canCheckout?: boolean;
  canSubscribeEarly?: boolean;
  earlyId?: string;
  earlyStatus?:
    'pending' | 'scheduled' | 'collecting' | 'failed' | 'unknown' | 'canceling';
  canResumeSetup?: boolean;
  setupEndsAt?: string | null;
}

export function checkingFirstPayment(grant: StagingGrant) {
  return (
    grant.state === 'checking-renewal' &&
    !!grant.earlyId &&
    grant.earlyStatus !== 'failed'
  );
}

type Identity = {
  subject: string;
  token: string;
  expiresAt?: number;
  checkBinding?: () => void;
  renew?: (signal: AbortSignal) => Promise<string>;
};
type Library = { libraryId: string; epoch: string };

function instant(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function validPaymentWindow(grant: Partial<StagingGrant>) {
  if (grant.firstPaymentSyncUntil === undefined)
    return !(grant.state === 'checking-renewal' && grant.canSync);
  if (
    !grant.earlyId ||
    !grant.offer ||
    !grant.canSync ||
    grant.automaticUpdates ||
    grant.canCheckout ||
    grant.canSubscribeEarly ||
    (grant.firstChargeAt != null &&
      grant.firstChargeAt !== grant.trialEndsAt) ||
    !instant(grant.trialEndsAt) ||
    !instant(grant.serverTime) ||
    !instant(grant.firstPaymentSyncUntil) ||
    !['scheduled', 'collecting', 'unknown'].includes(grant.earlyStatus ?? '')
  )
    return false;
  const end = Date.parse(grant.trialEndsAt);
  const now = Date.parse(grant.serverTime);
  const limit = Date.parse(grant.firstPaymentSyncUntil);
  return (
    limit === end + firstPaymentAllowance(grant.trialTerm) &&
    now >= end - cancellationLead &&
    now < limit &&
    (now < end
      ? grant.state === 'trial' && grant.accessUntil === grant.trialEndsAt
      : grant.state === 'checking-renewal' &&
        grant.accessUntil === grant.firstPaymentSyncUntil)
  );
}

function validGrant(value: unknown, subject: string): value is StagingGrant {
  if (!value || typeof value !== 'object') return false;
  const grant = value as Partial<StagingGrant>;
  return (
    grant.subject === subject &&
    typeof grant.email === 'string' &&
    !!grant.email &&
    grant.state !== undefined &&
    states.includes(grant.state) &&
    typeof grant.canSync === 'boolean' &&
    typeof grant.automaticUpdates === 'boolean' &&
    typeof grant.version === 'number' &&
    Number.isSafeInteger(grant.version) &&
    grant.version >= 1 &&
    instant(grant.serverTime) &&
    validPaymentWindow(grant) &&
    [
      grant.trialEndsAt,
      grant.firstChargeAt,
      grant.renewsAt,
      grant.paymentFailedAt,
      grant.setupEndsAt,
    ].every((date) => date === undefined || date === null || instant(date)) &&
    (grant.renewalStatus === undefined ||
      ['renewing', 'ending', 'unknown'].includes(grant.renewalStatus)) &&
    (grant.cloudCopy === undefined ||
      ['unavailable', 'unknown'].includes(grant.cloudCopy)) &&
    (grant.trialTerm === undefined ||
      ['14-days', 'month', '30-days'].includes(grant.trialTerm)) &&
    (grant.offer == null ||
      stagingOffers.some(({ id }) => id === grant.offer)) &&
    (grant.earlyId === undefined ||
      (typeof grant.earlyId === 'string' &&
        /^[a-f0-9-]{36}$/.test(grant.earlyId))) &&
    (grant.earlyStatus === undefined ||
      [
        'pending',
        'scheduled',
        'collecting',
        'failed',
        'unknown',
        'canceling',
      ].includes(grant.earlyStatus)) &&
    [
      grant.canSubscribeEarly,
      grant.canManage,
      grant.canCheckout,
      grant.canResumeSetup,
    ].every((value) => value === undefined || typeof value === 'boolean') &&
    (grant.accessUntil === null || instant(grant.accessUntil)) &&
    (grant.retainUntil === null || instant(grant.retainUntil)) &&
    (!grant.canSync ||
      (grant.state === 'lifetime' && grant.accessUntil === null) ||
      (grant.accessUntil !== null &&
        Date.parse(grant.accessUntil) > Date.parse(grant.serverTime)))
  );
}

export function createStagingAccount(
  endpoint: string,
  request = fetch,
  catalog: boolean | 'catalog-v2' = false,
) {
  const live = endpoint === liveAccount;
  async function post(
    action:
      'status' | 'ready' | 'setup' | 'checkout' | 'manage' | 'cancel-early',
    identity: Identity,
    body: object,
    pending?: AbortSignal,
  ): Promise<unknown> {
    const budget = AbortSignal.timeout(action === 'checkout' ? 20000 : 8000);
    const signal = pending ? AbortSignal.any([pending, budget]) : budget;
    const send = (token: string) => {
      signal.throwIfAborted();
      identity.checkBinding?.();
      return request(endpoint + '/api/account/' + action, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify(body),
        signal,
      });
    };
    const needsRenewal =
      !!identity.renew &&
      identity.expiresAt !== undefined &&
      !(identity.expiresAt > Date.now());
    let response = await send(
      needsRenewal ? await identity.renew!(signal) : identity.token,
    );
    // Authentication precedes every account action on the server. Retry only
    // its explicit rejection, never an uncertain checkout or network failure.
    if (response.status === 401 && !needsRenewal && identity.renew)
      response = await send(await identity.renew(signal));
    if (!response.ok)
      throw new Error(
        response.status === 401
          ? 'Your sign-in expired. Sign out and sign in again.'
          : action === 'cancel-early'
            ? 'Cancellation is unconfirmed. Refresh your account before trying again.'
            : action === 'checkout' && response.status === 409
              ? 'Checkout is unavailable for this account right now. Refresh your account status.'
              : action === 'status' || action === 'ready'
                ? 'Could not check sync access. Try again when connected.'
                : action === 'setup'
                  ? 'Could not restart sync setup. Refresh your account status.'
                  : 'Could not open payments. Try again when connected.',
      );
    return response.json();
  }
  async function grant(
    action: 'status' | 'ready' | 'setup',
    identity: Identity,
    body?: Library | { refreshSubscription: true },
    signal?: AbortSignal,
  ) {
    // A pre-cutover account service may ignore a new request field. Require
    // a positive response too before allowing this editor to start syncing.
    const records = catalog === 'catalog-v2';
    const format = records ? 'catalog-v2' : 'catalog-v1';
    const tagRequest =
      (records || (live && catalog)) &&
      (action === 'status' || action === 'setup');
    const value = await post(
      action,
      identity,
      tagRequest ? { ...body, syncFormat: format } : (body ?? {}),
      signal,
    );
    if (
      !validGrant(value, identity.subject) ||
      ((tagRequest || records) &&
        (!('syncFormat' in value) || value.syncFormat !== format))
    )
      throw new Error('Account status could not be verified.');
    return value;
  }
  async function payment(
    action: 'checkout' | 'manage',
    identity: Identity,
    body: object,
  ) {
    const value = await post(action, identity, body);
    const target =
      value &&
      typeof value === 'object' &&
      'url' in value &&
      typeof value.url === 'string'
        ? URL.parse(value.url)
        : null;
    if (
      !target ||
      target.username ||
      target.password ||
      (action === 'checkout'
        ? target.origin !== (live ? new URL(liveCheckout).origin : endpoint) ||
          target.pathname !== '/payments/' ||
          !!target.search ||
          !target.hash
        : target.origin !==
          (live
            ? 'https://customer-portal.paddle.com'
            : 'https://sandbox-customer-portal.paddle.com'))
    )
      throw new Error('The payment link could not be verified.');
    return target.href;
  }
  return {
    environment: live ? ('live' as const) : ('sandbox' as const),
    status: (identity: Identity, refreshSubscription = false) =>
      grant(
        'status',
        identity,
        refreshSubscription ? { refreshSubscription: true } : undefined,
      ),
    resumeSetup: (identity: Identity) => grant('setup', identity),
    ready: (identity: Identity, library: Library, signal?: AbortSignal) =>
      grant('ready', identity, library, signal),
    cancelEarly: async (identity: Identity, id: string) => {
      const value = await post('cancel-early', identity, { id });
      if (!validGrant(value, identity.subject) || value.earlyId === id)
        throw Error('Cancellation is unconfirmed. Refresh your account.');
    },
    checkout: (identity: Identity, quote: CheckoutQuote | StagingOffer) =>
      payment(
        'checkout',
        identity,
        typeof quote === 'string' ? { offer: quote } : quote,
      ),
    manage: (identity: Identity) => payment('manage', identity, {}),
  };
}
