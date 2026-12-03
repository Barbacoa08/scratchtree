import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';

const day = 86_400_000;
const setupDuration = 60 * 60_000;
const trialDuration = 30 * day;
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
  customerId?: string;
  dispatchedAt?: number;
  checkout?: Checkout;
  replacement?: CheckoutReservation;
}
interface Checkout {
  transactionId: string;
  url: string;
}
interface PaidPeriod {
  reservationId: string;
  firstTransactionId: string;
  transactionId: string;
  subscriptionId: string;
  customerId: string;
  periodStart: number;
  periodEnd: number;
  offer: Offer;
  collectible: boolean;
  occurredAt: number;
  subscriptionObservedAt?: number;
  subscriptionTerminal?: boolean;
  renewalFailure?: { transactionId: string; start: number; firstAt: number };
  revokedAt?: number;
}
interface Account {
  version: number;
  setupUntil: number;
  setupRetryUntil?: number;
  trial?: { startedAt: number; libraryId: string; epoch: string };
  lifetime?: boolean;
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
}
type SubscriptionBinding = Pick<
  PaidPeriod,
  'subscriptionId' | 'customerId' | 'reservationId' | 'offer'
>;
export interface SubscriptionObservation {
  collectible: boolean;
  terminal: boolean;
  observedAt: number;
}
export interface Billing {
  selling: boolean;
  catalog: Catalog;
  signatureSecret: string;
  validateOffer?(offer: Offer): Promise<void>;
  customer(email: string): Promise<string>;
  inspectSubscription?(
    key: string,
    purchase: SubscriptionBinding,
  ): Promise<SubscriptionObservation | null>;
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
interface AccountOptions {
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
  billing?: Billing;
  checkoutDiagnostic?: (entry: {
    stage: 'checkout-configuration' | 'payment-handoff';
    reason: 'selling-disabled' | 'offer-unavailable' | 'handoff-failed';
  }) => void;
  paymentHandoff?: (
    accountKey: string,
    email: string,
    transactionId: string,
    offer: Offer,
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
const trialEnd = (account: Account) =>
  account.trial ? account.trial.startedAt + trialDuration : 0;
const iso = (millis: number | null) =>
  millis === null ? null : new Date(millis).toISOString();
const sameOffer = (a: Offer, b: Offer) =>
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

export function accountKey(databaseUrl: string, subject: string) {
  return createHash('sha256')
    .update(JSON.stringify(['scratchtree', 'sandbox', databaseUrl, subject]))
    .digest('hex');
}

function access(account: Account, now: number) {
  const endOfTrial = trialEnd(account);
  const purchase = account.purchase;
  const endOfPaid = purchase
    ? Math.min(purchase.revokedAt ?? purchase.periodEnd, purchase.periodEnd)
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
  if (!cutoff && setupDeadline(account) > now)
    return {
      state: 'setup',
      deadline: setupDeadline(account),
      retention: null,
    };
  if (purchase?.collectible && purchase.revokedAt === undefined)
    return { state: 'checking-renewal', deadline: cutoff, retention: null };
  return {
    state: 'expired',
    deadline: cutoff || setupDeadline(account),
    retention:
      cutoff && (!purchase || purchase.subscriptionTerminal === true)
        ? cutoff + cloudRetentionDuration
        : null,
  };
}

const checkoutEligible = (account: Account, state: string) =>
  state === 'expired' &&
  (!account.purchase || account.purchase.subscriptionTerminal === true) &&
  !!(account.trial || account.purchase);

function accessStatus(
  account: Account,
  identity: Identity,
  now: number,
  selling: boolean,
) {
  const { state, deadline, retention } = access(account, now);
  const purchase = account.purchase;
  const plan =
    purchase &&
    (Object.keys(offers) as OfferName[]).find(
      (name) =>
        offers[name].amount === purchase.offer.amount &&
        offers[name].interval === purchase.offer.interval,
    );
  return {
    subject: identity.subject,
    email: identity.email,
    state,
    offer: plan ?? null,
    canManage: !!purchase,
    canResumeSetup:
      state === 'expired' &&
      setupOnly(account) &&
      account.setupRetryUntil === undefined,
    setupEndsAt: iso(setupOnly(account) ? setupDeadline(account) : null),
    canCheckout: selling && checkoutEligible(account, state),
    subscriptionCollectible: purchase?.collectible === true,
    renewsAt: iso(purchase?.collectible ? purchase.periodEnd : null),
    paymentFailedAt: iso(purchase?.renewalFailure?.firstAt ?? null),
    canSync: state !== 'expired' && state !== 'checking-renewal',
    accessUntil: iso(deadline),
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
): BillingEvent {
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
  const event = parseBillingEvent(JSON.parse(raw));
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
  const exactCheckout =
    q?.id === settlement.reservationId &&
    q.customerId === settlement.customerId &&
    q.dispatchedAt !== undefined &&
    sameOffer(q.offer, settlement.offer) &&
    (!q.checkout || q.checkout.transactionId === settlement.transactionId);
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
  };
  const updated =
    sameSubscription && newerSubscription
      ? { ...current, ...subscription }
      : undefined;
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
          ...current,
          ...subscription,
          revokedAt: revoked
            ? (current.revokedAt ?? settlement.occurredAt)
            : undefined,
          occurredAt: settlement.occurredAt,
        };
        break;
      }
      if (sameSubscription && settlement.periodEnd <= current.periodEnd) break;
      if (
        !sameSubscription &&
        current &&
        (current.subscriptionTerminal !== true ||
          (current.periodEnd > settlement.periodStart &&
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
        occurredAt: settlement.occurredAt,
        revokedAt:
          settlement.kind === 'revoked' ? settlement.occurredAt : undefined,
      };
      break;
    }
    case 'failure': {
      if (
        !sameSubscription ||
        current.revokedAt !== undefined ||
        settlement.periodStart !== current.periodEnd ||
        settlement.occurredAt < current.periodEnd
      )
        break;
      const prior = current.renewalFailure;
      if (prior && prior.firstAt <= settlement.occurredAt) break;
      purchase = {
        ...current,
        ...subscription,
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

export function createAccountService(options: AccountOptions) {
  const now = options.now ?? Date.now;
  const load = async (key: string) => {
    const row = await options.store.read(`accounts/${key}`);
    return row ? { tag: row.etag, account: row.value as Account } : null;
  };
  const save = (key: string, account: Account, tag: string | null) =>
    options.store.write(`accounts/${key}`, account, tag);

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
      if (await save(key, account, row?.tag ?? null))
        return { account, wrote: true };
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
    const result = await update(key, (account) => {
      const current = account?.purchase;
      if (!account || !current || !sameBinding(current, original)) return null;
      const observedAt = current.subscriptionObservedAt ?? 0;
      if (
        fresh.observedAt < observedAt ||
        (fresh.observedAt === observedAt &&
          current.subscriptionTerminal !== undefined)
      )
        return null;
      return {
        ...account,
        purchase: {
          ...current,
          collectible: fresh.collectible,
          subscriptionTerminal: fresh.terminal,
          subscriptionObservedAt: fresh.observedAt,
        },
      };
    });
    return { fresh, account: result.account };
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
      const { fresh } = await refreshSubscription(key, original);
      if (!fresh.terminal)
        throw new RequestError(
          409,
          'End the existing subscription before starting a new checkout.',
        );
    }
    const allowed = (account: Account) =>
      checkoutEligible(account, access(account, now()).state) &&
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
    await processEvent(event);
  }

  const handle = async (request: Request) => {
    const path = new URL(request.url).pathname;
    const route = path.match(
      /^\/api\/account\/(status|setup|ready|checkout|manage|webhook)$/,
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
      const key = accountKey(options.databaseUrl, identity.subject);
      const grant = (account: Account) =>
        accessStatus(
          account,
          identity,
          now(),
          options.billing?.selling === true,
        );
      if (route === 'status') {
        const lifetime = identity.subject === options.lifetimeSubject;
        const result = await update(key, (account) => {
          if (account)
            return lifetime && !account.lifetime
              ? { ...account, lifetime: true }
              : null;
          if (!lifetime && !options.signupAllowed(identity.subject))
            throw new RequestError(
              403,
              'This account is not enrolled for Scratchtree sync.',
            );
          return { setupUntil: now() + setupDuration, lifetime, version: 0 };
        });
        const account = result.account!;
        const purchase = account.purchase;
        if (purchase && purchase.subscriptionTerminal === undefined) {
          const { state } = access(account, now());
          if (state === 'expired' || state === 'checking-renewal') {
            try {
              const refreshed = await refreshSubscription(key, purchase);
              if (refreshed.account) return json(grant(refreshed.account));
            } catch {
              // Keep account management available while provider confirmation is unavailable.
            }
          }
        }
        return json(grant(account));
      }
      if (route === 'setup') {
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
        return json(grant(result.account!));
      }
      if (route === 'manage') {
        const row = await load(key);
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
      const row = await load(key);
      if (row?.account.trial || row?.account.lifetime || row?.account.purchase)
        return json(grant(row.account));
      if (
        !row ||
        !setupOnly(row.account) ||
        setupDeadline(row.account) <= now() ||
        !(await options.verifyReady(token, identity, libraryId, epoch))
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
        return { ...account, trial: { startedAt, libraryId, epoch } };
      });
      return json(grant(result.account!));
    } catch (error) {
      if (error instanceof RequestError)
        return json({ error: error.message }, error.status);
      if (error instanceof SyntaxError)
        return json({ error: 'Invalid request body.' }, 400);
      return json({ error: 'Account service unavailable. Try again.' }, 503);
    }
  };
  return Object.assign(handle, { processEvent });
}
