import {
  paymentPage as resolvePaymentPage,
  paddleEnvironment,
  type BillingEnvironment,
} from './environment';
import { earlyPaddle, type EarlyBilling } from './early';
import {
  isAccountKey,
  InvalidBillingLocation,
  TemporaryProviderError,
  isReservationId,
  parseBillingEvent,
  providerId,
  readText,
  record,
  type Billing,
  type BillingEvent,
  type Catalog,
  type Offer,
  type Reservation,
  type SubscriptionObservation,
  type TerminalTransaction,
} from './service';

const completedEvents = new Set([
  'transaction.completed',
  'transaction.canceled',
  'transaction.payment_failed',
  'transaction.past_due',
]);
const subscriptionEvents = new Set([
  'subscription.updated',
  'subscription.canceled',
  'subscription.paused',
  'subscription.resumed',
]);
const adjustmentEvents = new Set(['adjustment.created', 'adjustment.updated']);

const paddleCodes = new Set([
  'authentication_malformed',
  'authentication_missing',
  'bad_gateway',
  'bad_request',
  'checkout_url_domain_not_approved',
  'conflict',
  'customer_already_exists',
  'customer_email_domain_not_allowed',
  'customer_email_invalid',
  'entity_archived',
  'forbidden',
  'internal_error',
  'invalid_access_token',
  'invalid_field',
  'invalid_json',
  'invalid_token',
  'not_available_in_sandbox',
  'not_found',
  'paddle_billing_not_enabled',
  'service_unavailable',
  'too_many_requests',
  'transaction_checkout_url_domain_is_not_approved',
  'transaction_creation_blocked',
  'transaction_default_checkout_url_not_set',
  'transaction_invalid_status_change',
  'transaction_price_not_found',
  'transaction_product_not_found',
]);

type Stage =
  | 'price-check'
  | 'customer-lookup'
  | 'customer-read'
  | 'customer-create'
  | 'transaction-create'
  | 'transaction-void'
  | 'transaction-recovery'
  | 'transaction-read'
  | 'subscription-read'
  | 'adjustment-read'
  | 'event-read'
  | 'portal-session'
  | 'configuration';
type Reason =
  | 'provider-response'
  | 'provider-transport'
  | 'invalid-response'
  | 'api-url'
  | 'environment-config'
  | 'quote-mismatch'
  | 'checkout-mismatch'
  | 'checkout-link-mismatch'
  | 'customer-mismatch'
  | 'customer-ambiguous'
  | 'customer-missing'
  | 'recovery-ambiguous'
  | 'recovery-no-match'
  | 'recovery-unsettled';
interface Diagnostic {
  stage: Stage;
  reason: Reason;
  httpStatus?: number;
  paddleCode?: string;
}
function stageOf(url: URL, write: boolean): Stage {
  const [, resource, id] = url.pathname.split('/');
  switch (resource) {
    case 'prices':
      return 'price-check';
    case 'customers':
      return id
        ? write
          ? 'portal-session'
          : 'customer-read'
        : write
          ? 'customer-create'
          : 'customer-lookup';
    case 'transactions':
      return write
        ? 'transaction-create'
        : id
          ? 'transaction-read'
          : 'transaction-recovery';
    case 'subscriptions':
      return 'subscription-read';
    case 'adjustments':
      return 'adjustment-read';
    case 'events':
      return 'event-read';
    default:
      return 'configuration';
  }
}
async function verifiedErrorCode(response: Response) {
  try {
    const error = record(
      record(JSON.parse(await readText(response, 8192)))?.error,
    );
    const code = error?.code;
    if (typeof code === 'string' && paddleCodes.has(code)) return code;
  } catch {
    // Unrecognized, incomplete, or oversized errors have only a status diagnostic.
  }
}

interface PaddleOptions {
  environment?: BillingEnvironment;
  early?: Pick<EarlyBilling, 'enabled' | 'catalog'>;
  key: string;
  checkoutUrl?: string;
  catalog: Catalog;
  diagnostic?: (event: Diagnostic) => void;
  fetch?: typeof fetch;
}

function matchesItem(value: unknown, offer: Offer) {
  if (!Array.isArray(value) || value.length !== 1) return false;
  const item = record(value[0]);
  const price = record(item?.price);
  const trial = record(price?.trial_period);
  const limits = record(price?.quantity);
  const unit = record(price?.unit_price);
  const cadence = record(price?.billing_cycle);
  return (
    item?.quantity === 1 &&
    price?.id === offer.priceId &&
    price.product_id === offer.productId &&
    price.tax_mode === 'internal' &&
    (offer.cardless
      ? trial?.interval === 'month' &&
        trial.frequency === 1 &&
        trial.requires_payment_method === false &&
        limits?.minimum === 1 &&
        limits.maximum === 1 &&
        (!price.unit_price_overrides ||
          (Array.isArray(price.unit_price_overrides) &&
            !price.unit_price_overrides.length))
      : price.trial_period === null) &&
    unit?.amount === String(offer.amount) &&
    unit.currency_code === 'USD' &&
    cadence?.frequency === 1 &&
    cadence.interval === offer.interval
  );
}

