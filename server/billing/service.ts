import type { SeatPlan } from '../seats/lifecycle';
import type { BillingEnvironment } from './environment';
import {
  cancellationLead,
  firstPaymentAllowance,
  methodLead,
  setupLead,
  cancelBefore,
} from '../../src/lib/sync/checkout-policy';
import { type EarlyBilling, type EarlyReservation } from './early';
import { newTrial } from './trial';
import { readCatalogProof, type VerifyCatalogReady } from './catalog-ready';
import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import type { ReminderKind, RenewalReminders } from './reminders';

const day = 86_400_000;
const setupDuration = 60 * 60_000;
const legacyTrialDuration = 30 * day;
const graceDuration = 7 * day;
export const cloudRetentionDuration = 180 * day;

export const offers = {
  'standard-monthly': { amount: 200, interval: 'month' },
  'standard-annual': { amount: 1800, interval: 'year' },
  'generous-monthly': { amount: 300, interval: 'month' },
  'generous-annual': { amount: 2000, interval: 'year' },
} as const;
export type OfferName = keyof typeof offers;
export interface Offer {
  cardless?: true;
  priceId: string;
  productId: string;
  amount: number;
  interval: 'month' | 'year';
}
export type Catalog = Partial<Record<OfferName, Offer>>;
export type Identity = { subject: string; email: string; libraryId: string };
export interface StrongStore {
  read(key: string): Promise<{ etag: string; value: unknown } | null>;
  write(
    key: string,
    value: unknown,
    expectedVersion: string | null,
  ): Promise<boolean>;
}

interface CheckoutReservation {
  id: string;
  offer: Offer;
  createdAt: number;
}
export interface Reservation extends CheckoutReservation {
  early?: EarlyReservation;
  customerId?: string;
  dispatchedAt?: number;
  checkout?: Checkout;
  replacement?: CheckoutReservation;
}
interface Checkout {
  transactionId: string;
  url: string;
}
interface BillingPeriod {
  periodStart: number;
  periodEnd: number;
}
export type TerminalTransaction = BillingPeriod & {
  transactionId: string;
} & (
    { kind: 'paid'; revokedAt?: number } | { kind: 'failure'; firstAt: number }
  );
type TerminalCutoffEvidence =
  'scheduled-cancel' | 'failed-renewal' | 'revocation';
interface PaidPeriod {
  reservationId: string;
  firstTransactionId: string;
  transactionId: string;
  subscriptionId: string;
  customerId: string;
  periodStart: number;
  periodEnd: number;
  // The bound subscription may move the end of this same settled term.
  renewalAt?: number;
  offer: Offer;
  collectible: boolean;
  occurredAt: number;
  subscriptionObservedAt?: number;
  subscriptionTerminal?: boolean;
  terminalCutoffEvidence?: TerminalCutoffEvidence;
  verifiedBillingPeriod?: BillingPeriod;
  // Older period evidence can still prove access after the provider stops quoting renewal.
  confirmedRenewalAt?: number;
  scheduledCancellationPeriod?: BillingPeriod;
  renewalFailure?: { transactionId: string; start: number; firstAt: number };
  revokedAt?: number;
}
interface Account {
  seatSubject?: string;
  version: number;
  setupUntil: number;
  setupRetryUntil?: number;
  addressSetupUntil?: number;
  trial?: {
    term?: '14-days';
    startedAt: number;
    endsAt?: number;
    libraryId: string;
    epoch: string;
  };
  lifetime?: boolean;
  reminderEmail?: string;
  reservation?: Reservation;
  purchase?: PaidPeriod;
}
export interface BillingEvent {
  id: string;
  type: string;
  occurredAt: number;
  resource: string;
}
export interface Settlement {
  kind: 'paid' | 'failure' | 'revoked' | 'subscription' | 'checkout-canceled';
  accountKey: string;
  reservationId: string;
  transactionId: string;
  subscriptionId: string;
  customerId: string;
  offer: Offer;
  periodStart: number;
  periodEnd: number;
  occurredAt: number;
  collectible: boolean;
  subscriptionObservedAt?: number;
  subscriptionTerminal?: boolean;
  subscriptionBillingPeriod?: BillingPeriod;
  scheduledCancellationPeriod?: BillingPeriod;
  confirmedRecurringTerm?: boolean;
}
type SubscriptionBinding = Pick<
  PaidPeriod,
  'subscriptionId' | 'customerId' | 'reservationId' | 'offer'
>;
type RenewalFailureBinding = SubscriptionBinding &
  Pick<
    PaidPeriod,
    'transactionId' | 'periodStart' | 'periodEnd' | 'subscriptionObservedAt'
  > & {
    email: string;
    renewalFailure: NonNullable<PaidPeriod['renewalFailure']>;
  };
export interface SubscriptionObservation {
  collectible: boolean;
  terminal: boolean;
  observedAt: number;
  billingPeriod?: BillingPeriod;
  scheduledCancellationPeriod?: BillingPeriod;
  canceledAt?: number;
  terminalHistory?: TerminalTransaction[];
}
export interface Billing {
  early?: EarlyBilling;
  selling: boolean;
  catalog: Catalog;
  signatureSecret: string;
  validateOffer?(offer: Offer): Promise<void>;
  customer(email: string): Promise<string>;
  inspectSubscription?(
    key: string,
    purchase: SubscriptionBinding &
      Partial<Pick<PaidPeriod, 'transactionId' | 'periodStart' | 'periodEnd'>>,
  ): Promise<SubscriptionObservation | null>;
  confirmRenewalFailure?(
    key: string,
    purchase: RenewalFailureBinding,
  ): Promise<boolean>;
  create(key: string, reservation: Reservation): Promise<Checkout>;
  recover(key: string, reservation: Reservation): Promise<Checkout | null>;
  voidCheckout?(
    key: string,
    reservation: Reservation,
  ): Promise<'voided' | 'pending'>;
  settlement(
    event: BillingEvent,
    quote: (
      accountKey: string,
      reservationId: string,
    ) => Promise<Offer | undefined>,
  ): Promise<Settlement | null>;
  manage?(customerId: string, subscriptionId: string): Promise<string>;
}
export class InvalidBillingLocation extends Error {}
export type EarlyPreparation = string | { retryVersion: number };
export interface EarlyIntent {
  accountKey: string;
  email: string;
  offer: Offer;
  firstChargeAt: number;
  version: number;
}
interface AccountOptions {
  seatChanged?(key: string): void;
  environment?: BillingEnvironment;
  syncFormat?: 'catalog-v1' | 'catalog-v2';
  earlyHandoff?: (intent: EarlyIntent) => Promise<string>;
  store: StrongStore;
  origins: ReadonlySet<string>;
  databaseUrl: string;
  enabled: boolean;
  signupAllowed(subject: string): boolean;
  lifetimeSubject: string;
  authenticate(token: string): Promise<Identity | null>;
  verifyReady(
    token: string,
    identity: Identity,
    libraryId: string,
    epoch: string,
  ): Promise<boolean>;
  verifyCatalogReady?: VerifyCatalogReady;
  billing?: Billing;
  reminders?: RenewalReminders;
  checkoutDiagnostic?: (entry: {
    stage: 'checkout-configuration' | 'payment-handoff';
    reason: 'selling-disabled' | 'offer-unavailable' | 'handoff-failed';
  }) => void;
  paymentHandoff?: (
    accountKey: string,
    email: string,
    transactionId: string,
    offer: Offer,
    firstChargeAt?: number,
  ) => Promise<string>;
  now?: () => number;
}

export const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
export const providerId = (value: unknown, prefix: string): value is string =>
  typeof value === 'string' &&
  new RegExp(`^${prefix}_[a-z0-9]{26}$`).test(value);
export const isAccountKey = (key: unknown): key is string =>
  typeof key === 'string' && /^[a-f0-9]{64}$/.test(key);
export const isReservationId = (id: unknown): id is string =>
  typeof id === 'string' &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
const setupDeadline = (account: Account) =>
  account.setupRetryUntil ?? account.setupUntil;
const setupOnly = (account: Account) =>
  !account.trial &&
  !account.purchase &&
  !account.lifetime &&
  !account.reservation;
