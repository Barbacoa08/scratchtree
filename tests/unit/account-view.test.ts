import { expect, it } from 'vitest';
import { accountView, recoveryView } from '../../src/lib/sync/account-view';
import type { StagingGrant } from '../../src/lib/sync/staging-account';

const now = Date.parse('2027-01-01T10:00:00Z');
const deadline = '2027-02-01T10:00:00Z';
const expired: StagingGrant = {
  subject: 'writer',
  email: 'writer@example.invalid',
  state: 'expired',
  canSync: false,
  serverTime: new Date(now).toISOString(),
  accessUntil: '2026-12-15T00:00:00Z',
  retainUntil: '2027-06-13T00:00:00Z',
  canCheckout: true,
  automaticUpdates: false,
  version: 1,
};
const paid: StagingGrant = {
  ...expired,
  canSync: true,
  state: 'paid',
  accessUntil: deadline,
  renewsAt: deadline,
  renewalStatus: 'renewing',
  offer: 'generous-annual',
  canManage: true,
};
it('shows one confirmed billing date and never infers cancellation', () => {
  expect(accountView(paid, now)).toMatchObject({
    kind: 'paid',
    dateLabel: 'Renews on',
    date: deadline,
    canCheckout: false,
  });
  expect(
    accountView({ ...paid, renewalStatus: 'ending', renewsAt: null }, now),
  ).toMatchObject({ kind: 'paid', dateLabel: 'Sync ends on' });
  expect(accountView({ ...paid, renewalStatus: 'unknown' }, now).kind).toBe(
    'checking',
  );
  expect(accountView({ ...paid, renewsAt: 'invalid' }, now).kind).toBe(
    'checking',
  );
  expect(accountView({ ...paid, canSync: false }, now).kind).toBe('checking');
  expect(accountView(paid, Date.parse(deadline)).kind).toBe('checking');
});
it('distinguishes confirmed first charge, trial, and grace', () => {
  const trial = {
    ...paid,
    state: 'trial' as const,
    renewalStatus: undefined,
    renewsAt: null,
    trialEndsAt: deadline,
  };
  expect(accountView({ ...trial, firstChargeAt: deadline }, now)).toMatchObject(
    { kind: 'scheduled', dateLabel: 'First payment on', canCheckout: false },
  );
  expect(
    accountView({ ...trial, firstChargeAt: expired.accessUntil }, now).kind,
  ).toBe('checking');
  expect(
    accountView({ ...trial, offer: null, canManage: false }, now),
  ).toMatchObject({ kind: 'trial', canCheckout: false });
  const grace = {
    ...paid,
    state: 'grace' as const,
    paymentFailedAt: '2027-01-01T09:00:00Z',
  };
  expect(accountView(grace, now)).toMatchObject({
    kind: 'grace',
    canCheckout: false,
    date: grace.paymentFailedAt,
  });
  expect(accountView({ ...grace, paymentFailedAt: null }, now).kind).toBe(
    'checking',
  );
});
it('keeps setup, lifetime, and uncertain billing separate from purchases', () => {
  expect(
    accountView(
      {
        ...expired,
        canResumeSetup: true,
        setupEndsAt: expired.accessUntil,
        retainUntil: null,
      },
      now,
    ),
  ).toMatchObject({ kind: 'setup', canCheckout: false });
  expect(
    accountView({ ...paid, state: 'lifetime', accessUntil: null }, now),
  ).toMatchObject({ kind: 'lifetime', canCheckout: false });
  expect(
    accountView({ ...expired, state: 'checking-renewal' }, now),
  ).toMatchObject({ kind: 'checking', canCheckout: false });
});
it('stops offering recovery at the exact server deadline', () => {
  const end = Date.parse(expired.retainUntil!);
  expect(recoveryView(expired, end - 1)).toBe('in-window');
  expect(recoveryView(expired, end)).toBe('elapsed');
  expect(recoveryView({ ...expired, retainUntil: null }, now)).toBe(
    'unverified',
  );
  expect(recoveryView({ ...expired, retainUntil: 'invalid' }, now)).toBe(
    'unverified',
  );
  expect(recoveryView(paid, now)).toBe('none');
  expect(accountView(expired, end - 1).canCheckout).toBe(true);
  expect(accountView(expired, end).canCheckout).toBe(false);
  expect(
    accountView({ ...expired, canCheckout: undefined }, now).canCheckout,
  ).toBe(false);
  expect(
    accountView({ ...expired, offer: 'retired' as StagingGrant['offer'] }, now)
      .plan,
  ).toBeUndefined();
});

it('distinguishes an unavailable cloud copy from a missing answer', () => {
  const unavailable = { ...expired, cloudCopy: 'unavailable' as const };
  expect(recoveryView(unavailable, now)).toBe('unavailable');
  expect(accountView(unavailable, now).canCheckout).toBe(false);
});

it('names expired coverage as a trial only with evidence', () => {
  expect(accountView(expired, now).dateLabel).toBe('Sync ended');
  expect(
    accountView({ ...expired, trialEndsAt: expired.accessUntil }, now)
      .dateLabel,
  ).toBe('Trial ended');
  expect(
    accountView(
      {
        ...expired,
        trialEndsAt: expired.accessUntil,
        offer: 'old-rate' as StagingGrant['offer'],
      },
      now,
    ).dateLabel,
  ).toBe('Subscription ended');
});

it('shows the fixed payment deadline when an open trial is awaiting fresh status', () => {
  const trial = {
    ...expired,
    state: 'trial' as const,
    earlyId: 'early',
    canSync: true,
    canCheckout: false,
    trialEndsAt: deadline,
    accessUntil: deadline,
    firstPaymentSyncUntil: '2027-02-01T12:00:00Z',
  };
  const due = Date.parse(deadline);
  expect(
    accountView(
      {
        ...trial,
        earlyStatus: 'unknown',
        offer: 'standard-monthly',
        firstChargeAt: null,
      },
      due - 30000,
    ),
  ).toMatchObject({
    label: 'Checking first payment',
    date: trial.firstPaymentSyncUntil,
  });
  expect(accountView(trial, due)).toMatchObject({
    label: 'Checking first payment',
    date: trial.firstPaymentSyncUntil,
  });
  expect(accountView(trial, due + 7200000).date).toBeUndefined();
});