function amount(value: unknown) {
  return typeof value === 'string' && /^\d{1,9}$/.test(value)
    ? Number(value)
    : NaN;
}

function matchesTotals(value: unknown, offer: Offer) {
  const totals = record(record(value)?.totals);
  return (
    totals?.currency_code === 'USD' &&
    amount(totals.total) === offer.amount &&
    amount(totals.grand_total) === offer.amount &&
    amount(totals.discount) === 0 &&
    amount(totals.subtotal) + amount(totals.tax) === offer.amount
  );
}

const timestamp = (value: unknown) =>
  typeof value === 'string' ? Date.parse(value) : NaN;
function period(value: unknown) {
  const dates = record(value);
  const periodStart = timestamp(dates?.starts_at);
  const periodEnd = timestamp(dates?.ends_at);
  return Number.isFinite(periodStart) && periodEnd > periodStart
    ? { periodStart, periodEnd }
    : undefined;
}

function firstFailedAttempt(value: unknown, start: number, notifiedAt: number) {
  let first: number | undefined;
  if (Array.isArray(value)) {
    for (const row of value) {
      const payment = record(row);
      const attempted = timestamp(payment?.created_at);
      if (
        payment?.status === 'error' &&
        attempted >= start &&
        attempted <= notifiedAt &&
        (first === undefined || attempted < first)
      )
        first = attempted;
    }
  }
  return first;
}

function approvedAdjustments(value: unknown, charged: number) {
  // A successful chargeback revokes coverage until the net dispute is reversed.
  let refunded = 0;
  let disputed = 0;
  const effects = new Map<number, { refunded: number; disputed: number }>();
  if (value !== undefined && value !== null && !Array.isArray(value))
    throw Error('Invalid adjustment data.');
  for (const item of (value ?? []) as unknown[]) {
    const adjustment = record(item);
    if (
      adjustment?.status !== 'approved' ||
      !['refund', 'credit', 'chargeback', 'chargeback_reverse'].includes(
        String(adjustment.action),
      )
    )
      continue;
    const total = amount(record(adjustment.totals)?.total);
    if (!Number.isFinite(total)) throw Error('Invalid adjustment amount.');
    const observedAt = timestamp(adjustment.updated_at);
    const effect = effects.get(observedAt) ?? { refunded: 0, disputed: 0 };
    if (adjustment.action === 'chargeback') {
      disputed += total;
      effect.disputed += total;
    } else if (adjustment.action === 'chargeback_reverse') {
      disputed -= total;
      effect.disputed -= total;
    } else {
      refunded += total;
      effect.refunded += total;
    }
    effects.set(observedAt, effect);
  }
  const revoked = disputed > 0 || refunded >= charged;
  let revokedAt: number | undefined;
  if (revoked && !effects.has(NaN)) {
    refunded = 0;
    disputed = 0;
    for (const [time, effect] of [...effects].sort(([a], [b]) => a - b)) {
      refunded += effect.refunded;
      disputed += effect.disputed;
      revokedAt =
        disputed > 0 || refunded >= charged ? (revokedAt ?? time) : undefined;
    }
  }
  return { revoked, revokedAt };
}

function proration(transaction: Record<string, unknown>, allowZero = false) {
  return [transaction.items, record(transaction.details)?.line_items].some(
    (items) =>
      Array.isArray(items) &&
      items.some((item) => {
        const value = record(item)?.proration;
        return value != null && !(allowZero && record(value)?.rate === '0');
      }),
  );
}

function paymentMethodChange(row: Record<string, unknown>) {
  const totals = record(record(row.details)?.totals);
  return (
    row.origin === 'subscription_payment_method_change' &&
    totals?.currency_code === 'USD' &&
    ['subtotal', 'tax', 'discount', 'total', 'grand_total'].every(
      (field) => amount(totals[field]) === 0,
    ) &&
    (row.adjustments == null ||
      (Array.isArray(row.adjustments) && row.adjustments.length === 0)) &&
    Array.isArray(row.payments) &&
    row.payments.every((payment) => amount(record(payment)?.amount) === 0) &&
    !proration(row, true)
  );
}