function trialTerm({ trial }: Account) {
  if (!trial) return undefined;
  return trial.term ?? (trial.endsAt === undefined ? '30-days' : 'month');
}
const trialEnd = (account: Account) =>
  account.trial
    ? (account.trial.endsAt ?? account.trial.startedAt + legacyTrialDuration)
    : 0;
const paidEnd = (purchase: PaidPeriod) =>
  purchase.renewalAt ?? purchase.periodEnd;
const ended = (purchase: PaidPeriod) =>
  purchase.subscriptionTerminal === true &&
  purchase.terminalCutoffEvidence !== undefined;
const iso = (millis: number | null) =>
  millis === null ? null : new Date(millis).toISOString();
const sameOffer = (a: Offer, b: Offer) =>
  a.cardless === b.cardless &&
  a.priceId === b.priceId &&
  a.productId === b.productId &&
  a.amount === b.amount &&
  a.interval === b.interval;

function sameBinding(left: SubscriptionBinding, right: SubscriptionBinding) {
  return (
    left.subscriptionId === right.subscriptionId &&
    left.customerId === right.customerId &&
    left.reservationId === right.reservationId &&
    sameOffer(left.offer, right.offer)
  );
}

export function accountKey(
  databaseUrl: string,
  subject: string,
  environment: BillingEnvironment = 'sandbox',
) {
  return createHash('sha256')
    .update(JSON.stringify(['scratchtree', environment, databaseUrl, subject]))
    .digest('hex');
}

function access(account: Account, now: number) {
  const endOfTrial = trialEnd(account);
  const purchase = account.purchase;
  const endOfPaid = purchase
    ? Math.min(purchase.revokedAt ?? Infinity, paidEnd(purchase))
    : 0;
  const graceEnd = purchase?.renewalFailure
    ? purchase.renewalFailure.firstAt + graceDuration
    : 0;
  const cutoff = Math.max(endOfTrial, endOfPaid, graceEnd);
  if (account.lifetime)
    return { state: 'lifetime', deadline: null, retention: null };
  if (endOfPaid > now)
    return { state: 'paid', deadline: endOfPaid, retention: null };
  if (graceEnd > now && purchase?.revokedAt === undefined)
    return { state: 'grace', deadline: graceEnd, retention: null };
  if (endOfTrial > now)
    return { state: 'trial', deadline: endOfTrial, retention: null };
  if (account.reservation?.early)
    return { state: 'checking-renewal', deadline: cutoff, retention: null };
  if (!cutoff && setupDeadline(account) > now)
    return {
      state: 'setup',
      deadline: setupDeadline(account),
      retention: null,
    };
  if (
    purchase &&
    ((purchase.collectible && purchase.revokedAt === undefined) ||
      (purchase.subscriptionTerminal && !ended(purchase)))
  )
    return { state: 'checking-renewal', deadline: cutoff, retention: null };
  return {
    state: 'expired',
    deadline: cutoff || setupDeadline(account),
    retention:
      cutoff && (!purchase || ended(purchase))
        ? cutoff + cloudRetentionDuration
        : null,
  };
}

const checkoutEligible = (account: Account, now: number) => {
  const { state, retention } = access(account, now);
  return (
    state === 'expired' &&
    retention !== null &&
    now < retention &&
    (!account.purchase || ended(account.purchase)) &&
    !!(account.trial || account.purchase)
  );
};

export function reminderDue(
  deadline: number,
  now: number,
): ReminderKind | null {
  if (!Number.isFinite(deadline) || now >= deadline) return null;
  return deadline - now <= day ? 'renewal-final' : 'renewal-failed';
}

export class TemporaryProviderError extends Error {}

// The record is server-owned. Bind the observation to this account, checkout,
// and exact provider terms so a replaced reservation cannot inherit coverage.
function scheduleBinding(key: string, q: Reservation) {
  const early = q.early;
  if (
    !early ||
    !q.offer.cardless ||
    q.dispatchedAt === undefined ||
    !isReservationId(q.id) ||
    !providerId(q.customerId, 'ctm') ||
    !providerId(early.subscriptionId, 'sub') ||
    !providerId(q.checkout?.transactionId, 'txn')
  )
    return;
  return createHash('sha256')
    .update(
      JSON.stringify([
        key,
        q.id,
        q.customerId,
        early.subscriptionId,
        q.checkout.transactionId,
        early.end,
        q.offer.productId,
        q.offer.priceId,
        q.offer.amount,
        q.offer.interval,
      ]),
    )
    .digest('hex');
}

function verifiedScheduleEnd(account: Account, key: string) {
  const q = account.reservation;
  const early = q?.early;
  if (
    !q ||
    !early?.verifiedSchedule ||
    early.cancelRequested ||
    early.terminal ||
    (early.state !== 'scheduled' && early.state !== 'collecting') ||
    account.lifetime ||
    account.purchase ||
    !account.trial ||
    account.trial.startedAt >= early.end ||
    trialEnd(account) !== early.end ||
    early.verifiedSchedule !== scheduleBinding(key, q)
  )
    return;
  return early.end;
}

function firstPaymentDeadline(account: Account, key: string, now: number) {
  const end = verifiedScheduleEnd(account, key);
  if (!end || now < end - cancellationLead) return;
  const deadline = end + firstPaymentAllowance(trialTerm(account));
  if (now < deadline) return deadline;
}

function accessStatus(
  account: Account,
  identity: Identity,
  now: number,
  selling: boolean,
  managementAvailable: boolean,
  earlyEnabled: boolean,
  key: string,
  allowSchedule: boolean,
) {
  const { state, deadline, retention } = access(account, now);
  const purchase = account.purchase;
  const scheduled = purchase?.scheduledCancellationPeriod;
  const period = purchase?.verifiedBillingPeriod;
  const renewalStatus =
    state !== 'paid' || !purchase || purchase.revokedAt !== undefined
      ? 'unknown'
      : !purchase.collectible &&
          scheduled?.periodStart === purchase.periodStart &&
          scheduled.periodEnd === deadline
        ? 'ending'
        : purchase.collectible &&
            !purchase.renewalFailure &&
            purchase.confirmedRenewalAt === deadline &&
            period?.periodStart === purchase.periodStart &&
            period.periodEnd === deadline
          ? 'renewing'
          : 'unknown';
  const held = account.reservation;
  const early = held?.early;
  const selected = early ? held : purchase;
  const syncUntil = allowSchedule
    ? firstPaymentDeadline(account, key, now)
    : undefined;
  const continuing = state === 'checking-renewal' && syncUntil !== undefined;
  const plan =
    selected &&
    (Object.keys(offers) as OfferName[]).find(
      (name) =>
        offers[name].amount === selected.offer.amount &&
        offers[name].interval === selected.offer.interval,
    );
  return {
    subject: identity.subject,
    email: identity.email,
    state,
    offer: plan ?? null,
    canManage:
      (!!purchase ||
        (!!early?.subscriptionId && state === 'checking-renewal')) &&
      managementAvailable,
    canSubscribeEarly:
      selling &&
      earlyEnabled &&
      (account.addressSetupUntil ?? 0) <= now &&
      state === 'trial' &&
      !purchase &&
      (!held ||
        (!!early &&
          !early.cancelRequested &&
          (!early.state || early.state === 'pending'))) &&
      trialEnd(account) > now + setupLead,
    ...(early && {
      earlyId: held.id,
      earlyStatus: early.cancelRequested
        ? 'canceling'
        : (early.state ?? 'pending'),
      firstChargeAt:
        early.state === 'scheduled' && !early.cancelRequested
          ? iso(early.end)
          : null,
    }),
    canResumeSetup:
      state === 'expired' &&
      setupOnly(account) &&
      account.setupRetryUntil === undefined,
    setupEndsAt: iso(setupOnly(account) ? setupDeadline(account) : null),
    canCheckout: selling && checkoutEligible(account, now),
    subscriptionCollectible: purchase?.collectible === true,
    renewalStatus,
    renewsAt: iso(renewalStatus === 'renewing' ? deadline : null),
    // An older client can still use a paid or expired account after a new trial.
    trialTerm: state === 'trial' || continuing ? trialTerm(account) : undefined,
    paymentFailedAt: iso(purchase?.renewalFailure?.firstAt ?? null),
    canSync:
      continuing || (state !== 'expired' && state !== 'checking-renewal'),
    accessUntil: iso(continuing ? syncUntil : deadline),
    // Keep trial dates and checkout terms unchanged for all clients.
    ...(syncUntil !== undefined && { firstPaymentSyncUntil: iso(syncUntil) }),
    retainUntil: iso(retention),
    automaticUpdates: state === 'paid' || state === 'lifetime',
    trialEndsAt: iso(trialEnd(account) || null),
    version: account.version,
    serverTime: iso(now),
  };
}

