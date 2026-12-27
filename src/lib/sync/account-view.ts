import { setupLead } from './checkout-policy';
import {
  stagingOffers,
  type StagingGrant,
  type StagingOffer,
} from './staging-account';

export const planFor = (id?: StagingOffer | null) =>
  stagingOffers.find((plan) => plan.id === id);
export function rate(plan: (typeof stagingOffers)[number]) {
  return plan.price + (plan.cadence === 'monthly' ? '/month' : '/year');
}

function canSubscribeEarly(grant: StagingGrant, now: number) {
  return (
    grant.canSubscribeEarly === true &&
    millis(grant.trialEndsAt) === millis(grant.accessUntil) &&
    millis(grant.trialEndsAt) > now + setupLead
  );
}
function millis(date?: string | null) {
  return date ? Date.parse(date) : NaN;
}

export function recoveryView(grant: StagingGrant, now: number) {
  if (grant.state !== 'expired' || grant.canSync || grant.setupEndsAt)
    return 'none';
  if (grant.cloudCopy === 'unavailable') return 'unavailable';
  const until = millis(grant.retainUntil);
  if (!Number.isFinite(until) || !Number.isFinite(now)) return 'unverified';
  return now >= until ? 'elapsed' : 'in-window';
}

type Detail =
  | { kind: 'setup'; canResume: boolean }
  | {
      kind:
        | 'pending'
        | 'trial'
        | 'scheduled'
        | 'paid'
        | 'grace'
        | 'checking'
        | 'lifetime';
    }
  | {
      kind: 'expired';
      trialOnly: boolean;
      recovery: ReturnType<typeof recoveryView>;
    };
export type AccountView = Detail & {
  label: string;
  plan: ReturnType<typeof planFor>;
  dateLabel?: string;
  date?: string | null;
  canManage: boolean;
  canCheckout: boolean;
};

/** Display evidence only. The session and server own transport and checkout authorization. */
export function accountView(grant: StagingGrant, now: number): AccountView {
  const plan = planFor(grant.offer);
  const until = grant.accessUntil;
  const active = grant.canSync && millis(until) > now;
  const base = {
    plan,
    canManage: grant.canManage === true,
    canCheckout: false,
  };
  const checking: AccountView = {
    ...base,
    kind: 'checking',
    label: 'Checking renewal',
    ...(active && { dateLabel: 'Sync access through', date: until }),
  };
  if (grant.state === 'lifetime' && grant.canSync)
    return {
      ...base,
      plan: undefined,
      kind: 'lifetime',
      label: 'Lifetime access',
    };
  if (
    grant.state === 'setup' ||
    (grant.state === 'expired' && grant.setupEndsAt && !grant.trialEndsAt)
  ) {
    return {
      ...base,
      plan: undefined,
      kind: 'setup',
      label: active ? 'Setting up sync' : 'Setup paused',
      dateLabel: active ? 'Setup ends' : 'Setup ended',
      date: grant.setupEndsAt ?? until,
      canResume: grant.state === 'expired' && grant.canResumeSetup === true,
    };
  }
  if (grant.state === 'expired' && !grant.canSync) {
    const recovery = recoveryView(grant, now);
    const subscription = !!grant.offer || grant.canManage === true;
    const trialOnly =
      !subscription && !!until && millis(until) === millis(grant.trialEndsAt);
    return {
      ...base,
      kind: 'expired',
      label: 'Sync paused',
      recovery,
      date: until,
      trialOnly,
      dateLabel: subscription
        ? 'Subscription ended'
        : trialOnly
          ? 'Trial ended'
          : 'Sync ended',
      canCheckout: recovery === 'in-window' && grant.canCheckout === true,
    };
  }
  // During an outage a trial response can carry both the original trial
  // end and a later sync deadline. Only the latter is the payment cutoff.
  if (
    grant.firstPaymentSyncUntil &&
    grant.canSync &&
    (grant.state === 'checking-renewal' ||
      (grant.state === 'trial' && (!active || !grant.firstChargeAt)))
  )
    return {
      ...base,
      kind: 'checking',
      label: 'Checking first payment',
      ...(millis(grant.firstPaymentSyncUntil) > now && {
        dateLabel: 'Sync access through',
        date: grant.firstPaymentSyncUntil,
      }),
    };
  if (grant.earlyId && grant.state === 'checking-renewal')
    return {
      ...checking,
      label:
        grant.earlyStatus === 'failed'
          ? 'First payment failed'
          : 'Checking first payment',
    };
  if (!active) return checking;
  if (grant.state === 'trial') {
    if (grant.firstChargeAt) {
      if (
        !plan ||
        millis(grant.firstChargeAt) !== millis(until) ||
        (!grant.canManage &&
          (!grant.earlyId || grant.earlyStatus !== 'scheduled'))
      )
        return checking;
      return {
        ...base,
        kind: 'scheduled',
        label: 'Subscription scheduled',
        dateLabel: 'First payment on',
        date: until,
      };
    }
    if (grant.earlyId && plan) {
      if (grant.earlyStatus === 'pending')
        return {
          ...base,
          kind: 'pending',
          label: 'Finish subscribing',
          dateLabel: 'Trial ends',
          date: until,
          canCheckout: canSubscribeEarly(grant, now),
        };
      return {
        ...checking,
        label:
          grant.earlyStatus === 'canceling'
            ? 'Confirming cancellation'
            : 'Checking subscription',
      };
    }
    if (grant.canManage || grant.offer) return checking;
    return {
      ...base,
      kind: 'trial',
      canCheckout: canSubscribeEarly(grant, now),
      label: 'Trial active',
      dateLabel: 'Ends',
      date: until,
    };
  }
  if (grant.state === 'grace' && millis(grant.paymentFailedAt) <= now)
    return {
      ...base,
      kind: 'grace',
      label: 'Payment failed',
      dateLabel: 'Payment failed on',
      date: grant.paymentFailedAt,
    };
  if (grant.state === 'paid' && !grant.paymentFailedAt) {
    if (grant.renewalStatus === 'ending' && !grant.renewsAt)
      return {
        ...base,
        kind: 'paid',
        label: 'Subscription active',
        dateLabel: 'Sync ends on',
        date: until,
      };
    if (
      grant.renewalStatus === 'renewing' &&
      millis(grant.renewsAt) === millis(until)
    )
      return {
        ...base,
        kind: 'paid',
        label: 'Subscription active',
        dateLabel: 'Renews on',
        date: until,
      };
  }
  return checking;
}