function terminalTransaction(
  row: Record<string, unknown>,
  dates: { periodStart: number; periodEnd: number },
  transactionId: string,
  offer: Offer,
): TerminalTransaction | null | false {
  const fields = { ...dates, transactionId };
  if (row.status === 'completed') {
    const { revoked, revokedAt } = approvedAdjustments(
      row.adjustments,
      offer.amount,
    );
    if (revoked && revokedAt === undefined) return null;
    return { ...fields, kind: 'paid', revokedAt };
  }
  if (row.status !== 'past_due' && row.status !== 'canceled') return null;
  const firstAt = firstFailedAttempt(row.payments, dates.periodStart, Infinity);
  if (firstAt !== undefined) return { ...fields, kind: 'failure', firstAt };
  return row.status === 'canceled' &&
    Array.isArray(row.payments) &&
    row.payments.length === 0
    ? false
    : null;
}

// A canceled subscription may retain a past-due first invoice. Only a
// terminal set of attempts proves that it cannot fund another paid period.
function terminalFirstFailure(
  row: Record<string, unknown>,
  offer: Offer,
  end: number,
  canceledAt: number,
) {
  const dates = period(row.billing_period);
  if (
    !dates ||
    dates.periodStart !== end ||
    !Number.isFinite(canceledAt) ||
    !matchesTotals(row.details, offer) ||
    proration(row) ||
    !Array.isArray(row.payments)
  )
    return false;
  if (row.status === 'canceled' && !row.payments.length) return true;
  return (
    (row.status === 'past_due' || row.status === 'canceled') &&
    firstFailedAttempt(row.payments, end, canceledAt) !== undefined &&
    row.payments.every((value) => {
      const attempt = record(value);
      const at = timestamp(attempt?.created_at);
      return (
        ['error', 'canceled', 'dropped'].includes(String(attempt?.status)) &&
        at >= end &&
        at <= canceledAt
      );
    })
  );
}