export async function readText(request: Pick<Request, 'body'>, limit: number) {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let text = '';
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      size += chunk.value.length;
      if (size > limit) {
        await reader.cancel();
        throw new RequestError(413, 'Request too large.');
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function webhookEvent(
  raw: string,
  header: string,
  secret: string,
  now: number,
): BillingEvent | null {
  const parts = header.split(';').map((part) => part.trim().split('='));
  const time = parts.filter(([key]) => key === 'ts');
  const hashes = parts.filter(
    ([key, hash]) => key === 'h1' && /^[a-fA-F0-9]{64}$/.test(hash ?? ''),
  );
  const stamp = time[0]?.[1] ?? '';
  if (
    time.length !== 1 ||
    !/^\d{10}$/.test(stamp) ||
    Math.abs(now - Number(stamp) * 1000) > 300_000 ||
    hashes.length === 0
  )
    throw new RequestError(401, 'Invalid webhook signature.');
  const expected = createHmac('sha256', secret)
    .update(`${stamp}:${raw}`, 'utf8')
    .digest();
  if (
    !hashes.some(([, hash]) =>
      timingSafeEqual(expected, Buffer.from(hash, 'hex')),
    )
  )
    throw new RequestError(401, 'Invalid webhook signature.');
  const body = record(JSON.parse(raw));
  // Paddle signs simulations with the destination secret. Acknowledge delivery
  // without persisting the sample or looking up a simulated customer.
  const sampleEvent = providerId(body?.event_id, 'ntfsimevt');
  const sampleNotification = providerId(body?.notification_id, 'ntfsimntf');
  if (sampleEvent !== sampleNotification)
    throw new RequestError(400, 'Invalid webhook event.');
  if (sampleEvent) return null;
  const event = parseBillingEvent(body);
  if (!event) throw new RequestError(400, 'Invalid webhook event.');
  return event;
}

export function parseBillingEvent(value: unknown): BillingEvent | null {
  const body = record(value);
  const data = record(body?.data);
  const occurredAt =
    typeof body?.occurred_at === 'string' ? Date.parse(body.occurred_at) : NaN;
  if (
    !providerId(body?.event_id, 'evt') ||
    typeof body?.event_type !== 'string' ||
    !Number.isFinite(occurredAt) ||
    typeof data?.id !== 'string'
  )
    return null;
  return {
    id: body.event_id,
    type: body.event_type,
    occurredAt,
    resource: data.id,
  };
}

function withObservedBillingPeriod(
  purchase: PaidPeriod,
  billingPeriod?: BillingPeriod,
): PaidPeriod {
  if (
    purchase.subscriptionTerminal ||
    purchase.revokedAt !== undefined ||
    purchase.renewalFailure ||
    billingPeriod?.periodStart !== purchase.periodStart ||
    billingPeriod.periodEnd <= purchase.periodStart
  )
    return purchase;
  return {
    ...purchase,
    renewalAt:
      billingPeriod.periodEnd === purchase.periodEnd
        ? undefined
        : billingPeriod.periodEnd,
  };
}

function matchesCoverage(left: PaidPeriod, right: PaidPeriod) {
  return (
    left.transactionId === right.transactionId &&
    left.periodStart === right.periodStart &&
    left.periodEnd === right.periodEnd &&
    left.renewalAt === right.renewalAt &&
    left.revokedAt === right.revokedAt &&
    left.renewalFailure?.transactionId ===
      right.renewalFailure?.transactionId &&
    left.renewalFailure?.start === right.renewalFailure?.start &&
    left.renewalFailure?.firstAt === right.renewalFailure?.firstAt
  );
}

function samePeriod(left?: BillingPeriod, right?: BillingPeriod) {
  return (
    left?.periodStart === right?.periodStart &&
    left?.periodEnd === right?.periodEnd
  );
}

function reconcileTerminalHistory(
  purchase: PaidPeriod,
  observed: SubscriptionObservation,
) {
  const [anchor, ...renewals] = observed.terminalHistory ?? [];
  if (
    !observed.terminal ||
    anchor?.kind !== 'paid' ||
    anchor.transactionId !== purchase.transactionId ||
    anchor.periodStart !== purchase.periodStart ||
    anchor.periodEnd !== purchase.periodEnd
  )
    return;
  const knownFailure = purchase.renewalFailure;
  if (
    knownFailure &&
    !renewals.some(
      (renewal) =>
        renewal.transactionId === knownFailure.transactionId &&
        renewal.periodStart === knownFailure.start,
    )
  )
    return;
  let latest: PaidPeriod = {
    ...purchase,
    revokedAt: anchor.revokedAt,
    renewalFailure: undefined,
    terminalCutoffEvidence: undefined,
  };
  let previousStart = anchor.periodStart;
  for (const renewal of renewals) {
    if (renewal.periodStart <= previousStart) return;
    previousStart = renewal.periodStart;
    if (renewal.kind === 'paid') {
      const adjusted = purchase.verifiedBillingPeriod;
      latest = {
        ...latest,
        transactionId: renewal.transactionId,
        periodStart: renewal.periodStart,
        periodEnd: renewal.periodEnd,
        renewalAt:
          adjusted?.periodStart === renewal.periodStart &&
          adjusted.periodEnd !== renewal.periodEnd
            ? adjusted.periodEnd
            : undefined,
        revokedAt: renewal.revokedAt,
        renewalFailure: undefined,
        occurredAt: observed.observedAt,
      };
    } else {
      if (latest.renewalFailure || renewal.firstAt < renewal.periodStart)
        return;
      latest = {
        ...latest,
        renewalAt: renewal.periodStart,
        renewalFailure: {
          transactionId: renewal.transactionId,
          start: renewal.periodStart,
          firstAt:
            knownFailure?.transactionId === renewal.transactionId
              ? Math.min(knownFailure.firstAt, renewal.firstAt)
              : renewal.firstAt,
        },
      };
    }
  }
  if (latest.renewalFailure)
    return { ...latest, terminalCutoffEvidence: 'failed-renewal' as const };
  const scheduled = purchase.scheduledCancellationPeriod;
  if (
    scheduled?.periodStart === latest.periodStart &&
    scheduled.periodEnd === observed.canceledAt
  ) {
    return {
      ...latest,
      renewalAt:
        scheduled.periodEnd === latest.periodEnd
          ? undefined
          : scheduled.periodEnd,
      terminalCutoffEvidence: 'scheduled-cancel' as const,
    };
  }
  if (
    latest.revokedAt !== undefined &&
    latest.revokedAt >= latest.periodStart &&
    latest.revokedAt <= paidEnd(latest)
  )
    return { ...latest, terminalCutoffEvidence: 'revocation' as const };
  return latest;
}

function confirmsEarlierRenewal(purchase: PaidPeriod, settlement: Settlement) {
  return (
    settlement.confirmedRecurringTerm === true &&
    settlement.subscriptionObservedAt !== undefined &&
    (settlement.subscriptionObservedAt >=
      (purchase.subscriptionObservedAt ?? 0) ||
      (settlement.kind === 'paid' &&
        purchase.verifiedBillingPeriod?.periodStart ===
          settlement.periodStart)) &&
    settlement.periodStart > purchase.periodStart &&
    settlement.periodStart < paidEnd(purchase) &&
    settlement.occurredAt >= settlement.periodStart &&
    !purchase.renewalFailure
  );
}

function applySettlement(
  account: Account,
  settlement: Settlement,
): Account | null {
  const current = account.purchase;
  const q = account.reservation;
  const sameSubscription =
    current?.subscriptionId === settlement.subscriptionId &&
    current.reservationId === settlement.reservationId &&
    current.customerId === settlement.customerId &&
    sameOffer(current.offer, settlement.offer);
  const matchingReservation =
    q?.id === settlement.reservationId &&
    q.customerId === settlement.customerId &&
    q.dispatchedAt !== undefined &&
    sameOffer(q.offer, settlement.offer);
  // A canceled subscription ends continuity. Only reconciled transaction
  // history can release the reservation for another checkout.
  if (
    matchingReservation &&
    q.early &&
    !q.early.terminal &&
    q.early.subscriptionId === settlement.subscriptionId &&
    settlement.kind === 'subscription' &&
    settlement.subscriptionTerminal
  ) {
    return {
      ...account,
      reservation: {
        ...q,
        early: {
          ...q.early,
          terminal: true,
          state: q.early.state === 'failed' ? 'failed' : 'collecting',
          verifiedSchedule: undefined,
        },
      },
    };
  }
  const exactCheckout =
    matchingReservation &&
    (q.early
      ? q.early.subscriptionId === settlement.subscriptionId &&
        q.early.end === settlement.periodStart &&
        (settlement.kind === 'paid' ||
          settlement.kind === 'revoked' ||
          settlement.kind === 'failure') &&
        settlement.occurredAt >= q.early.end &&
        settlement.transactionId !== q.checkout?.transactionId
      : !q.checkout || q.checkout.transactionId === settlement.transactionId);
  if (exactCheckout && q?.early && settlement.kind === 'failure' && !current) {
    if (q.early.state === 'failed') return null;
    return {
      ...account,
      reservation: {
        ...q,
        early: { ...q.early, state: 'failed', verifiedSchedule: undefined },
      },
    };
  }
  if (settlement.kind === 'checkout-canceled')
    return exactCheckout ? { ...account, reservation: q.replacement } : null;
  if (!sameSubscription && !exactCheckout) return null;

  const observedAt =
    settlement.subscriptionObservedAt ??
    (settlement.kind === 'subscription' ? settlement.occurredAt : undefined);
  const newerSubscription =
    observedAt !== undefined &&
    observedAt > (sameSubscription ? (current.subscriptionObservedAt ?? 0) : 0);
  const subscription = {
    collectible:
      !sameSubscription || newerSubscription
        ? settlement.collectible
        : current.collectible,
    subscriptionTerminal:
      !sameSubscription || newerSubscription
        ? (settlement.subscriptionTerminal ??
          (sameSubscription ? current.subscriptionTerminal : undefined))
        : current.subscriptionTerminal,
    subscriptionObservedAt: newerSubscription
      ? observedAt
      : sameSubscription
        ? current.subscriptionObservedAt
        : undefined,
    terminalCutoffEvidence: newerSubscription
      ? undefined
      : sameSubscription
        ? current.terminalCutoffEvidence
        : undefined,
    confirmedRenewalAt:
      !sameSubscription || newerSubscription
        ? settlement.collectible
          ? settlement.subscriptionBillingPeriod?.periodEnd
          : undefined
        : current.confirmedRenewalAt,
    verifiedBillingPeriod:
      ((!sameSubscription ||
        newerSubscription ||
        (!current.verifiedBillingPeriod &&
          observedAt === current.subscriptionObservedAt)) &&
        settlement.subscriptionBillingPeriod) ||
      (sameSubscription ? current.verifiedBillingPeriod : undefined),
    scheduledCancellationPeriod:
      !sameSubscription ||
      (newerSubscription && settlement.subscriptionTerminal === false)
        ? settlement.scheduledCancellationPeriod
        : current.scheduledCancellationPeriod,
  };
  const updated =
    sameSubscription && newerSubscription
      ? withObservedBillingPeriod(
          { ...current, ...subscription },
          subscription.verifiedBillingPeriod,
        )
      : undefined;
  const known = updated ?? current;
  const earlierRenewal =
    sameSubscription && known && confirmsEarlierRenewal(known, settlement);
  let purchase: PaidPeriod | undefined;
  switch (settlement.kind) {
    case 'paid':
    case 'revoked': {
      if (
        sameSubscription &&
        settlement.transactionId === current.transactionId
      ) {
        // An observation of this term does not settle or clear failure for the next term.
        const revoked = settlement.kind === 'revoked';
        if (settlement.occurredAt <= current.occurredAt) break;
        purchase = {
          ...(updated ?? current),
          revokedAt: revoked
            ? (current.revokedAt ?? settlement.occurredAt)
            : undefined,
          occurredAt: settlement.occurredAt,
          terminalCutoffEvidence:
            revoked === (current.revokedAt !== undefined)
              ? (updated ?? current).terminalCutoffEvidence
              : undefined,
        };
        break;
      }
      if (
        sameSubscription &&
        settlement.periodStart < paidEnd(updated ?? current) &&
        !earlierRenewal
      )
        break;
      if (
        !sameSubscription &&
        current &&
        (!ended(current) ||
          (paidEnd(current) > settlement.periodStart &&
            current.revokedAt === undefined))
      )
        return null;
      purchase = {
        reservationId: settlement.reservationId,
        firstTransactionId: sameSubscription
          ? current.firstTransactionId
          : settlement.transactionId,
        transactionId: settlement.transactionId,
        subscriptionId: settlement.subscriptionId,
        customerId: settlement.customerId,
        periodStart: settlement.periodStart,
        periodEnd: settlement.periodEnd,
        offer: settlement.offer,
        ...subscription,
        terminalCutoffEvidence: undefined,
        occurredAt: settlement.occurredAt,
        revokedAt:
          settlement.kind === 'revoked' ? settlement.occurredAt : undefined,
      };
      purchase = withObservedBillingPeriod(
        purchase,
        subscription.verifiedBillingPeriod,
      );
      break;
    }
    case 'failure': {
      if (
        !sameSubscription ||
        !known ||
        known.revokedAt !== undefined ||
        (settlement.periodStart !== paidEnd(known) && !earlierRenewal) ||
        settlement.occurredAt < settlement.periodStart
      )
        break;
      const prior = known.renewalFailure;
      if (prior && prior.firstAt <= settlement.occurredAt) break;
      purchase = {
        ...known,
        terminalCutoffEvidence: undefined,
        renewalAt: earlierRenewal ? settlement.periodStart : known.renewalAt,
        renewalFailure: {
          transactionId: settlement.transactionId,
          start: settlement.periodStart,
          firstAt: settlement.occurredAt,
        },
      };
      break;
    }
    case 'subscription':
      break;
  }
  purchase ??= updated;
  if (!purchase) return null;
  return {
    ...account,
    purchase,
    reservation:
      exactCheckout &&
      (settlement.kind === 'paid' || settlement.kind === 'revoked')
        ? undefined
        : account.reservation,
  };
}

// A browser may still hold a link after a different device changed the plan.
export async function checkoutDeadline(
  store: StrongStore,
  catalog: Catalog,
  key: string,
  transactionId: string,
  offer: Offer,
  now = Date.now,
  currentEarly?: EarlyBilling['current'],
) {
  if (
    !isAccountKey(key) ||
    !Object.values(catalog).some((item) => item && sameOffer(item, offer))
  )
    return false;
  const row = await store.read(`accounts/${key}`);
  const account = row?.value as Account | undefined;
  const held = account?.reservation;
  const instant = now();
  if (
    !account ||
    !held ||
    held.replacement ||
    held.checkout?.transactionId !== transactionId ||
    !sameOffer(held.offer, offer)
  )
    return false;
  if (held.early) {
    const e = held.early;
    const cutoff = e.end - methodLead;
    if (
      !offer.cardless ||
      account.purchase ||
      account.lifetime ||
      trialEnd(account) !== e.end ||
      e.state !== 'pending' ||
      e.cancelRequested ||
      instant >= cutoff ||
      !(await currentEarly?.(key, held)) ||
      now() >= cutoff
    )
      return false;
    const latest = (await store.read('accounts/' + key))?.value as
      Account | undefined;
    return latest?.version === account.version ? cutoff : false;
  }
  if (offer.cardless || !checkoutEligible(account, instant)) return false;
  return access(account, instant).retention ?? false;
}

export function createAccountService(options: AccountOptions) {
  const now = options.now ?? Date.now;
  const live = options.environment === 'live';
  const syncFormat = options.syncFormat;
  const records = syncFormat === 'catalog-v2';
  const incompatibleSync = () =>
    new RequestError(409, 'This app version cannot sync with this library.');

  async function readSyncGrantRequest(request: Request) {
    const body = record(JSON.parse((await readText(request, 1024)) || '{}'));
    if (
      syncFormat
        ? body?.syncFormat !== syncFormat
        : live && body && Object.hasOwn(body, 'syncFormat')
    )
      throw incompatibleSync();
    return body;
  }

  const load = async (key: string) => {
    const row = await options.store.read(`accounts/${key}`);
    return row ? { tag: row.etag, account: row.value as Account } : null;
  };
  const save = (key: string, account: Account, tag: string | null) =>
    options.store.write(`accounts/${key}`, account, tag);

  // The worker can request only a fresh decision for an existing account.
  // Neither a checkout return nor a client-supplied subject establishes one.
  async function seatPlan(key: string): Promise<SeatPlan | null> {
    if (!isAccountKey(key)) return null;
    const account = (await load(key))?.account;
    const subject = account?.seatSubject;
    if (
      !account ||
      !subject ||
      account.lifetime ||
      subject === options.lifetimeSubject ||
      accountKey(options.databaseUrl, subject, options.environment) !== key
    )
      return null;
    const time = now();
    const { state } = access(account, time);
    if (
      state === 'paid' ||
      state === 'grace' ||
      (state === 'trial' && verifiedScheduleEnd(account, key)) ||
      firstPaymentDeadline(account, key, time)
    )
      return { subject, decision: 'production' };
    if (state === 'trial' || state === 'setup')
      return { subject, decision: 'evaluation' };
    if (
      state !== 'expired' ||
      account.reservation ||
      (account.purchase && !ended(account.purchase))
    )
      return { subject, decision: 'hold' };
    return { subject, decision: 'release' };
  }

  /** Re-read after CAS loss so a later device never overwrites an acknowledged decision. */
  async function update(
    key: string,
    next: (account: Account | undefined) => Account | null,
  ) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const row = await load(key);
      const changed = next(row?.account);
      if (!changed) return { account: row?.account, wrote: false };
      const account = { ...changed, version: (row?.account.version ?? 0) + 1 };
      if (await save(key, account, row?.tag ?? null)) {
        if (account.seatSubject && !account.lifetime)
          options.seatChanged?.(key);
        return { account, wrote: true };
      }
    }
    throw new RequestError(503, 'The account is busy. Try again.');
  }

  async function refreshSubscription(key: string, original: PaidPeriod) {
    const fresh = await options.billing?.inspectSubscription?.(key, original);
    if (!fresh)
      throw new RequestError(
        503,
        'Paddle could not confirm the earlier subscription. Try again.',
      );
    let terminalVerified = false;
    const result = await update(key, (account) => {
      terminalVerified = false;
      const current = account?.purchase;
      if (
        !account ||
        !current ||
        !sameBinding(current, original) ||
        !matchesCoverage(current, original) ||
        current.occurredAt !== original.occurredAt
      )
        return null;
      const observedAt = current.subscriptionObservedAt ?? 0;
      if (
        fresh.observedAt < observedAt ||
        (fresh.observedAt === observedAt &&
          current.subscriptionTerminal !== undefined &&
          (current.subscriptionTerminal !== fresh.terminal ||
            current.collectible !== fresh.collectible))
      )
        return null;
      const settled = reconcileTerminalHistory(current, fresh);
      terminalVerified = settled?.terminalCutoffEvidence !== undefined;
      const billingPeriod =
        fresh.observedAt === observedAt && current.verifiedBillingPeriod
          ? current.verifiedBillingPeriod
          : (fresh.billingPeriod ?? current.verifiedBillingPeriod);
      const purchase = withObservedBillingPeriod(
        {
          ...(settled ?? current),
          collectible: fresh.collectible,
          subscriptionTerminal: fresh.terminal,
          subscriptionObservedAt: fresh.observedAt,
          terminalCutoffEvidence: settled?.terminalCutoffEvidence,
          confirmedRenewalAt: fresh.collectible
            ? fresh.billingPeriod?.periodEnd
            : undefined,
          verifiedBillingPeriod: billingPeriod,
          scheduledCancellationPeriod: fresh.terminal
            ? current.scheduledCancellationPeriod
            : fresh.observedAt !== observedAt ||
                !current.scheduledCancellationPeriod
              ? fresh.scheduledCancellationPeriod
              : current.scheduledCancellationPeriod,
        },
        billingPeriod,
      );
      if (
        matchesCoverage(purchase, current) &&
        purchase.confirmedRenewalAt === current.confirmedRenewalAt &&
        purchase.collectible === current.collectible &&
        purchase.subscriptionTerminal === current.subscriptionTerminal &&
        purchase.subscriptionObservedAt === current.subscriptionObservedAt &&
        purchase.terminalCutoffEvidence === current.terminalCutoffEvidence &&
        samePeriod(
          purchase.scheduledCancellationPeriod,
          current.scheduledCancellationPeriod,
        ) &&
        samePeriod(
          purchase.verifiedBillingPeriod,
          current.verifiedBillingPeriod,
        )
      )
        return null;
      return {
        ...account,
        purchase,
      };
    });
    return { terminalVerified, account: result.account };
  }

  function needsSubscriptionRefresh(account: Account, currentTime: number) {
    const purchase = account.purchase;
    if (!purchase || ended(purchase)) return false;
    const { state } = access(account, currentTime);
    return state === 'expired' || state === 'checking-renewal';
  }

  function activeRenewalReminder(account: Account) {
    const purchase = account.purchase;
    const failure = purchase?.renewalFailure;
    const email = account.reminderEmail;
    const currentTime = now();
    const { state, deadline } = access(account, currentTime);
    if (
      !purchase?.collectible ||
      purchase.subscriptionTerminal ||
      !failure ||
      failure.firstAt > currentTime ||
      !email ||
      state !== 'grace' ||
      deadline === null
    )
      return;
    const kind = reminderDue(deadline, currentTime);
    if (!kind) return;
    return { purchase, email, failure, deadline, kind };
  }

  async function refreshReminder(key: string, account: Account) {
    const reminders = options.reminders;
    if (
      reminders?.accountKey !== key ||
      key ===
        accountKey(
          options.databaseUrl,
          options.lifetimeSubject,
          options.environment,
        )
    )
      return 'skipped';
    const current = activeRenewalReminder(account);
    if (!current || current.kind !== reminders.kind) return 'skipped';
    const { purchase, failure, email, deadline, kind } = current;
    const outcome = await reminders.deliver(
      {
        accountKey: key,
        kind,
        deadline,
        email,
        subscriptionId: purchase.subscriptionId,
        renewalStart: failure.start,
      },
      async () =>
        (await options.billing?.confirmRenewalFailure?.(key, {
          ...purchase,
          email,
          renewalFailure: failure,
        })) === true,
      async () => {
        const latest = (await load(key))?.account;
        const rechecked = latest && activeRenewalReminder(latest);
        return (
          !!rechecked &&
          rechecked.email === email &&
          rechecked.deadline === deadline &&
          rechecked.kind === kind &&
          sameBinding(rechecked.purchase, purchase) &&
          matchesCoverage(rechecked.purchase, purchase) &&
          rechecked.purchase.subscriptionObservedAt ===
            purchase.subscriptionObservedAt
        );
      },
    );
    return outcome === 'unresolved' ? 'unresolved' : 'skipped';
  }

  async function saveEarly(
    key: string,
    account: Account,
    q: Reservation | undefined,
  ) {
    const result = await update(key, (current) =>
      current?.version === account.version
        ? { ...current, addressSetupUntil: undefined, reservation: q }
        : null,
    );
    if (!result.wrote)
      throw new RequestError(409, 'Checkout changed. Refresh your account.');
    return result.account!;
  }

  async function bindEarly(key: string, account: Account, dispatch = false) {
    const q = account.reservation!;
    if (q.early!.subscriptionId) return account;
    // A lost creation response is recovered by the original reservation. Never send a second POST.
    const subscriptionId = await options.billing!.early!.setup(
      key,
      q,
      dispatch,
    );
    if (!subscriptionId) return saveEarly(key, account, undefined);
    return saveEarly(key, account, {
      ...q,
      early: { ...q.early!, subscriptionId },
    });
  }

  async function refreshEarly(key: string, account: Account) {
    const provider = options.billing?.early;
    if (!provider) return account;
    account = await bindEarly(key, account);
    if (!account.reservation) return account;
    const q = account.reservation!;
    const early = q.early!;
    if (early.cancelRequested && early.end > now() + cancellationLead)
      await provider.cancel(key, q);
    const observation = await provider.inspect(key, q, now()).catch((error) => {
      if (error instanceof TemporaryProviderError) throw error;
      // Discard a contradicted schedule even if the next lookup is offline.
      return { state: 'unverified' as const, error };
    });
    // Reconcile against the latest version after provider I/O. A late read
    // cannot restore permission, but a decline or cancellation must survive
    // a concurrent collecting write for this exact checkout.
    const binding = scheduleBinding(key, q);
    const result = await update(key, (current) => {
      const held = current?.reservation;
      const latest = held?.early;
      if (!current || !held || !latest) return null;
      if (current.version !== account.version) {
        if (
          !binding ||
          scheduleBinding(key, held) !== binding ||
          observation.state === 'scheduled' ||
          observation.state === 'collecting'
        )
          return null;
      }
      if ('error' in observation && !latest.verifiedSchedule)
        throw observation.error;
      if (observation.state === 'settled')
        return observation.payment.accountKey === key
          ? applySettlement(current, observation.payment)
          : null;
      if (observation.state === 'canceled')
        return {
          ...current,
          addressSetupUntil: undefined,
          reservation: undefined,
        };
      if (latest.state === 'failed' || latest.terminal) return null;
      const unlock =
        latest.cancelRequested && now() + cancellationLead >= latest.end;
      const state =
        observation.state === 'unverified' ? 'collecting' : observation.state;
      const verifiedSchedule = latest.cancelRequested
        ? undefined
        : observation.state === 'scheduled'
          ? binding
          : observation.state === 'collecting'
            ? latest.verifiedSchedule
            : undefined;
      if (
        !unlock &&
        latest.state === state &&
        latest.verifiedSchedule === verifiedSchedule
      )
        return null;
      return {
        ...current,
        addressSetupUntil: undefined,
        reservation: {
          ...held,
          early: {
            ...latest,
            state,
            verifiedSchedule,
            ...(unlock && { cancelRequested: false }),
          },
        },
      };
    });
    if (!result.account) throw new RequestError(409, 'Refresh your account.');
    return result.account;
  }

  const checkoutConflict = () =>
    new RequestError(
      409,
      'Refresh your account and confirm the checkout terms again.',
    );

  function earlyOffer(name: OfferName) {
    const billing = options.billing;
    const offer = billing?.early?.catalog[name];
    if (
      !options.enabled ||
      !billing?.selling ||
      !billing.early?.enabled ||
      !offer?.cardless ||
      !providerId(offer.priceId, 'pri') ||
      offer.amount !== offers[name].amount ||
      offer.interval !== offers[name].interval
    )
      return;
    return offer;
  }

  async function eligibleTrial(key: string) {
    const account = (await load(key))?.account;
    if (
      !account?.trial ||
      account.purchase ||
      account.lifetime ||
      (account.addressSetupUntil ?? 0) > now() ||
      trialEnd(account) <= now() + setupLead
    )
      return;
    return account;
  }

  async function pendingTrial(intent: EarlyIntent) {
    const account = await eligibleTrial(intent.accountKey);
    if (
      !account ||
      account.reservation ||
      account.version !== intent.version ||
      trialEnd(account) !== intent.firstChargeAt ||
      !(Object.keys(offers) as OfferName[]).some((name) => {
        const offer = earlyOffer(name);
        return offer && sameOffer(offer, intent.offer);
      })
    )
      return;
    return account;
  }

  async function pendingDeadline(intent: EarlyIntent): Promise<number | false> {
    return (await pendingTrial(intent))
      ? intent.firstChargeAt - setupLead
      : false;
  }

  async function earlyCheckout(
    key: string,
    email: string,
    body: Record<string, unknown>,
    name: OfferName,
  ) {
    const offer = earlyOffer(name);
    const account = await eligibleTrial(key);
    if (!offer || !account || !options.paymentHandoff || !options.earlyHandoff)
      throw checkoutConflict();
    const end = trialEnd(account);
    if (
      body.firstChargeAt !== iso(end) ||
      body.cancelBefore !== cancelBefore(end) ||
      body.dueTodayCents !== 0 ||
      'country' in body ||
      'postalCode' in body
    )
      throw checkoutConflict();
    const prior = account.reservation;
    if (!prior)
      return options.earlyHandoff({
        accountKey: key,
        email,
        offer,
        firstChargeAt: end,
        version: account.version,
      });
    if (
      !prior.early ||
      prior.early.end !== end ||
      prior.early.cancelRequested ||
      !sameOffer(prior.offer, offer) ||
      (prior.early.state && prior.early.state !== 'pending')
    )
      throw checkoutConflict();
    const transactionId = await finishEarly(key, account, false);
    return options.paymentHandoff(key, email, transactionId, offer, end);
  }

  // Only the server's claimed browser session supplies this immutable intent.
  async function prepareEarly(
    intent: EarlyIntent,
    country: string,
    postalCode: string,
  ): Promise<EarlyPreparation> {
    const { accountKey: key, email, offer, firstChargeAt: end } = intent;
    const account = await pendingTrial(intent);
    if (!account) throw checkoutConflict();
    const billing = options.billing!;
    await billing.validateOffer?.(offer);
    // Distinct browser links can share a trial. Claim its version before either
    // customer or address creation. An interrupted preflight expires on its own.
    const claim = await update(key, (current) =>
      current?.version === account.version && end > now() + setupLead
        ? { ...current, addressSetupUntil: now() + 60_000 }
        : null,
    );
    if (!claim.wrote) throw checkoutConflict();
    const claimed = claim.account!;
    let customerId: string, addressId: string;
    try {
      customerId = await billing.customer(email);
      if (now() >= claimed.addressSetupUntil! || end <= now() + setupLead)
        throw checkoutConflict();
      addressId = await billing.early!.address(customerId, country, postalCode);
      if (end <= now() + setupLead) throw checkoutConflict();
    } catch (error) {
      const released = await update(key, (current) =>
        current?.version === claimed.version
          ? { ...current, addressSetupUntil: undefined }
          : null,
      );
      if (error instanceof InvalidBillingLocation && released.wrote)
        return { retryVersion: released.account!.version };
      throw error;
    }
    const reserved = await saveEarly(key, claimed, {
      id: randomUUID(),
      offer,
      customerId,
      early: { end, addressId },
      createdAt: now(),
      dispatchedAt: now(),
    });
    return finishEarly(key, reserved, true);
  }

  async function finishEarly(
    key: string,
    reserved: Account,
    dispatch: boolean,
  ) {
    const account = await bindEarly(key, reserved, dispatch);
    const held = account.reservation;
    if (!held?.early) throw checkoutConflict();
    const transactionId = await options.billing!.early!.method(key, held);
    if (held.early.end <= now() + methodLead) throw checkoutConflict();
    await saveEarly(key, account, {
      ...held,
      early: { ...held.early, state: 'pending' },
      checkout: { transactionId, url: '' },
    });
    return transactionId;
  }

  async function refreshDueAccount(key: string) {
    if (!isAccountKey(key)) return 'skipped';
    const account = (await load(key))?.account;
    if (account?.reservation?.early) {
      const current = await refreshEarly(key, account);
      return current.reservation?.early && now() >= trialEnd(current)
        ? 'unresolved'
        : 'skipped';
    }
    // A payment page may have been left open past recovery. Only the provider
    // can confirm an unpaid cancellation. A competing settlement still wins.
    const held = account?.reservation;
    const cutoff = account && access(account, now()).retention;
    if (account && held && cutoff != null && now() >= cutoff) {
      if (
        held.dispatchedAt !== undefined &&
        (await options.billing?.voidCheckout?.(key, held)) !== 'voided'
      )
        return 'unresolved';
      const result = await update(key, (current) => {
        if (
          !current ||
          current.version !== account.version ||
          current.reservation?.id !== held.id
        )
          return null;
        return { ...current, reservation: undefined };
      });
      return result.account?.reservation ? 'unresolved' : 'skipped';
    }
    const purchase = account?.purchase;
    if (!purchase) return 'skipped';
    if (ended(purchase)) return 'terminal';
    if (account.lifetime) return 'skipped';
    if (access(account, now()).state === 'grace')
      return refreshReminder(key, account);
    if (
      access(account, now()).state !== 'paid' &&
      !needsSubscriptionRefresh(account, now())
    )
      return 'skipped';
    const result = await refreshSubscription(key, purchase);
    const current = result.account;
    if (current?.purchase && ended(current.purchase)) return 'terminal';
    return current && needsSubscriptionRefresh(current, now())
      ? 'unresolved'
      : 'skipped';
  }

  async function checkout(
    key: string,
    email: string,
    body: Record<string, unknown> | undefined,
  ) {
    const billing = options.billing;
    if (!billing?.selling) {
      options.checkoutDiagnostic?.({
        stage: 'checkout-configuration',
        reason: 'selling-disabled',
      });
      throw new RequestError(503, 'Checkout is unavailable.');
    }
    const name = body?.offer;
    if (typeof name !== 'string' || !Object.hasOwn(offers, name))
      throw new RequestError(400, 'Choose a sync offer.');
    if (body?.mode === 'deferred')
      return earlyCheckout(key, email, body, name as OfferName);
    if (
      !body ||
      (body.mode === undefined
        ? Object.keys(body).length !== 1
        : body.mode !== 'immediate' ||
          body.firstChargeAt !== null ||
          body.dueTodayCents !== offers[name as OfferName].amount)
    )
      throw new RequestError(409, 'Confirm your checkout again.');
    const offer = billing.catalog[name as OfferName];
    if (!offer) {
      options.checkoutDiagnostic?.({
        stage: 'checkout-configuration',
        reason: 'offer-unavailable',
      });
      throw new RequestError(503, 'This offer is unavailable.');
    }
    const initial = await load(key);
    const original = initial?.account.purchase;
    if (original) {
      const state = access(initial.account, now()).state;
      if (state !== 'expired' && state !== 'checking-renewal')
        throw new RequestError(
          409,
          'Checkout opens when the current sync coverage ends.',
        );
      const { terminalVerified } = await refreshSubscription(key, original);
      if (!terminalVerified)
        throw new RequestError(
          409,
          'Paddle has not confirmed that earlier sync coverage has ended.',
        );
    }
    const allowed = (account: Account) =>
      checkoutEligible(account, now()) &&
      (account.purchase
        ? !!original && sameBinding(account.purchase, original)
        : !original);
    const reservation = { id: randomUUID(), offer, createdAt: now() };
    const row = await update(key, (account) => {
      if (!account) throw new RequestError(403, 'Set up this account first.');
      if (!account.trial && !account.purchase)
        throw new RequestError(409, 'Finish setup before opening checkout.');
      if (!allowed(account))
        throw new RequestError(
          409,
          'Checkout requires expired access and confirmation that the previous subscription has ended.',
        );
      const prior = account.reservation;
      if (!prior) return { ...account, reservation };
      if (prior.replacement) {
        if (!sameOffer(prior.replacement.offer, offer))
          throw new RequestError(
            409,
            'Scratchtree is confirming a checkout change.',
          );
        return null;
      }
      if (sameOffer(prior.offer, offer)) return null;
      if (prior.dispatchedAt === undefined) return { ...account, reservation };
      if (!billing.voidCheckout)
        throw new RequestError(
          409,
          'A different checkout is already in progress.',
        );
      return {
        ...account,
        reservation: { ...prior, replacement: reservation },
      };
    });
    let held = row.account!.reservation!;
    const replacement = held.replacement;
    if (replacement) {
      if ((await billing.voidCheckout?.(key, held)) !== 'voided')
        throw new RequestError(
          409,
          'Paddle is still confirming the earlier checkout. Try again.',
        );
      const previous = held;
      const switched = await update(key, (account) => {
        if (
          account?.reservation?.id !== previous.id ||
          account.reservation.replacement?.id !== replacement.id
        )
          return null;
        return { ...account, reservation: replacement };
      });
      if (switched.account?.reservation?.id !== replacement.id)
        throw new RequestError(
          409,
          'The checkout changed. Refresh your account.',
        );
      held = switched.account.reservation;
    }
    const handoff = async (link: Checkout) => {
      try {
        return await (options.paymentHandoff?.(
          key,
          email,
          link.transactionId,
          held.offer,
        ) ?? link.url);
      } catch (error) {
        options.checkoutDiagnostic?.({
          stage: 'payment-handoff',
          reason: 'handoff-failed',
        });
        throw error;
      }
    };
    if (held.checkout) return handoff(held.checkout);
    let sent = held;
    let result: Checkout | null;
    if (held.dispatchedAt !== undefined) {
      result = await billing.recover(key, held);
    } else {
      await billing.validateOffer?.(held.offer);
      const customerId = await billing.customer(email);
      sent = { ...held, customerId, dispatchedAt: now() };
      const dispatched = await update(key, (account) =>
        account?.reservation?.id === held.id &&
        account.reservation.dispatchedAt === undefined &&
        allowed(account)
          ? { ...account, reservation: sent }
          : null,
      );
      if (!dispatched.wrote)
        throw new RequestError(
          409,
          'Checkout is already being prepared. Try again.',
        );
      result = await billing.create(key, sent);
    }
    if (!result)
      throw new RequestError(
        503,
        'Paddle is still confirming the checkout. Try again.',
      );
    const approved = result;
    const saved = await update(key, (account) =>
      account?.reservation?.id === sent.id &&
      account.reservation.checkout === undefined
        ? {
            ...account,
            reservation: { ...account.reservation, checkout: approved },
          }
        : null,
    );
    const link =
      saved.account?.reservation?.id === sent.id
        ? saved.account.reservation.checkout
        : undefined;
    if (
      !link ||
      link.transactionId !== approved.transactionId ||
      saved.account?.reservation?.replacement
    )
      throw new RequestError(
        409,
        'The checkout changed. Refresh your account.',
      );
    return handoff(link);
  }

  async function processEvent(event: BillingEvent) {
    const billing = options.billing;
    if (!billing) throw new RequestError(503, 'Billing is unavailable.');
    const key = `events/${event.id}`;
    let previous = await options.store.read(key);
    if (!previous) {
      await options.store.write(key, { event, completed: false }, null);
      previous = await options.store.read(key);
    }
    if (!previous) throw new RequestError(503, 'Could not record the webhook.');
    const stored = previous.value as {
      event: BillingEvent;
      completed: boolean;
    };
    if (JSON.stringify(stored.event) !== JSON.stringify(event))
      throw new RequestError(409, 'Conflicting webhook event.');
    if (stored.completed) return;
    const settlement = await billing.settlement(
      event,
      async (key, reservationId) => {
        if (!isAccountKey(key) || !isReservationId(reservationId)) return;
        const row = await load(key);
        if (row?.account.reservation?.id === reservationId)
          return row.account.reservation.offer;
        if (row?.account.purchase?.reservationId === reservationId)
          return row.account.purchase.offer;
      },
    );
    if (settlement && isAccountKey(settlement.accountKey))
      await update(settlement.accountKey, (account) =>
        account ? applySettlement(account, settlement) : null,
      );
    await options.store.write(key, { event, completed: true }, previous.etag);
  }

  async function webhook(request: Request) {
    const billing = options.billing;
    if (!billing) throw new RequestError(503, 'Billing is unavailable.');
    const raw = await readText(request, 256 * 1024);
    const event = webhookEvent(
      raw,
      request.headers.get('Paddle-Signature') ?? '',
      billing.signatureSecret,
      now(),
    );
    if (event) await processEvent(event);
  }

  const handle = async (request: Request) => {
    const path = new URL(request.url).pathname;
    const route = path.match(
      /^\/api\/account\/(status|setup|ready|checkout|cancel-early|manage|webhook)$/,
    )?.[1];
    const origin = request.headers.get('Origin') ?? '';
    const headers = new Headers({
      'Cache-Control': 'no-store',
      Vary: 'Origin',
    });
    const json = (value: unknown, status = 200) =>
      Response.json(value, { status, headers });
    if (!route) return json({ error: 'Account action unavailable.' }, 404);
    if (route !== 'webhook') {
      if (!options.origins.has(origin))
        return json({ error: 'Origin is not allowed.' }, 403);
      headers.set('Access-Control-Allow-Origin', origin);
      headers.set(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type',
      );
      headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
      if (request.method === 'OPTIONS')
        return new Response(null, { status: 204, headers });
    }
    if (request.method !== 'POST')
      return json({ error: 'Method is not allowed.' }, 405);
    if (!options.enabled)
      return json({ error: 'Account service unavailable.' }, 503);
    try {
      if (route === 'webhook') {
        await webhook(request);
        return json({ received: true });
      }
      const token = request.headers
        .get('Authorization')
        ?.match(/^Bearer ([A-Za-z0-9._~+/=-]{1,8192})$/)?.[1];
      const identity = token && (await options.authenticate(token));
      if (!identity)
        throw new RequestError(401, 'Sign in to Scratchtree again.');
      const key = accountKey(
        options.databaseUrl,
        identity.subject,
        options.environment,
      );
      const grant = (account: Account, allowSchedule = true) =>
        accessStatus(
          account,
          identity,
          now(),
          options.billing?.selling === true,
          !!options.billing?.manage,
          options.billing?.early?.enabled === true &&
            !!options.paymentHandoff &&
            !!options.earlyHandoff,
          key,
          allowSchedule && !!options.billing?.early,
        );
      const syncGrant = (account: Account, allowSchedule = true) => ({
        ...grant(account, allowSchedule),
        ...(syncFormat && { syncFormat }),
      });
      if (route === 'status') {
        // Only an explicit account refresh needs an extra provider read during a paid term.
        const refresh =
          (await readSyncGrantRequest(request))?.refreshSubscription === true;
        const lifetime = identity.subject === options.lifetimeSubject;
        const reminderEmail =
          !lifetime && options.reminders?.accountKey === key
            ? identity.email
            : undefined;
        const result = await update(key, (account) => {
          if (account) {
            if (lifetime && !account.lifetime)
              return { ...account, lifetime: true, reminderEmail: undefined };
            if (reminderEmail && reminderEmail !== account.reminderEmail)
              return { ...account, reminderEmail };
            return null;
          }
          if (!lifetime && !options.signupAllowed(identity.subject))
            throw new RequestError(
              403,
              'This account is not enrolled for Scratchtree sync.',
            );
          return {
            seatSubject: lifetime ? undefined : identity.subject,
            setupUntil: now() + setupDuration,
            lifetime,
            reminderEmail,
            version: 0,
          };
        });
        let account = result.account!;
        if (
          account.seatSubject &&
          !account.lifetime &&
          ['setup', 'trial'].includes(access(account, now()).state)
        )
          options.seatChanged?.(key);
        if (account.reservation?.early) {
          try {
            account = await refreshEarly(key, account);
          } catch (error) {
            const latest = (await load(key))?.account ?? account;
            return json({
              ...syncGrant(latest, error instanceof TemporaryProviderError),
              ...(latest.reservation?.early && {
                firstChargeAt: null,
                earlyStatus:
                  latest.reservation.early.state === 'failed'
                    ? 'failed'
                    : 'unknown',
                canSubscribeEarly: false,
              }),
            });
          }
        }
        const purchase = account.purchase;
        if (
          purchase &&
          (needsSubscriptionRefresh(account, now()) ||
            (refresh && !account.lifetime && !ended(purchase)))
        ) {
          try {
            const refreshed = await refreshSubscription(key, purchase);
            if (refreshed.account) return json(syncGrant(refreshed.account));
          } catch {
            // Keep settled coverage and management available without promising an unverified renewal.
            if (refresh)
              return json({
                ...syncGrant(account),
                renewalStatus: 'unknown',
                renewsAt: null,
              });
          }
        }
        return json(syncGrant(account));
      }
      if (route === 'setup') {
        if (live || syncFormat) await readSyncGrantRequest(request);
        const result = await update(key, (account) => {
          if (!account || !setupOnly(account))
            throw new RequestError(
              409,
              'Setup cannot be restarted for this account.',
            );
          const startedAt = now();
          if (setupDeadline(account) > startedAt) return null;
          if (account.setupRetryUntil !== undefined)
            throw new RequestError(
              409,
              'The setup retry has expired. Contact Scratchtree support.',
            );
          return { ...account, setupRetryUntil: startedAt + setupDuration };
        });
        return json(syncGrant(result.account!));
      }
      if (route === 'manage') {
        const row = await load(key);
        const held = row?.account.reservation;
        if (
          held?.early &&
          now() >= held.early.end &&
          held.customerId &&
          held.early.subscriptionId &&
          options.billing?.manage
        )
          return json({
            url: await options.billing.manage(
              held.customerId,
              held.early.subscriptionId,
            ),
          });
        const purchase = row?.account.purchase;
        if (!purchase || !options.billing?.manage)
          throw new RequestError(404, 'A subscription was not found.');
        return json({
          url: await options.billing.manage(
            purchase.customerId,
            purchase.subscriptionId,
          ),
        });
      }
      const mediaType = request.headers
        .get('Content-Type')
        ?.split(';')[0]
        .trim()
        .toLowerCase();
      if (mediaType !== 'application/json')
        throw new RequestError(415, 'Use application/json.');
      const body = record(JSON.parse(await readText(request, 1024)));
      if (route === 'cancel-early') {
        let account = (await load(key))?.account;
        const held = account?.reservation;
        if (
          !account ||
          !held?.early ||
          held.id !== body?.id ||
          now() + cancellationLead >= held.early.end ||
          !options.billing?.early
        )
          throw new RequestError(409, 'Refresh your account before canceling.');
        if (!held.early.cancelRequested)
          account = await saveEarly(key, account, {
            ...held,
            early: { ...held.early, cancelRequested: true },
          });
        return json(grant(await refreshEarly(key, account)));
      }
      if (route === 'checkout')
        return json({ url: await checkout(key, identity.email, body) });
      const { libraryId, epoch } = body ?? {};
      if (
        libraryId !== identity.libraryId ||
        typeof epoch !== 'string' ||
        !epoch ||
        Buffer.byteLength(epoch) > 128
      )
        throw new RequestError(400, 'Invalid library confirmation.');
      const tagged = body && Object.hasOwn(body, 'catalog');
      if (syncFormat && !tagged) throw incompatibleSync();
      if (records && record(body?.catalog)?.version !== 2)
        throw incompatibleSync();
      const catalog = tagged
        ? readCatalogProof(body, records ? 2 : 1)
        : undefined;
      const verifyCatalogReady = options.verifyCatalogReady;
      if (tagged && (!catalog || !verifyCatalogReady))
        throw new RequestError(400, 'Invalid library confirmation.');
      const readyGrant = records ? syncGrant : grant;
      const row = await load(key);
      if (row?.account.trial || row?.account.lifetime || row?.account.purchase)
        return json(readyGrant(row.account));
      if (
        !row ||
        !setupOnly(row.account) ||
        setupDeadline(row.account) <= now() ||
        !(await (catalog && verifyCatalogReady
          ? verifyCatalogReady(token, identity, epoch, catalog)
          : options.verifyReady(token, identity, libraryId, epoch)))
      )
        throw new RequestError(409, 'The verified library is not ready.');
      const result = await update(key, (account) => {
        if (account?.trial || account?.lifetime || account?.purchase)
          return null;
        const startedAt = now();
        if (
          !account ||
          !setupOnly(account) ||
          setupDeadline(account) <= startedAt
        )
          throw new RequestError(409, 'Setup has ended.');
        return {
          ...account,
          trial: {
            ...newTrial(startedAt),
            libraryId,
            epoch,
          },
        };
      });
      return json(readyGrant(result.account!));
    } catch (error) {
      if (error instanceof RequestError)
        return json({ error: error.message }, error.status);
      if (error instanceof SyntaxError)
        return json({ error: 'Invalid request body.' }, 400);
      return json({ error: 'Account service unavailable. Try again.' }, 503);
    }
  };
  return Object.assign(handle, {
    seatPlan,
    processEvent,
    refreshDueAccount,
    pendingDeadline,
    prepareEarly,
  });
}
