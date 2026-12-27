import type { BillingEnvironment } from './environment';
import {
  providerId,
  record,
  type Catalog,
  type Offer,
  type Reservation,
  type Settlement,
  type Billing,
} from './service';

import {
  cancellationLead,
  methodLead,
} from '../../src/lib/sync/checkout-policy';
export interface EarlyReservation {
  end: number;
  addressId: string;
  subscriptionId?: string;
  state?: 'pending' | 'scheduled' | 'collecting' | 'failed';
  cancelRequested?: boolean;
  verifiedSchedule?: string;
  terminal?: boolean;
}
type Observation =
  | { state: NonNullable<EarlyReservation['state']> | 'canceled' }
  | { state: 'unverified' }
  | { state: 'settled'; payment: Settlement };
export interface EarlyBilling {
  enabled: boolean;
  catalog: Catalog;
  address(customer: string, country: string, postal: string): Promise<string>;
  setup(key: string, q: Reservation, dispatch: boolean): Promise<string | null>;
  method(key: string, q: Reservation): Promise<string>;
  inspect(key: string, q: Reservation, at?: number): Promise<Observation>;
  cancel(key: string, q: Reservation): Promise<void>;
  current?(key: string, q: Reservation): Promise<boolean>;
}
type Row = Record<string, unknown>;
type One = (path: string, body?: unknown, patch?: 'PATCH') => Promise<Row>;
function check(condition: unknown): asserts condition {
  if (!condition) throw Error('Paddle could not verify trial checkout.');
}
function zero(row: Row) {
  const totals = record(record(row.details)?.totals);
  return (
    totals?.currency_code === 'USD' &&
    totals.total === '0' &&
    totals.grand_total === '0'
  );
}
function date(value: unknown) {
  return typeof value === 'string' ? Date.parse(value) : NaN;
}
function buyer(row: Row, q: Reservation) {
  return (
    row.customer_id === q.customerId &&
    row.address_id === q.early?.addressId &&
    row.currency_code === 'USD' &&
    row.collection_mode === 'automatic'
  );
}
function scheduled(row: Row, end: number) {
  const item = Array.isArray(row.items) ? record(row.items[0]) : undefined;
  return (
    row.status === 'trialing' &&
    row.scheduled_change === null &&
    date(record(row.current_billing_period)?.ends_at) === end &&
    date(record(item?.trial_dates)?.ends_at) === end &&
    (row.next_billed_at === null || date(row.next_billed_at) === end)
  );
}
export function earlyPaddle(
  environment: BillingEnvironment,
  config: Pick<EarlyBilling, 'enabled' | 'catalog'>,
  paymentPage: URL | undefined,
  one: One,
  list: (path: string) => Promise<Row[]>,
  matches: (items: unknown, offer: Offer) => boolean,
  settle: Billing['settlement'],
  terminalUnpaid: (
    row: Row,
    offer: Offer,
    end: number,
    canceledAt: number,
  ) => boolean,
): EarlyBilling {
  function owned(row: Row, key: string, q: Reservation) {
    const data = record(row.custom_data);
    return (
      data?.product === 'scratchtree' &&
      data.environment === environment &&
      data.account_key === key &&
      data.reservation_id === q.id
    );
  }
  async function subscription(key: string, q: Reservation) {
    const id = q.early?.subscriptionId;
    check(providerId(id, 'sub'));
    const row = await one('/subscriptions/' + id);
    check(
      row.id === id &&
        owned(row, key, q) &&
        buyer(row, q) &&
        matches(row.items, q.offer),
    );
    return row;
  }
  async function unfunded(key: string, q: Reservation) {
    const sub = await subscription(key, q);
    check(scheduled(sub, q.early!.end) && sub.next_billed_at === null);
  }
  function verifyMethod(row: Row, q: Reservation) {
    check(
      providerId(row.id, 'txn') &&
        row.status === 'ready' &&
        row.origin === 'subscription_payment_method_change' &&
        row.subscription_id === q.early?.subscriptionId &&
        buyer(row, q) &&
        zero(row),
    );
    return row.id;
  }
  return {
    ...config,
    async address(customer, country, postal) {
      check(providerId(customer, 'ctm'));
      const row = await one('/customers/' + customer + '/addresses', {
        country_code: country,
        ...(postal && { postal_code: postal }),
      });
      check(providerId(row.id, 'add') && row.country_code === country);
      return row.id;
    },
    async setup(key, q, dispatch) {
      check(
        q.early &&
          q.offer.cardless &&
          providerId(q.customerId, 'ctm') &&
          providerId(q.early.addressId, 'add'),
      );
      const { end, addressId } = q.early;
      let setup: Row;
      if (dispatch) {
        if (end <= Date.now() + methodLead) return null;
        check(paymentPage);
        setup = await one('/transactions', {
          checkout: { url: paymentPage.href },
          customer_id: q.customerId,
          address_id: addressId,
          currency_code: 'USD',
          collection_mode: 'automatic',
          status: 'billed',
          items: [{ price_id: q.offer.priceId, quantity: 1 }],
          custom_data: {
            product: 'scratchtree',
            environment,
            account_key: key,
            reservation_id: q.id,
          },
        });
      } else {
        const rows = (
          await list(
            '/transactions?customer_id=' + q.customerId + '&per_page=50',
          )
        ).filter((t) => t.origin === 'api' && owned(t, key, q));
        // No payment handoff is possible until the binding is persisted. After
        // the dispatch window, require independent, complete negative reads.
        if (
          !rows.length &&
          !q.checkout &&
          q.dispatchedAt !== undefined &&
          Date.now() - q.dispatchedAt > 5 * 60000
        ) {
          const subs = await list(
            '/subscriptions?customer_id=' + q.customerId + '&per_page=50',
          );
          if (!subs.some((s) => owned(s, key, q))) return null;
        }
        check(rows.length === 1);
        setup = rows[0];
      }
      const id = setup.id;
      check(providerId(id, 'txn'));
      for (
        let i = 0;
        i < 4 && (!setup.subscription_id || setup.status !== 'completed');
        i++
      ) {
        if (i) await new Promise((resolve) => setTimeout(resolve, 400));
        setup = await one('/transactions/' + id);
      }
      check(
        setup.id === id &&
          setup.status === 'completed' &&
          setup.origin === 'api' &&
          zero(setup) &&
          buyer(setup, q) &&
          owned(setup, key, q) &&
          matches(setup.items, q.offer) &&
          providerId(setup.subscription_id, 'sub'),
      );
      return setup.subscription_id;
    },
    async method(key, q) {
      const sub = await subscription(key, q);
      const { subscriptionId, end } = q.early!;
      if (q.checkout) {
        check(
          scheduled(sub, end) &&
            sub.next_billed_at === null &&
            providerId(q.checkout.transactionId, 'txn'),
        );
        const previous = await one('/transactions/' + q.checkout.transactionId);
        check(
          previous.id === q.checkout.transactionId &&
            previous.subscription_id === subscriptionId &&
            buyer(previous, q) &&
            previous.origin === 'subscription_payment_method_change' &&
            zero(previous),
        );
        if (previous.status !== 'canceled') return verifyMethod(previous, q);
      }
      check(
        sub.status === 'trialing' &&
          sub.scheduled_change === null &&
          sub.next_billed_at === null &&
          end > Date.now() + methodLead,
      );
      const path = '/subscriptions/' + subscriptionId;
      if (!scheduled(sub, end)) {
        await one(
          path,
          {
            next_billed_at: new Date(end).toISOString(),
            proration_billing_mode: 'do_not_bill',
          },
          'PATCH',
        );
        await unfunded(key, q);
      }
      return verifyMethod(
        await one(path + '/update-payment-method-transaction'),
        q,
      );
    },
    async current(key, q) {
      const txn = q.checkout?.transactionId;
      check(providerId(txn, 'txn'));
      const sub = await subscription(key, q);
      if (!scheduled(sub, q.early!.end) || sub.next_billed_at !== null)
        return false;
      return verifyMethod(await one('/transactions/' + txn), q) === txn;
    },
    async cancel(key, q) {
      const sub = await subscription(key, q);
      if (sub.status === 'canceled') return;
      check(
        sub.status === 'trialing' &&
          q.early!.end > Date.now() + cancellationLead,
      );
      await one('/subscriptions/' + q.early!.subscriptionId + '/cancel', {
        effective_from: 'immediately',
      });
    },
    async inspect(key, q, at = Date.now()) {
      const sub = await subscription(key, q);
      const { end, subscriptionId } = q.early!;
      const trialing = sub.status === 'trialing';
      if (trialing) {
        if (sub.next_billed_at === null) return { state: 'pending' };
        check(scheduled(sub, end));
        // The first invoice can change before the subscription snapshot.
        if (at < end) return { state: 'scheduled' };
      }
      const collecting =
        trialing ||
        (sub.status === 'active' &&
          sub.scheduled_change === null &&
          date(record(sub.current_billing_period)?.starts_at) === end);
      let failed = sub.status === 'past_due';
      let conflicting = false;
      // A history outage cannot override a decline or cancellation we already saw.
      try {
        const rows = await list(
          '/transactions?subscription_id=' + subscriptionId + '&per_page=50',
        );
        for (const row of rows) {
          if (
            row.origin !== 'subscription_recurring' ||
            (row.status !== 'completed' && row.status !== 'past_due')
          )
            continue;
          const start = date(record(row.billing_period)?.starts_at);
          if (Number.isFinite(start) && start !== end) continue;
          // A terminal-looking invoice must be verified before treating the
          // absence of a webhook as ordinary processing.
          conflicting = true;
          if (!providerId(row.id, 'txn')) continue;
          const payment = await settle(
            {
              type:
                row.status === 'completed'
                  ? 'transaction.completed'
                  : 'transaction.past_due',
              id: '',
              resource: row.id,
              occurredAt: date(row.updated_at),
            },
            async (k, id) => (k === key && id === q.id ? q.offer : undefined),
          );
          if (
            !payment ||
            payment.subscriptionId !== subscriptionId ||
            payment.customerId !== q.customerId ||
            payment.periodStart !== end ||
            !Number.isFinite(payment.occurredAt) ||
            payment.occurredAt < end
          )
            continue;
          if (payment.kind === 'paid' || payment.kind === 'revoked')
            return { state: 'settled', payment };
          if (payment.kind === 'failure') failed = true;
        }
        if (
          sub.status === 'canceled' &&
          sub.next_billed_at === null &&
          rows.some(
            (t) =>
              t.origin === 'api' &&
              t.status === 'completed' &&
              owned(t, key, q) &&
              matches(t.items, q.offer) &&
              zero(t),
          ) &&
          rows.every((t) => {
            if (
              !providerId(t.id, 'txn') ||
              t.subscription_id !== subscriptionId ||
              !buyer(t, q)
            )
              return false;
            if (t.origin === 'subscription_payment_method_change')
              return zero(t);
            if (!owned(t, key, q) || !matches(t.items, q.offer)) return false;
            if (t.origin === 'api') return t.status === 'completed' && zero(t);
            return (
              t.origin === 'subscription_recurring' &&
              terminalUnpaid(t, q.offer, end, date(sub.canceled_at))
            );
          })
        )
          return { state: 'canceled' };
      } catch (error) {
        if (collecting && !failed && !conflicting) throw error;
      }
      if (failed) return { state: 'failed' };
      if (!collecting || conflicting) return { state: 'unverified' };
      return { state: trialing ? 'scheduled' : 'collecting' };
    },
  };
}