export function createPaddleBilling(options: PaddleOptions) {
  function reject(stage: Stage, reason: Reason): never {
    options.diagnostic?.({ stage, reason });
    if (reason === 'provider-transport')
      throw new TemporaryProviderError('Paddle checkout validation failed.');
    throw Error('Paddle checkout validation failed.');
  }
  const environment = options.environment ?? 'sandbox';
  const {
    api,
    portal: portalOrigin,
    keyPrefix,
  } = paddleEnvironment[environment];
  if (!options.key.startsWith(keyPrefix))
    reject('configuration', 'environment-config');
  const appCheckout = resolvePaymentPage(options.checkoutUrl, environment);
  // Paddle-generated transaction links carry _ptxn, whereas the app's
  // checkout accepts only the short-lived Scratchtree handoff.
  const paymentPage = appCheckout && new URL('/pay/', appCheckout);
  if (options.checkoutUrl && !paymentPage)
    reject('configuration', 'environment-config');
  function metadata(value: unknown) {
    const data = record(value);
    if (
      data?.product !== 'scratchtree' ||
      data.environment !== environment ||
      !isAccountKey(data.account_key) ||
      !isReservationId(data.reservation_id)
    )
      return;
    return { accountKey: data.account_key, reservationId: data.reservation_id };
  }

  const send = options.fetch ?? fetch;
  async function request(path: string, body?: unknown, patch?: 'PATCH') {
    const url = new URL(path, api);
    const stage = patch ? 'transaction-void' : stageOf(url, body !== undefined);
    if (url.origin !== api) reject(stage, 'api-url');
    let response: Response;
    try {
      response = await send(url, {
        method: patch ?? (body === undefined ? 'GET' : 'POST'),
        headers: {
          Authorization: `Bearer ${options.key}`,
          'Content-Type': 'application/json',
          'Paddle-Version': '1',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(3500),
      });
    } catch {
      return reject(stage, 'provider-transport');
    }
    if (!response.ok) {
      const paddleCode = await verifiedErrorCode(response);
      options.diagnostic?.({
        stage,
        reason: 'provider-response',
        httpStatus: response.status,
        ...(paddleCode ? { paddleCode } : {}),
      });
      if (
        body &&
        url.pathname.endsWith('/addresses') &&
        response.status === 400 &&
        (paddleCode === 'invalid_field' || paddleCode === 'bad_request')
      )
        throw new InvalidBillingLocation();
      if (response.status === 429 || response.status >= 500)
        throw new TemporaryProviderError('Paddle request failed.');
      throw Error('Paddle request failed.');
    }
    try {
      return record(await response.json());
    } catch {
      return reject(stage, 'invalid-response');
    }
  }
  const one = async (path: string, body?: unknown, patch?: 'PATCH') => {
    const data = record((await request(path, body, patch))?.data);
    if (!data)
      return reject(
        patch
          ? 'transaction-void'
          : stageOf(new URL(path, api), body !== undefined),
        'invalid-response',
      );
    return data;
  };
  async function list(path: string, strict = false) {
    const data: Record<string, unknown>[] = [];
    let next: string | undefined = path;
    for (let page = 0; next && page < 3; page++) {
      const response = await request(next);
      if (!Array.isArray(response?.data))
        throw Error('Invalid Paddle resource list.');
      for (const item of response.data) {
        const row = record(item);
        if (!row) throw Error('Invalid Paddle resource.');
        data.push(row);
      }
      const pagination = record(record(response.meta)?.pagination);
      if (strict && typeof pagination?.has_more !== 'boolean')
        throw Error('Incomplete Paddle history.');
      if (pagination?.has_more === true && typeof pagination.next !== 'string')
        throw Error('Invalid Paddle pagination.');
      next =
        pagination?.has_more === true ? (pagination.next as string) : undefined;
    }
    if (next) throw Error('Paddle recovery exceeded the bounded search.');
    return data;
  }
  function boundCheckout(
    row: Record<string, unknown>,
    key: string,
    reservation: Reservation,
  ) {
    const binding = metadata(row.custom_data);
    return providerId(row.id, 'txn') &&
      row.customer_id === reservation.customerId &&
      row.origin === 'api' &&
      row.currency_code === 'USD' &&
      row.collection_mode === 'automatic' &&
      binding?.accountKey === key &&
      binding.reservationId === reservation.id &&
      matchesItem(row.items, reservation.offer)
      ? row.id
      : undefined;
  }
  function unpaidTransaction(row: Record<string, unknown>) {
    return (
      row.subscription_id === null &&
      Array.isArray(row.payments) &&
      row.payments.every((payment) => record(payment)?.status === 'error')
    );
  }
  function checkout(
    row: Record<string, unknown>,
    key: string,
    reservation: Reservation,
    stage: Stage,
  ) {
    if (!paymentPage) return reject(stage, 'environment-config');
    const transactionId = boundCheckout(row, key, reservation);
    const rawUrl = record(row.checkout)?.url;
    if (!transactionId || typeof rawUrl !== 'string')
      return reject(stage, 'checkout-mismatch');
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return reject(stage, 'checkout-link-mismatch');
    }
    // A Sandbox draft may have reached Paddle before its response was saved.
    // Only recover that exact bound draft, never create on the old path.
    const previousSandboxPath =
      environment === 'sandbox' &&
      stage === 'transaction-recovery' &&
      url.pathname === appCheckout?.pathname;
    if (
      url.origin !== paymentPage.origin ||
      (url.pathname !== paymentPage.pathname && !previousSandboxPath) ||
      url.username ||
      url.password ||
      url.hash ||
      url.searchParams.size !== 1 ||
      url.searchParams.get('_ptxn') !== transactionId
    )
      return reject(stage, 'checkout-link-mismatch');
    if (previousSandboxPath) url.pathname = paymentPage.pathname;
    return { transactionId, url: url.href };
  }
  async function customer(email: string) {
    const lookup = async () => {
      const rows = await list(`/customers?${new URLSearchParams({ email })}`);
      if (rows.length > 1)
        return reject('customer-lookup', 'customer-ambiguous');
      const row = rows[0];
      if (!row) return undefined;
      if (row.email !== email || !providerId(row.id, 'ctm'))
        return reject('customer-lookup', 'customer-mismatch');
      return row.id;
    };
    const found = await lookup();
    if (found) return found;
    try {
      const row = await one('/customers', { email });
      if (row.email !== email || !providerId(row.id, 'ctm'))
        return reject('customer-create', 'customer-mismatch');
      return row.id;
    } catch (error) {
      // Two devices can verify the same address, or Paddle can acknowledge after a timeout.
      const recovered = await lookup();
      if (recovered) return recovered;
      throw error;
    }
  }
  function observation(
    sub: Record<string, unknown>,
  ): SubscriptionObservation | null {
    const status = sub.status;
    const observedAt = timestamp(sub.updated_at);
    if (
      typeof status !== 'string' ||
      !['active', 'past_due', 'paused', 'canceled', 'trialing'].includes(
        status,
      ) ||
      !Number.isFinite(observedAt)
    )
      return null;
    const change = record(sub.scheduled_change);
    const collecting =
      change?.action !== 'cancel' && change?.action !== 'pause';
    const dates =
      status === 'active' ? period(sub.current_billing_period) : undefined;
    const expectedEnd = timestamp(
      !collecting && sub.next_billed_at === null
        ? change?.effective_at
        : sub.next_billed_at,
    );
    const billingPeriod =
      dates?.periodEnd === expectedEnd &&
      (collecting || expectedEnd === timestamp(change?.effective_at))
        ? dates
        : undefined;
    const canceledAt = status === 'canceled' ? timestamp(sub.canceled_at) : NaN;
    return {
      collectible: collecting && (status === 'active' || status === 'past_due'),
      terminal: status === 'canceled',
      observedAt,
      ...(billingPeriod && { billingPeriod }),
      ...(change?.action === 'cancel' &&
        billingPeriod && {
          scheduledCancellationPeriod: billingPeriod,
        }),
      ...(Number.isFinite(canceledAt) &&
        canceledAt <= observedAt && { canceledAt }),
    };
  }
  async function readSubscription(
    subscriptionId: string,
    quote: Parameters<Billing['settlement']>[1],
  ) {
    if (!providerId(subscriptionId, 'sub')) return null;
    const sub = await one(`/subscriptions/${subscriptionId}`);
    const binding = metadata(sub.custom_data);
    const observed = observation(sub);
    if (
      !binding ||
      !observed ||
      sub.id !== subscriptionId ||
      !providerId(sub.customer_id, 'ctm')
    )
      return null;
    const offer = await quote(binding.accountKey, binding.reservationId);
    if (
      !offer ||
      !matchesItem(sub.items, offer) ||
      sub.currency_code !== 'USD' ||
      sub.collection_mode !== 'automatic'
    )
      return null;
    return {
      ...binding,
      customerId: sub.customer_id,
      subscriptionId,
      offer,
      observed,
      pastDuePeriod:
        sub.status === 'past_due' &&
        record(sub.billing_cycle)?.interval === offer.interval &&
        record(sub.billing_cycle)?.frequency === 1
          ? period(sub.current_billing_period)
          : undefined,
    };
  }
  async function settleSubscription(
    event: BillingEvent,
    quote: Parameters<Billing['settlement']>[1],
  ) {
    const snapshot = await readSubscription(event.resource, quote);
    if (!snapshot) return null;
    const { observed, ...binding } = snapshot;
    return {
      ...binding,
      kind: 'subscription' as const,
      transactionId: '',
      periodStart: 0,
      periodEnd: 0,
      collectible: observed.collectible,
      subscriptionTerminal: observed.terminal,
      occurredAt: event.occurredAt,
      subscriptionObservedAt: observed.observedAt,
      ...(observed.billingPeriod && {
        subscriptionBillingPeriod: observed.billingPeriod,
      }),
      ...(observed.scheduledCancellationPeriod && {
        scheduledCancellationPeriod: observed.scheduledCancellationPeriod,
      }),
    };
  }
  async function settlement(
    event: BillingEvent,
    quote: Parameters<Billing['settlement']>[1],
  ) {
    if (subscriptionEvents.has(event.type))
      return settleSubscription(event, quote);
    let transactionId = event.resource;
    if (adjustmentEvents.has(event.type) && providerId(event.resource, 'adj')) {
      const adjustment = await one(`/adjustments/${event.resource}`);
      if (
        adjustment.id !== event.resource ||
        !providerId(adjustment.transaction_id, 'txn')
      )
        return null;
      transactionId = adjustment.transaction_id;
    } else if (!completedEvents.has(event.type)) return null;
    if (!providerId(transactionId, 'txn')) return null;
    const transaction = await one(
      `/transactions/${transactionId}?include=adjustments`,
    );
    const { customer_id, subscription_id } = transaction;
    const binding = metadata(transaction.custom_data);
    if (
      !binding ||
      transaction.id !== transactionId ||
      !providerId(customer_id, 'ctm') ||
      !['api', 'subscription_recurring'].includes(String(transaction.origin)) ||
      transaction.currency_code !== 'USD' ||
      transaction.collection_mode !== 'automatic'
    )
      return null;
    const offer = await quote(binding.accountKey, binding.reservationId);
    if (
      !offer ||
      !matchesItem(transaction.items, offer) ||
      (offer.cardless && transaction.origin !== 'subscription_recurring')
    )
      return null;
    if (
      event.type === 'transaction.canceled' &&
      transaction.status === 'canceled' &&
      transaction.origin === 'api' &&
      unpaidTransaction(transaction)
    ) {
      return {
        ...binding,
        kind: 'checkout-canceled' as const,
        customerId: customer_id,
        transactionId,
        subscriptionId: '',
        periodStart: 0,
        periodEnd: 0,
        offer,
        collectible: false,
        occurredAt: event.occurredAt,
      };
    }
    if (
      !providerId(subscription_id, 'sub') ||
      !matchesTotals(transaction.details, offer) ||
      proration(transaction)
    )
      return null;
    const sub = await one(`/subscriptions/${subscription_id}`);
    const subBinding = metadata(sub.custom_data);
    const cadence = record(sub.billing_cycle);
    const observed = observation(sub);
    if (
      !observed ||
      sub.id !== subscription_id ||
      sub.customer_id !== customer_id ||
      sub.currency_code !== 'USD' ||
      sub.collection_mode !== 'automatic' ||
      subBinding?.accountKey !== binding.accountKey ||
      subBinding.reservationId !== binding.reservationId ||
      cadence?.interval !== offer.interval ||
      cadence.frequency !== 1 ||
      !matchesItem(sub.items, offer)
    )
      return null;
    let dates = period(transaction.billing_period);
    if (
      !dates &&
      transaction.billing_period === null &&
      transaction.status === 'completed' &&
      transaction.origin === 'api'
    ) {
      // Initial checkouts can have a null transaction period. Accept the
      // subscription period only if the initial charge matches its opening.
      const initial = period(sub.current_billing_period);
      const billedAt = timestamp(transaction.billed_at);
      if (initial && Math.abs(billedAt - initial.periodStart) < 10 * 60_000)
        dates = initial;
    }
    if (!dates) return null;
    const current = period(sub.current_billing_period);
    const recurringStart =
      transaction.origin === 'subscription_recurring' &&
      current?.periodStart === dates.periodStart;
    const fields = {
      ...binding,
      ...dates,
      offer,
      transactionId,
      subscriptionId: subscription_id,
      customerId: customer_id,
      collectible: observed.collectible,
      subscriptionTerminal: observed.terminal,
      occurredAt: event.occurredAt,
      subscriptionObservedAt: observed.observedAt,
      ...(observed.billingPeriod && {
        subscriptionBillingPeriod: observed.billingPeriod,
      }),
      ...(observed.scheduledCancellationPeriod && {
        scheduledCancellationPeriod: observed.scheduledCancellationPeriod,
      }),
    };
    if (transaction.status === 'completed')
      return {
        ...fields,
        ...(recurringStart &&
          sub.status === 'active' && { confirmedRecurringTerm: true }),
        kind: approvedAdjustments(transaction.adjustments, offer.amount).revoked
          ? ('revoked' as const)
          : ('paid' as const),
      };
    const failedAt = firstFailedAttempt(
      transaction.payments,
      dates.periodStart,
      event.occurredAt,
    );
    if (
      event.type !== 'transaction.completed' &&
      completedEvents.has(event.type) &&
      (transaction.status === 'past_due' ||
        (failedAt !== undefined &&
          (sub.status === 'past_due' || sub.status === 'canceled'))) &&
      transaction.origin === 'subscription_recurring'
    )
      return {
        ...fields,
        kind: 'failure' as const,
        ...(recurringStart &&
          current?.periodEnd === dates.periodEnd &&
          transaction.status === 'past_due' &&
          sub.status === 'past_due' && { confirmedRecurringTerm: true }),
        occurredAt: failedAt ?? event.occurredAt,
      };
    return null;
  }
  async function terminalHistory(
    snapshot: NonNullable<Awaited<ReturnType<typeof readSubscription>>>,
    anchor: {
      transactionId: string;
      periodStart: number;
      periodEnd: number;
    },
    openFailureId?: string,
  ) {
    const query = new URLSearchParams({
      subscription_id: snapshot.subscriptionId,
      include: 'adjustments',
      order_by: 'id[DESC]',
      per_page: '30',
    });
    const transactions: TerminalTransaction[] = [];
    let after: string | undefined;
    for (let page = 0; page < 3; page++) {
      if (after) query.set('after', after);
      const response = await request(`/transactions?${query}`);
      const pagination = record(record(response?.meta)?.pagination);
      if (
        !Array.isArray(response?.data) ||
        response.data.length > 30 ||
        typeof pagination?.has_more !== 'boolean'
      )
        return;
      for (const item of response.data) {
        const row = record(item);
        const id = row?.id;
        if (!row || !providerId(id, 'txn') || (after && id >= after)) return;
        after = id;
        const isAnchor = id === anchor.transactionId;
        const binding = metadata(row.custom_data);
        if (
          row.customer_id !== snapshot.customerId ||
          row.subscription_id !== snapshot.subscriptionId ||
          row.collection_mode !== 'automatic' ||
          row.currency_code !== 'USD'
        )
          return;
        const exactMetadata =
          binding?.accountKey === snapshot.accountKey &&
          binding.reservationId === snapshot.reservationId;
        if (
          !isAnchor &&
          (row.custom_data === null || exactMetadata) &&
          paymentMethodChange(row)
        )
          continue;
        if (
          !exactMetadata ||
          (row.origin !== 'subscription_recurring' &&
            !(isAnchor && row.origin === 'api')) ||
          !matchesItem(row.items, snapshot.offer) ||
          !matchesTotals(row.details, snapshot.offer) ||
          proration(row)
        )
          return;
        // A previously verified initial checkout may lack its own period.
        const dates =
          isAnchor && row.origin === 'api' && row.billing_period === null
            ? { periodStart: anchor.periodStart, periodEnd: anchor.periodEnd }
            : period(row.billing_period);
        if (!dates) return;
        if (
          id === openFailureId &&
          (row.status !== 'past_due' ||
            !Array.isArray(row.payments) ||
            row.payments.some(
              (payment) =>
                !['error', 'canceled', 'dropped'].includes(
                  String(record(payment)?.status),
                ) || !Number.isFinite(timestamp(record(payment)?.created_at)),
            ) ||
            (row.adjustments != null &&
              (!Array.isArray(row.adjustments) || row.adjustments.length)))
        )
          return;
        const transaction = terminalTransaction(row, dates, id, snapshot.offer);
        if (transaction === null) return;
        if (transaction) transactions.push(transaction);
        if (isAnchor)
          return transaction && transaction.kind === 'paid'
            ? transactions.reverse()
            : undefined;
      }
      if (!pagination.has_more || !response.data.length) return;
    }
  }
  async function findReservation(key: string, reservation: Reservation) {
    if (!providerId(reservation.customerId, 'ctm'))
      return reject('transaction-recovery', 'customer-missing');
    const query = new URLSearchParams({
      customer_id: reservation.customerId,
      per_page: '50',
    });
    const rows = (await list(`/transactions?${query}`)).filter((row) => {
      const binding = metadata(row.custom_data);
      return (
        binding?.accountKey === key && binding.reservationId === reservation.id
      );
    });
    if (rows.length > 1)
      return reject('transaction-recovery', 'recovery-ambiguous');
    return rows[0];
  }
  return {
    customer,
    early:
      options.early &&
      earlyPaddle(
        environment,
        options.early,
        paymentPage,
        one,
        (path) => list(path, true),
        matchesItem,
        settlement,
        terminalFirstFailure,
      ),
    async listEvents(from: number, to: number, after?: string) {
      const types = [
        ...completedEvents,
        ...subscriptionEvents,
        ...adjustmentEvents,
      ];
      const query = new URLSearchParams({
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        per_page: '30',
        order_by: 'id[ASC]',
        event_type: types.join(','),
      });
      if (after) query.set('after', after);
      const response = await request(`/events?${query}`);
      const pagination = record(record(response?.meta)?.pagination);
      if (
        !Array.isArray(response?.data) ||
        typeof pagination?.has_more !== 'boolean'
      )
        throw Error('Invalid Paddle event page.');
      const events: BillingEvent[] = [];
      let last = after ?? '';
      for (const own of response.data) {
        const event = parseBillingEvent(own);
        if (
          !event ||
          event.id <= last ||
          event.occurredAt < from ||
          event.occurredAt > to ||
          !types.includes(event.type)
        )
          throw Error('Invalid Paddle event ordering.');
        last = event.id;
        // Adjustment events have no Scratchtree metadata until their transaction is fetched.
        if (
          adjustmentEvents.has(event.type) ||
          metadata(record(record(own)?.data)?.custom_data)
        )
          events.push(event);
      }
      if (pagination.has_more && last === (after ?? ''))
        throw Error('Empty Paddle event continuation.');
      return { events, after: pagination.has_more ? last : undefined };
    },
    async validateOffer(offer: Offer) {
      const price = await one(`/prices/${offer.priceId}`);
      if (
        price.status !== 'active' ||
        !matchesItem([{ price, quantity: 1 }], offer)
      )
        return reject('price-check', 'quote-mismatch');
    },
    async create(key: string, reservation: Reservation) {
      if (!paymentPage)
        return reject('transaction-create', 'environment-config');
      if (!providerId(reservation.customerId, 'ctm'))
        return reject('transaction-create', 'customer-missing');
      return checkout(
        await one('/transactions', {
          currency_code: 'USD',
          collection_mode: 'automatic',
          customer_id: reservation.customerId,
          checkout: { url: paymentPage.href },
          items: [{ price_id: reservation.offer.priceId, quantity: 1 }],
          custom_data: {
            product: 'scratchtree',
            environment,
            account_key: key,
            reservation_id: reservation.id,
          },
        }),
        key,
        reservation,
        'transaction-create',
      );
    },
    async recover(key: string, reservation: Reservation) {
      const row = await findReservation(key, reservation);
      if (!row) {
        options.diagnostic?.({
          stage: 'transaction-recovery',
          reason: 'recovery-no-match',
        });
        return null;
      }
      if (!['draft', 'ready'].includes(String(row.status)))
        return reject('transaction-recovery', 'recovery-unsettled');
      return checkout(row, key, reservation, 'transaction-recovery');
    },
    async voidCheckout(
      key: string,
      reservation: Reservation,
    ): Promise<'voided' | 'pending'> {
      const capturedId = reservation.checkout?.transactionId;
      const row = providerId(capturedId, 'txn')
        ? await one(`/transactions/${capturedId}`)
        : await findReservation(key, reservation);
      const transactionId = row && boundCheckout(row, key, reservation);
      if (
        !row ||
        !transactionId ||
        (capturedId && capturedId !== transactionId) ||
        !unpaidTransaction(row)
      )
        return 'pending';
      if (row.status === 'canceled') return 'voided';
      if (row.status !== 'draft' && row.status !== 'ready') return 'pending';
      const canceled = await one(
        `/transactions/${transactionId}`,
        { status: 'canceled' },
        'PATCH',
      );
      return canceled.status === 'canceled' &&
        boundCheckout(canceled, key, reservation) === transactionId &&
        unpaidTransaction(canceled)
        ? 'voided'
        : 'pending';
    },
    async inspectSubscription(
      key: string,
      purchase: Parameters<NonNullable<Billing['inspectSubscription']>>[1],
    ) {
      const snapshot = await readSubscription(
        purchase.subscriptionId,
        async (candidate, reservation) =>
          candidate === key && reservation === purchase.reservationId
            ? purchase.offer
            : undefined,
      );
      if (snapshot?.customerId !== purchase.customerId) return null;
      const { transactionId, periodStart, periodEnd } = purchase;
      if (
        !snapshot.observed.terminal ||
        !providerId(transactionId, 'txn') ||
        periodStart === undefined ||
        periodEnd === undefined
      )
        return snapshot.observed;
      const history = await terminalHistory(snapshot, {
        transactionId,
        periodStart,
        periodEnd,
      });
      return history
        ? { ...snapshot.observed, terminalHistory: history }
        : snapshot.observed;
    },
    async confirmRenewalFailure(
      key: string,
      purchase: Parameters<NonNullable<Billing['confirmRenewalFailure']>>[1],
    ) {
      if (!providerId(purchase.customerId, 'ctm')) return false;
      const customer = await one(`/customers/${purchase.customerId}`);
      if (
        customer.id !== purchase.customerId ||
        customer.status !== 'active' ||
        customer.email !== purchase.email
      )
        return false;
      const snapshot = await readSubscription(
        purchase.subscriptionId,
        async (candidate, reservation) =>
          candidate === key && reservation === purchase.reservationId
            ? purchase.offer
            : undefined,
      );
      if (
        snapshot?.customerId !== purchase.customerId ||
        !snapshot.observed.collectible ||
        snapshot.observed.observedAt < (purchase.subscriptionObservedAt ?? 0) ||
        snapshot.pastDuePeriod?.periodStart !== purchase.renewalFailure.start
      )
        return false;
      const history = await terminalHistory(
        snapshot,
        purchase,
        purchase.renewalFailure.transactionId,
      );
      const [anchor, failure] = history ?? [];
      return (
        (history?.length === 2 &&
          anchor.kind === 'paid' &&
          anchor.revokedAt === undefined &&
          anchor.periodStart === purchase.periodStart &&
          anchor.periodEnd === purchase.periodEnd &&
          failure.kind === 'failure' &&
          failure.transactionId === purchase.renewalFailure.transactionId &&
          failure.periodStart === purchase.renewalFailure.start &&
          failure.periodEnd === snapshot.pastDuePeriod.periodEnd &&
          failure.firstAt === purchase.renewalFailure.firstAt) === true
      );
    },
    settlement,
    async manage(customerId: string, subscriptionId: string) {
      if (!providerId(customerId, 'ctm') || !providerId(subscriptionId, 'sub'))
        throw Error('Invalid subscription identifiers.');
      const portal = await one(`/customers/${customerId}/portal-sessions`, {
        subscription_ids: [subscriptionId],
      });
      const overview = record(record(portal.urls)?.general)?.overview;
      if (portal.customer_id !== customerId || typeof overview !== 'string')
        throw Error('Paddle did not return a portal link.');
      const url = new URL(overview);
      if (url.origin !== portalOrigin || url.username || url.password)
        throw Error('Invalid Paddle portal link.');
      return url.href;
    },
  };
}
